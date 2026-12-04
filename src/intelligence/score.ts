/**
 * Meme Radar v0 — deterministic scoring (pure functions, no I/O).
 *
 * Design basis: Tahap 2 CoinGecko-first revision §8.
 *  - 7 scored components exist in the design (M 15, L 20, O 15, H 20,
 *    D 10, A 10; total scored weight 90). Component C (Pool-Age
 *    Lifecycle) is a gate/flag, not a score.
 *  - v0 computes ONLY M, L, H. O, D, A are NOT_COMPUTABLE by design
 *    (see v0NotComputable). Their weights are redistributed
 *    proportionally over the computable set and recorded.
 *  - Within-band values use linear interpolation between the design's
 *    band endpoints (documented per component). Thresholds are the
 *    design's "threshold awal — perlu tuning".
 *  - Confidence (Tahap 2 §8.2) is separate from the score.
 *  - Advice (Tahap 2 §8.3) is evaluated in the fixed order
 *    INSUFFICIENT DATA → AVOID → HIGH RISK → INVESTIGATE → WATCHLIST.
 *    Reconciliation note: §8.2 says 50–70% confidence caps advice at
 *    INVESTIGATE, while §8.3 lists "confidence 50–70%" as a HIGH RISK
 *    trigger. The consistent reading (implemented here): LOW_CONFIDENCE
 *    caps the BEST advice at INVESTIGATE (no WATCHLIST); risk-driven
 *    AVOID/HIGH RISK still apply.
 *  - Consequence of the v0 scope: WATCHLIST is unreachable in v0
 *    (it requires ALL components COMPUTABLE ≥ 60). The v0 advice
 *    ceiling is INVESTIGATE. That is honest, not a bug.
 */
import {
  ComponentKey,
  ComponentResult,
  ComponentStatus,
  COMPONENT_NAMES,
  COMPONENT_WEIGHTS,
  LifecycleStage,
  Advice,
  ScoreStatus,
  ev,
  round1,
} from './types';

export function interp(x: number, x0: number, x1: number, y0: number, y1: number): number {
  if (x <= x0) return y0;
  if (x >= x1) return y1;
  return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
}

export function notComputable(key: ComponentKey, reason: string): ComponentResult {
  return {
    key,
    name: COMPONENT_NAMES[key],
    weight: COMPONENT_WEIGHTS[key],
    status: 'NOT_COMPUTABLE',
    score: null,
    band: null,
    evidence: [],
    missing: [reason],
  };
}

/** v0 NOT_COMPUTABLE reasons (owner-approved scope, 2026-12-02). */
export const V0_NOT_COMPUTABLE: Record<'O' | 'D' | 'A', string> = {
  O: 'Organic Activity: buy/sell balance rule needs a defined aggregation across the token\'s pools — not defined in v0 (S4).',
  D: 'Developer Risk: developer address unknown — no dev identification in v0 (needs RPC mint-creation tx).',
  A: 'Trading Anomalies: wash-pattern battery requires a trades/range sample + cross-cycle history — not fetched in v0 (S4).',
};

export interface MomentumInput {
  h1: number | null;
  h24: number | null;
  /** Latest daily candle close > open; null when OHLCV unavailable. */
  candleUp: boolean | null;
  source: string;
  /** Source for the candle-direction line only; defaults to `source`.
   * Price-change lines always cite `source` (the pools endpoint);
   * the candle value comes from OHLCV, so its line cites `candleSource`
   * (F-11: never cite the pools endpoint for the candle). */
  candleSource?: string;
  timestamp: string;
}

export function scoreMomentum(input: MomentumInput): ComponentResult {
  const base: Omit<ComponentResult, 'status' | 'score' | 'band' | 'missing'> = {
    key: 'M',
    name: COMPONENT_NAMES.M,
    weight: COMPONENT_WEIGHTS.M,
    evidence: [],
  };
  const missing: string[] = [];
  if (input.h1 !== null) base.evidence.push(ev('price_change h1', `${input.h1}%`, input.source, input.timestamp));
  if (input.h24 !== null) base.evidence.push(ev('price_change h24', `${input.h24}%`, input.source, input.timestamp));
  base.evidence.push(
    ev('candle close>open', input.candleUp === null ? 'unknown' : String(input.candleUp), input.candleSource ?? input.source, input.timestamp),
  );
  if (input.h24 === null) {
    return { ...base, status: 'NOT_COMPUTABLE', score: null, band: null, missing: ['price_change h24 missing (pool) — Momentum needs h24.'] };
  }
  const pos = (x: number | null): boolean => x !== null && x > 0;
  let score: number;
  let band: string;
  if (input.h1 !== null) {
    if (pos(input.h1) && pos(input.h24)) {
      if (input.candleUp === true) {
        score = 85;
        band = 'M:both-positive+candle-up';
      } else {
        score = 70;
        band = 'M:both-positive-candle-capped';
        missing.push(
          input.candleUp === false
            ? 'Latest candle close<=open — top band capped at 70.'
            : 'Candle direction unavailable — top band capped at 70.',
        );
      }
    } else if (pos(input.h1) || pos(input.h24)) {
      score = 55;
      band = 'M:one-positive';
    } else {
      score = 10;
      band = 'M:negative-or-flat';
    }
  } else {
    missing.push('price_change h1 unavailable — band from h24 only.');
    if (pos(input.h24)) {
      score = 55;
      band = 'M:h24-only-positive';
    } else {
      score = 10;
      band = 'M:h24-only-non-positive';
    }
  }
  return { ...base, status: 'COMPUTABLE', score: round1(score), band, missing };
}

