/**
 * Guardian AI v2 — Strategies status mapping + precedence
 * (P0 Stage B3 + C2).
 *
 * Baseline: Technical Specification v1.4 §6.1, §6.2 (AD-17, AD-18,
 * AD-19, AD-20, AD-21), P0 Implementation Plan v1.1 (Stage B3,
 * G-6), and P0 Stage C Implementation Plan v1.2 §2.4.
 *
 * The mapping is a versioned rule table (ANALYSIS_RULE_VERSION =
 * 'v1.4', the spec version whose §6.1 rules are implemented), not
 * scattered logic. Conditions are evaluated in the total precedence
 * order DATA BELUM CUKUP → SKIP → TUNGGU → LAYAK DIPANTAU; the
 * first matching condition determines the status (G-6: only DATA
 * BELUM CUKUP's top priority was stated explicitly by the owner;
 * the SKIP → TUNGGU → LAYAK DIPANTAU order follows the owner's
 * OD-09 numbering).
 *
 * Rules:
 *  - DATA BELUM CUKUP: mint not validated; market cap null
 *    (AD-01, FDV never substitutes); critical data missing/stale;
 *    nominal supplied but the quote is unavailable (AD-20); data
 *    conflicts that block a conclusion. SKIP is never set when
 *    critical data is insufficient (AD-17).
 *  - SKIP: quote deviation red flag (§3.6, AD-19), mode-aware
 *    (C2): mode 'absolute' flags |deviation| > 300 bps in either
 *    direction; mode 'signed' flags only a worse-than-reference
 *    quote (deviation < −300 bps); a null mode never SKIPs. Only
 *    when critical data is sufficient. Radar advice is evidence,
 *    NOT a trigger: AVOID/HIGH_RISK alone never forces SKIP
 *    (RO-10 open).
 *  - TUNGGU: momentum unconfirmed; 1–2 valid pools (AD-18, max
 *    TUNGGU); momentum visible only on thin pools; or liquidity
 *    inadequate for LAYAK DIPANTAU (AD-21) while data is otherwise
 *    sufficient. The last case is an operationalization: §6.1 does
 *    not name it explicitly, and TUNGGU is the fail-closed choice
 *    (it neither grants LAYAK DIPANTAU nor asserts a critical risk).
 *    Plus the C2 branch: the quote succeeded and the reference
 *    price is available and fresh, but the deviation mode is still
 *    null (RO-03 undecided) — the red flag cannot be evaluated, so
 *    LAYAK DIPANTAU is blocked.
 *  - LAYAK DIPANTAU: data sufficient, momentum confirmed, liquidity
 *    adequate (both AD-21 layers pass), no critical red flags.
 *    Unreachable in Stage B (RO-01 unset, RO-02 unset, no quote);
 *    the code enforces this through liquidityAdequate, never by a
 *    special case.
 */
import type { Advice } from '../intelligence/types';
import type { AnalysisConfig } from './config';
import type { DeviationMode } from './deviation';
import type { ValidationOutcome } from './types';

/** Analysis statuses (v1.4 §6), in precedence order. */
export type AnalysisStatus = 'LAYAK DIPANTAU' | 'TUNGGU' | 'SKIP' | 'DATA BELUM CUKUP';

/** Version of the rule table (the spec version it implements). */
export const ANALYSIS_RULE_VERSION = 'v1.4';

/** Everything decideStatus needs. Null = not available. */
export interface StatusEvidence {
  /** Mint validation outcome (A1). Only VALID_MINT may proceed. */
  mintValid: boolean;
  mintOutcome?: ValidationOutcome;
  /** Market cap null → DATA BELUM CUKUP (AD-01). */
  mcapNull: boolean;
  /** Critical sources that failed or returned no data. */
  criticalDataMissing: string[];
  /** Critical sources older than their §3.7 limit. */
  criticalDataStale: string[];
  /** Nominal supplied but the Jupiter quote is unavailable (AD-20). */
  quoteUnavailableWithAmount: boolean;
  /** Quote deviation in basis points (C2 input); null = no quote. */
  quoteDeviationBps: number | null;
  /** Mode the deviation was evaluated under (C2); null = undecided (RO-03). */
  deviationMode: DeviationMode | null;
  /** True only when the quote succeeded AND the reference price is
      available and fresh, but the mode is still null (RO-03
      undecided). A missing/stale reference price does NOT use this
      field — that case is handled by the DATA BELUM CUKUP branch
      (G-C4). */
  deviationModeUndecided: boolean;
  /** Cross-pool momentum predicate verdict (B3). */
  momentumConfirmed: boolean;
  momentumReason: string;
  /** Valid pools analyzed (B2). */
  validPoolCount: number;
  /** Momentum visible only on thin pools (§3.5). */
  thinPoolOnlyMomentum: boolean;
  /** AD-21 guard: both liquidity layers pass. */
  liquidityAdequate: boolean;
  liquidityReasons: string[];
  /** Radar advice — evidence only, never a SKIP trigger (RO-10). */
  radarAdvice: Advice | null;
  /** Conflicting data that blocks a conclusion (§6.2). */
  dataConflicts: string[];
}

