/**
 * Safety screen (config p3-v1, owner request 2026-12-05).
 *
 * Why: under p2-v2 Safety starts at 100 and only subtracts for red
 * flags it measured. A token with mint and freeze authority revoked,
 * LP burned and spread-out holders therefore scored Safety 100 with
 * confidence 100 (QI, 5 Dec) — "no red flag found" was shown as
 * "perfectly safe". Safety is a screening signal, not a guarantee,
 * so p3-v1 runs the p2-v2 checks unchanged and then:
 *
 *  1. Adds three market checks from CoinGecko's token info and token
 *     data: holder count, the honeypot flag, and the developer's
 *     holding. A check that did not run lowers confidence, never the
 *     score (the same rule as p2-v2).
 *  2. Confidence = onchainWeightPct% of the p2-v2 on-chain confidence
 *     plus the rest from the market checks that ran.
 *  3. Caps the score: never above `ceiling`; never above
 *     base + perPoint x confidence (a score can only be as strong as
 *     the checks behind it); a token still on the bonding curve is
 *     capped at `bondingCurveCap`; a pool younger than
 *     `youngPool.underHours` at `youngPool.cap`.
 *  4. Small extra penalties: few holders, shallow liquidity (above
 *     the p2-v2 thin-liquidity line), a large developer holding, and
 *     a CoinGecko honeypot flag (which is also a danger: it blocks).
 *
 * Pure and deterministic: the same inputs always give the same
 * result, so the backtest can replay it on past flags. p3 Safety is
 * never above p2 Safety for the same inputs, so the p3 flag set is a
 * subset of the p2 flag set (see compareSafetyConfigs).
 */
import type { SafetyResult } from './radar-scores';

export interface SafetyScreenConfig {
  ceiling: number;
  confidenceCap: { base: number; perPoint: number };
  /** Share (%) of confidence from the p2-v2 on-chain checks; the rest is the market checks. */
  onchainWeightPct: number;
  bondingCurveCap: number;
  youngPool: { underHours: number; cap: number };
  fewHolders: { under: number; penalty: number };
  shallowLiquidity: { underUsd: number; penalty: number };
  devHolding: { overPct: number; penalty: number };
  honeypotPenalty: number;
}

export const DEFAULT_SAFETY_SCREEN: SafetyScreenConfig = {
  ceiling: 90,
  confidenceCap: { base: 50, perPoint: 0.4 },
  onchainWeightPct: 70,
  bondingCurveCap: 65,
  youngPool: { underHours: 24, cap: 80 },
  fewHolders: { under: 300, penalty: 10 },
  shallowLiquidity: { underUsd: 50_000, penalty: 5 },
  devHolding: { overPct: 10, penalty: 15 },
  honeypotPenalty: 60,
};

export interface ScreenContext {
  phase?: 'bonding-curve' | 'migrated' | 'other' | null;
  /** Pool age in hours at scoring time. null/undefined = unknown (no age cap). */
  ageHours?: number | null;
  /** Holder count (CoinGecko). null = not checked. */
  holderCount?: number | null;
  /** Liquidity (USD) of the scored pools. */
  liquidityUsd?: number | null;
  /** CoinGecko is_honeypot. 'unknown' or null = not checked. */
  honeypot?: 'yes' | 'no' | 'unknown' | null;
  /** Developer holding % (CoinGecko). null = not checked. */
  devHoldingPct?: number | null;
}

export interface ScreenedSafety extends SafetyResult {
  /** Screen version, e.g. 'screen-v1'. */
  screen: string;
  /** The p2-v2 score and confidence before the screen (audit). */
  raw: { score: number; confidence: number };
  /** Plain-English caps that lowered the score, e.g. "Capped at 65: still on the bonding curve". */
  caps: string[];
}

export const SAFETY_SCREEN_VERSION = 'screen-v1';
const MARKET_CHECKS = 3;

function r1(n: number): number {
  return Math.round(n * 10) / 10;
}

function fmtUsd(n: number): string {
  return n >= 1000 ? `$${Math.round(n / 1000)}K` : `$${Math.round(n)}`;
}