export interface LiquidityInput {
  totalReserve: number | null;
  poolCount: number | null;
  marketCap: number | null;
  source: string;
  timestamp: string;
}

export function scoreLiquidity(input: LiquidityInput): ComponentResult {
  const base: Omit<ComponentResult, 'status' | 'score' | 'band' | 'missing'> = {
    key: 'L',
    name: COMPONENT_NAMES.L,
    weight: COMPONENT_WEIGHTS.L,
    evidence: [],
  };
  const missing: string[] = [];
  if (input.totalReserve !== null) {
    base.evidence.push(ev('total_reserve', `$${input.totalReserve.toLocaleString('en-US')}`, input.source, input.timestamp));
  }
  if (input.poolCount !== null) base.evidence.push(ev('pool_count', String(input.poolCount), input.source, input.timestamp));
  if (input.marketCap !== null) base.evidence.push(ev('market_cap', `$${input.marketCap.toLocaleString('en-US')}`, input.source, input.timestamp));
  if (input.totalReserve === null) {
    return { ...base, status: 'NOT_COMPUTABLE', score: null, band: null, missing: ['total_reserve_in_usd missing — Liquidity Quality needs total reserve.'] };
  }
  const r = input.totalReserve;
  let score: number;
  let band: string;
  if (r < 10_000) {
    score = 0;
    band = 'L:reserve<10k';
  } else if (r < 50_000) {
    score = interp(r, 10_000, 50_000, 20, 40);
    band = 'L:reserve 10k-50k';
  } else if (r < 200_000) {
    score = interp(r, 50_000, 200_000, 40, 70);
    band = 'L:reserve 50k-200k';
  } else {
    // Top band extends the 50–200k slope to 100 at $350k (design gives
    // no upper anchor; this is the design's own slope, documented).
    score = Math.min(100, 70 + ((r - 200_000) * 30) / 150_000);
    band = 'L:reserve>200k';
  }
  if (input.poolCount === 1) {
    score -= 10;
    base.evidence.push('single-pool penalty −10');
  } else if (input.poolCount === null) {
    missing.push('pool count unknown — single-pool penalty not applied.');
  }
  if (input.marketCap !== null && r > 0) {
    const ratio = input.marketCap / r;
    base.evidence.push(ev('mc/liq ratio', ratio.toFixed(1), input.source, input.timestamp));
    if (ratio > 100) {
      score -= 20;
      base.evidence.push('mc/liq ratio > 100 → penalty −20');
    }
  } else {
    missing.push('market_cap_usd missing — mc/liq penalty not applied.');
  }
  return { ...base, status: 'COMPUTABLE', score: round1(Math.max(0, Math.min(100, score))), band, missing };
}

export interface HolderInput {
  top10Sum: number | null;
  top1Pct: number | null;
  holderTrend7dPct: number | null;
  source: string;
  timestamp: string;
}

