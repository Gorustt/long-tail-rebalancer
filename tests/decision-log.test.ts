/**
 * Item 5 — decision log: new optional fields round-trip, fsync append,
 * and readAll stays fail-closed on an unparseable line.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DecisionLog, type LogEntry } from '../src/agent/decision-log';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-decision-log-'));
}

function baseEntry(): LogEntry {
  return {
    breakerTrips: [],
    decision: 'rebalance',
    details: {},
    execution: 'dry-run',
    mode: 'demo',
    reason: 'SOL drifted.',
    smartMoneySignals: [],
    timestamp: '2026-12-03T04:00:00.000Z',
    totalUsd: 1000,
    trades: [],
    txConfirmed: [],
    txOutcomes: [],
    txSignatures: [],
  };
}

test('append with new optional fields round-trips', () => {
  const dir = tmpDir();
  const log = new DecisionLog(dir);
  log.append({
    ...baseEntry(),
    approvalId: 'appr-1',
    chain: 'devnet',
    cycleId: 'p0-2026-12-03T04:00:00.000Z-abcdef',
    intentId: 'intent-p0-2026-12-03T04:00:00.000Z-abcdef-123456',
    recommendedExit: [{ asset: 'JUP', amountUsd: 10 }],
    requestId: 'req-1',
    riskScore: { level: 'NORMAL' },
    router: 'metis',
  });
  const entries = log.readAll();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].cycleId, 'p0-2026-12-03T04:00:00.000Z-abcdef');
  assert.equal(entries[0].chain, 'devnet');
  assert.equal(entries[0].requestId, 'req-1');
  assert.equal(entries[0].router, 'metis');
  assert.equal(entries[0].approvalId, 'appr-1');
  assert.equal(entries[0].intentId, 'intent-p0-2026-12-03T04:00:00.000Z-abcdef-123456');
  assert.deepEqual(entries[0].recommendedExit, [{ asset: 'JUP', amountUsd: 10 }]);
  assert.deepEqual(entries[0].riskScore, { level: 'NORMAL' });
});

test('append without the new fields still works (all optional)', () => {
  const dir = tmpDir();
  const log = new DecisionLog(dir);
  log.append(baseEntry());
  const entries = log.readAll();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].cycleId, undefined);
  assert.equal(entries[0].approvalId, undefined);
});

test('fsync path works: append then readAll sees both entries', () => {
  const dir = tmpDir();
  const log = new DecisionLog(dir);
  log.append(baseEntry());
  log.append({ ...baseEntry(), cycleId: 'p0-x', timestamp: '2026-12-03T04:05:00.000Z' });
  assert.equal(log.readAll().length, 2);
  // The bytes are on disk (not only in a buffer): a fresh reader sees them.
  const raw = fs.readFileSync(path.join(dir, 'decisions.jsonl'), 'utf-8').trim().split('\n');
  assert.equal(raw.length, 2);
  assert.equal((JSON.parse(raw[1]) as LogEntry).cycleId, 'p0-x');
});

test('readAll: unparseable line still throws (fail-closed audit trail)', () => {
  const dir = tmpDir();
  const log = new DecisionLog(dir);
  log.append(baseEntry());
  fs.appendFileSync(path.join(dir, 'decisions.jsonl'), '{broken json\n');
  assert.throws(() => log.readAll(), SyntaxError);
});

test('readAll: missing file -> []', () => {
  const log = new DecisionLog(tmpDir());
  assert.deepEqual(log.readAll(), []);
});
