/**
 * Guardian AI v2 — Radar scoring adapter (P0 Stage B4).
 *
 * Baseline: Technical Specification v1.4 §3.3, §5 (AD-03) and P0
 * Implementation Plan v1.1 (Stage B4).
 *
 * The adapter calls the Radar scoring functions (score.ts) as a
 * READ-ONLY evidence input and maps the result (components,
 * composite, coverage, confidence, advice) onto the analysis.
 * It does NOT modify score.ts, radar.ts, or any Radar behavior:
 * it imports only the pure scoring functions and the shared types.
 *
 * The scoring inputs are derived EXACTLY as radar.ts's
 * scoreOneToken derives them (largest pool by reserve, oldest pool
 * by createdAt, h1/h24 from the largest pool, candle direction from
 * its OHLCV, top-10/top-1 from top_holders, 7d trend from the
 * holders chart, confidence from the 7 required fields + the
 * market-cap agreement factor). Differences from the Radar
 * pipeline, by design:
 *  - No screening (the Engine analyzes the mint and decides via
 *    Strategies; Radar screen thresholds are a ranking concern).
 *  - No discovery fallback (analyze_token has no discovery pool;
 *    a missing value is null, never a fallback).
 *  - No ranking and no symbol-duplicate second pass (single mint).
 *  - Advice is evidence, never a decision (§6.1, RO-10).
 *
 * Identity check: given the Gate 3 fixture's inputs, this adapter
 * must reproduce the fixture's recorded scores exactly (see
 * tests/radar-evidence.test.ts).
 */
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
  lifecycleStage,
  holderTrendPct,
  type AdviceInput,
  type Agreement,
} from '../intelligence/score';
import {
  ev,
  type Advice,
  type ComponentResult,
  type ConfidenceBand,
  type LifecycleStage,
  type ScoreStatus,
} from '../intelligence/types';
import type { AnalysisDatasets } from './fetch';
import { largestPool, oldestPool } from './pools';

/** Radar scoring evidence for one analyzed mint. */
export interface RadarEvidence {
  components: ComponentResult[];
  composite: number | null;
  coveragePct: number;
  scoreStatus: ScoreStatus;
  confidencePct: number;
  confidenceBand: ConfidenceBand;
  /** Radar advice — evidence only, never a decision. */
  advice: Advice;
  flags: string[];
  missing: string[];
  facts: {
    priceUsd: number | null;
    marketCapUsd: number | null;
    totalReserveUsd: number | null;
    volumeH24Usd: number | null;
    top10SumPct: number | null;
    top1Pct: number | null;
    holderCount: number | null;
    holderTrend7dPct: number | null;
    uniqueTradersH24: number | null;
    poolCreatedAt: string | null;
    poolCount: number;
    mcLiqRatio: number | null;
  };
  primaryPool: string | null;
  oldestPool: string | null;
  lifecycle: LifecycleStage;
}

/**
 * Score one mint's datasets with the Radar scoring functions.
 * Pure: no I/O, no fetch, no mutation of the input.
 */