export function scoreHolder(input: HolderInput): ComponentResult {
  const base: Omit<ComponentResult, 'status' | 'score' | 'band' | 'missing'> = {
    key: 'H',
    name: COMPONENT_NAMES.H,
    weight: COMPONENT_WEIGHTS.H,
    evidence: [],
  };
  const missing: string[] = [];
  if (input.top10Sum !== null) base.evidence.push(ev('top10_sum', `${input.top10Sum}%`, input.source, input.timestamp));
  if (input.top1Pct !== null) base.evidence.push(ev('top1_pct', `${input.top1Pct}%`, input.source, input.timestamp));
  // No holder_trend_7d row here: the trend value is derived from the
  // holders_chart, so its one evidence row is emitted by the caller
  // (radar.ts) with the chart source — emitting it here too (citing
  // top_holders) duplicated the row with the wrong provenance (F-11).
  if (input.top10Sum === null) {
    return { ...base, status: 'NOT_COMPUTABLE', score: null, band: null, missing: ['top10_sum missing — top_holders unavailable or empty.'] };
  }
  const t = input.top10Sum;
  // Piecewise-linear knots (top10% → score): (0,100) (20,80) (40,50)
  // (60,20) (100,0). Tahap 2 §8.1 bands, endpoints joined linearly.
  let score: number;
  let band: string;
  if (t <= 20) {
    score = interp(t, 0, 20, 100, 80);
    band = 'H:top10<=20%';
  } else if (t <= 40) {
    score = interp(t, 20, 40, 80, 50);
    band = 'H:top10 20-40%';
  } else if (t <= 60) {
    score = interp(t, 40, 60, 50, 20);
    band = 'H:top10 40-60%';
  } else {
    score = interp(t, 60, 100, 20, 0);
    band = 'H:top10>60%';
  }
  if (input.holderTrend7dPct !== null && input.holderTrend7dPct < -5) {
    score -= 10;
    base.evidence.push('holder trend down >5% in 7d → penalty −10');
  } else if (input.holderTrend7dPct === null) {
    missing.push('holder trend unavailable — no trend penalty applied.');
  }
  return { ...base, status: 'COMPUTABLE', score: round1(Math.max(0, Math.min(100, score))), band, missing };
}

export function computeComposite(results: ComponentResult[]): {
  composite: number | null;
  redistributed: { key: ComponentKey; weight: number }[];
} {
  const computable = results.filter((r) => r.status === 'COMPUTABLE' && r.score !== null);
  const redistributed = results
    .filter((r) => r.status === 'NOT_COMPUTABLE')
    .map((r) => ({ key: r.key, weight: r.weight }));
  if (computable.length === 0) return { composite: null, redistributed };
  const weightSum = computable.reduce((s, r) => s + r.weight, 0);
  const composite = computable.reduce((s, r) => s + (r.score as number) * r.weight, 0) / weightSum;
  return { composite: round1(composite), redistributed };
}

export type Agreement = 'agree' | 'single' | 'divergent';

/** Tahap 2 §8.2: 100 × (required non-null / 7) × agreement factor. */
export function computeConfidence(requiredPresent: boolean[], agreement: Agreement): number {
  const factor = agreement === 'agree' ? 1.0 : agreement === 'single' ? 0.7 : 0.5;
  const present = requiredPresent.filter(Boolean).length;
  return round1(100 * (present / requiredPresent.length) * factor);
}

export function computeCoverage(results: ComponentResult[]): {
  coveragePct: number;
  scoreStatus: ScoreStatus;
} {
  const computableWeight = results
    .filter((r) => r.status === 'COMPUTABLE')
    .reduce((s, r) => s + r.weight, 0);
  const coveragePct = round1((computableWeight / 90) * 100);
  return { coveragePct, scoreStatus: coveragePct >= 100 ? 'FINAL' : 'PROVISIONAL' };
}

export function lifecycleStage(createdAt: string | null, nowMs: number): LifecycleStage {
  if (!createdAt) return 'UNKNOWN';
  const createdMs = Date.parse(createdAt);
  if (Number.isNaN(createdMs)) return 'UNKNOWN';
  const ageMs = nowMs - createdMs;
  if (ageMs < 24 * 3_600_000) return 'NEW_POOL';
  if (ageMs < 30 * 24 * 3_600_000) return 'ESTABLISHED';
  return 'MATURE';
}

export function holderTrendPct(first: number, last: number): number | null {
  if (first === 0) return null;
  return round1(((last - first) / first) * 100);
}

export interface ScreenInput {
  reserve: number | null;
  volumeH24: number | null;
  marketCap: number | null;
  uniqueTraders: number | null;
  poolAgeDays: number | null;
}

/** Tahap 2 §6 screening: all thresholds must pass. */
export function screenToken(input: ScreenInput): { pass: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (input.reserve === null) reasons.push('reserve unknown');
  else if (input.reserve < 10_000) reasons.push(`reserve $${Math.round(input.reserve).toLocaleString('en-US')} < $10,000`);
  if (input.volumeH24 === null) reasons.push('volume h24 unknown');
  else if (input.volumeH24 < 5_000) reasons.push(`volume h24 $${Math.round(input.volumeH24).toLocaleString('en-US')} < $5,000`);
  if (input.marketCap === null) reasons.push('market cap unknown');
  else if (input.marketCap < 50_000) reasons.push(`market cap $${Math.round(input.marketCap).toLocaleString('en-US')} < $50,000`);
  if (input.uniqueTraders === null) reasons.push('unique traders h24 unknown');
  else if (input.uniqueTraders < 20) reasons.push(`unique traders h24 ${input.uniqueTraders} < 20`);
  if (input.poolAgeDays === null) reasons.push('pool age unknown');
  else if (input.poolAgeDays > 90) reasons.push(`pool age ${input.poolAgeDays.toFixed(0)}d > 90d`);
  return { pass: reasons.length === 0, reasons };
}

