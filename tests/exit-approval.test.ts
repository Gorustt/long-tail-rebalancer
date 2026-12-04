/**
 * Item 2 (Circuit Breaker / D4 recommendedExit + EXIT_APPROVED) —
 * exit-approval tests: load (missing / valid / malformed / bad entries)
 * and matchApprovedExit (happy path + every fail-closed rule).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadApprovedExits, matchApprovedExit, ApprovedExit, RecommendedExit } from '../src/agent/exit-approval';

const NOW = 1_800_000_000_000; // fixed "now" for deterministic expiry checks
const iso = (ms: number): string => new Date(ms).toISOString();
const HOUR = 3_600_000;

function writeTmp(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-approval-'));
  const file = path.join(dir, 'approved-exits.json');
  fs.writeFileSync(file, content);
  return file;
}

function exit(over: Partial<RecommendedExit> = {}): RecommendedExit {
  return {
    amountUsd: 50,
    asset: 'SOL',
    breakerSignal: 'Price fell -50% in 1h (threshold -40%).',
    createdAt: iso(NOW),
    cycleId: 'cycle-test-1',
    expiresAt: iso(NOW + 24 * HOUR),
    reason: 'Circuit breaker tripped: Price fell -50% in 1h (threshold -40%).',
    ...over,
  };
}

function approval(over: Partial<ApprovedExit> = {}): ApprovedExit {
  return {
    asset: 'SOL',
    createdAt: iso(NOW),
    expiresAt: iso(NOW + 24 * HOUR),
    id: 'EXIT-1',
    maxAmountUsd: 100,
    reason: 'Circuit breaker tripped',
    ...over,
  };
}

test('loadApprovedExits: missing file => [] (no approvals = fail-closed)', () => {
  assert.deepEqual(loadApprovedExits(path.join(os.tmpdir(), 'does-not-exist-approved-exits.json')), []);
});

test('loadApprovedExits: valid file => entries', () => {
  const file = writeTmp(JSON.stringify([approval(), approval({ asset: 'JUP', id: 'EXIT-2' })]));
  const loaded = loadApprovedExits(file);
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0].id, 'EXIT-1');
  assert.equal(loaded[1].asset, 'JUP');
});

test('loadApprovedExits: the shipped example file loads as one do-not-use entry', () => {
  const loaded = loadApprovedExits(path.join(__dirname, '..', '..', 'config', 'approved-exits.example.json'));
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].id, 'EXAMPLE-DO-NOT-USE');
});

test('loadApprovedExits: malformed JSON => throws', () => {
  assert.throws(() => loadApprovedExits(writeTmp('{not json')), /not valid JSON/);
  assert.throws(() => loadApprovedExits(writeTmp('{"id": "not-an-array"}')), /must contain a JSON array/);
});

test('loadApprovedExits: entries with missing/malformed fields => skipped, valid ones kept', () => {
  const file = writeTmp(
    JSON.stringify([
      approval(),
      { asset: 'SOL', maxAmountUsd: 100, reason: '', createdAt: iso(NOW), expiresAt: iso(NOW + HOUR) }, // missing id
      { id: 'BAD-2', asset: 'SOL', reason: '', createdAt: iso(NOW), expiresAt: iso(NOW + HOUR) }, // missing maxAmountUsd
      { id: 'BAD-3', asset: 'SOL', maxAmountUsd: '100', reason: '', createdAt: iso(NOW), expiresAt: iso(NOW + HOUR) }, // maxAmountUsd wrong type
      { id: 'BAD-4', asset: 'SOL', maxAmountUsd: 100, createdAt: iso(NOW), expiresAt: iso(NOW + HOUR) }, // missing reason
      null,
      'not-an-object',
    ]),
  );
  const loaded = loadApprovedExits(file);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].id, 'EXIT-1');
});

test('matchApprovedExit: happy path returns the approval', () => {
  assert.equal(matchApprovedExit(exit(), [approval()], NOW)?.id, 'EXIT-1');
});

test('matchApprovedExit: returns the FIRST matching approval', () => {
  const first = approval({ id: 'EXIT-FIRST' });
  const second = approval({ id: 'EXIT-SECOND' });
  assert.equal(matchApprovedExit(exit(), [first, second], NOW)?.id, 'EXIT-FIRST');
});

test('matchApprovedExit: asset mismatch => null', () => {
  assert.equal(matchApprovedExit(exit(), [approval({ asset: 'JUP' })], NOW), null);
});

test('matchApprovedExit: amount over max => null; amount exactly at max matches', () => {
  assert.equal(matchApprovedExit(exit({ amountUsd: 100.01 }), [approval()], NOW), null);
  assert.equal(matchApprovedExit(exit({ amountUsd: 100 }), [approval()], NOW)?.id, 'EXIT-1');
});

test('matchApprovedExit: approval expired => null; approval expiring exactly now => null', () => {
  assert.equal(matchApprovedExit(exit(), [approval({ expiresAt: iso(NOW - 1) })], NOW), null);
  assert.equal(matchApprovedExit(exit(), [approval({ expiresAt: iso(NOW) })], NOW), null);
});

test('matchApprovedExit: recommendation expired (A3 24h) => null', () => {
  assert.equal(matchApprovedExit(exit({ expiresAt: iso(NOW - 1) }), [approval()], NOW), null);
  assert.equal(matchApprovedExit(exit({ expiresAt: iso(NOW) }), [approval()], NOW), null);
});

test('matchApprovedExit: bad timestamp on either side => null (fail-closed)', () => {
  assert.equal(matchApprovedExit(exit(), [approval({ expiresAt: 'not-a-date' })], NOW), null);
  assert.equal(matchApprovedExit(exit({ expiresAt: 'garbage' }), [approval()], NOW), null);
  assert.equal(matchApprovedExit(exit(), [approval({ expiresAt: '' })], NOW), null);
});

test('matchApprovedExit: reason substring rule', () => {
  // Approval reason is a substring of the exit reason => match.
  assert.equal(matchApprovedExit(exit(), [approval({ reason: 'Circuit breaker tripped' })], NOW)?.id, 'EXIT-1');
  // Approval reason NOT in the exit reason => no match.
  assert.equal(matchApprovedExit(exit(), [approval({ reason: 'whale dump' })], NOW), null);
  // Empty approval reason matches any exit reason.
  assert.equal(matchApprovedExit(exit(), [approval({ reason: '' })], NOW)?.id, 'EXIT-1');
});

test('matchApprovedExit: no approvals => null (fail-closed)', () => {
  assert.equal(matchApprovedExit(exit(), [], NOW), null);
});
