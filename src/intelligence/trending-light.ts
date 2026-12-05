/**
 * Trending-light scoring (owner 2026-12-05 — trending coverage, not a
 * new feature): every top-10 trending Solana token gets Safety +
 * safetyConfidence + Opportunity and enters the snapshot, even when it
 * never got one of the 8 full per-token fetch slots (dropped) or was
 * screened out by the v0 screens (Pois: pool age 436d; Jesus: mcap
 * unknown — both were top-10 trending with no scores on 2026-12-05).
 *
 * PROMOTION (owner 2026-12-05 — light scoring must not pollute the
 * metrics): when a CoinGecko client is passed, the light path fetches
 * the three datasets the full path uses for the Safety holder signals
 * and the Opportunity components — top_holders, holders_chart (7d),
 * pool trades (one page) — plus the first-5-minutes trades/range for
 * a young token (same <10min gate as the full path). Cost: +3
 * CoinGecko calls per light token (+1 for a young token's early
 * range). The choice of CoinGecko over RPC getTokenLargestAccounts
 * is live-grounded: top_holders answered 200 in 1.6s on 2026-12-05
 * while getTokenLargestAccounts 429'd on the public mainnet RPC
 * (and its built-in retries burned ~14s). When all promotion
 * fetches succeed the token is scored with the full signal set and
 * marked scoring 'full'; when any fails it stays 'light' (holder /
 * early-buyer signals null, confidence down, never the score).
 * Without a client the path is unchanged (0 extra calls) — the
 * existing tests keep passing with no client.
 *
 * What the trending response CANNOT provide (honest gaps — confidence
 * down, never the score):
 * - top-10 holder share (needs top_holders) → Safety signal missing
 *   UNLESS the promotion fetched it.
 * - first-5-minutes buyer concentration (needs trades/range) → the
 *   early-buyer signal is null for young tokens UNLESS the promotion
 *   captured it (young + pool age < 10 min, same gate as full).
 * - holder count / holder growth (no holder data in the response)
 *   UNLESS the promotion fetched holders_chart.
 * - unique buyers: the response carries h24 `buyers`, but the
 *   Opportunity scale (10–150) is calibrated to the latest-trades
 *   page — feeding the 24h count would saturate the component at 100
 *   for every trending token and inflate light scores above the same
 *   token scored full. So uniqueBuyers stays null UNLESS the
 *   promotion fetched the trades page.
 * - volume / tx trends: the h24 volume/count is not comparable to the
 *   latest-trades page volume the full path stores, so the trends
 *   stay null (no cross-window comparison) UNLESS the promotion
 *   fetched the trades page. The liquidity trend and the
 *   price/liquidity peaks DO use history (reserve and price are
 *   the same quantity in every snapshot row).
 * - phase / graduation (no launchpad_details): phase stays 'other',
 *   and "young" is pool age < 1h only (a bonding-curve token older
 *   than 1h is treated as not-young for the early-buyer signal).
 * - M candle / multi-pool reserve: the M component still uses the
 *   trending h1/h24 (capped 70 when the candle is null) and L still
 *   uses the single discovery-pool reserve (−10) — no token/pools/
 *   OHLCV fetch in the promotion (that would be the full 6-call
 *   path, ~62% of quota; the promotion is +3 calls, ~48%). These
 *   residuals are conservative (they cap, never inflate) and affect
 *   only the v0 composite/advice, never the Safety/Opportunity
 *   preset inputs.
 *
 * Config p2-v2 and its thresholds are untouched: the same
 * scoreSafety / scoreOpportunity / classifyAdvice run here as in the
 * full path, with the same locked config.
 */
