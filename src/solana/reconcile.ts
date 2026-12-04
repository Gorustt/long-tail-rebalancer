/**
 * RPC transaction reconciliation (Item 6 — A4 + A5 + D-P0-3).
 *
 * After `/execute` returns (or throws), the outcome of the transaction
 * is determined HERE, from RPC — never from the `/execute` response
 * alone. Outcomes:
 *   - 'confirmed': a receipt exists with `meta.err == null`, or a
 *     status of 'confirmed'/'finalized' with no error.
 *   - 'failed': a receipt exists with `meta.err != null`, or a status
 *     carries `err != null`.
 *   - 'expired_unresolved': the blockhash expired (current block
 *     height > lastValidBlockHeight + margin) AND `getSignatureStatuses`
 *     (with `searchTransactionHistory: true`) AND `getTransaction`
 *     both returned null on checks recorded at >= 2 DIFFERENT block
 *     heights. This is an OPERATIONAL CONCLUSION, not proof the
 *     transaction did not land — the transaction may still have
 *     landed, so it must NEVER be treated as 'failed' (A5 ketentuan 4;
 *     D-P0-3 koreksi D). A new trade for the same intent/position must
 *     be evaluated fail-closed before it is built.
 *   - 'unknown': anything else — evidence insufficient, RPC errored /
 *     stale / inconsistent, or the blockhash has not expired yet.
 *     Fail-closed: 'unknown' is never a success and never a failure.
 *
 * Rules (A4):
 *   - Expiry is judged by `getBlockHeight()` vs lastValidBlockHeight —
 *     NEVER a slot-based read, NEVER a time-based deadline.
 *   - Margin: 20 blocks with a single RPC connection, 10 blocks with
 *     >= 2 RPC connections (see `marginBlocks`). P0 has ONE connection,
 *     so the wired default is 20; the 10-block path is available via
 *     the `marginBlocks` option but is NOT wired anywhere.
 *   - `getSignatureStatuses` is ALWAYS called with
 *     `{ searchTransactionHistory: true }` (cache-only status checks
 *     would miss landed transactions that aged out of the cache).
 *   - `confirmationStatus: 'processed'` is NEVER sufficient — polling
 *     continues.
 *   - An RPC throw / stale / inconsistent read is recorded on the
 *     check (with `error`) and polling continues; a throw is NOT a
 *     null result and never counts toward 'expired_unresolved'.
 *
 * Guarantees are AT-MOST-ONCE only: durable intent + attempt marker
 * (Item 5) + no `/execute` retry (A5) + this reconciliation. No
 * stronger delivery guarantee is claimed anywhere in this module.
 */
export type ReconcileOutcome = 'confirmed' | 'failed' | 'unknown' | 'expired_unresolved';

export interface ReconcileCheck {
  at: string;
  blockHeight: number | null;
  status: string | null;
  error?: string;
}

export interface ReconcileResult {
  outcome: ReconcileOutcome;
  slot?: number;
  error?: string;
  checks: ReconcileCheck[];
}

/**
 * Minimal RPC surface reconciliation needs. Callers pass a fake
 * (plain object with these three methods) in tests — never a real
 * Connection under A8 (no live RPC in tests).
 */
export interface RpcLike {
  getSignatureStatuses(
    signatures: string[],
    opts?: { searchTransactionHistory?: boolean },
  ): Promise<{ value: Array<{ confirmationStatus: string | null; err: unknown; slot: number } | null> }>;
  getTransaction(
    signature: string,
    opts?: { commitment?: string; maxSupportedTransactionVersion?: number },
  ): Promise<{ meta?: { err?: unknown } | null; slot?: number } | null>;
  getBlockHeight(): Promise<number>;
}

/**
 * A4 safety margin in blocks: 20 with a single RPC connection
 * (P0's case), 10 with two or more independent RPC connections.
 */
