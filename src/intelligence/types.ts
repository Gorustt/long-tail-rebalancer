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

import { SafetyResult, OpportunityResult } from './radar-scores';

export interface ScoredToken {
  /** Token mint address — identity is (solana, mint), never the symbol. */
  mint: string;
  symbol: string | null;
  name: string | null;
  lifecycle: LifecycleStage;
  /** Pool addresses used: largest by reserve (primary) and oldest (age). */
  primaryPool: string | null;
  oldestPool: string | null;
  /**
   * P2 two-score layer (set only when the data was gathered):
   * `safety` when the RPC safety inputs were gathered (P2-3);
   * `phase`/`graduationPct` when the token carries launchpad_details;
   * `opportunity` when the P2-4 Opportunity scorer ran (always, since
   * its inputs are all CoinGecko/snapshot data — no RPC needed).
   * Absent in v0-only runs, so existing snapshots are unchanged.
   */
  safety?: SafetyResult;
  opportunity?: OpportunityResult;
  /** Latest-trades page volume/count (P2-4 trend inputs, recorded on the snapshot row). */
  tradeVolumeUsd?: number | null;
  tradeCount?: number | null;
  phase?: 'bonding-curve' | 'migrated' | 'other';
  graduationPct?: number | null;
  /** 1-based trending_pools rank (owner 2026-12-05); null when not trending. Recorded on the snapshot row. */
  trendingRank?: number | null;
  /** Token logo (CoinGecko/GeckoTerminal https URL), display only; never a scoring input. */
  imageUrl?: string | null;
  /** Primary-pool market pulse (5m/1h/24h change, 1h buyers/sellers), display only. */
  market?: import('./fetch').MarketPulse;
  /**
   * How the token was scored (owner 2026-12-05, trending coverage):
   * 'light' = the trending-light path (trending_pools response + RPC
   * only, 0 extra CoinGecko calls); absent/'full' = the full per-token
   * fetch. The snapshot row carries the same marker so the metrics
   * before/after the coverage change can be split. Optional so
   * existing ScoredToken literals keep typechecking.
   */
  scoring?: 'full' | 'light';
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
    /**
     * Price in USD from the PRIMARY pool (its own base_token_price_usd).
     * Scoring and flags use this price — never the token-endpoint
     * aggregate, which can be a different market after a pump.fun
     * graduation (bonding-curve price + Raydium pool). Falls back to
     * the token-endpoint price only when the primary pool carries no
     * price at all.
     */
    priceUsd: number | null;
    /**
     * Token-endpoint price (price_usd) kept for audit. When it differs
     * from priceUsd by more than 2x the row is flagged
     * PRICE_SOURCE_MISMATCH and confidence is lowered (never Safety).
     */
    tokenPriceUsd?: number | null;
    marketCapUsd: number | null;
    totalReserveUsd: number | null;
    volumeH24Usd: number | null;
    top10SumPct: number | null;
    /** SHADOW, never scored: top 10 with the pool left out, from 20 fetched holders (docs/api-audit.md). */
    top10PctOf20?: number | null;
    top1Pct: number | null;
    holderCount: number | null;
    holderTrend7dPct: number | null;
    uniqueTradersH24: number | null;
    poolCreatedAt: string | null;
    /**
     * Phase 1: the discovery receipt time of the poll that produced
     * this observation (per-poll value). Cross-poll retention is
     * Phase 2 (checkpoint) — until then this is NOT a retained
     * first-seen across polls. Optional (not required) so existing
     * ScoredToken literals elsewhere keep typechecking: the field is
     * additive and nullable (v1.1 §3.3.4); runRadar always sets it.
     */
    firstSeenAt?: string | null;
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

/**
 * A merged candidate that did not get one of the 8 per-token fetch
 * slots (MVP-P0-1-SLOT, v1.1 §3.2.4, extended v1.2 §3.5). This is an
 * audit record of what was considered, not a screened-out token:
 * a dropped candidate was never fetched (no observation, no score,
 * no history observation/score row). poolCreatedAt is from the
 * retained pool (v1.2 §3.2); firstSeenAt is the discovery receipt
 * time of this poll in Phase 1 (no checkpoint yet).
 */
export interface DroppedCandidate {
  mint: string;
  symbol: string | null;
  discoverySource: 'trending_pools' | 'new_pools';
  /** Address of the retained pool (v1.2 §3.2). */
  discoveryPoolAddress: string | null;
  /** True when the mint also appears in the other discovery source. */
  alsoInOtherSource: boolean;
  poolCreatedAt: string | null;
  firstSeenAt: string | null;
  reason: 'slot-cap'; // the only reason in this stage
}

export interface RadarSnapshot {
  version: 1;
  generatedAt: string;
  /** Data source. 'coingecko-pro' for Analyst/Pro, 'coingecko-demo'
   * for the free Demo plan (or the keyless public base). */
  source: 'coingecko-pro' | 'coingecko-demo';
  mode: 'live';
  tokens: ScoredToken[];
  /** Second look: tokens fetched again this cycle; shown, never flagged (recheck.ts). */
  recheck?: ScoredToken[];
  screenedOut: ScreenedOut[];
  /**
   * Candidates that did not get a fetch slot (MVP-P0-1-SLOT).
   * Optional (not required) so existing RadarSnapshot literals
   * elsewhere keep typechecking: the field is additive (v1.1 §3.2.4);
   * runRadar always sets it (empty array when nothing was dropped).
   */
  droppedCandidates?: DroppedCandidate[];
  stats: {
    discoveredPools: number;
    distinctTokens: number;
    screenedOut: number;
    scored: number;
    apiCalls: number;
    /**
     * MVP-P0-1 discovery stats (v1.1 §3.7). Optional (not required)
     * so existing stats literals elsewhere keep typechecking;
     * runRadar always sets them. newMints is NOT here — it needs a
     * checkpoint to compare against (Phase 2).
     */
    discoveredPoolsTrending?: number;
    discoveredPoolsNew?: number;
    /** Number of dropped candidates (length of droppedCandidates). */
    droppedCandidates?: number;
    /** new_pools calls attempted, including failed ones. */
    newPoolsCalls?: number;
    /** Discovery sources that succeeded, in fetch order. */
    discoverySources?: string[];
    /** Fallback / cap-hit warnings for this poll (D-3, v1.1 §3.6). */
    discoveryWarnings?: string[];
    /** New mints whose firstSeenAt was NOT persisted because the checkpoint write failed (T32). */
    firstSeenUnpersisted?: string[];
  };
}

/** One evidence trace line: field = value (source, timestamp). */
export function ev(field: string, value: string, source: string, timestamp: string): string {
  return `${field}=${value} (${source}, ${timestamp})`;
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
