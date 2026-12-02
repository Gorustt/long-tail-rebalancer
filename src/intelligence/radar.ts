/**
 * Meme Radar v0 — pipeline: discovery → fetch → screen → score → rank.
 *
 * Pure orchestration over the CoinGecko client (injectable for tests —
 * the test suite runs this with a stub transport and no network).
 *
 * Per-token fetch failures never fail the whole run: the token is
 * recorded in screenedOut with the reason (HTTP status only, never a
 * response body). The run fails only when discovery fails or when zero
 * tokens can be scored.
 *
 * Call budget (v0): 1 discovery + 5 calls per distinct token
 * (token, pools, top_holders, holders_chart, ohlcv on the largest
 * pool). trades/range is deliberately NOT fetched in v0 — no v0
 * component consumes it (net flow is Topic/S4 work).
 */
import { CoinGeckoClient, CoinGeckoError } from './coingecko';
import {
  fetchTrendingPools,
  fetchToken,
  fetchTokenPools,
  fetchTopHolders,
  fetchHoldersChart,
  fetchPoolOhlcv,
  PoolData,
  TrendingCandidate,
} from './fetch';
import {
  CyclePayload,
  HISTORY_CHAIN_ID,
  HISTORY_SCHEMA_VERSION,
  HistoryComponentResult,
  ObservationRecord,
  SCORER_VERSION,
  ScoreRecord,
} from './history';
import {
  ComponentResult,
  RadarSnapshot,
  ScoredToken,
  ScreenedOut,
  ev,
} from './types';
import {
  scoreMomentum,
  scoreLiquidity,
  scoreHolder,
  notComputable,
  V0_NOT_COMPUTABLE,
  computeComposite,
  computeConfidence,
  computeCoverage,
  classifyAdvice,
  AdviceInput,
  lifecycleStage,
  holderTrendPct,
  screenToken,
  rankTokens,
  detectSymbolDuplicates,
  Agreement,
} from './score';

export const MAX_TOKENS = 8;

interface TokenDatasets {
  candidate: TrendingCandidate;
  token: Awaited<ReturnType<typeof fetchToken>>['data'] | null;
  tokenFetchedAt: string | null;
  pools: PoolData[];
  poolsFetchedAt: string | null;
  holders: Awaited<ReturnType<typeof fetchTopHolders>>['data'] | null;
  holdersFetchedAt: string | null;
  chart: Awaited<ReturnType<typeof fetchHoldersChart>>['data'] | null;
  chartFetchedAt: string | null;
  ohlcv: Awaited<ReturnType<typeof fetchPoolOhlcv>>['data'] | null;
  ohlcvFetchedAt: string | null;
  fetchErrors: string[];
  /**
   * Discovery (trending_pools) receipt time + endpoint. The discovery
   * pool is the fallback when the per-token pools fetch fails (or
   * returns no pools); in that case the observation's pool data came
   * from trending_pools, so the provenance must record it (F-2).
   * Null only if the discovery info was not passed (defensive — in
   * runRadar it is always set, since discovery always precedes the
   * per-token fetches).
   */
  discoveryFetchedAt: string | null;
  discoverySource: string | null;
  /**
   * When this token's data assembly completed (after its last fetch
   * returned). This is the observation's observedAt — the moment the
   * observation was assembled — never the cycle start time.
   */
  assembledAt: string | null;
}

function largestPool(pools: PoolData[]): PoolData | null {
  const withReserve = pools.filter((p) => p.address !== null && p.reserveUsd !== null);
  if (withReserve.length > 0) {
    return withReserve.reduce((a, b) => ((b.reserveUsd as number) > (a.reserveUsd as number) ? b : a));
  }
  return pools.find((p) => p.address !== null) ?? null;
}

function oldestPool(pools: PoolData[]): PoolData | null {
  const dated = pools.filter((p) => p.address !== null && p.createdAt !== null);
  if (dated.length === 0) return null;
  return dated.reduce((a, b) =>
    Date.parse(b.createdAt as string) < Date.parse(a.createdAt as string) ? b : a,
  );
}

