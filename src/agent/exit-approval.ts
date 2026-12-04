/**
 * EXIT_APPROVED matching (Item 2 — Circuit Breaker / D4 recommendedExit).
 *
 * The breaker NEVER produces a trade. A trip produces a `RecommendedExit`
 * (see `combineDecisions` in src/agent/policy.ts); execution requires an
 * explicit owner approval from `config/approved-exits.json` (A2), matched
 * here. No approval file (or no matching approval) means fail-closed:
 * nothing executes. The approval file is created by the OWNER via commit —
 * the workflow only reads it, never writes it (A2).
 *
 * Matching rules — `matchApprovedExit` returns the FIRST approval that
 * satisfies ALL of these, or null:
 *   1. `approval.asset === exit.asset` (same asset).
 *   2. `exit.amountUsd <= approval.maxAmountUsd` (exit within the approved cap).
 *   3. Approval not expired: `Date.parse(approval.expiresAt) > nowMs`.
 *   4. Recommendation not expired (A3, 24h): `Date.parse(exit.expiresAt) > nowMs`.
 *   5. Reason: `approval.reason` is empty OR `exit.reason` includes
 *      `approval.reason` as a substring.
 *   6. Any unparseable timestamp on either side => NO match (fail-closed).
 *
 * Consumption is NOT done here: per D-P0-3 Policy B, the approval is
 * LOCKED when the intent is persisted (Stage A, Item 5) and CONSUMED
 * permanently when the broadcast attempt marker is persisted (Stage D,
 * Item 5). A CONSUMED approval is never reused. This module only answers
 * "does a valid approval exist for this exit right now".
 */
import * as fs from 'fs';

export interface RecommendedExit {
  asset: string;
  amountUsd: number;
  reason: string;
  createdAt: string;
  expiresAt: string;
  cycleId: string;
  breakerSignal: string;
}

export interface ApprovedExit {
  id: string;
  asset: string;
  maxAmountUsd: number;
  reason: string;
  createdAt: string;
  expiresAt: string;
}

function isValidApprovedExit(entry: unknown): entry is ApprovedExit {
  if (typeof entry !== 'object' || entry === null) return false;
  const e = entry as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    e.id.length > 0 &&
    typeof e.asset === 'string' &&
    e.asset.length > 0 &&
    typeof e.maxAmountUsd === 'number' &&
    Number.isFinite(e.maxAmountUsd) &&
    typeof e.reason === 'string' &&
    typeof e.createdAt === 'string' &&
    typeof e.expiresAt === 'string'
  );
}

/**
 * Load owner approvals from a JSON file (top-level array of ApprovedExit).
 * Missing file => [] (no approvals = fail-closed: nothing executes).
 * Malformed JSON file (unparseable, or valid JSON that is not an array)
 * => THROW. Entries with missing/malformed fields => skipped.
 * Note: timestamp *parseability* is checked at match time, not here —
 * an entry with an unparseable expiresAt loads fine but never matches.
 */
export function loadApprovedExits(filePath: string): ApprovedExit[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`approved-exits file ${filePath} is not valid JSON`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`approved-exits file ${filePath} must contain a JSON array`);
  }
  return parsed.filter(isValidApprovedExit);
}

/**
 * Return the FIRST approval matching `exit` under the rules in the file
 * header, or null. Any unparseable timestamp on either side => null.
 */
export function matchApprovedExit(exit: RecommendedExit, approvals: ApprovedExit[], nowMs: number): ApprovedExit | null {
  const exitExpiryMs = Date.parse(exit.expiresAt);
  if (Number.isNaN(exitExpiryMs) || exitExpiryMs <= nowMs) return null;
  for (const approval of approvals) {
    if (approval.asset !== exit.asset) continue;
    if (!(exit.amountUsd <= approval.maxAmountUsd)) continue;
    const approvalExpiryMs = Date.parse(approval.expiresAt);
    if (Number.isNaN(approvalExpiryMs) || approvalExpiryMs <= nowMs) continue;
    if (approval.reason !== '' && !exit.reason.includes(approval.reason)) continue;
    return approval;
  }
  return null;
}
