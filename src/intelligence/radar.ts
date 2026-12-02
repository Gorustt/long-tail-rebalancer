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
  return ds;
}

function scoreOneToken(ds: TokenDatasets, nowMs: number): {
  scored: ScoredToken | null;
  screened: ScreenedOut | null;
  adviceInput: AdviceInput | null;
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
    };
  }
  if (ds.fetchErrors.length > 0 && token === null && ds.pools.length === 0) {
    return {
      scored: null,
      screened: { mint: candidate.mint, symbol: candidate.symbol, reasons: ds.fetchErrors },
      adviceInput: null,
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
    fetchedAt: nowIso,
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
  return { scored, screened: null, adviceInput };
}

export interface RadarOptions {
  limit?: number;
  nowMs?: number;
}

export async function runRadar(
  client: CoinGeckoClient,
  opts: RadarOptions = {},
): Promise<RadarSnapshot> {
  const limit = Math.max(1, Math.min(opts.limit ?? MAX_TOKENS, MAX_TOKENS));
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const trending = await fetchTrendingPools(client);
  const seen = new Map<string, TrendingCandidate>();
  for (const c of trending.data) {
    if (!seen.has(c.mint)) seen.set(c.mint, c);
  }
  const candidates = [...seen.values()];

  // Fetch per-token data, 4 at a time (gentle on the API).
  const datasets: TokenDatasets[] = [];
  for (let i = 0; i < candidates.length; i += 4) {
    const batch = candidates.slice(i, i + 4);
    const results = await Promise.all(batch.map((c) => fetchOneToken(client, c)));
    datasets.push(...results);
  }

  const scored: ScoredToken[] = [];
  const screenedOut: ScreenedOut[] = [];
  const adviceInputs = new Map<string, AdviceInput>();
  for (const ds of datasets) {
    const { scored: s, screened, adviceInput } = scoreOneToken(ds, nowMs);
    if (s) {
      scored.push(s);
      if (adviceInput) adviceInputs.set(s.mint, adviceInput);
    }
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
  return {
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
}