export function buildRadarEvidence(
  datasets: AnalysisDatasets,
  nowMs: number = Date.now(),
): RadarEvidence {
  const nowIso = new Date(nowMs).toISOString();
  const pools = datasets.pools?.data ?? [];
  const primary = largestPool(pools);
  const oldest = oldestPool(pools);
  const token = datasets.token?.data ?? null;
  const ts = (t: string | null | undefined): string => t ?? nowIso;

  // Facts (all from CoinGecko responses; null = missing, never guessed).
  const priceUsd = token?.priceUsd ?? null;
  const marketCapUsd = token?.marketCapUsd ?? null;
  const totalReserveUsd = token?.totalReserveUsd ?? null;
  const volumeH24 = token?.volumeH24 ?? null;
  const holdersList = datasets.holders?.data.holders ?? [];
  const top10Sum =
    holdersList.length > 0
      ? Math.round(holdersList.reduce((s, h) => s + h.percentage, 0) * 10000) / 10000
      : null;
  const top1Pct = holdersList.length > 0 ? Math.max(...holdersList.map((h) => h.percentage)) : null;
  const points = datasets.chart?.data.points ?? [];
  const holderCount = points.length > 0 ? points[points.length - 1].count : null;
  const holderTrend7dPct =
    points.length >= 2 ? holderTrendPct(points[0].count, points[points.length - 1].count) : null;
  const uniqueTradersH24 = primary?.uniqueTradersH24 ?? null;
  const poolCreatedAt = oldest?.createdAt ?? null;
  const poolCount = pools.length;
  const mcLiqRatio =
    marketCapUsd !== null && totalReserveUsd !== null && totalReserveUsd > 0
      ? marketCapUsd / totalReserveUsd
      : null;
  const poolAgeSeconds = poolCreatedAt ? (nowMs - Date.parse(poolCreatedAt)) / 1000 : null;

  const tokenSrc = `/onchain/networks/solana/tokens/${datasets.mint}`;
  const poolsSrc = `/onchain/networks/solana/tokens/${datasets.mint}/pools`;
  const holdersSrc = `/onchain/networks/solana/tokens/${datasets.mint}/top_holders`;
  const chartSrc = `/onchain/networks/solana/tokens/${datasets.mint}/holders_chart`;
  const ohlcvSrc = datasets.ohlcvPoolAddress
    ? `/onchain/networks/solana/pools/${datasets.ohlcvPoolAddress}/ohlcv/day`
    : 'ohlcv (unavailable)';

  const h1 = primary?.priceChangeH1 ?? null;
  const h24 = primary?.priceChangeH24 ?? null;
  const candles = datasets.ohlcv?.data.candles ?? [];
  const candleUp = candles.length > 0 ? candles[0].close > candles[0].open : null;

  const components: ComponentResult[] = [
    scoreMomentum({
      h1,
      h24,
      candleUp,
      source: poolsSrc,
      candleSource: ohlcvSrc,
      timestamp: ts(datasets.pools?.fetchedAt),
    }),
    scoreLiquidity({
      totalReserve: totalReserveUsd,
      poolCount: pools.length > 0 ? pools.length : null,
      marketCap: marketCapUsd,
      source: tokenSrc,
      timestamp: ts(datasets.token?.fetchedAt),
    }),
    notComputable('O', V0_NOT_COMPUTABLE.O),
    scoreHolder({
      top10Sum,
      top1Pct,
      holderTrend7dPct,
      source: holdersSrc,
      timestamp: ts(datasets.holders?.fetchedAt),
    }),
    notComputable('D', V0_NOT_COMPUTABLE.D),
    notComputable('A', V0_NOT_COMPUTABLE.A),
  ];
  // The holder-trend evidence row is emitted here with the chart
  // source (the trend is derived from the holders chart, not from
  // top_holders) — the same fix radar.ts carries (F-11).
  if (holderTrend7dPct !== null) {
    const h = components.find((c) => c.key === 'H');
    h?.evidence.push(ev('holder_trend_7d', `${holderTrend7dPct}%`, chartSrc, ts(datasets.chart?.fetchedAt)));
  }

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
  let agreement: Agreement = 'single';
  let hasDivergence = false;
  if (marketCapUsd !== null && primary !== null && primary.marketCapUsd !== null) {
    const diff = Math.abs(marketCapUsd - primary.marketCapUsd) / marketCapUsd;
    if (diff <= 0.2) {
      agreement = 'agree';
    } else {
      agreement = 'divergent';
      hasDivergence = true;
    }
  }
  const confidencePct = computeConfidence(requiredPresent, agreement);
  const confidenceBand: ConfidenceBand =
    confidencePct < 50 ? 'INSUFFICIENT_DATA' : confidencePct < 70 ? 'LOW_CONFIDENCE' : 'FULL';

  const lifecycle = lifecycleStage(poolCreatedAt, nowMs);
  const flags: string[] = [];
  if (hasDivergence) flags.push('DATA_DIVERGENCE');
  if (poolCount === 1) flags.push('SINGLE_POOL');
  if (datasets.errors.length > 0) flags.push('PARTIAL_FETCH');

  const missing: string[] = [
    ...components.flatMap((c) => c.missing),
    ...datasets.errors,
  ];

  const computableScores = components
    .filter((c) => c.status === 'COMPUTABLE' && c.score !== null)
    .map((c) => c.score as number);
  const anyComponentWeak = computableScores.some((s) => s < 40);
  const mixedSignals =
    computableScores.length >= 2 &&
    Math.max(...computableScores) - Math.min(...computableScores) >= 40;
  const keyFieldNull = requiredPresent.some((p) => !p);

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
  const advice = classifyAdvice(adviceInput);

  return {
    components,
    composite,
    coveragePct,
    scoreStatus,
    confidencePct,
    confidenceBand,
    advice,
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
      poolCount,
      mcLiqRatio,
    },
    primaryPool: primary?.address ?? null,
    oldestPool: oldest?.address ?? null,
    lifecycle,
  };
}
