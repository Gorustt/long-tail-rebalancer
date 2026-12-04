/**
 * Guardian AI v2 — two-layer liquidity + AD-21 guard (P0 Stage B2).
 *
 * Baseline: Technical Specification v1.4 §3.5, §5.2, §6.1 (AD-21)
 * and P0 Implementation Plan v1.1 (Stage B2).
 *
 * Two layers, both required for LAYAK DIPANTAU:
 *  1. Absolute minimum liquidity (RO-01). The threshold value is
 *     NOT set in this document and is NOT invented here: while
 *     config.absoluteLiquidityThresholdUsd is null, this layer is
 *     'undecided' and LAYAK DIPANTAU is blocked by design (AD-21).
 *  2. Jupiter quote validation for the user's nominal (Stage C).
 *     Until Stage C exists there is no quote, so this layer is
 *     'not-available' and LAYAK DIPANTAU is blocked. A missing quote
 *     is never treated as a pass.
 *
 * The AD-21 guard (canReachLayakDipantau) is the single function
 * that answers whether LAYAK DIPANTAU is reachable at all under the
 * current config. Strategies must consult it; it is also asserted
 * by tests that fail if the guard is removed.
 */
import type { AnalysisConfig } from './config';

/** One liquidity layer's verdict. */
export interface LiquidityLayer {
  /** 'pass' | 'fail' | 'undecided' (RO-01 unset) | 'not-available' (no quote yet). */
  status: 'pass' | 'fail' | 'undecided' | 'not-available';
  reason: string;
}

/** Two-layer liquidity evaluation (AD-21). */
export interface LiquidityEvaluation {
  absoluteLayer: LiquidityLayer;
  quoteLayer: LiquidityLayer;
  combinedLiquidityUsd: number | null;
  /** True unless BOTH layers pass. */
  layakDipantauBlocked: boolean;
  reasons: string[];
}

export interface LiquidityInput {
  /** Combined liquidity of the analyzed pools (USD), or null. */
  combinedLiquidityUsd: number | null;
  /** Whether a Jupiter quote was obtained for the user's nominal. */
  quoteAvailable: boolean;
  config: AnalysisConfig;
}

/**
 * Evaluate both liquidity layers. Never invents a threshold and
 * never treats a missing quote as a pass.
 */
export function evaluateLiquidity(input: LiquidityInput): LiquidityEvaluation {
  const { combinedLiquidityUsd, quoteAvailable, config } = input;
  const reasons: string[] = [];

  let absoluteLayer: LiquidityLayer;
  if (config.absoluteLiquidityThresholdUsd === null) {
    absoluteLayer = {
      status: 'undecided',
      reason: 'absolute liquidity threshold not set (RO-01) — LAYAK DIPANTAU blocked by design (AD-21)',
    };
  } else if (combinedLiquidityUsd === null) {
    absoluteLayer = {
      status: 'fail',
      reason: 'combined liquidity unavailable — absolute layer cannot pass',
    };
  } else if (combinedLiquidityUsd >= config.absoluteLiquidityThresholdUsd) {
    absoluteLayer = {
      status: 'pass',
      reason: `combined liquidity $${combinedLiquidityUsd.toLocaleString('en-US')} >= absolute threshold $${config.absoluteLiquidityThresholdUsd.toLocaleString('en-US')}`,
    };
  } else {
    absoluteLayer = {
      status: 'fail',
      reason: `combined liquidity $${combinedLiquidityUsd.toLocaleString('en-US')} < absolute threshold $${config.absoluteLiquidityThresholdUsd.toLocaleString('en-US')}`,
    };
  }

  const quoteLayer: LiquidityLayer = quoteAvailable
    ? { status: 'pass', reason: 'Jupiter quote obtained for the user nominal' }
    : {
        status: 'not-available',
        reason: 'Jupiter quote not available (Stage C not implemented) — quote layer cannot pass',
      };

  if (absoluteLayer.status !== 'pass') reasons.push(absoluteLayer.reason);
  if (quoteLayer.status !== 'pass') reasons.push(quoteLayer.reason);

  return {
    absoluteLayer,
    quoteLayer,
    combinedLiquidityUsd,
    layakDipantauBlocked: absoluteLayer.status !== 'pass' || quoteLayer.status !== 'pass',
    reasons,
  };
}

/**
 * AD-21 guard: LAYAK DIPANTAU is reachable only when the absolute
 * threshold is set (RO-01 decided) AND a quote is available
 * (Stage C). Under the current config (threshold null, no quote)
 * this returns false. Strategies must not return LAYAK DIPANTAU
 * while this is false.
 */
export function canReachLayakDipantau(config: AnalysisConfig, quoteAvailable: boolean): boolean {
  return config.absoluteLiquidityThresholdUsd !== null && quoteAvailable;
}
