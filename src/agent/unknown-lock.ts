/**
 * UNKNOWN lock (Item 6 — D-P0-3 correction B + A5 ketentuan 8).
 *
 * While an intent is pending UNKNOWN, the Guardian must NOT create a
 * new order that could duplicate the old position/intent — INCLUDING
 * when the owner issues a NEW approval for it. A fresh approval does
 * not lift the lock: the old transaction may still land, and a second
 * broadcast for the same position would double-execute it.
 *
 * Scope (deliberate): the lock matches on kind + fromMint + toMint
 * ONLY. It is NEVER scoped to the same approvalId or cycleId — the
 * candidate has no approvalId by design, and scoping to approvalId or
 * cycleId would let a new approval (or a new cycle) slip past the lock
 * and duplicate the unresolved position. A different mint pair or a
 * different kind is a different position and is NOT blocked.
 *
 * The lock is released only when the pending intent's outcome is
 * resolved (its status leaves 'unknown' — e.g. via Stage E
 * reconciliation to 'completed'/'failed'). NOTE: Item 5's
 * `updateResult` maps an 'expired_unresolved' outcome back to status
 * 'unknown', so an expired-unresolved intent KEEPS the lock — that is
 * the fail-closed direction (the transaction may still have landed),
 * and releasing it needs an explicit owner decision / a later item,
 * not a silent expiry.
 */
import { findPendingUnknown, IntentRecord } from './intent';

/**
 * The pending UNKNOWN intent blocking `candidate`, or null when no
 * pending UNKNOWN intent could duplicate it.
 */
export function findBlockingUnknown(
  stateDir: string,
  candidate: { kind: string; fromMint: string; toMint: string },
): IntentRecord | null {
  const pending = findPendingUnknown(stateDir);
  return (
    pending.find(
      (i) => i.kind === candidate.kind && i.fromMint === candidate.fromMint && i.toMint === candidate.toMint,
    ) ?? null
  );
}

/** True when any intent is still pending UNKNOWN. */
export function hasPendingUnknown(stateDir: string): boolean {
  return findPendingUnknown(stateDir).length > 0;
}
