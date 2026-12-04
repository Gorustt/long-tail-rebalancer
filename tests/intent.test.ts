/**
 * Item 5 — intent records (Stage A–E) + IntentStore adapter.
 * Proves: create/persist/load round-trip, stage updates, UNKNOWN
 * tracking, approval consumption ordering in markAttempt, and that
 * signed transaction bytes are never persisted.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createIntent, createIntentStore, findPendingUnknown, loadIntents, persistIntent, updateIntent } from '../src/agent/intent';
import { lockApproval } from '../src/agent/approval-store';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-intent-'));
}

function baseInput(cycleId = 'p0-2026-12-03T04:00:00.000Z-abcdef') {
  return {
    amountRaw: '1000000',
    cycleId,
    fromMint: 'So11111111111111111111111111111111111111112',
    kind: 'rebalance' as const,
    reason: 'SOL 12pp over target.',
    toMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  };
}

test('createIntent defaults: intent-<cycleId>-<6 hex>, createdAt now, status locked', () => {
  const intent = createIntent(baseInput());
  assert.match(intent.intentId, /^intent-p0-2026-12-03T04:00:00\.000Z-abcdef-[0-9a-f]{6}$/);
  assert.equal(intent.status, 'locked');
  assert.ok(!Number.isNaN(Date.parse(intent.createdAt)));
});

test('create/persist/load round-trip; upsert by intentId', () => {
  const dir = tmpDir();
  const intent = createIntent(baseInput());
  persistIntent(dir, intent);
  const loaded = loadIntents(dir);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].intentId, intent.intentId);
  assert.equal(loaded[0].status, 'locked');
  // Upsert: same id replaces, does not duplicate.
  persistIntent(dir, { ...intent, reason: 'updated reason' });
  const reloaded = loadIntents(dir);
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].reason, 'updated reason');
});

test('loadIntents: missing file -> []', () => {
  assert.deepEqual(loadIntents(tmpDir()), []);
});

test('updateIntent: Stage B/C/D/E fields', () => {
  const dir = tmpDir();
  const intent = createIntent(baseInput());
  persistIntent(dir, intent);
  const withOrder = updateIntent(dir, intent.intentId, {
    order: { lastValidBlockHeight: 12345, outAmount: '990000', requestId: 'req-1', router: 'metis', unsignedTxBase64: 'AAAA' },
  });
  assert.equal(withOrder.order?.router, 'metis');
  assert.equal(withOrder.order?.requestId, 'req-1');
  const withSig = updateIntent(dir, intent.intentId, { signature: 'sigXYZ' });
  assert.equal(withSig.signature, 'sigXYZ');
  const withAttempt = updateIntent(dir, intent.intentId, { attempt: { attemptAt: '2026-12-03T04:00:01.000Z', attemptId: 'attempt-req-1' }, status: 'consumed' });
  assert.equal(withAttempt.status, 'consumed');
  const done = updateIntent(dir, intent.intentId, { result: { outcome: 'confirmed', signature: 'sigXYZ', slot: 999 }, status: 'completed' });
  assert.equal(done.status, 'completed');
  assert.equal(done.result?.outcome, 'confirmed');
});

test('updateIntent: unknown id -> throws', () => {
  assert.throws(() => updateIntent(tmpDir(), 'intent-nope', { status: 'failed' }), /Intent not found/);
});

test('findPendingUnknown: only status unknown', () => {
  const dir = tmpDir();
  const a = createIntent(baseInput());
  const b = createIntent({ ...baseInput(), reason: 'second' });
  const c = createIntent({ ...baseInput(), reason: 'third' });
  persistIntent(dir, a);
  persistIntent(dir, b);
  persistIntent(dir, c);
  updateIntent(dir, a.intentId, { result: { outcome: 'unknown', signature: 'sigA' }, status: 'unknown' });
  updateIntent(dir, b.intentId, { result: { outcome: 'confirmed', signature: 'sigB' }, status: 'completed' });
  const pending = findPendingUnknown(dir);
  assert.deepEqual(pending.map((i) => i.intentId), [a.intentId]);
});

test('createIntentStore adapter: updateOrder -> updateSignature -> markAttempt (consumes approval) -> updateResult unknown', () => {
  const dir = tmpDir();
  const intent = createIntent({ ...baseInput(), approvalId: 'appr-1' });
  persistIntent(dir, intent);
  lockApproval(dir, 'appr-1', intent.intentId);
  const store = createIntentStore(dir);
  store.updateOrder(intent.intentId, { lastValidBlockHeight: 777, outAmount: '500', requestId: 'req-9', router: 'dflow' });
  let loaded = loadIntents(dir)[0];
  assert.equal(loaded.order?.router, 'dflow');
  assert.equal(loaded.status, 'locked'); // Stage B does not change status
  store.updateSignature(intent.intentId, 'sigSTORE');
  loaded = loadIntents(dir)[0];
  assert.equal(loaded.signature, 'sigSTORE');
  store.markAttempt(intent.intentId, 'attempt-req-9');
  loaded = loadIntents(dir)[0];
  assert.equal(loaded.status, 'consumed');
  assert.equal(loaded.attempt?.attemptId, 'attempt-req-9');
  // Approval was consumed by markAttempt.
  const approvals = JSON.parse(fs.readFileSync(path.join(dir, 'approvals.json'), 'utf-8')) as { approvalId: string; state: string }[];
  assert.equal(approvals.find((a) => a.approvalId === 'appr-1')?.state, 'consumed');
  store.updateResult(intent.intentId, { outcome: 'unknown', signature: 'sigSTORE' });
  loaded = loadIntents(dir)[0];
  assert.equal(loaded.status, 'unknown');
  assert.equal(loaded.result?.outcome, 'unknown');
  assert.deepEqual(findPendingUnknown(dir).map((i) => i.intentId), [intent.intentId]);
});

test('createIntentStore: updateOrder merges with the existing order', () => {
  const dir = tmpDir();
  const intent = createIntent(baseInput());
  persistIntent(dir, intent);
  const store = createIntentStore(dir);
  store.updateOrder(intent.intentId, { dryRun: true, lastValidBlockHeight: 0, outAmount: '10', requestId: 'mock-order', router: 'metis' });
  store.updateOrder(intent.intentId, { lastValidBlockHeight: 5, outAmount: '11', requestId: 'mock-order', router: 'metis' });
  const loaded = loadIntents(dir)[0];
  assert.equal(loaded.order?.dryRun, true); // merged, not replaced
  assert.equal(loaded.order?.outAmount, '11');
});

test('createIntentStore: markAttempt with an already-consumed approval -> throws', () => {
  const dir = tmpDir();
  const intent = createIntent({ ...baseInput(), approvalId: 'appr-2' });
  persistIntent(dir, intent);
  lockApproval(dir, 'appr-2', intent.intentId);
  const store = createIntentStore(dir);
  store.markAttempt(intent.intentId, 'attempt-1');
  assert.equal(loadIntents(dir)[0].status, 'consumed');
  // A second attempt on the same (now consumed) approval must abort.
  assert.throws(() => store.markAttempt(intent.intentId, 'attempt-2'), /already consumed/);
});

test('createIntentStore: updateResult outcome mapping', () => {
  const dir = tmpDir();
  const cases: { outcome: 'confirmed' | 'failed' | 'unknown' | 'expired_unresolved'; status: string }[] = [
    { outcome: 'confirmed', status: 'completed' },
    { outcome: 'failed', status: 'failed' },
    { outcome: 'unknown', status: 'unknown' },
    { outcome: 'expired_unresolved', status: 'unknown' },
  ];
  for (const c of cases) {
    const intent = createIntent({ ...baseInput(), reason: c.outcome });
    persistIntent(dir, intent);
    createIntentStore(dir).updateResult(intent.intentId, { outcome: c.outcome });
    assert.equal(loadIntents(dir).find((i) => i.intentId === intent.intentId)?.status, c.status);
  }
});

test('adapter never writes signed bytes: intents.json contains no signedTx field', () => {
  const dir = tmpDir();
  const intent = createIntent(baseInput());
  persistIntent(dir, intent);
  const store = createIntentStore(dir);
  store.updateOrder(intent.intentId, { lastValidBlockHeight: 1, outAmount: '1', requestId: 'r', router: 'metis', unsignedTxBase64: 'AAAA' });
  store.updateSignature(intent.intentId, 'sig1');
  store.markAttempt(intent.intentId, 'a1');
  store.updateResult(intent.intentId, { outcome: 'unknown', signature: 'sig1' });
  const raw = fs.readFileSync(path.join(dir, 'intents.json'), 'utf-8');
  // Match a real "signedTx" JSON key — NOT the substring inside
  // "unsignedTxBase64" (which is allowed: Stage B unsigned bytes).
  assert.ok(!/"signedTx"\s*:/.test(raw), 'intents.json must never contain a signedTx field');
  assert.ok(raw.includes('unsignedTxBase64')); // unsigned bytes ARE allowed (Stage B)
});