async function fetchOneToken(
  client: CoinGeckoClient,
  candidate: TrendingCandidate,
  discovery: { source: string; fetchedAt: string } | null,
): Promise<TokenDatasets> {
  const ds: TokenDatasets = {
    candidate,
    token: null,
    tokenFetchedAt: null,
    pools: [],
    poolsFetchedAt: null,
    holders: null,
    holdersFetchedAt: null,
    chart: null,
    chartFetchedAt: null,
    ohlcv: null,
    ohlcvFetchedAt: null,
    fetchErrors: [],
    discoveryFetchedAt: discovery?.fetchedAt ?? null,
    discoverySource: discovery?.source ?? null,
    assembledAt: null,
  };
  const note = (label: string, err: unknown): void => {
    if (err instanceof CoinGeckoError) {
      ds.fetchErrors.push(`${label} failed (status ${err.status === null ? 'network' : err.status})`);
    } else {
      ds.fetchErrors.push(`${label} failed`);
    }
  };
  const [tokenR, poolsR, holdersR, chartR] = await Promise.allSettled([
    fetchToken(client, candidate.mint),
    fetchTokenPools(client, candidate.mint),
    fetchTopHolders(client, candidate.mint),
    fetchHoldersChart(client, candidate.mint, 7),
  ]);
  if (tokenR.status === 'fulfilled') {
    ds.token = tokenR.value.data;
    ds.tokenFetchedAt = tokenR.value.fetchedAt;
  } else {
    note('token detail', tokenR.reason);
  }
  if (poolsR.status === 'fulfilled') {
    ds.pools = poolsR.value.data;
    ds.poolsFetchedAt = poolsR.value.fetchedAt;
  } else {
    note('token pools', poolsR.reason);
  }
  if (holdersR.status === 'fulfilled') {
    ds.holders = holdersR.value.data;
    ds.holdersFetchedAt = holdersR.value.fetchedAt;
  } else {
    note('top_holders', holdersR.reason);
  }
  if (chartR.status === 'fulfilled') {
    ds.chart = chartR.value.data;
    ds.chartFetchedAt = chartR.value.fetchedAt;
  } else {
    note('holders_chart', chartR.reason);
  }
  const pools = ds.pools.length > 0 ? ds.pools : [candidate.discoveryPool];
  const primary = largestPool(pools);
  if (primary?.address) {
    try {
      const ohlcv = await fetchPoolOhlcv(client, primary.address);
      ds.ohlcv = ohlcv.data;
      ds.ohlcvFetchedAt = ohlcv.fetchedAt;
    } catch (err) {
      note('pool ohlcv', err);
    }
  } else {
    ds.fetchErrors.push('pool ohlcv skipped (no pool address)');
  }
  // Assembly completes here (after the last fetch returned). This is
  // the observation's observedAt — never the cycle start time.
  ds.assembledAt = new Date().toISOString();
  return ds;
}

/**
 * History observation input for one scored token: the facts plus the
 * per-source provenance (actual fetch times) and the assembly time.
 * Built by scoreOneToken; consumed by buildCyclePayload.
 *
 * Provenance lists ONLY the sources whose fetch succeeded and whose
 * data was actually used. A failed source is not in the provenance —
 * its failure is recorded in the score record's missing[] instead.
 * timeSource is 'receipt' for every CoinGecko onchain call: the
 * responses carry no per-value timestamp, so the receipt time (when
 * the call returned) is the fetch time.
 */
export interface RadarObservation {
  mint: string;
  facts: ScoredToken['facts'];
  provenance: Array<{ endpoint: string; fetchedAt: string; timeSource: 'api' | 'receipt' }>;
  observedAt: string;
}

/**
 * One radar cycle: the ranked snapshot (as before) plus the data the
 * history needs to commit the cycle. `scored` and `observations`
 * cover ALL scored tokens (before the limit slice); the snapshot
 * carries only the ranked top N. `failedMints`/`errors` are empty
 * for a successful run — per-token fetch failures are handled by
 * screening (screenedOut) or recorded in the token's missing[].
 */
export interface RadarRun {
  snapshot: RadarSnapshot;
  startedAt: string;
  generatedAt: string;
  observations: RadarObservation[];
  scored: ScoredToken[];
  screenedOut: ScreenedOut[];
  failedMints: string[];
  errors: string[];
}

