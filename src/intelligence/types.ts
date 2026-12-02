/**
 * Meme Radar v0 — shared types.
 *
 * Design basis: Tahap 2 CoinGecko-first revision §8 (deterministic
 * ranking + confidence methodology). Scores are deterministic: the same
 * inputs always produce the same outputs. No LLM anywhere in scoring.
 *
 * v0 scope (owner approval 2026-12-02): only 3 of the 7 scored
 * components are COMPUTABLE (M, L, H). O, D, A are NOT_COMPUTABLE.
 * Component C (Pool-Age Lifecycle) is a gate/flag, not a score.
 * Coverage is therefore at most 55/90 = 61.1% and every v0 score is
 * PROVISIONAL by construction.
 */

export type Freshness = 'fresh' | 'stale' | 'missing';

/**
 * Provenance of one observed value. v0: every value fetched in this
 * run is 'fresh' (timestamp = call time); absent values are 'missing'.
 * 'stale' is reserved for multi-cycle snapshots (data older than 2
 * cycles, Tahap 2 §8.4) — v0 has no history, so it never occurs here.
 */
export interface Provenance {
  source: string;
  timestamp: string;
  freshness: Freshness;
}

export type ComponentKey = 'M' | 'L' | 'O' | 'H' | 'D' | 'A';
export type ComponentStatus = 'COMPUTABLE' | 'NOT_COMPUTABLE';

export interface ComponentResult {
  key: ComponentKey;
  name: string;
  /** Weight in percent, per Tahap 2 §8.1. Total scored weight = 90. */
  weight: number;
  status: ComponentStatus;
  /** 0–100 when COMPUTABLE, null otherwise. Never 0 as a guess. */
  score: number | null;
  /** Band label that produced the score (e.g. 'L:reserve 50k-200k'). */
  band: string | null;
  /** Human-readable trace lines: value + source + timestamp each. */
  evidence: string[];
  /** Reasons, when inputs were missing (why NOT_COMPUTABLE / capped). */
  missing: string[];
}

/** Component weights (Tahap 2 §8.1). C is a gate/flag, not a score. */
export const COMPONENT_WEIGHTS: Record<ComponentKey, number> = {
  M: 15,
  L: 20,
  O: 15,
  H: 20,
  D: 10,
  A: 10,
};
export const TOTAL_SCORED_WEIGHT = 90;

export const COMPONENT_NAMES: Record<ComponentKey, string> = {
  M: 'Momentum',
  L: 'Liquidity Quality',
  O: 'Organic Activity',
  H: 'Holder Distribution',
  D: 'Developer Risk',
  A: 'Trading Anomalies',
};

export type Advice =
  | 'INSUFFICIENT_DATA'
  | 'AVOID'
  | 'HIGH_RISK'
  | 'INVESTIGATE'
  | 'WATCHLIST';

export type LifecycleStage = 'NEW_POOL' | 'ESTABLISHED' | 'MATURE' | 'UNKNOWN';

export type ScoreStatus = 'PROVISIONAL' | 'FINAL';

export type ConfidenceBand = 'FULL' | 'LOW_CONFIDENCE' | 'INSUFFICIENT_DATA';

export interface ScoredToken {
  /** Token mint address — identity is (solana, mint), never the symbol. */
  mint: string;
  symbol: string | null;
  name: string | null;
  lifecycle: LifecycleStage;
  /** Pool addresses used: largest by reserve (primary) and oldest (age). */
  primaryPool: string | null;
  oldestPool: string | null;
  components: ComponentResult[];
  /** Weighted average of COMPUTABLE components (redistributed). Null when none computable. */
  composite: number | null;
  /** Share of scored weight that is COMPUTABLE, in percent. */
  coveragePct: number;
  scoreStatus: ScoreStatus;
  confidencePct: number;
  confidenceBand: ConfidenceBand;
  advice: Advice;
  /** Flags such as DATA_DIVERGENCE, SINGLE_POOL, SYMBOL_DUPLICATE. */
  flags: string[];
  /** Reasons for every NOT_COMPUTABLE component / missing field. */
  missing: string[];
  /** Raw numbers behind the score (all from CoinGecko responses). */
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
  fetchedAt: string;
}

export interface ScreenedOut {
  mint: string;
  symbol: string | null;
  reasons: string[];
}

export interface RadarSnapshot {
  version: 1;
  generatedAt: string;
  /** Data source. Always the Pro API in v0 — no Demo fallback, no mock. */
  source: 'coingecko-pro';
  mode: 'live';
  tokens: ScoredToken[];
  screenedOut: ScreenedOut[];
  stats: {
    discoveredPools: number;
    distinctTokens: number;
    screenedOut: number;
    scored: number;
    apiCalls: number;
  };
}

/** One evidence trace line: field = value (source, timestamp). */
export function ev(field: string, value: string, source: string, timestamp: string): string {
  return `${field}=${value} (${source}, ${timestamp})`;
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