export function marginBlocks(rpcCount: number): number {
  return rpcCount <= 1 ? 20 : 10;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function reconcileTransaction(
  connection: RpcLike,
  signature: string,
  lastValidBlockHeight: number,
  opts: { marginBlocks?: number; pollIntervalMs?: number; maxChecks?: number } = {},
): Promise<ReconcileResult> {
  const margin = opts.marginBlocks ?? 20;
  const pollIntervalMs = opts.pollIntervalMs ?? 2000;
  const maxChecks = opts.maxChecks ?? 10;
  const checks: ReconcileCheck[] = [];
  // Per-check null-ness of the two RPC reads. An entry is true ONLY
  // when the call SUCCEEDED and returned null — a throw is not a null
  // result and must never count toward 'expired_unresolved'.
  const nullReads: { receiptNull: boolean; statusNull: boolean }[] = [];

  for (let i = 0; i < maxChecks; i++) {
    const errors: string[] = [];
    let blockHeight: number | null = null;
    try {
      blockHeight = await connection.getBlockHeight();
    } catch (err) {
      errors.push(`getBlockHeight: ${String(err)}`);
    }
    let status: { confirmationStatus: string | null; err: unknown; slot: number } | null = null;
    let statusRead = false;
    try {
      const res = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
      status = res.value[0] ?? null;
      statusRead = true;
    } catch (err) {
      errors.push(`getSignatureStatuses: ${String(err)}`);
    }
    let receipt: { meta?: { err?: unknown } | null; slot?: number } | null = null;
    let receiptRead = false;
    try {
      receipt = await connection.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      receiptRead = true;
    } catch (err) {
      errors.push(`getTransaction: ${String(err)}`);
    }
    const check: ReconcileCheck = {
      at: new Date().toISOString(),
      blockHeight,
      status: status?.confirmationStatus ?? null,
    };
    if (errors.length > 0) check.error = errors.join('; ');
    checks.push(check);
    nullReads.push({ receiptNull: receiptRead && receipt === null, statusNull: statusRead && status === null });

    // A receipt decides: meta.err == null -> confirmed, else failed.
    if (receipt !== null && receipt !== undefined) {
      if (receipt.meta?.err == null) {
        return { checks, outcome: 'confirmed', slot: receipt.slot };
      }
      return {
        checks,
        error: `transaction failed on-chain (meta.err: ${JSON.stringify(receipt.meta?.err)})`,
        outcome: 'failed',
        slot: receipt.slot,
      };
    }
    // A status error decides: failed.
    if (status !== null && status.err !== null && status.err !== undefined) {
      return {
        checks,
        error: `transaction failed on-chain (status err: ${JSON.stringify(status.err)})`,
        outcome: 'failed',
        slot: status.slot,
      };
    }
    // 'confirmed'/'finalized' with no error decides: confirmed.
    // 'processed' is NEVER sufficient — keep polling.
    if (status !== null && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) {
      return { checks, outcome: 'confirmed', slot: status.slot };
    }
    // EXPIRED_UNRESOLVED: current height past LVBH + margin, every
    // check so far read null from BOTH RPC calls, and the checks were
    // recorded on >= 2 DIFFERENT block heights. Operational conclusion
    // only — NOT proof the transaction did not land.
    const distinctHeights = new Set(
      checks.map((c) => c.blockHeight).filter((h): h is number => h !== null),
    ).size;
    if (
      blockHeight !== null &&
      blockHeight > lastValidBlockHeight + margin &&
      nullReads.every((r) => r.statusNull && r.receiptNull) &&
      distinctHeights >= 2
    ) {
      return {
        checks,
        error:
          'expired_unresolved: blockhash expired (height past lastValidBlockHeight + margin) and RPC returned null on every check — operational conclusion, NOT proof the transaction did not land; the transaction may still have landed and must be treated as unresolved, never as failed',
        outcome: 'expired_unresolved',
      };
    }
    if (i < maxChecks - 1 && pollIntervalMs > 0) await sleep(pollIntervalMs);
  }
  // No decision within maxChecks: unknown (fail-closed). The expired
  // conditions were already tested on every round, so they do not hold
  // here — otherwise this point would be unreachable.
  const allErrored = checks.length > 0 && checks.every((c) => c.error !== undefined);
  return {
    checks,
    error: allErrored
      ? 'all reconciliation RPC calls failed — outcome unknown'
      : 'reconciliation inconclusive within maxChecks — outcome unknown',
    outcome: 'unknown',
  };
}