function scoreOneToken(ds: TokenDatasets, nowMs: number): {
  scored: ScoredToken | null;
  screened: ScreenedOut | null;
  adviceInput: AdviceInput | null;
  observation: RadarObservation | null;
} {
  const { candidate } = ds;
  const nowIso = new Date(nowMs).toISOString();
  const pools = ds.pools.length > 0 ? ds.pools : [candidate.discoveryPool];
  const primary = largestPool(pools);
  const oldest = oldestPool(pools);
  const token = ds.token;

  // Facts (all from CoinGecko responses; null = missing, never guessed).
  const priceUsd = token?.priceUsd ?? null;
  const marketCapUsd = token?.marketCapUsd ?? null;
  const totalReserveUsd = token?.totalReserveUsd ?? null;
  const volumeH24 = token?.volumeH24 ?? null;
  const holdersList = ds.holders?.holders ?? [];
  const top10Sum = holdersList.length > 0
    ? Math.round(holdersList.reduce((s, h) => s + h.percentage, 0) * 10000) / 10000
    : null;
  const top1Pct = holdersList.length > 0 ? Math.max(...holdersList.map((h) => h.percentage)) : null;
  const points = ds.chart?.points ?? [];
  const holderCount = points.length > 0 ? points[points.length - 1].count : null;
  const holderTrend7dPct = points.length >= 2
    ? holderTrendPct(points[0].count, points[points.length - 1].count)
    : null;
  const uniqueTradersH24 = primary?.uniqueTradersH24 ?? candidate.discoveryPool.uniqueTradersH24 ?? null;
  const poolCreatedAt = oldest?.createdAt ?? candidate.discoveryPool.createdAt ?? null;
  const poolCount = ds.pools.length > 0 ? ds.pools.length : null;
  const mcLiqRatio =
    marketCapUsd !== null && totalReserveUsd !== null && totalReserveUsd > 0
      ? marketCapUsd / totalReserveUsd
      : null;
  const poolAgeDays = poolCreatedAt ? (nowMs - Date.parse(poolCreatedAt)) / 86_400_000 : null;
  const poolAgeSeconds = poolCreatedAt ? (nowMs - Date.parse(poolCreatedAt)) / 1000 : null;

  // Screening (Tahap 2 §6). Reserve falls back to the largest pool
  // when the token aggregate is missing (design's own rule).
  const screenReserve = totalReserveUsd ?? primary?.reserveUsd ?? null;
  const screen = screenToken({
    reserve: screenReserve,
    volumeH24,
    marketCap: marketCapUsd,
    uniqueTraders: uniqueTradersH24,
    poolAgeDays,
  });
  if (!screen.pass) {
    return {
      scored: null,
      screened: { mint: candidate.mint, symbol: candidate.symbol, reasons: screen.reasons },
      adviceInput: null,
      observation: null,
    };
  }
  if (ds.fetchErrors.length > 0 && token === null && ds.pools.length === 0) {
    return {
      scored: null,
      screened: { mint: candidate.mint, symbol: candidate.symbol, reasons: ds.fetchErrors },
      adviceInput: null,
      observation: null,
    };
  }

  // Sources + timestamps per dataset (evidence traceability).
  const tokenSrc = `/onchain/networks/solana/tokens/${candidate.mint}`;
  const poolsSrc = `/onchain/networks/solana/tokens/${candidate.mint}/pools`;
  const holdersSrc = `/onchain/networks/solana/tokens/${candidate.mint}/top_holders`;
  const chartSrc = `/onchain/networks/solana/tokens/${candidate.mint}/holders_chart`;
  const ohlcvSrc = primary?.address ? `/onchain/networks/solana/pools/${primary.address}/ohlcv/day` : 'ohlcv (unavailable)';
  const ts = (t: string | null): string => t ?? nowIso;

  const h1 = primary?.priceChangeH1 ?? candidate.discoveryPool.priceChangeH1 ?? null;
  const h24 = primary?.priceChangeH24 ?? candidate.discoveryPool.priceChangeH24 ?? null;
  const candles = ds.ohlcv?.candles ?? [];
  const candleUp = candles.length > 0 ? candles[0].close > candles[0].open : null;

  const components: ComponentResult[] = [
    scoreMomentum({ h1, h24, candleUp, source: poolsSrc, timestamp: ts(ds.poolsFetchedAt) }),
    scoreLiquidity({
      totalReserve: totalReserveUsd,
      poolCount,
      marketCap: marketCapUsd,
      source: tokenSrc,
      timestamp: ts(ds.tokenFetchedAt),
    }),
    notComputable('O', V0_NOT_COMPUTABLE.O),
    scoreHolder({
      top10Sum,
      top1Pct,
      holderTrend7dPct,
      source: holdersSrc,
      timestamp: ts(ds.holdersFetchedAt),
    }),
    notComputable('D', V0_NOT_COMPUTABLE.D),
    notComputable('A', V0_NOT_COMPUTABLE.A),
  ];
  // Evidence for the two derived facts.
  if (holderTrend7dPct !== null) {
    const h = components.find((c) => c.key === 'H');
    h?.evidence.push(ev('holder_trend_7d', `${holderTrend7dPct}%`, chartSrc, ts(ds.chartFetchedAt)));
  }

  const { composite } = computeComposite(components);
  const { coveragePct, scoreStatus } = computeCoverage(components);

  // Confidence (Tahap 2 §8.2): 7 required fields + agreement factor.
  const requiredPresent = [
    priceUsd !== null,
    marketCapUsd !== null,
    totalReserveUsd !== null,
    top10Sum !== null,
    volumeH24 !== null,
    poolCreatedAt !== null,
    uniqueTradersH24 !== null,
  ];
  let agreement: Agreement = 'single';
  let hasDivergence = false;
  if (
    marketCapUsd !== null &&
    primary !== null &&
    primary.marketCapUsd !== null &&
    primary.marketCapUsd !== undefined
  ) {
    const diff = Math.abs(marketCapUsd - primary.marketCapUsd) / marketCapUsd;
    if (diff <= 0.2) {
      agreement = 'agree';
    } else {
      agreement = 'divergent';
      hasDivergence = true;
    }
  }
  const confidencePct = computeConfidence(requiredPresent, agreement);
  const confidenceBand = confidencePct < 50 ? 'INSUFFICIENT_DATA' : confidencePct < 70 ? 'LOW_CONFIDENCE' : 'FULL';

  const lifecycle = lifecycleStage(poolCreatedAt, nowMs);
  const flags: string[] = [];
  if (hasDivergence) flags.push('DATA_DIVERGENCE');
  if (poolCount === 1) flags.push('SINGLE_POOL');
  if (ds.fetchErrors.length > 0) flags.push('PARTIAL_FETCH');

  const missing: string[] = [
    ...components.flatMap((c) => c.missing),
    ...ds.fetchErrors,
  ];
  // F-2: if the discovery pool is used as the fallback but its receipt
  // time is unavailable, the provenance cannot record trending_pools.
  // Never fabricate a timestamp — record the limitation instead.
  if (ds.pools.length === 0 && !ds.discoveryFetchedAt) {
    missing.push('provenance incomplete: discovery pool used but trending_pools timestamp unavailable.');
  }
  if (totalReserveUsd === null && screenReserve !== null) {
    missing.push('total_reserve_in_usd missing on token — screening reserve taken from largest pool.');
  }

  const computableScores = components.filter((c) => c.status === 'COMPUTABLE' && c.score !== null).map((c) => c.score as number);
  const anyComponentWeak = computableScores.some((s) => s < 40);
  const mixedSignals =
    computableScores.length >= 2 &&
    Math.max(...computableScores) - Math.min(...computableScores) >= 40;
  const keyFieldNull = requiredPresent.some((p) => !p);

  const scored: ScoredToken = {
    mint: candidate.mint,
    symbol: candidate.symbol,
    name: candidate.name,
    lifecycle,
    primaryPool: primary?.address ?? null,
    oldestPool: oldest?.address ?? null,
    components,
    composite,
    coveragePct,
    scoreStatus,
    confidencePct,
    confidenceBand,
    // Advice is classified after duplicate detection (see runRadar).
    advice: 'INVESTIGATE',
    flags,
    missing,
    facts: {
      priceUsd,
      marketCapUsd,
      totalReserveUsd,
      volumeH24Usd: volumeH24,
      top10SumPct: top10Sum,
      top1Pct,
      holderCount,
      holderTrend7dPct,
      uniqueTradersH24,
      poolCreatedAt,
      poolCount: poolCount ?? 0,
      mcLiqRatio,
    },
    // Assembly time (after the last fetch returned) — never the cycle
    // start. The per-source fetch times live in the provenance.
    fetchedAt: ds.assembledAt ?? nowIso,
  };
  // Attach the advice inputs for the second pass (duplicate detection
  // re-classifies with symbolDuplicate=true, same other inputs).
  const adviceInput: AdviceInput = {
    confidencePct,
    composite,
    priceUsd,
    marketCapUsd,
    totalReserveUsd,
    top10Sum,
    top1Pct,
    totalLiquidity: totalReserveUsd,
    mcLiqRatio,
    componentHScore: components.find((c) => c.key === 'H')?.score ?? null,
    componentAScore: null,
    hasDivergence,
    symbolDuplicate: false,
    lifecycle,
    dNotComputable: true,
    anyComponentWeak,
    mixedSignals,
    singlePool: poolCount === 1,
    keyFieldNull,
    allComputableAtLeast60: false,
    poolAgeSeconds,
  };
  scored.advice = classifyAdvice(adviceInput);
  // History observation: per-source provenance from the ACTUAL fetch
  // times (never the cycle start). Only sources whose fetch succeeded
  // and whose data was used are listed; a failed source is recorded
  // in the score record's missing[] instead.
  const provenance: RadarObservation['provenance'] = [];
  // F-2: discovery fallback. When the per-token pools fetch failed (or
  // returned no pools), the pool data came from the discovery pool
  // (trending_pools) — so trending_pools is a source that was actually
  // used and must be recorded, with its own receipt time. It is listed
  // FIRST (discovery precedes every per-token fetch). The pools
  // endpoint is NOT listed here when its fetch failed (poolsFetchedAt
  // is null) — the two sources are never conflated.
  if (ds.pools.length === 0 && ds.discoveryFetchedAt && ds.discoverySource) {
    provenance.push({ endpoint: ds.discoverySource, fetchedAt: ds.discoveryFetchedAt, timeSource: 'receipt' });
  }
  if (ds.tokenFetchedAt) provenance.push({ endpoint: tokenSrc, fetchedAt: ds.tokenFetchedAt, timeSource: 'receipt' });
  if (ds.poolsFetchedAt) provenance.push({ endpoint: poolsSrc, fetchedAt: ds.poolsFetchedAt, timeSource: 'receipt' });
  if (ds.holdersFetchedAt) provenance.push({ endpoint: holdersSrc, fetchedAt: ds.holdersFetchedAt, timeSource: 'receipt' });
  if (ds.chartFetchedAt) provenance.push({ endpoint: chartSrc, fetchedAt: ds.chartFetchedAt, timeSource: 'receipt' });
  if (ds.ohlcvFetchedAt) provenance.push({ endpoint: ohlcvSrc, fetchedAt: ds.ohlcvFetchedAt, timeSource: 'receipt' });
  const observation: RadarObservation = {
    mint: candidate.mint,
    facts: scored.facts,
    provenance,
    observedAt: ds.assembledAt ?? nowIso,
  };
  return { scored, screened: null, adviceInput, observation };
}

