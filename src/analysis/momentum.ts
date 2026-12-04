/**
 * Guardian AI v2 — cross-pool momentum predicate (P0 Stage B3).
 *
 * Baseline: Technical Specification v1.4 §3.4, §3.5, §5.2, §6.1
 * (AD-18) and P0 Implementation Plan v1.1 (Stage B3).
 *
 * Decided (AD-18): a minimum of 3 valid pools is required to
 * confirm cross-pool momentum. With only 1–2 valid pools, momentum
 * must not be called confirmed.
 *
 * Undecided (RO-02): the per-pool evidence standard — which pools
 * count, what change magnitude, over what window. The predicate is
 * implemented as a parameterized function: poolScope and
 * minChangePct live in the config, and while either is null the
 * predicate fails closed (momentum is never confirmed). No standard
 * is invented or assumed.
 *
 * Thin-pool rule (§3.5): a rise visible only on a thin-liquidity
 * pool must not support confirmed momentum. Thin pools are
 * excluded from the rising count; when the only rising pools are
 * thin, momentum is unconfirmed with an explicit reason.
 */
import type { AnalysisConfig } from './config';

/** One pool's momentum evidence (from the pool table). */
export interface PoolMomentumEvidence {
  address: string;
  priceChangeH1: number | null;
  priceChangeH24: number | null;
  /** THIN_POOL (§3.5); null when it could not be determined. */
  thin: boolean | null;
}

/** Momentum predicate verdict. */
export interface MomentumEvaluation {
  confirmed: boolean;
  reason: string;
  /** Valid pools counted toward the verdict. */
  poolsCounted: number;
  /** Pools counted as rising (non-thin, h24 above the threshold). */
  poolsRising: number;
  /** Rising pools that are thin (excluded from the count). */
  thinRisingExcluded: number;
}

export interface MomentumInput {
  pools: PoolMomentumEvidence[];
  config: AnalysisConfig;
}

/**
 * Evaluate whether cross-pool momentum is confirmed.
 *
 * Fail-closed order:
 *  1. Fewer than minPools (3) valid pools → unconfirmed (AD-18).
 *  2. RO-02 parameters unset (poolScope or minChangePct null) →
 *     unconfirmed (no standard to confirm against).
 *  3. Otherwise count rising pools per the configured scope
 *     (thin pools excluded); confirmed iff at least minPools rise.
 */
export function evaluateMomentum(input: MomentumInput): MomentumEvaluation {
  const { pools, config } = input;
  const minPools = config.momentum.minPools;

  if (pools.length < minPools) {
    return {
      confirmed: false,
      reason: `only ${pools.length} valid pool(s) (< ${minPools} minimum, AD-18) — momentum cannot be confirmed`,
      poolsCounted: pools.length,
      poolsRising: 0,
      thinRisingExcluded: 0,
    };
  }

  const { poolScope, minChangePct } = config.momentum;
  if (poolScope === null || minChangePct === null) {
    return {
      confirmed: false,
      reason:
        'per-pool momentum evidence standard not decided (RO-02) — momentum cannot be confirmed',
      poolsCounted: pools.length,
      poolsRising: 0,
      thinRisingExcluded: 0,
    };
  }

  // Scope: 'top3' counts the 3 largest pools (input order is rank
  // order from the pool table); 'all-valid' counts every valid pool.
  const counted = poolScope === 'top3' ? pools.slice(0, 3) : pools;
  let rising = 0;
  let thinExcluded = 0;
  for (const p of counted) {
    const h24 = p.priceChangeH24;
    if (h24 === null || h24 <= minChangePct) continue;
    if (p.thin === true) {
      thinExcluded += 1;
      continue;
    }
    rising += 1;
  }
  if (rising >= minPools) {
    return {
      confirmed: true,
      reason: `${rising} pool(s) rising (h24 > ${minChangePct}%) across ${counted.length} counted pool(s)`,
      poolsCounted: counted.length,
      poolsRising: rising,
      thinRisingExcluded: thinExcluded,
    };
  }
  if (rising === 0 && thinExcluded > 0) {
    return {
      confirmed: false,
      reason: `momentum visible only on ${thinExcluded} thin pool(s) — thin-pool evidence cannot confirm momentum (§3.5)`,
      poolsCounted: counted.length,
      poolsRising: 0,
      thinRisingExcluded: thinExcluded,
    };
  }
  return {
    confirmed: false,
    reason: `only ${rising} pool(s) rising (< ${minPools} minimum)`,
    poolsCounted: counted.length,
    poolsRising: rising,
    thinRisingExcluded: thinExcluded,
  };
}
