/**
 * Item 5 — durable approval store (D-P0-3 Policy B).
 * Proves: lock -> consume is permanent, release only works while
 * locked, consumed approvals can never be re-locked or released.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { consumeApproval, isApprovalConsumed, lockApproval, releaseApproval } from '../src/agent/approval-store';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-approval-'));
}

test('lock -> consume -> isApprovalConsumed true', () => {
  const dir = tmpDir();
  assert.equal(isApprovalConsumed(dir, 'appr-1'), false);
  lockApproval(dir, 'appr-1', 'intent-1');
  assert.equal(isApprovalConsumed(dir, 'appr-1'), false);
  consumeApproval(dir, 'appr-1');
  assert.equal(isApprovalConsumed(dir, 'appr-1'), true);
});

test('consume twice -> throws; consume missing -> throws', () => {
  const dir = tmpDir();
  lockApproval(dir, 'appr-1', 'intent-1');
  consumeApproval(dir, 'appr-1');
  assert.throws(() => consumeApproval(dir, 'appr-1'), /already consumed/);
  assert.throws(() => consumeApproval(dir, 'appr-missing'), /not found/);
});

test('release a locked approval -> ok (state released)', () => {
  const dir = tmpDir();
  lockApproval(dir, 'appr-1', 'intent-1');
  releaseApproval(dir, 'appr-1');
  const records = JSON.parse(fs.readFileSync(path.join(dir, 'approvals.json'), 'utf-8')) as { approvalId: string; state: string }[];
  assert.equal(records.find((r) => r.approvalId === 'appr-1')?.state, 'released');
  assert.equal(isApprovalConsumed(dir, 'appr-1'), false);
  // A released approval may be locked again for a new intent.
  lockApproval(dir, 'appr-1', 'intent-2');
  assert.equal(isApprovalConsumed(dir, 'appr-1'), false);
});

test('release a consumed approval -> throws', () => {
  const dir = tmpDir();
  lockApproval(dir, 'appr-1', 'intent-1');
  consumeApproval(dir, 'appr-1');
  assert.throws(() => releaseApproval(dir, 'appr-1'), /consumed/);
  assert.equal(isApprovalConsumed(dir, 'appr-1'), true);
});

test('lock an already-consumed approval -> throws', () => {
  const dir = tmpDir();
  lockApproval(dir, 'appr-1', 'intent-1');
  consumeApproval(dir, 'appr-1');
  assert.throws(() => lockApproval(dir, 'appr-1', 'intent-2'), /already consumed/);
});

test('re-locking the same approval for the same intent while locked is a no-op', () => {
  const dir = tmpDir();
  lockApproval(dir, 'appr-1', 'intent-1');
  lockApproval(dir, 'appr-1', 'intent-1'); // must not throw
  const records = JSON.parse(fs.readFileSync(path.join(dir, 'approvals.json'), 'utf-8')) as unknown[];
  assert.equal(records.length, 1);
});

test('locking a locked approval for a different intent -> throws', () => {
  const dir = tmpDir();
  lockApproval(dir, 'appr-1', 'intent-1');
  assert.throws(() => lockApproval(dir, 'appr-1', 'intent-2'), /already locked/);
});

test('missing record -> isApprovalConsumed false, release no-op', () => {
  const dir = tmpDir();
  assert.equal(isApprovalConsumed(dir, 'appr-nope'), false);
  releaseApproval(dir, 'appr-nope'); // must not throw
  assert.equal(fs.existsSync(path.join(dir, 'approvals.json')), false);
});