export interface AdviceInput {
  confidencePct: number;
  /** Null when no component is computable — always INSUFFICIENT_DATA. */
  composite: number | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  totalReserveUsd: number | null;
  top10Sum: number | null;
  top1Pct: number | null;
  totalLiquidity: number | null;
  mcLiqRatio: number | null;
  componentHScore: number | null;
  componentAScore: number | null;
  hasDivergence: boolean;
  symbolDuplicate: boolean;
  lifecycle: LifecycleStage;
  dNotComputable: boolean;
  anyComponentWeak: boolean;
  mixedSignals: boolean;
  singlePool: boolean;
  keyFieldNull: boolean;
  /** ALL 6 weighted components COMPUTABLE and each ≥ 60. False in v0. */
  allComputableAtLeast60: boolean;
  poolAgeSeconds: number | null;
}

/**
 * Tahap 2 §8.3, fixed order. Rules that need data v0 never has
 * (creator address, SUSPECTED_WASH, INFLOW_ANOMALY) cannot trigger
 * and are not evaluated — they are absent, not silently passed.
 */
export function classifyAdvice(i: AdviceInput): Advice {
  if (
    i.composite === null ||
    i.confidencePct < 50 ||
    (i.priceUsd === null && i.marketCapUsd === null && i.totalReserveUsd === null && i.top10Sum === null) ||
    (i.poolAgeSeconds !== null && i.poolAgeSeconds < 60)
  ) {
    return 'INSUFFICIENT_DATA';
  }
  if (
    (i.top10Sum !== null && i.top10Sum > 70) ||
    (i.totalLiquidity !== null && i.totalLiquidity < 5_000) ||
    (i.mcLiqRatio !== null && i.mcLiqRatio > 500)
  ) {
    return 'AVOID';
  }
  if (
    (i.top10Sum !== null && i.top10Sum >= 50 && i.top10Sum <= 70) ||
    (i.top1Pct !== null && i.top1Pct >= 20 && i.top1Pct <= 30) ||
    (i.totalLiquidity !== null && i.totalLiquidity >= 5_000 && i.totalLiquidity < 20_000) ||
    (i.confidencePct >= 50 && i.confidencePct < 70) ||
    (i.componentHScore !== null && i.componentHScore >= 0 && i.componentHScore <= 20) ||
    (i.componentAScore !== null && i.componentAScore >= 0 && i.componentAScore <= 20) ||
    (i.singlePool && i.totalLiquidity !== null && i.totalLiquidity < 50_000)
  ) {
    return 'HIGH_RISK';
  }
  if (
    i.mixedSignals ||
    i.keyFieldNull ||
    i.symbolDuplicate ||
    i.hasDivergence ||
    i.lifecycle === 'NEW_POOL' ||
    (i.dNotComputable && i.anyComponentWeak)
  ) {
    return 'INVESTIGATE';
  }
  if (
    i.allComputableAtLeast60 &&
    i.confidencePct >= 70 &&
    (i.lifecycle === 'ESTABLISHED' || i.lifecycle === 'MATURE') &&
    i.totalLiquidity !== null &&
    i.totalLiquidity > 50_000
  ) {
    return 'WATCHLIST';
  }
  // Data sufficient, no red flag, but the assessment is incomplete
  // (v0: 4 of 7 components NOT_COMPUTABLE) — ceiling is INVESTIGATE.
  return 'INVESTIGATE';
}

export function rankTokens<T extends { composite: number | null; confidencePct: number; facts: { totalReserveUsd: number | null }; mint: string }>(
  tokens: T[],
): T[] {
  return [...tokens].sort((a, b) => {
    if (a.composite === null && b.composite !== null) return 1;
    if (a.composite !== null && b.composite === null) return -1;
    if (a.composite !== null && b.composite !== null && a.composite !== b.composite) return b.composite - a.composite;
    if (a.confidencePct !== b.confidencePct) return b.confidencePct - a.confidencePct;
    const ra = a.facts.totalReserveUsd ?? -1;
    const rb = b.facts.totalReserveUsd ?? -1;
    if (ra !== rb) return rb - ra;
    return a.mint.localeCompare(b.mint);
  });
}

/** Exact-match symbol duplicates across scored tokens (identity is the mint, never the symbol). */
export function detectSymbolDuplicates(tokens: { mint: string; symbol: string | null }[]): Set<string> {
  const seen = new Map<string, string>();
  const dup = new Set<string>();
  for (const t of tokens) {
    if (!t.symbol) continue;
    const first = seen.get(t.symbol);
    if (first && first !== t.mint) {
      dup.add(first);
      dup.add(t.mint);
    } else if (!first) {
      seen.set(t.symbol, t.mint);
    }
  }
  return dup;
}

export type { ComponentStatus };
