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
import { atomicWriteFile, cycleGapAlarm, defaultState, generateCycleId, loadAgentState, saveAgentState } from '../src/agent/state';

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

// --- Item 5: atomic persistence, new fields, cycle ids, gap alarm ---

test('save/load round-trip preserves the Item 5 fields', () => {
  const dir = tmpDir();
  const s = defaultState();
  s.lastCycleId = 'p0-2026-12-03T00:00:00.000Z-abcdef';
  s.cycleSeq = 7;
  s.pendingUnknownTx = ['intent-a', 'intent-b'];
  s.lastScheduledCycle = '2026-12-03T00:00:00.000Z';
  saveAgentState(dir, s);
  const { state, stateKnown } = loadAgentState(dir);
  assert.equal(stateKnown, true);
  assert.equal(state.lastCycleId, 'p0-2026-12-03T00:00:00.000Z-abcdef');
  assert.equal(state.cycleSeq, 7);
  assert.deepEqual(state.pendingUnknownTx, ['intent-a', 'intent-b']);
  assert.equal(state.lastScheduledCycle, '2026-12-03T00:00:00.000Z');
});

test('defaultState includes cycleSeq 0 and an empty pendingUnknownTx', () => {
  const s = defaultState();
  assert.equal(s.cycleSeq, 0);
  assert.deepEqual(s.pendingUnknownTx, []);
});

test('loadAgentState: legacy state without Item 5 fields gets defaults', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ lastDcaAtMs: 123, version: 1 }));
  const { state, stateKnown } = loadAgentState(dir);
  assert.equal(stateKnown, true);
  assert.equal(state.cycleSeq, 0);
  assert.deepEqual(state.pendingUnknownTx, []);
  assert.equal(state.lastCycleId, undefined);
  assert.equal(state.lastScheduledCycle, undefined);
});

test('generateCycleId: format p0-<ISO ms>-<6 lowercase hex> and unique', () => {
  const nowMs = Date.parse('2026-12-03T04:00:00.000Z');
  const id = generateCycleId(nowMs);
  assert.match(id, /^p0-2026-12-03T04:00:00\.000Z-[0-9a-f]{6}$/);
  const ids = new Set(Array.from({ length: 100 }, () => generateCycleId(nowMs)));
  assert.equal(ids.size, 100);
});

test('cycleGapAlarm: no lastScheduledCycle -> no alarm', () => {
  const { alarm, gapMs } = cycleGapAlarm(defaultState(), Date.now());
  assert.equal(alarm, false);
  assert.equal(gapMs, null);
});

test('cycleGapAlarm: gap 16 min -> alarm; gap 14 min -> no alarm', () => {
  const nowMs = Date.parse('2026-12-03T04:00:00.000Z');
  const s16 = defaultState();
  s16.lastScheduledCycle = new Date(nowMs - 16 * 60 * 1000).toISOString();
  assert.equal(cycleGapAlarm(s16, nowMs).alarm, true);
  assert.equal(cycleGapAlarm(s16, nowMs).gapMs, 16 * 60 * 1000);
  const s14 = defaultState();
  s14.lastScheduledCycle = new Date(nowMs - 14 * 60 * 1000).toISOString();
  assert.equal(cycleGapAlarm(s14, nowMs).alarm, false);
  // Exactly 15 minutes is not an alarm (alarm is strictly greater).
  const s15 = defaultState();
  s15.lastScheduledCycle = new Date(nowMs - 15 * 60 * 1000).toISOString();
  assert.equal(cycleGapAlarm(s15, nowMs).alarm, false);
});

test('atomicWriteFile leaves no tmp files behind and survives a torn write', () => {
  const dir = tmpDir();
  const s = defaultState();
  s.cycleSeq = 3;
  saveAgentState(dir, s);
  // Simulate a crash mid-write: a partial tmp file next to state.json.
  fs.writeFileSync(path.join(dir, '.state.json.tmp-99999-abc'), '{"cycleSeq": 999, "lastDcaAt');
  const { state, stateKnown } = loadAgentState(dir);
  assert.equal(stateKnown, true);
  assert.equal(state.cycleSeq, 3);
  // A second save overwrites cleanly and leaves no tmp files.
  s.cycleSeq = 4;
  saveAgentState(dir, s);
  const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp-'));
  assert.deepEqual(leftovers, ['.state.json.tmp-99999-abc']); // only our planted torn file remains
  assert.equal(loadAgentState(dir).state.cycleSeq, 4);
});

test('atomicWriteFile: direct write leaves no tmp files behind', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sub', 'data.txt');
  atomicWriteFile(file, 'hello');
  assert.equal(fs.readFileSync(file, 'utf-8'), 'hello');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'sub')), ['data.txt']);
});
