/**
 * Fix 1 support — persistent agent state (state.json).
 * Proves the fail-closed contract: a missing/corrupt state file never
 * yields a "due now" DCA, and the schedule round-trips through disk.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { defaultState, loadAgentState, saveAgentState } from '../src/agent/state';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-state-'));
}

test('loadAgentState: missing file -> stateKnown=false, lastDcaAtMs=null (fail closed)', () => {
  const dir = tmpDir();
  const { state, stateKnown } = loadAgentState(dir);
  assert.equal(stateKnown, false);
  assert.equal(state.lastDcaAtMs, null);
  assert.equal(state.version, 1);
});

test('save/load round-trip preserves the DCA clock and last confirmed tx', () => {
  const dir = tmpDir();
  const s = defaultState();
  s.lastDcaAtMs = 1_800_000_000_000;
  s.lastTxSignature = 'sigABC';
  s.lastActionAt = '2026-12-01T00:00:00.000Z';
  saveAgentState(dir, s);
  const { state, stateKnown } = loadAgentState(dir);
  assert.equal(stateKnown, true);
  assert.equal(state.lastDcaAtMs, 1_800_000_000_000);
  assert.equal(state.lastTxSignature, 'sigABC');
  assert.equal(state.lastActionAt, '2026-12-01T00:00:00.000Z');
});

test('loadAgentState: corrupt JSON -> stateKnown=false, defaults (never crashes the loop)', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'state.json'), '{not json');
  const { state, stateKnown } = loadAgentState(dir);
  assert.equal(stateKnown, false);
  assert.equal(state.lastDcaAtMs, null);
});

test('loadAgentState: legacy state without lastDcaAtMs -> null (anchor path, not "due")', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ lastCycle: '2026-12-01T00:00:00.000Z', version: 1 }));
  const { state, stateKnown } = loadAgentState(dir);
  assert.equal(stateKnown, true);
  assert.equal(state.lastDcaAtMs, null);
});