export function applySafetyScreen(
  base: SafetyResult,
  ctx: ScreenContext,
  cfg: SafetyScreenConfig = DEFAULT_SAFETY_SCREEN,
): ScreenedSafety {
  const reasons = [...base.reasons];
  const dangers = [...base.dangers];
  const unavailable = [...base.unavailable];
  let score = base.score;
  let marketKnown = 0;

  if (typeof ctx.holderCount === 'number' && Number.isFinite(ctx.holderCount)) {
    marketKnown += 1;
    if (ctx.holderCount < cfg.fewHolders.under) {
      score -= cfg.fewHolders.penalty;
      reasons.push(`Only ${Math.round(ctx.holderCount)} holders (-${cfg.fewHolders.penalty})`);
    }
  } else {
    unavailable.push('holder count');
  }
  if (ctx.honeypot === 'yes' || ctx.honeypot === 'no') {
    marketKnown += 1;
    if (ctx.honeypot === 'yes') {
      score -= cfg.honeypotPenalty;
      dangers.push('honeypotFlagged');
      reasons.push(`CoinGecko flags it as a honeypot (-${cfg.honeypotPenalty})`);
    }
  } else {
    unavailable.push('honeypot flag');
  }
  if (typeof ctx.devHoldingPct === 'number' && Number.isFinite(ctx.devHoldingPct)) {
    marketKnown += 1;
    if (ctx.devHoldingPct > cfg.devHolding.overPct) {
      score -= cfg.devHolding.penalty;
      reasons.push(`Developer holds ${r1(ctx.devHoldingPct)}% (-${cfg.devHolding.penalty})`);
    }
  } else {
    unavailable.push('developer holding');
  }
  // Shallow (not thin) liquidity: p2-v2 already penalises under its
  // thin line ($10K), so this only applies between that and underUsd.
  if (
    typeof ctx.liquidityUsd === 'number' &&
    ctx.liquidityUsd >= 10_000 &&
    ctx.liquidityUsd < cfg.shallowLiquidity.underUsd
  ) {
    score -= cfg.shallowLiquidity.penalty;
    reasons.push(`Shallow liquidity ${fmtUsd(ctx.liquidityUsd)} (-${cfg.shallowLiquidity.penalty})`);
  }

  const w = Math.max(0, Math.min(100, cfg.onchainWeightPct)) / 100;
  const confidence = r1(w * base.confidence + (1 - w) * ((marketKnown / MARKET_CHECKS) * 100));

  const caps: string[] = [];
  const cap = (rawLimit: number, why: string): void => {
    // Round a cap DOWN to one decimal so the shown score never exceeds it.
    const limit = Math.floor(rawLimit * 10 + 1e-9) / 10;
    if (score > limit) {
      score = limit;
      caps.push(`Capped at ${r1(limit)}: ${why}`);
    }
  };
  cap(cfg.ceiling, 'no screen can prove a token safe');
  cap(cfg.confidenceCap.base + cfg.confidenceCap.perPoint * confidence, `only ${Math.round(confidence)}% of the checks ran`);
  if (ctx.phase === 'bonding-curve') cap(cfg.bondingCurveCap, 'still on the launchpad bonding curve');
  else if (typeof ctx.ageHours === 'number' && ctx.ageHours >= 0 && ctx.ageHours < cfg.youngPool.underHours) {
    cap(cfg.youngPool.cap, `pool is under ${cfg.youngPool.underHours}h old`);
  }

  return {
    score: Math.max(0, r1(score)),
    confidence,
    dangers,
    reasons: [...reasons, ...caps],
    unavailable,
    screen: SAFETY_SCREEN_VERSION,
    raw: { score: base.score, confidence: base.confidence },
    caps,
  };
}

/** Minimal views of a scored token and its CoinGecko token info (type-only, no runtime import). */
interface ScoredView {
  phase?: 'bonding-curve' | 'migrated' | 'other';
  facts: { holderCount: number | null; totalReserveUsd: number | null; poolCreatedAt: string | null };
}
interface InfoView {
  fetchedAt: string;
  holdersCount: number | null;
  honeypot: 'yes' | 'no' | 'unknown' | null;
  devHoldingPct: number | null;
}

/** Token info older than this is treated as not checked. */
export const SCREEN_INFO_MAX_AGE_MS = 2 * 3_600_000;

export function screenContextFor(t: ScoredView, info: InfoView | undefined, nowMs: number): ScreenContext {
  const fresh = info !== undefined && nowMs - Date.parse(info.fetchedAt) <= SCREEN_INFO_MAX_AGE_MS;
  const created = t.facts.poolCreatedAt ? Date.parse(t.facts.poolCreatedAt) : NaN;
  return {
    phase: t.phase ?? null,
    ageHours: Number.isFinite(created) ? (nowMs - created) / 3_600_000 : null,
    holderCount: t.facts.holderCount ?? (fresh ? info!.holdersCount : null),
    liquidityUsd: t.facts.totalReserveUsd,
    honeypot: fresh ? info!.honeypot : null,
    devHoldingPct: fresh ? info!.devHoldingPct : null,
  };
}
