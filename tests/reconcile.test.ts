/**
 * Item 6 — RPC reconciliation tests (fake RPC, no network).
 *
 * Covers: confirmed via receipt / via finalized status, failed via
 * receipt meta.err / via status err, expired_unresolved (null reads
 * past LVBH + margin on >= 2 distinct heights), unknown when not yet
 * expired / when all RPC calls throw / when only 'processed' is seen,
 * searchTransactionHistory: true always passed, marginBlocks 20/10,
 * maxChecks bound, and the >= 2 distinct-heights requirement.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { marginBlocks, reconcileTransaction, type RpcLike } from '../src/solana/reconcile';

type StatusValue = { confirmationStatus: string | null; err: unknown; slot: number } | null;
type ReceiptValue = { meta?: { err?: unknown } | null; slot?: number } | null;

interface FakeScript {
  heights?: Array<number | Error>;
  statuses?: Array<StatusValue | Error>;
  receipts?: Array<ReceiptValue | Error>;
}

/**
 * Fake RPC: each call consumes the next scripted entry (repeating the
 * last one when the script runs out). Records every opts object
 * passed to getSignatureStatuses so tests can assert
 * searchTransactionHistory: true.
 */
function makeFakeRpc(script: FakeScript = {}): { rpc: RpcLike; seenStatusOpts: unknown[] } {
  const seenStatusOpts: unknown[] = [];
  let h = 0;
  let s = 0;
  let r = 0;
  const pick = <T>(arr: Array<T | Error> | undefined, i: number, fallback: T): T => {
    if (!arr || arr.length === 0) return fallback;
    const v = arr[Math.min(i, arr.length - 1)];
    if (v instanceof Error) throw v;
    return v as T;
  };
  const rpc: RpcLike = {
    getBlockHeight: async () => pick<number>(script.heights, h++, 100),
    getSignatureStatuses: async (_sigs: string[], opts?: { searchTransactionHistory?: boolean }) => {
      seenStatusOpts.push(opts);
      return { value: [pick<StatusValue>(script.statuses, s++, null)] };
    },
    getTransaction: async () => pick<ReceiptValue>(script.receipts, r++, null),
  };
  return { rpc, seenStatusOpts };
}

test('reconcile: confirmed via receipt (meta.err null), with slot', async () => {
  const { rpc } = makeFakeRpc({
    heights: [100],
    receipts: [{ meta: { err: null }, slot: 42 }],
    statuses: [null],
  });
  const res = await reconcileTransaction(rpc, 'sig1', 90, { pollIntervalMs: 0 });
  assert.equal(res.outcome, 'confirmed');
  assert.equal(res.slot, 42);
  assert.equal(res.checks.length, 1);
});

test('reconcile: confirmed via finalized status when no receipt', async () => {
  const { rpc } = makeFakeRpc({
    heights: [100],
    receipts: [null],
    statuses: [{ confirmationStatus: 'finalized', err: null, slot: 9 }],
  });
  const res = await reconcileTransaction(rpc, 'sig1', 90, { pollIntervalMs: 0 });
  assert.equal(res.outcome, 'confirmed');
  assert.equal(res.slot, 9);
});

test('reconcile: failed via receipt meta.err', async () => {
  const { rpc } = makeFakeRpc({
    heights: [100],
    receipts: [{ meta: { err: 'InstructionError' }, slot: 11 }],
    statuses: [null],
  });
  const res = await reconcileTransaction(rpc, 'sig1', 90, { pollIntervalMs: 0 });
  assert.equal(res.outcome, 'failed');
  assert.equal(res.slot, 11);
  assert.match(res.error ?? '', /meta\.err/);
});

test('reconcile: failed via status err (no receipt)', async () => {
  const { rpc } = makeFakeRpc({
    heights: [100],
    receipts: [null],
    statuses: [{ confirmationStatus: 'confirmed', err: 'SomeError', slot: 7 }],
  });
  const res = await reconcileTransaction(rpc, 'sig1', 90, { pollIntervalMs: 0 });
  assert.equal(res.outcome, 'failed');
  assert.equal(res.slot, 7);
});

test('reconcile: expired_unresolved — null reads past LVBH+margin on >= 2 distinct heights', async () => {
  const { rpc } = makeFakeRpc({
    heights: [1015, 1025],
    receipts: [null],
    statuses: [null],
  });
  const res = await reconcileTransaction(rpc, 'sig1', 1000, { marginBlocks: 20, pollIntervalMs: 0 });
  assert.equal(res.outcome, 'expired_unresolved');
  assert.equal(res.checks.length, 2);
  assert.deepEqual(
    res.checks.map((c) => c.blockHeight),
    [1015, 1025],
    'checks recorded on two different block heights',
  );
  assert.match(res.error ?? '', /NOT proof/i, 'expired is an operational conclusion, not proof');
  assert.match(res.error ?? '', /never as failed/i);
});