/** Status decision with auditable reasons. */
export interface StatusDecision {
  status: AnalysisStatus;
  reasons: string[];
}

/**
 * Decide the Strategies status (first-match precedence).
 * Pure and deterministic: the same evidence always yields the same
 * status and reasons.
 */
export function decideStatus(ev: StatusEvidence, config: AnalysisConfig): StatusDecision {
  const reasons: string[] = [];

  // 1. DATA BELUM CUKUP (highest priority, AD-17).
  if (!ev.mintValid) {
    reasons.push(`mint not validated (${ev.mintOutcome ?? 'unknown outcome'}) — no analysis`);
    return { status: 'DATA BELUM CUKUP', reasons };
  }
  // Missing/stale critical data is reported before market-cap null:
  // when the token fetch itself failed, the cap is null only as a
  // consequence of the missing data, and the missing-data reason is
  // the precise one. When the data is present but the cap is null,
  // the AD-01 reason applies (below).
  if (ev.criticalDataMissing.length > 0) {
    reasons.push(`critical data missing: ${ev.criticalDataMissing.join('; ')}`);
    return { status: 'DATA BELUM CUKUP', reasons };
  }
  if (ev.criticalDataStale.length > 0) {
    reasons.push(`critical data stale: ${ev.criticalDataStale.join('; ')}`);
    return { status: 'DATA BELUM CUKUP', reasons };
  }
  if (ev.mcapNull) {
    reasons.push('market cap null — DATA BELUM CUKUP (AD-01; FDV never substitutes)');
    return { status: 'DATA BELUM CUKUP', reasons };
  }
  if (ev.quoteUnavailableWithAmount) {
    reasons.push('nominal supplied but Jupiter quote unavailable — DATA BELUM CUKUP (AD-20)');
    return { status: 'DATA BELUM CUKUP', reasons };
  }
  if (ev.dataConflicts.length > 0) {
    reasons.push(`conflicting data blocks a conclusion: ${ev.dataConflicts.join('; ')}`);
    return { status: 'DATA BELUM CUKUP', reasons };
  }

  // 2. SKIP — quote deviation red flag (AD-19), only when critical
  // data is sufficient (proven above). Mode-aware (§2.4): mode
  // 'absolute' flags |deviation| > threshold in either direction;
  // mode 'signed' flags only a worse-than-reference quote; a null
  // mode never SKIPs from deviation.
  const deviationRedFlag =
    ev.quoteDeviationBps !== null && ev.deviationMode !== null
      ? ev.deviationMode === 'absolute'
        ? Math.abs(ev.quoteDeviationBps) > config.quoteDeviationBps
        : ev.quoteDeviationBps < -config.quoteDeviationBps
      : false;
  if (deviationRedFlag) {
    reasons.push(
      `Jupiter quote deviation ${ev.quoteDeviationBps} bps is a critical red flag (${ev.deviationMode} mode, threshold ${config.quoteDeviationBps} bps, AD-19)`,
    );
    return { status: 'SKIP', reasons };
  }

  // 3. TUNGGU — momentum unconfirmed, too few pools, thin-pool
  // only momentum, or liquidity inadequate for LAYAK DIPANTAU.
  if (ev.validPoolCount < config.minPools) {
    reasons.push(
      `only ${ev.validPoolCount} valid pool(s) (< ${config.minPools} minimum, AD-18) — momentum cannot be confirmed, max TUNGGU`,
    );
    return { status: 'TUNGGU', reasons };
  }
  if (!ev.momentumConfirmed) {
    reasons.push(`momentum unconfirmed: ${ev.momentumReason}`);
    return { status: 'TUNGGU', reasons };
  }
  if (ev.thinPoolOnlyMomentum) {
    reasons.push('momentum visible only on thin pool(s) — cannot confirm (§3.5)');
    return { status: 'TUNGGU', reasons };
  }
  if (!ev.liquidityAdequate) {
    reasons.push(
      `liquidity inadequate for LAYAK DIPANTAU (AD-21): ${ev.liquidityReasons.join('; ')}`,
    );
    return { status: 'TUNGGU', reasons };
  }
  // C2: the quote succeeded and the reference price is available
  // and fresh, but the deviation mode is still null (RO-03
  // undecided) — the red flag cannot be evaluated, so LAYAK
  // DIPANTAU is blocked. This branch is only reachable when the
  // DATA BELUM CUKUP branch above did not match (G-C4).
  if (ev.deviationModeUndecided) {
    reasons.push('quote deviation cannot be evaluated (RO-03 mode undecided) — LAYAK DIPANTAU blocked');
    return { status: 'TUNGGU', reasons };
  }

  // 4. LAYAK DIPANTAU — data sufficient, momentum confirmed,
  // liquidity adequate, no critical red flags. Unreachable in
  // Stage B: liquidityAdequate requires RO-01 + a quote, and
  // momentumConfirmed requires RO-02.
  reasons.push('data sufficient, momentum confirmed across pools, liquidity adequate, no critical red flags');
  if (ev.radarAdvice !== null) {
    reasons.push(`Radar advice (evidence only): ${ev.radarAdvice}`);
  }
  return { status: 'LAYAK DIPANTAU', reasons };
}
