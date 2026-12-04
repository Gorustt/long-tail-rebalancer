/**
 * Trending-light scoring (owner 2026-12-05 — trending coverage, not a
 * new feature): every top-10 trending Solana token gets Safety +
 * safetyConfidence + Opportunity and enters the snapshot, even when it
 * never got one of the 8 full per-token fetch slots (dropped) or was
 * screened out by the v0 screens (Pois: pool age 436d; Jesus: mcap
 * unknown — both were top-10 trending with no scores on 2026-12-05).
 *
 * Cost: ZERO additional CoinGecko calls. Every input comes from the
 * trending_pools response already fetched for discovery (price, market
 * cap, reserve `reserve_in_usd`, volume h24, transactions h24, pool
 * age) plus the Solana RPC safety gather (mint/freeze authority, LP
 * state — free). The v0 screens are NOT applied to a trending token
 * (trending = proof of real activity); the screen result is recorded
 * in `missing` so the reason the full path rejected it is never lost.
 *
 * What the trending response CANNOT provide (honest gaps — confidence
 * down, never the score):
 * - top-10 holder share (needs top_holders) → Safety signal missing.
 * - first-5-minutes buyer concentration (needs trades/range) → the
 *   early-buyer signal is null for young tokens.
 * - holder count / holder growth (no holder data in the response).
 * - unique buyers: the response carries h24 `buyers`, but the
 *   Opportunity scale (10–150) is calibrated to the latest-trades
 *   page — feeding the 24h count would saturate the component at 100
 *   for every trending token and inflate light scores above the same
 *   token scored full. So uniqueBuyers stays null.
 * - volume / tx trends: the h24 volume/count is not comparable to the
 *   latest-trades page volume the full path stores, so the trends
 *   stay null (no cross-window comparison). The liquidity trend and
 *   the price/liquidity peaks DO use history (reserve and price are
 *   the same quantity in every snapshot row).
 * - phase / graduation (no launchpad_details): phase stays 'other',
 *   and "young" is pool age < 1h only (a bonding-curve token older
 *   than 1h is treated as not-young for the early-buyer signal).
 *
 * Config p2-v2 and its thresholds are untouched: the same
 * scoreSafety / scoreOpportunity / classifyAdvice run here as in the
 * full path, with the same locked config.
 */
import type { RadarObservation } from './radar';
import { TrendingCandidate } from './fetch';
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
  lifecycleStage,
  notComputable,
  scoreLiquidity,
  scoreMomentum,
  screenToken,
  V0_NOT_COMPUTABLE,
} from './score';
import { ScoredToken, ScreenedOut } from './types';

export const TRENDING_LIGHT_MAX_RANK = 10;