test('reconcile: expired needs >= 2 DISTINCT heights — same height twice stays unknown', async () => {
  const { rpc } = makeFakeRpc({
    heights: [1025, 1025],
    receipts: [null],
    statuses: [null],
  });
  const res = await reconcileTransaction(rpc, 'sig1', 1000, { marginBlocks: 20, maxChecks: 2, pollIntervalMs: 0 });
  assert.equal(res.outcome, 'unknown', 'one distinct height is not enough for expired_unresolved');
  assert.notEqual(res.outcome, 'expired_unresolved');
});

test('reconcile: unknown when not yet expired (height <= LVBH+margin) — RPC null is not failure', async () => {
  const { rpc } = makeFakeRpc({
    heights: [1010, 1011, 1012],
    receipts: [null],
    statuses: [null],
  });
  const res = await reconcileTransaction(rpc, 'sig1', 1000, { marginBlocks: 20, maxChecks: 3, pollIntervalMs: 0 });
  assert.equal(res.outcome, 'unknown');
  assert.notEqual(res.outcome, 'failed', 'RPC null must never be read as failed');
  assert.equal(res.checks.length, 3);
});

test('reconcile: unknown when all RPC calls throw', async () => {
  const boom = new Error('RPC down');
  const { rpc } = makeFakeRpc({
    heights: [boom, boom],
    receipts: [boom, boom],
    statuses: [boom, boom],
  });
  const res = await reconcileTransaction(rpc, 'sig1', 1000, { maxChecks: 2, pollIntervalMs: 0 });
  assert.equal(res.outcome, 'unknown');
  assert.equal(res.checks.length, 2);
  assert.ok(res.checks.every((c) => c.error !== undefined), 'each check records the RPC error');
  assert.match(res.error ?? '', /unknown/i);
});

test("reconcile: 'processed' status is NEVER sufficient — keeps polling, ends unknown", async () => {
  const { rpc } = makeFakeRpc({
    heights: [100, 101, 102],
    receipts: [null],
    statuses: [{ confirmationStatus: 'processed', err: null, slot: 5 }],
  });
  const res = await reconcileTransaction(rpc, 'sig1', 90, { maxChecks: 3, pollIntervalMs: 0 });
  assert.equal(res.outcome, 'unknown');
  assert.notEqual(res.outcome, 'confirmed');
  assert.equal(res.checks.length, 3);
  assert.ok(res.checks.every((c) => c.status === 'processed'));
});

test('reconcile: getSignatureStatuses ALWAYS called with searchTransactionHistory: true', async () => {
  const { rpc, seenStatusOpts } = makeFakeRpc({
    heights: [100],
    receipts: [{ meta: { err: null }, slot: 1 }],
    statuses: [null],
  });
  await reconcileTransaction(rpc, 'sig1', 90, { pollIntervalMs: 0 });
  assert.equal(seenStatusOpts.length, 1);
  assert.deepEqual(seenStatusOpts[0], { searchTransactionHistory: true });
});

test('marginBlocks: 20 for a single RPC, 10 for two or more', () => {
  assert.equal(marginBlocks(0), 20);
  assert.equal(marginBlocks(1), 20);
  assert.equal(marginBlocks(2), 10);
  assert.equal(marginBlocks(5), 10);
});

test('reconcile: maxChecks bound respected', async () => {
  const { rpc } = makeFakeRpc({
    heights: [100, 101, 102, 103, 104, 105],
    receipts: [null],
    statuses: [null],
  });
  const res = await reconcileTransaction(rpc, 'sig1', 90, { maxChecks: 4, pollIntervalMs: 0 });
  assert.equal(res.outcome, 'unknown');
  assert.equal(res.checks.length, 4, 'exactly maxChecks checks, no more');
});

test('reconcile: a throwing getTransaction does not block a confirming status', async () => {
  const { rpc } = makeFakeRpc({
    heights: [100],
    receipts: [new Error('tx fetch failed')],
    statuses: [{ confirmationStatus: 'confirmed', err: null, slot: 3 }],
  });
  const res = await reconcileTransaction(rpc, 'sig1', 90, { pollIntervalMs: 0 });
  assert.equal(res.outcome, 'confirmed');
  assert.equal(res.slot, 3);
  assert.match(res.checks[0].error ?? '', /getTransaction/);
});
