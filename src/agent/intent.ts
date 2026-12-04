/**
 * Intent records (Item 5 — Storage A7 Option B + D-P0-3 Policy B).
 *
 * One intent = one planned trade, persisted to `stateDir/intents.json`
 * BEFORE any Jupiter call (Stage A). The lifecycle stages:
 *   A: intent created + persisted (approvalId/cycleId/details only —
 *      requestId/router do not exist yet).
 *   B: after /order, before /execute — order persisted (requestId,
 *      router, outAmount, lastValidBlockHeight, UNSIGNED tx bytes).
 *   C: after signing — signature persisted.
 *   D: before /execute — attempt marker persisted (this is what
 *      CONSUMES the approval, permanently — see approval-store.ts).
 *   E: after /execute — result persisted; 'unknown' stays UNKNOWN
 *      until Item 6 RPC reconciliation resolves it.
 *
 * Storage: the whole file is atomically rewritten on every mutation
 * (atomicWriteFile from state.ts). The file is small (a handful of
 * intents per day), so full rewrites are cheap and keep every write
 * crash-safe.
 *
 * SECURITY (D-P0-1 safeguard 12): signed transaction bytes are NEVER
 * persisted — only unsigned bytes (Stage B, `unsignedTxBase64`) and
 * the signature (Stage C). Nothing in this module writes a `signedTx`
 * field, ever.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { IntentStore } from '../actions/rebalance';
import { atomicWriteFile } from './state';
import { consumeApproval, isApprovalConsumed } from './approval-store';

export interface IntentRecord {
  intentId: string;
  cycleId: string;
  kind: 'rebalance' | 'dca' | 'exit';
  fromMint: string;
  toMint: string;
  amountRaw: string;
  reason: string;
  approvalId?: string;
  createdAt: string;
  status: 'locked' | 'consumed' | 'cancelled' | 'completed' | 'failed' | 'unknown';
  order?: {
    requestId: string;
    router: string;
    outAmount: string;
    lastValidBlockHeight: number;
    unsignedTxBase64?: string;
    feeBps?: number;
    dryRun?: boolean;
  };
  signature?: string;
  attempt?: { attemptId: string; attemptAt: string };
  result?: {
    outcome: 'confirmed' | 'failed' | 'unknown' | 'expired_unresolved';
    signature?: string;
    slot?: number;
    error?: string;
  };
}

function intentsFile(stateDir: string): string {
  return path.join(stateDir, 'intents.json');
}

function randomHex6(): string {
  return Math.floor(Math.random() * 0xffffff)
    .toString(16)
    .padStart(6, '0');
}

/**
 * Build a new intent (Stage A). Defaults: intentId
 * `intent-<cycleId>-<6 hex>`, createdAt = now (ISO), status 'locked'.
 */
export function createIntent(input: Omit<IntentRecord, 'intentId' | 'createdAt' | 'status'> & { intentId?: string }): IntentRecord {
  return {
    ...input,
    createdAt: new Date().toISOString(),
    intentId: input.intentId ?? `intent-${input.cycleId}-${randomHex6()}`,
    status: 'locked',
  };
}

/** Missing file => []. Corrupt JSON => throws (fail-closed: a damaged intent store must abort, never silently drop intents). */
export function loadIntents(stateDir: string): IntentRecord[] {
  const file = intentsFile(stateDir);
  if (!fs.existsSync(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`intents file ${file} must contain a JSON array`);
  return parsed as IntentRecord[];
}

/** Upsert by intentId; the whole file is atomically rewritten. */
export function persistIntent(stateDir: string, intent: IntentRecord): void {
  const intents = loadIntents(stateDir);
  const idx = intents.findIndex((i) => i.intentId === intent.intentId);
  if (idx >= 0) intents[idx] = intent;
  else intents.push(intent);
  atomicWriteFile(intentsFile(stateDir), JSON.stringify(intents, null, 2));
}

/** Throws if the intentId is not found. Returns the updated record. */
export function updateIntent(stateDir: string, intentId: string, patch: Partial<IntentRecord>): IntentRecord {
  const intents = loadIntents(stateDir);
  const idx = intents.findIndex((i) => i.intentId === intentId);
  if (idx < 0) throw new Error(`Intent not found: ${intentId}`);
  const updated: IntentRecord = { ...intents[idx], ...patch };
  intents[idx] = updated;
  atomicWriteFile(intentsFile(stateDir), JSON.stringify(intents, null, 2));
  return updated;
}

/** Intents whose outcome is still unknown — the Item 6 reconciliation backlog. */
export function findPendingUnknown(stateDir: string): IntentRecord[] {
  return loadIntents(stateDir).filter((i) => i.status === 'unknown');
}

/**
 * Adapter implementing Item 1's IntentStore against the intent file.
 * Used by `executeTrade` in src/actions/rebalance.ts.
 */
export function createIntentStore(stateDir: string): IntentStore {
  return {
    updateOrder(intentId: string, order: NonNullable<IntentRecord['order']>): void {
      const existing = loadIntents(stateDir).find((i) => i.intentId === intentId);
      if (!existing) throw new Error(`Intent not found: ${intentId}`);
      updateIntent(stateDir, intentId, { order: { ...existing.order, ...order } });
    },
    updateSignature(intentId: string, signature: string): void {
      updateIntent(stateDir, intentId, { signature });
    },
    markAttempt(intentId: string, attemptId: string): void {
      const intent = loadIntents(stateDir).find((i) => i.intentId === intentId);
      if (!intent) throw new Error(`Intent not found: ${intentId}`);
      if (intent.approvalId) {
        if (isApprovalConsumed(stateDir, intent.approvalId)) {
          throw new Error(`Approval ${intent.approvalId} already consumed — refusing to broadcast intent ${intentId}`);
        }
        // ORDERING (D-P0-3 Policy B, fail-closed direction): consume
        // the approval FIRST, then mark the attempt. If the intent
        // update then fails, the approval is burned and the trade
        // aborts — the owner must issue a new approval. Never
        // broadcast after a consumed approval.
        consumeApproval(stateDir, intent.approvalId);
      }
      updateIntent(stateDir, intentId, {
        attempt: { attemptAt: new Date().toISOString(), attemptId },
        status: 'consumed',
      });
    },
    updateResult(
      intentId: string,
      result: { outcome: 'confirmed' | 'failed' | 'unknown' | 'expired_unresolved'; signature?: string; slot?: number; error?: string },
    ): void {
      const status: IntentRecord['status'] =
        result.outcome === 'confirmed'
          ? 'completed'
          : result.outcome === 'failed'
            ? 'failed'
            : 'unknown';
      updateIntent(stateDir, intentId, { result, status });
    },
  };
}