export interface RadarOptions {
  limit?: number;
  nowMs?: number;
}

export async function runRadar(
  client: CoinGeckoClient,
  opts: RadarOptions = {},
): Promise<RadarRun> {
  const limit = Math.max(1, Math.min(opts.limit ?? MAX_TOKENS, MAX_TOKENS));
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const trending = await fetchTrendingPools(client);
  const seen = new Map<string, TrendingCandidate>();
  for (const c of trending.data) {
    if (!seen.has(c.mint)) seen.set(c.mint, c);
  }
  const candidates = [...seen.values()];
  // Discovery receipt time + endpoint (F-2): passed to every token so
  // the provenance can record trending_pools when the discovery pool
  // is used as the fallback.
  const discovery = { source: trending.source, fetchedAt: trending.fetchedAt };

  // Fetch per-token data, 4 at a time (gentle on the API).
  const datasets: TokenDatasets[] = [];
  for (let i = 0; i < candidates.length; i += 4) {
    const batch = candidates.slice(i, i + 4);
    const results = await Promise.all(batch.map((c) => fetchOneToken(client, c, discovery)));
    datasets.push(...results);
  }

  const scored: ScoredToken[] = [];
  const observations: RadarObservation[] = [];
  const screenedOut: ScreenedOut[] = [];
  const adviceInputs = new Map<string, AdviceInput>();
  for (const ds of datasets) {
    const { scored: s, screened, adviceInput, observation } = scoreOneToken(ds, nowMs);
    if (s) {
      scored.push(s);
      if (adviceInput) adviceInputs.set(s.mint, adviceInput);
    }
    if (observation) observations.push(observation);
    if (screened) screenedOut.push(screened);
  }
  if (scored.length === 0) {
    throw new Error('Meme Radar v0: no token could be scored (all screened out or failed).');
  }

  // Second pass: symbol duplicates affect advice (same inputs, only
  // the duplicate flag flips).
  const dups = detectSymbolDuplicates(scored);
  if (dups.size > 0) {
    for (const t of scored) {
      if (!dups.has(t.mint)) continue;
      t.flags.push('SYMBOL_DUPLICATE');
      const input = adviceInputs.get(t.mint);
      if (input) t.advice = classifyAdvice({ ...input, symbolDuplicate: true });
    }
  }

  const ranked = rankTokens(scored).slice(0, limit);
  const snapshot: RadarSnapshot = {
    version: 1,
    generatedAt: nowIso,
    source: 'coingecko-pro',
    mode: 'live',
    tokens: ranked,
    screenedOut,
    stats: {
      discoveredPools: trending.data.length,
      distinctTokens: candidates.length,
      screenedOut: screenedOut.length,
      scored: ranked.length,
      apiCalls: client.callCount,
    },
  };
  return {
    snapshot,
    startedAt: nowIso,
    generatedAt: nowIso,
    observations,
    scored,
    screenedOut,
    failedMints: [],
    errors: [],
  };
}