export async function scoreTrendingLight(args: {
  candidate: TrendingCandidate;
  /** Past snapshot rows for this mint (past cycles only — no lookahead). */
  history: SnapshotRow[];
  rpc?: SafetyRpc;
  nowMs: number;
  radarConfig?: RadarConfig;
}): Promise<
  | { scored: ScoredToken; observation: RadarObservation; screened: null }
  | { scored: null; observation: null; screened: ScreenedOut }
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
    };
  }
  const poolAgeDays = poolCreatedAt ? (nowMs - Date.parse(poolCreatedAt)) / 86_400_000 : null;
  const poolAgeSeconds = poolCreatedAt ? (nowMs - Date.parse(poolCreatedAt)) / 1000 : null;
  const mcLiqRatio =
    marketCapUsd !== null && totalReserveUsd !== null && totalReserveUsd > 0
      ? marketCapUsd / totalReserveUsd
      : null;

  const source = '/onchain/networks/solana/trending_pools';
  const ts = candidate.discoveryFetchedAt ?? nowIso;
  const h1 = pool.priceChangeH1 ?? null;
  const h24 = pool.priceChangeH24 ?? null;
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
    // No holder data in the trending response (no top_holders, no
    // holders_chart) — the H component is NOT_COMPUTABLE, not zero.
    notComputable('H', 'top-10 holder share + holder trend unavailable (trending light: no holder fetch)'),
    notComputable('D', V0_NOT_COMPUTABLE.D),
    notComputable('A', V0_NOT_COMPUTABLE.A),
  ];
  const { composite } = computeComposite(components);
  const { coveragePct, scoreStatus } = computeCoverage(components);

  const requiredPresent = [
    priceUsd !== null,
    marketCapUsd !== null,
    totalReserveUsd !== null,
    false, // top10Sum — no holder data in the trending response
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
    'light scoring: top_holders, holders_chart, pool trades and OHLCV not fetched (0 extra CoinGecko calls)',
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
      top10SumPct: null,
      top1Pct: null,
      holderCount: null,
      holderTrend7dPct: null,
      uniqueTradersH24,
      poolCreatedAt,
      firstSeenAt: candidate.firstSeenAt,
      poolCount: 1,
      mcLiqRatio,
    },
    fetchedAt: nowIso,
    trendingRank: candidate.trendingRank ?? null,
    scoring: 'light',
  };

  // Safety (P2-3): RPC only — holders null (top-10 unavailable),
  // earlyTrades null (no first-5-minutes capture). Young = pool age
  // < 1h (phase is unknown without launchpad_details).
  if (args.rpc) {
    const ageHours = poolAgeSeconds !== null ? poolAgeSeconds / 3600 : null;
    const isYoung = ageHours !== null && ageHours < 1;
    const gathered = await gatherSafety({
      mint: candidate.mint,
      primaryPoolAddress: pool.address,
      primaryPoolDexId: pool.dexId ?? null,
      holders: null,
      totalReserveUsd,
      rpc: args.rpc,
      config: cfg,
      earlyTrades: null,
      isYoung,
    });
    scored.safety = scoreSafety(gathered.input, cfg);
  }

  // Opportunity (P2-4): from the trending response + history only.
  // buySellRatio is a ratio (window-independent); the volume/tx
  // trends stay null (h24 volume is not comparable to the
  // latest-trades page volume the full path stores).
  {
    const last = history.length > 0 ? history[history.length - 1] : null;
    const pctChange = (cur: number | null, prev: number | null): number | null =>
      cur !== null && prev !== null && prev !== 0 ? ((cur - prev) / prev) * 100 : null;
    const buys = pool.buysH24 ?? null;
    const sells = pool.sellsH24 ?? null;
    const buySellRatio =
      buys !== null && sells !== null && buys + sells > 0 ? buys / (buys + sells) : null;
    const peakPrice = history.reduce((m, r) => (r.priceUsd !== null ? Math.max(m, r.priceUsd) : m), 0);
    const peakLiquidity = history.reduce(
      (m, r) => (r.liquidityUsd !== null ? Math.max(m, r.liquidityUsd) : m),
      0,
    );
    const oppInput: OpportunityInput = {
      ageHours: poolAgeSeconds !== null ? poolAgeSeconds / 3600 : null,
      holderGrowthPct: null,
      uniqueBuyers: null,
      volumeTrendPct: null,
      txTrendPct: null,
      buySellRatio,
      liquidityTrendPct: pctChange(totalReserveUsd, last?.liquidityUsd ?? null),
      trending: true,
      volumeDownPolls: 0,
      priceVsPeakPct:
        priceUsd !== null && peakPrice > 0 ? ((priceUsd - peakPrice) / peakPrice) * 100 : null,
      liquidityVsPeakPct:
        totalReserveUsd !== null && peakLiquidity > 0
          ? ((totalReserveUsd - peakLiquidity) / peakLiquidity) * 100
          : null,
      holderDeclining: false,
    };
    scored.opportunity = scoreOpportunity(oppInput, cfg);
    scored.tradeVolumeUsd = null;
    scored.tradeCount = null;
    if (scored.opportunity.fading && !flags.includes('FADING')) flags.push('FADING');
  }

  const adviceInput: AdviceInput = {
    confidencePct,
    composite,
    priceUsd,
    marketCapUsd,
    totalReserveUsd,
    top10Sum: null,
    top1Pct: null,
    totalLiquidity: totalReserveUsd,
    mcLiqRatio,
    componentHScore: null,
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
  // CoinGecko source (the RPC safety gather is documented by the
  // SafetyResult reasons, as in the full path).
  const observation: RadarObservation = {
    mint: candidate.mint,
    facts: scored.facts,
    provenance:
      candidate.discoveryFetchedAt !== null
        ? [{ endpoint: source, fetchedAt: candidate.discoveryFetchedAt, timeSource: 'receipt' }]
        : [],
    observedAt: assembledAt,
  };
  return { scored, observation, screened: null };
}
