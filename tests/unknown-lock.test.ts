/**
 * Item 6 — UNKNOWN lock tests (D-P0-3 correction B).
 *
 * The lock matches on kind + fromMint + toMint ONLY — never on
 * approvalId or cycleId. A new approval for the same pair does not
 * lift it; a different pair or a different kind is not blocked; the
 * lock lifts only once the pending intent resolves.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createIntent, createIntentStore, persistIntent, updateIntent } from '../src/agent/intent';
import { findBlockingUnknown, hasPendingUnknown } from '../src/agent/unknown-lock';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-unknown-lock-'));
}

/** Persist an intent with status 'unknown' (pending reconciliation). */
function seedUnknown(
  dir: string,
  overrides: Partial<{ kind: 'rebalance' | 'dca' | 'exit'; fromMint: string; toMint: string; approvalId: string }> = {},
) {
  const intent = {
    ...createIntent({
      amountRaw: '1000000',
      approvalId: overrides.approvalId,
      cycleId: 'p0-test',
      fromMint: overrides.fromMint ?? SOL,
      kind: overrides.kind ?? 'rebalance',
      reason: 'test',
      toMint: overrides.toMint ?? USDC,
    }),
    status: 'unknown' as const,
  };
  persistIntent(dir, intent);
  return intent;
}

test('unknown-lock: blocks same kind + same mint pair', () => {
  const dir = tmpDir();
  const pending = seedUnknown(dir);
  const blocker = findBlockingUnknown(dir, { fromMint: SOL, kind: 'rebalance', toMint: USDC });
  assert.ok(blocker, 'same kind+pair must be blocked');
  assert.equal(blocker.intentId, pending.intentId);
  assert.equal(hasPendingUnknown(dir), true);
});

test('unknown-lock: allows a different pair (different toMint)', () => {
  const dir = tmpDir();
  seedUnknown(dir);
  assert.equal(findBlockingUnknown(dir, { fromMint: SOL, kind: 'rebalance', toMint: JUP }), null);
});

test('unknown-lock: allows a different kind on the same pair', () => {
  const dir = tmpDir();
  seedUnknown(dir);
  assert.equal(findBlockingUnknown(dir, { fromMint: SOL, kind: 'dca', toMint: USDC }), null);
});

test('unknown-lock: allows when no pending unknown exists', () => {
  const dir = tmpDir();
  assert.equal(findBlockingUnknown(dir, { fromMint: SOL, kind: 'rebalance', toMint: USDC }), null);
  assert.equal(hasPendingUnknown(dir), false);
  // A locked (not unknown) intent does not block either.
  const intent = createIntent({
    amountRaw: '1000000',
    cycleId: 'p0-test',
    fromMint: SOL,
    kind: 'rebalance',
    reason: 'test',
    toMint: USDC,
  });
  persistIntent(dir, intent);
  assert.equal(findBlockingUnknown(dir, { fromMint: SOL, kind: 'rebalance', toMint: USDC }), null);
  assert.equal(hasPendingUnknown(dir), false);
});

test('unknown-lock: allows after the unknown resolves (intent completed)', () => {
  const dir = tmpDir();
  const pending = seedUnknown(dir);
  const store = createIntentStore(dir);
  store.updateResult(pending.intentId, { outcome: 'confirmed', signature: 'sigX' });
  assert.equal(findBlockingUnknown(dir, { fromMint: SOL, kind: 'rebalance', toMint: USDC }), null);
  assert.equal(hasPendingUnknown(dir), false);
});

test('unknown-lock: a NEW approval does not lift the lock (correction B — never scoped to approvalId)', () => {
  const dir = tmpDir();
  // Pending unknown tied to approval 'appr-old'; the candidate carries
  // no approvalId at all (by design) — the lock still blocks.
  seedUnknown(dir, { approvalId: 'appr-old' });
  const blocker = findBlockingUnknown(dir, { fromMint: SOL, kind: 'rebalance', toMint: USDC });
  assert.ok(blocker, 'a fresh approval for the same pair must NOT bypass the lock');
  assert.equal(blocker.approvalId, 'appr-old');
});

test('unknown-lock: hasPendingUnknown true with a pending unknown, false once it fails', () => {
  const dir = tmpDir();
  assert.equal(hasPendingUnknown(dir), false);
  const pending = seedUnknown(dir);
  assert.equal(hasPendingUnknown(dir), true);
  updateIntent(dir, pending.intentId, { status: 'failed' });
  assert.equal(hasPendingUnknown(dir), false);
});