/**
 * Builds the history CyclePayload for one radar cycle. Maps the scored
 * tokens (the FULL list, before the limit slice) to observation +
 * score records. The status is derived by the history (complete when
 * failedMints and errors are both empty). Screened-out tokens are
 * recorded (mint + reasons) but carry no observation/score rows.
 * The snapshot in the payload is the ranked snapshot (top N).
 */
export function buildCyclePayload(run: RadarRun, runId: string): CyclePayload {
  const obsByMint = new Map(run.observations.map((o) => [o.mint, o]));
  const observations: ObservationRecord[] = [];
  const scores: ScoreRecord[] = [];
  for (const t of run.scored) {
    const obs = obsByMint.get(t.mint);
    if (!obs) {
      throw new Error(`buildCyclePayload: scored token ${t.mint} has no observation (internal inconsistency)`);
    }
    observations.push({
      recordType: 'observation',
      schemaVersion: HISTORY_SCHEMA_VERSION,
      runId,
      chainId: HISTORY_CHAIN_ID,
      mint: t.mint,
      startedAt: run.startedAt,
      observedAt: obs.observedAt,
      facts: obs.facts,
      provenance: obs.provenance,
    });
    const components: HistoryComponentResult[] = t.components.map((c) => ({
      key: c.key,
      name: c.name,
      weight: c.weight,
      status: c.status,
      score: c.score,
      band: c.band,
      missing: c.missing,
    }));
    scores.push({
      recordType: 'score',
      schemaVersion: HISTORY_SCHEMA_VERSION,
      scorerVersion: SCORER_VERSION,
      runId,
      chainId: HISTORY_CHAIN_ID,
      mint: t.mint,
      startedAt: run.startedAt,
      observedAt: obs.observedAt,
      symbol: t.symbol,
      name: t.name,
      lifecycle: t.lifecycle,
      primaryPool: t.primaryPool,
      oldestPool: t.oldestPool,
      components,
      composite: t.composite,
      coveragePct: t.coveragePct,
      scoreStatus: t.scoreStatus,
      confidencePct: t.confidencePct,
      confidenceBand: t.confidenceBand,
      advice: t.advice,
      flags: t.flags,
      missing: t.missing,
    });
  }
  return {
    runId,
    startedAt: run.startedAt,
    generatedAt: run.generatedAt,
    observations,
    scores,
    scoredMints: run.scored.map((t) => t.mint),
    orphanMints: [],
    failedMints: run.failedMints,
    errors: run.errors,
    screenedOut: run.screenedOut.map((s) => ({ mint: s.mint, reasons: s.reasons })),
    snapshot: run.snapshot,
  };
}