import type { RadarObservation } from './radar';
import type { CoinGeckoClient } from './coingecko';
import { TrendingCandidate, marketPulse } from './fetch';
import {
  fetchHoldersChart,
  fetchPoolTrades,
  fetchPoolTradesRange,
  fetchTopHolders,
  toRangeMinute,
} from './fetch';
import type { EarlyTradeSummary } from './flags';
import { gatherSafety, SafetyRpc } from './safety';
import { SnapshotRow } from './snapshots';
import {
  DEFAULT_RADAR_CONFIG,
  OpportunityInput,
  RadarConfig,
  scoreOpportunity,
  scoreSafety,
} from './radar-scores';
import {
  AdviceInput,
  classifyAdvice,
  computeComposite,
  computeConfidence,
  computeCoverage,
  holderTrendPct,
  lifecycleStage,
  notComputable,
  scoreHolder,
  scoreLiquidity,
  scoreMomentum,
  screenToken,
  V0_NOT_COMPUTABLE,
} from './score';
import { computeTradeFeatures, type TradesPage } from './trades';
import { ev, ScoredToken, ScreenedOut } from './types';

export const TRENDING_LIGHT_MAX_RANK = 10;

/** CoinGecko calls the promotion adds per light token (3, +1 early range when young). */
export const TRENDING_LIGHT_PROMOTION_CALLS = 3;

export async function scoreTrendingLight(args: {
  candidate: TrendingCandidate;
  /** Past snapshot rows for this mint (past cycles only — no lookahead). */
  history: SnapshotRow[];
  rpc?: SafetyRpc;
  nowMs: number;
  radarConfig?: RadarConfig;
  /**
   * CoinGecko client for the promotion (owner 2026-12-05): when
   * present, top_holders + holders_chart + pool trades (+ the early
   * range for a young token) are fetched and the token can be scored
   * 'full'. When absent the path is the original 0-call light
   * scoring. runRadar passes the client only when the quota guard
   * allows it ('ok'; 'cache-only' skips the promotion).
   */
  client?: CoinGeckoClient;
}): Promise<
  | { scored: ScoredToken; observation: RadarObservation; screened: null; earlyTrades: EarlyTradeSummary | null; tradesPage?: TradesPage | null }
  | { scored: null; observation: null; screened: ScreenedOut; earlyTrades: null; tradesPage?: null }
> {
  const { candidate, history, nowMs } = args;
  const cfg = args.radarConfig ?? DEFAULT_RADAR_CONFIG;
  const nowIso = new Date(nowMs).toISOString();
  const pool = candidate.discoveryPool;

  if (pool.address === null) {
    return {
      scored: null,
      observation: null,
      screened: {
        mint: candidate.mint,
        symbol: candidate.symbol,
        reasons: ['no pool address (trending light)'],
      },
      earlyTrades: null,
    };
  }
  const priceUsd = pool.priceUsd ?? null;
  const marketCapUsd = pool.marketCapUsd ?? null;
  const totalReserveUsd = pool.reserveUsd ?? null;
  const volumeH24 = pool.volumeH24 ?? null;
  const uniqueTradersH24 = pool.uniqueTradersH24 ?? null;
  const poolCreatedAt = pool.createdAt ?? null;
  // No usable market data at all (no price, no reserve, no volume) —
  // the light score would be pure trending noise; screen it out.
  if (priceUsd === null && totalReserveUsd === null && volumeH24 === null) {
    return {
      scored: null,
      observation: null,
      screened: {
        mint: candidate.mint,
        symbol: candidate.symbol,
        reasons: ['no usable trending data (price, reserve and volume all unknown)'],
      },
      earlyTrades: null,
    };
  }
  const poolAgeDays = poolCreatedAt ? (nowMs - Date.parse(poolCreatedAt)) / 86_400_000 : null;
  const poolAgeSeconds = poolCreatedAt ? (nowMs - Date.parse(poolCreatedAt)) / 1000 : null;
  const poolAgeHours = poolAgeSeconds !== null ? poolAgeSeconds / 3600 : null;
  const mcLiqRatio =
    marketCapUsd !== null && totalReserveUsd !== null && totalReserveUsd > 0
      ? marketCapUsd / totalReserveUsd
      : null;

  // --- Promotion (owner 2026-12-05): with a client, fetch the three
  // datasets the full path uses for the Safety holder signals and
  // the Opportunity components, in parallel (mirrors fetchOneToken's
  // Promise.allSettled — one failed fetch never fails the others).
  // The early range fires only for a young token whose first 5
  // minutes are already in the past (same <10min gate as the full
  // path: a token is < 10 min old in at most one cycle, so the
  // capture fires at most once per token).
  const isYoung = poolAgeHours !== null && poolAgeHours < 1;
  const earlyGate =
    args.client !== undefined &&
    isYoung &&
    poolCreatedAt !== null &&
    poolAgeHours !== null &&
    poolAgeHours * 60 < 10;
  const earlyFrom = earlyGate ? Date.parse(poolCreatedAt as string) : null;
  const earlyTo = earlyFrom !== null ? Math.min(earlyFrom + 5 * 60_000, nowMs) : null;
  const earlyWindow =
    earlyFrom !== null && earlyTo !== null && toRangeMinute(new Date(earlyTo).toISOString()) > toRangeMinute(new Date(earlyFrom).toISOString())
      ? { from: toRangeMinute(new Date(earlyFrom).toISOString()), to: toRangeMinute(new Date(earlyTo).toISOString()) }
      : null;
  const [holdersR, chartR, tradesR, earlyR] = args.client
    ? await Promise.allSettled([
        fetchTopHolders(args.client, candidate.mint),
        fetchHoldersChart(args.client, candidate.mint, 7),
        fetchPoolTrades(args.client, pool.address),
        earlyWindow !== null
          ? fetchPoolTradesRange(args.client, pool.address, earlyWindow.from, earlyWindow.to)
          : Promise.resolve(null),
      ])
    : [null, null, null, null];
  const holders = holdersR !== null && holdersR.status === 'fulfilled' ? holdersR.value.data : null;
  const holdersFetchedAt = holdersR !== null && holdersR.status === 'fulfilled' ? holdersR.value.fetchedAt : null;
  const chart = chartR !== null && chartR.status === 'fulfilled' ? chartR.value.data : null;
  const chartFetchedAt = chartR !== null && chartR.status === 'fulfilled' ? chartR.value.fetchedAt : null;
  const tradeFeatures = tradesR !== null && tradesR.status === 'fulfilled' ? computeTradeFeatures(tradesR.value.data) : null;
  const tradesFetchedAt = tradesR !== null && tradesR.status === 'fulfilled' ? tradesR.value.fetchedAt : null;
  const earlyFeatures =
    earlyR !== null && earlyR.status === 'fulfilled' && earlyR.value !== null
      ? computeTradeFeatures(earlyR.value.data)
      : null;
  const promotionAttempted = args.client !== undefined;
  const promotionOk =
    promotionAttempted &&
    holders !== null &&
    chart !== null &&
    tradeFeatures !== null &&
    (earlyWindow === null || earlyFeatures !== null);
  const promotionFailures: string[] = [];
  if (promotionAttempted) {
    if (holders === null) promotionFailures.push('top_holders fetch failed');
    if (chart === null) promotionFailures.push('holders_chart fetch failed');
    if (tradeFeatures === null) promotionFailures.push('pool trades fetch failed');
    if (earlyWindow !== null && earlyFeatures === null) promotionFailures.push('early trades (first 5 min) fetch failed');
  }
  // Holder facts from the promoted fetches (same derivation as the
  // full path's scoreOneToken: top10Sum sums the returned holders,
  // top1 is the max, holder count is the last chart point).
  const holdersList = holders?.holders ?? [];
  const top10Sum =
    holdersList.length > 0
      ? Math.round(holdersList.reduce((s, h) => s + h.percentage, 0) * 10000) / 10000
      : null;
  const top1Pct = holdersList.length > 0 ? Math.max(...holdersList.map((h) => h.percentage)) : null;
  const chartPoints = chart?.points ?? [];
  const holderCount = chartPoints.length > 0 ? chartPoints[chartPoints.length - 1].count : null;
  const holderTrend7dPct =
    chartPoints.length >= 2
      ? holderTrendPct(chartPoints[0].count, chartPoints[chartPoints.length - 1].count)
      : null;
  const earlyTradesSummary: EarlyTradeSummary | null =
    earlyFeatures !== null
      ? {
          uniqueBuyers: earlyFeatures.uniqueBuyers,
          buySellRatio: earlyFeatures.buySellRatio,
          top3BuyerConcentrationPct: earlyFeatures.top3BuyerConcentrationPct,
        }
      : null;

  const source = '/onchain/networks/solana/trending_pools';
  const ts = candidate.discoveryFetchedAt ?? nowIso;
  const h1 = pool.priceChangeH1 ?? null;
  const h24 = pool.priceChangeH24 ?? null;
  // H: with the promotion the holder data is real (same scoreHolder
  // as the full path); without it the component stays NOT_COMPUTABLE.
  const holderComponent =
    holders !== null
      ? scoreHolder({
          top10Sum,
          top1Pct,
          holderTrend7dPct,
          source: `/onchain/networks/solana/tokens/${candidate.mint}/top_holders`,
          timestamp: holdersFetchedAt ?? ts,
        })
      : notComputable('H', 'top-10 holder share + holder trend unavailable (trending light: no holder fetch)');
  if (holders !== null && holderTrend7dPct !== null && chartFetchedAt !== null) {
    // F-11 (same as the full path): the trend value comes from the
    // holders_chart, so its evidence row cites the chart source.
    holderComponent.evidence.push(
      ev(
        'holder_trend_7d',
        `${holderTrend7dPct}%`,
        `/onchain/networks/solana/tokens/${candidate.mint}/holders_chart`,
        chartFetchedAt,
      ),
    );
  }
  const components = [
    scoreMomentum({ h1, h24, candleUp: null, source, timestamp: ts }),
    scoreLiquidity({
      totalReserve: totalReserveUsd,
      poolCount: 1,
      marketCap: marketCapUsd,
      source,
      timestamp: ts,
    }),
    notComputable('O', V0_NOT_COMPUTABLE.O),
    holderComponent,
    notComputable('D', V0_NOT_COMPUTABLE.D),
    notComputable('A', V0_NOT_COMPUTABLE.A),
  ];
  const { composite } = computeComposite(components);
  const { coveragePct, scoreStatus } = computeCoverage(components);

  const requiredPresent = [
    priceUsd !== null,
    marketCapUsd !== null,
    totalReserveUsd !== null,
    top10Sum !== null,
    volumeH24 !== null,
    poolCreatedAt !== null,
    uniqueTradersH24 !== null,
  ];
  // One source only (the discovery pool) — agreement is 'single'.
  const confidencePct = computeConfidence(requiredPresent, 'single');
  const confidenceBand = confidencePct < 50 ? 'INSUFFICIENT_DATA' : confidencePct < 70 ? 'LOW_CONFIDENCE' : 'FULL';
  const lifecycle = lifecycleStage(poolCreatedAt, nowMs);

  const missing: string[] = [
    ...components.flatMap((c) => c.missing),
    promotionAttempted
      ? promotionOk
        ? 'promoted to full: top_holders + holders_chart + pool trades fetched (3 CoinGecko calls; early range included when young)'
        : `promotion failed (${promotionFailures.join('; ')}) — staying light; holder / early-buyer signals unavailable`
      : 'light scoring: top_holders, holders_chart, pool trades and OHLCV not fetched (0 extra CoinGecko calls)',
  ];
  // The v0 screen is recorded, not applied: a trending token enters
  // even when the screen would reject it (Pois: pool age 436d).
  const screen = screenToken({
    reserve: totalReserveUsd,
    volumeH24,
    marketCap: marketCapUsd,
    uniqueTraders: uniqueTradersH24,
    poolAgeDays,
  });
  if (!screen.pass) {
    missing.push(
      `v0 screen would fail (${screen.reasons.join('; ')}) — scored anyway: trending rank ${candidate.trendingRank} (trending-coverage rule)`,
    );
  }

  const flags: string[] = ['TRENDING_LIGHT', 'SINGLE_POOL'];
  const computableScores = components
    .filter((c) => c.status === 'COMPUTABLE' && c.score !== null)
    .map((c) => c.score as number);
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
    primaryPool: pool.address,
    oldestPool: pool.address,
    components,
    composite,
    coveragePct,
    scoreStatus,
    confidencePct,
    confidenceBand,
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
      firstSeenAt: candidate.firstSeenAt,
      poolCount: 1,
      mcLiqRatio,
    },
    fetchedAt: nowIso,
    trendingRank: candidate.trendingRank ?? null,
    // Promotion (owner 2026-12-05): 'full' only when every
    // promotion fetch landed (same signal set as the full path);
    // otherwise 'light' — the token's flags stay out of the main
    // metrics until it is fully scored.
    scoring: promotionOk ? 'full' : 'light',
    ...(candidate.imageUrl ? { imageUrl: candidate.imageUrl } : {}),
    ...(marketPulse(pool) ? { market: marketPulse(pool) } : {}),
  };

  // Safety (P2-3): RPC + the promoted holder data. The early-buyer
  // signal comes from the promoted first-5-minutes capture when the
  // token is young; for an older token it does not apply (same as
  // the full path — not counted in the confidence denominator).
  if (args.rpc) {
    const gathered = await gatherSafety({
      mint: candidate.mint,
      primaryPoolAddress: pool.address,
      primaryPoolDexId: pool.dexId ?? null,
      holders,
      totalReserveUsd,
      rpc: args.rpc,
      config: cfg,
      earlyTrades: earlyFeatures !== null ? { top3BuyerConcentrationPct: earlyFeatures.top3BuyerConcentrationPct } : null,
      isYoung,
    });
    scored.safety = scoreSafety(gathered.input, cfg);
  }

  // Opportunity (P2-4): from the trending response + history, plus
  // the promoted trades/chart data when it landed (same assembly as
  // the full path's scoreOneToken). The h24 buy/sell ratio is a
  // fallback only when the trades page failed — the page ratio is
  // the calibrated input; the h24 buyer count never feeds
  // uniqueBuyers (scale trap: h24 counts saturate the 10–150 scale).
  {
    const last = history.length > 0 ? history[history.length - 1] : null;
    const pctChange = (cur: number | null, prev: number | null): number | null =>
      cur !== null && prev !== null && prev !== 0 ? ((cur - prev) / prev) * 100 : null;
    const buys = pool.buysH24 ?? null;
    const sells = pool.sellsH24 ?? null;
    const buySellRatioH24 =
      buys !== null && sells !== null && buys + sells > 0 ? buys / (buys + sells) : null;
    const peakPrice = history.reduce((m, r) => (r.priceUsd !== null ? Math.max(m, r.priceUsd) : m), 0);
    const peakLiquidity = history.reduce(
      (m, r) => (r.liquidityUsd !== null ? Math.max(m, r.liquidityUsd) : m),
      0,
    );
    // Holder growth: the chart window when available; for <1h tokens
    // the chart is empty, so the Guardian's own snapshots fill in
    // (same fallback as the full path).
    let holderGrowth = holderTrend7dPct;
    if (holderGrowth === null && history.length > 0 && holderCount !== null) {
      const firstHolders = history[0].holders;
      if (firstHolders !== null && firstHolders > 0) {
        holderGrowth = ((holderCount - firstHolders) / firstHolders) * 100;
      }
    }
    const tradeVolume = tradeFeatures?.totalVolumeUsd ?? null;
    const tradeCount = tradeFeatures !== null ? tradeFeatures.tradeCount : null;
    let volumeDownPolls = 0;
    if (tradeVolume !== null && last !== null && last.tradeVolumeUsd !== null) {
      if (tradeVolume < last.tradeVolumeUsd) {
        volumeDownPolls = 1;
        for (let i = history.length - 1; i > 0; i--) {
          const cur = history[i].tradeVolumeUsd;
          const prev = history[i - 1].tradeVolumeUsd;
          if (cur !== null && prev !== null && cur < prev) volumeDownPolls += 1;
          else break;
        }
      }
    }
    const oppInput: OpportunityInput = {
      ageHours: poolAgeSeconds !== null ? poolAgeSeconds / 3600 : null,
      holderGrowthPct: holderGrowth,
      uniqueBuyers: tradeFeatures?.uniqueBuyers ?? null,
      volumeTrendPct: pctChange(tradeVolume, last?.tradeVolumeUsd ?? null),
      txTrendPct: pctChange(tradeCount, last?.tradeCount ?? null),
      buySellRatio: tradeFeatures?.buySellRatio ?? buySellRatioH24,
      liquidityTrendPct: pctChange(totalReserveUsd, last?.liquidityUsd ?? null),
      trending: true,
      volumeDownPolls,
      priceVsPeakPct:
        priceUsd !== null && peakPrice > 0 ? ((priceUsd - peakPrice) / peakPrice) * 100 : null,
      liquidityVsPeakPct:
        totalReserveUsd !== null && peakLiquidity > 0
          ? ((totalReserveUsd - peakLiquidity) / peakLiquidity) * 100
          : null,
      holderDeclining:
        holderCount !== null && last !== null && last.holders !== null ? holderCount < last.holders : false,
    };
    scored.opportunity = scoreOpportunity(oppInput, cfg);
    scored.tradeVolumeUsd = tradeVolume;
    scored.tradeCount = tradeCount;
    if (scored.opportunity.fading && !flags.includes('FADING')) flags.push('FADING');
  }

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
    hasDivergence: false,
    symbolDuplicate: false,
    lifecycle,
    dNotComputable: true,
    anyComponentWeak,
    mixedSignals,
    singlePool: true,
    keyFieldNull,
    allComputableAtLeast60: false,
    poolAgeSeconds,
  };
  scored.advice = classifyAdvice(adviceInput);

  // Assembly time (after the last input arrived — the RPC gather) —
  // never the cycle start. The history reader sorts observations by
  // observedAt, so a light token assembled after the full tokens must
  // carry a later observedAt than theirs.
  const assembledAt = new Date().toISOString();
  scored.fetchedAt = assembledAt;

  // History observation: the trending_pools receipt is the only
  // CoinGecko source when unpromoted; the promoted endpoints join
  // the provenance when their fetch succeeded (same rule as the
  // full path — only sources whose data was actually used).
  // The RPC safety gather is documented by the SafetyResult
  // reasons, as in the full path.
  const provenance: RadarObservation['provenance'] =
    candidate.discoveryFetchedAt !== null
      ? [{ endpoint: source, fetchedAt: candidate.discoveryFetchedAt, timeSource: 'receipt' }]
      : [];
  if (holdersFetchedAt !== null) {
    provenance.push({
      endpoint: `/onchain/networks/solana/tokens/${candidate.mint}/top_holders`,
      fetchedAt: holdersFetchedAt,
      timeSource: 'receipt',
    });
  }
  if (chartFetchedAt !== null) {
    provenance.push({
      endpoint: `/onchain/networks/solana/tokens/${candidate.mint}/holders_chart`,
      fetchedAt: chartFetchedAt,
      timeSource: 'receipt',
    });
  }
  if (tradesFetchedAt !== null) {
    provenance.push({
      endpoint: `/onchain/networks/solana/pools/${pool.address}/trades`,
      fetchedAt: tradesFetchedAt,
      timeSource: 'receipt',
    });
  }
  if (earlyR !== null && earlyR.status === 'fulfilled' && earlyR.value !== null) {
    provenance.push({
      endpoint: `/onchain/networks/solana/pools/${pool.address}/trades/range`,
      fetchedAt: earlyR.value.fetchedAt,
      timeSource: 'receipt',
    });
  }
  const observation: RadarObservation = {
    mint: candidate.mint,
    facts: scored.facts,
    provenance,
    observedAt: assembledAt,
  };
  // Real Volume (rv1): hand the trades page already fetched back to
  // runRadar — display/research only, 0 extra calls.
  const tradesPage: TradesPage | null =
    tradesR !== null && tradesR.status === 'fulfilled' && pool.address !== null
      ? { pool: pool.address, fetchedAt: tradesR.value.fetchedAt, source: tradesR.value.source, trades: tradesR.value.data }
      : null;
  return { scored, observation, screened: null, earlyTrades: earlyTradesSummary, tradesPage };
}
