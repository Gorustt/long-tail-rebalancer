/**
 * Meme Radar history — Stage 3 tests (Gate 1, Part A).
 *
 * Covers: the lock guard, staging (write/read/checksum/delete), the
 * cycle flow (runCycle incl. resume + crash recovery), the retry
 * (retryCycle: verify-only, resume, payload-copy recovery,
 * abort cases), and the flock wrapper script (run-radar-locked.sh).
 * All history lives in a temp dir; the live radar is never run.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn } from 'node:child_process';
import {
  EMPTY_HASH,
  LOCK_GUARD_ENV,
  requireLockGuard,
  writeStaging,
  readStaging,
  deleteStaging,
  stagingPath,
  validatePayload,
  writeLatestSnapshot,
  readLatestSnapshot,
  latestSnapshotPath,
  findCycle,
  lastSnapshotCycle,
  checkSnapshotConsistency,
  runCycle,
  retryCycle,
  historyCheck,
  dayFilePath,
  appendLines,
} from '../src/intelligence/history';
import { validateSnapshot } from '../src/intelligence/snapshot';
import type { ObservationRecord, ScoreRecord, CyclePayload } from '../src/intelligence/history';
import type { RadarSnapshot, ScoredToken } from '../src/intelligence/types';

const RUN = 'radar-2026-12-02T10:00:00.000Z-abcdef';
const STARTED_AT = '2026-12-02T10:00:00.000Z';
const OBSERVED_AT = '2026-12-02T10:01:30.000Z';
const GENERATED_AT = '2026-12-02T10:02:00.000Z';
const MINT_A = 'MintA111111111111111111111111111111111111111';
const MINT_B = 'MintB111111111111111111111111111111111111111';
const MINT_C = 'MintC111111111111111111111111111111111111111';

let root = '';
let histDir = '';
let snapPath = '';
let savedGuard: string | undefined;

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hist-stage3-'));
}

function facts(): ObservationRecord['facts'] {
  return {
    priceUsd: 0.0012, marketCapUsd: 1200000, totalReserveUsd: 356576,
    volumeH24Usd: 10580000, top10SumPct: 18.8715, top1Pct: 4.4658,
    holderCount: 12000, holderTrend7dPct: 2.5, uniqueTradersH24: 12764,
    poolCreatedAt: '2026-10-07T00:00:00.000Z', poolCount: 3, mcLiqRatio: 3.36,
  };
}

function obs(runId: string, startedAt: string, mint: string): ObservationRecord {
  return {
    recordType: 'observation', schemaVersion: 1, runId, chainId: 'solana', mint,
    startedAt, observedAt: OBSERVED_AT, facts: facts(),
    provenance: [{ endpoint: '/onchain/networks/solana/tokens/{addr}', fetchedAt: OBSERVED_AT, timeSource: 'receipt' }],
  };
}

function score(runId: string, startedAt: string, mint: string): ScoreRecord {
  return {
    recordType: 'score', schemaVersion: 1, scorerVersion: 'tahap2-s8-v0', runId, chainId: 'solana', mint,
    startedAt, observedAt: OBSERVED_AT, symbol: 'TKN', name: 'Test', lifecycle: 'MATURE',
    primaryPool: null, oldestPool: null,
    components: [
      { key: 'M', name: 'Momentum', weight: 15, status: 'COMPUTABLE', score: 85, band: 'M:both positive', missing: [] },
      { key: 'L', name: 'Liquidity Quality', weight: 20, status: 'COMPUTABLE', score: 70, band: 'L:reserve 200k', missing: [] },
      { key: 'O', name: 'Organic Activity', weight: 15, status: 'NOT_COMPUTABLE', score: null, band: null, missing: ['O:aggregation-undefined'] },
      { key: 'H', name: 'Holder Distribution', weight: 20, status: 'COMPUTABLE', score: 80, band: 'H:top10 18.9%', missing: [] },
      { key: 'D', name: 'Developer Risk', weight: 10, status: 'NOT_COMPUTABLE', score: null, band: null, missing: ['D:dev-unknown'] },
      { key: 'A', name: 'Trading Anomalies', weight: 10, status: 'NOT_COMPUTABLE', score: null, band: null, missing: ['A:wash-needs-trades'] },
    ],
    composite: 80.9, coveragePct: 61.1, scoreStatus: 'PROVISIONAL',
    confidencePct: 100, confidenceBand: 'FULL', advice: 'INVESTIGATE', flags: [], missing: [],
  };
}

function scoredToken(mint: string): ScoredToken {
  const s = score(RUN, STARTED_AT, mint);
  return {
    mint, symbol: 'TKN', name: 'Test', lifecycle: 'MATURE',
    primaryPool: null, oldestPool: null,
    // ScoredToken components carry evidence[]; the history ScoreRecord
    // omits it (direction A.6). The fixture restores an empty evidence
    // list for the snapshot payload.
    components: s.components.map((c) => ({ ...c, evidence: [] as string[] })),
    composite: s.composite, coveragePct: s.coveragePct,
    scoreStatus: s.scoreStatus, confidencePct: s.confidencePct, confidenceBand: s.confidenceBand,
    advice: s.advice, flags: s.flags, missing: s.missing,
    facts: facts(), fetchedAt: OBSERVED_AT,
  };
}

function makeSnapshot(generatedAt: string, mints: string[]): RadarSnapshot {
  return {
    version: 1,
    generatedAt,
    source: 'coingecko-pro',
    mode: 'live',
    tokens: mints.map((m) => scoredToken(m)),
    screenedOut: [],
    stats: { discoveredPools: 20, distinctTokens: mints.length, screenedOut: 0, scored: mints.length, apiCalls: 102 },
  };
}

interface PayloadSpec {
  runId?: string;
  startedAt?: string;
  generatedAt?: string;
  scored?: string[];
  orphans?: string[];
  failed?: string[];
  errors?: string[];
  screenedOut?: { mint: string; reasons: string[] }[];
  snapshot?: RadarSnapshot | null;
}

function makePayload(spec: PayloadSpec = {}): CyclePayload {
  const runId = spec.runId ?? RUN;
  const startedAt = spec.startedAt ?? STARTED_AT;
  const generatedAt = spec.generatedAt ?? GENERATED_AT;
  const scored = spec.scored ?? [MINT_A];
  const orphans = spec.orphans ?? [];
  const failed = spec.failed ?? [];
  const errors = spec.errors ?? [];
  const observations = [...scored, ...orphans].map((m) => obs(runId, startedAt, m));
  const scores = scored.map((m) => score(runId, startedAt, m));
  const snapshot = spec.snapshot !== undefined
    ? spec.snapshot
    : scored.length === 0 && orphans.length === 0
      ? null
      : makeSnapshot(generatedAt, scored);
  return {
    runId, startedAt, generatedAt, observations, scores,
    scoredMints: scored, orphanMints: orphans, failedMints: failed, errors,
    screenedOut: spec.screenedOut ?? [],
    snapshot,
  };
}

function setGuard(): void {
  process.env[LOCK_GUARD_ENV] = 'cycle';
}

function clearGuard(): void {
  delete process.env[LOCK_GUARD_ENV];
}

beforeEach(() => {
  root = tmpRoot();
  histDir = path.join(root, 'state', 'history');
  snapPath = path.join(root, 'state', 'intelligence.json');
  savedGuard = process.env[LOCK_GUARD_ENV];
  setGuard();
});

afterEach(() => {
  if (savedGuard === undefined) delete process.env[LOCK_GUARD_ENV];
  else process.env[LOCK_GUARD_ENV] = savedGuard;
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Lock guard
// ---------------------------------------------------------------------------

describe('lock guard', () => {
  it('requireLockGuard throws when the marker is unset', () => {
    clearGuard();
    assert.throws(() => requireLockGuard('cycle'), /S1_LOCK_HELD=cycle not set/);
  });

  it('requireLockGuard throws when the marker is a different lock', () => {
    process.env[LOCK_GUARD_ENV] = 'maintenance';
    assert.throws(() => requireLockGuard('cycle'), /S1_LOCK_HELD=cycle not set/);
  });

  it('requireLockGuard passes when the marker matches', () => {
    assert.doesNotThrow(() => requireLockGuard('cycle'));
  });

  it('runCycle throws when the guard is missing (no history written)', () => {
    clearGuard();
    assert.throws(() => runCycle(histDir, makePayload(), { snapshotPath: snapPath }), /S1_LOCK_HELD/);
    assert.equal(fs.existsSync(histDir), false);
  });

  it('retryCycle throws when the guard is missing', () => {
    clearGuard();
    assert.throws(() => retryCycle(histDir, RUN, { snapshotPath: snapPath }), /S1_LOCK_HELD/);
  });
});

// ---------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------

describe('staging', () => {
  it('write + read round-trip recovers the payload', () => {
    const payload = makePayload();
    const p = writeStaging(histDir, payload);
    assert.equal(p, stagingPath(histDir, RUN));
    const loaded = readStaging(histDir, RUN);
    assert.ok(loaded);
    assert.deepEqual(loaded.payload, payload);
  });

  it('readStaging returns null when the file is missing', () => {
    assert.equal(readStaging(histDir, RUN), null);
  });

  it('readStaging returns null on a checksum mismatch (tampered)', () => {
    writeStaging(histDir, makePayload());
    const p = stagingPath(histDir, RUN);
    const raw = JSON.parse(fs.readFileSync(p, 'utf-8')) as { payloadJson: string; payloadHash: string };
    // Tamper the payload bytes without updating the hash.
    const tampered = { ...raw, payloadJson: raw.payloadJson.replace('0.0012', '0.0099') };
    fs.writeFileSync(p, JSON.stringify(tampered));
    assert.equal(readStaging(histDir, RUN), null);
  });

  it('readStaging returns null on unparseable content', () => {
    fs.mkdirSync(path.join(histDir, '.staging'), { recursive: true });
    fs.writeFileSync(stagingPath(histDir, RUN), 'not json');
    assert.equal(readStaging(histDir, RUN), null);
  });

  it('deleteStaging removes the file and is a no-op when missing', () => {
    writeStaging(histDir, makePayload());
    assert.equal(fs.existsSync(stagingPath(histDir, RUN)), true);
    deleteStaging(histDir, RUN);
    assert.equal(fs.existsSync(stagingPath(histDir, RUN)), false);
    deleteStaging(histDir, RUN);
  });

  it('writeStaging leaves no tmp file behind', () => {
    writeStaging(histDir, makePayload());
    const stagingDir = path.join(histDir, '.staging');
    const names = fs.readdirSync(stagingDir);
    assert.deepEqual(names, [`${RUN}.json`]);
  });
});

// ---------------------------------------------------------------------------
// Cycle flow (runCycle)
// ---------------------------------------------------------------------------

describe('runCycle', () => {
  it('complete cycle commits: history VALID, snapshot + latest-snapshot written, staging deleted', () => {
    const result = runCycle(histDir, makePayload({ scored: [MINT_A, MINT_B] }), { snapshotPath: snapPath });
    assert.equal(result.status, 'complete');
    assert.equal(result.resumed, false);
    assert.equal(result.filePath, dayFilePath(histDir, STARTED_AT));
    const report = historyCheck(histDir);
    assert.equal(report.valid, 1);
    assert.equal(report.files[0].cycles[0].status, 'complete');
    // Snapshot file exists, validates, and matches the payload.
    assert.equal(fs.existsSync(snapPath), true);
    const snap = JSON.parse(fs.readFileSync(snapPath, 'utf-8')) as RadarSnapshot;
    assert.equal(validateSnapshot(snap).ok, true);
    assert.equal(snap.generatedAt, GENERATED_AT);
    assert.equal(snap.tokens.length, 2);
    // latest-snapshot.json carries the runId.
    const latest = readLatestSnapshot(histDir);
    assert.ok(latest);
    assert.equal(latest.runId, RUN);
    assert.equal(latest.generatedAt, GENERATED_AT);
    assert.equal(latest.snapshot.tokens.length, 2);
    // Staging is gone.
    assert.equal(fs.existsSync(stagingPath(histDir, RUN)), false);
  });

  it('partial cycle commits and writes the snapshot (scored tokens only)', () => {
    const result = runCycle(histDir, makePayload({ scored: [MINT_A], orphans: [MINT_B], failed: [MINT_B] }), { snapshotPath: snapPath });
    assert.equal(result.status, 'partial');
    assert.equal(historyCheck(histDir).valid, 1);
    const snap = JSON.parse(fs.readFileSync(snapPath, 'utf-8')) as RadarSnapshot;
    assert.equal(snap.tokens.length, 1);
    assert.equal(snap.tokens[0].mint, MINT_A);
  });

  it('failed cycle commits but writes NO snapshot (previous snapshot untouched)', () => {
    runCycle(histDir, makePayload({ runId: `${RUN}-c1`, scored: [MINT_A] }), { snapshotPath: snapPath });
    const snapBefore = fs.readFileSync(snapPath);
    const latestBefore = fs.readFileSync(latestSnapshotPath(histDir));
    const result = runCycle(histDir, makePayload({ runId: `${RUN}-f1`, scored: [], failed: [MINT_B], snapshot: null }), { snapshotPath: snapPath });
    assert.equal(result.status, 'failed');
    assert.equal(historyCheck(histDir).valid, 2);
    // The snapshot and latest-snapshot are unchanged (still cycle 1's).
    assert.deepEqual(fs.readFileSync(snapPath), snapBefore);
    assert.deepEqual(fs.readFileSync(latestSnapshotPath(histDir)), latestBefore);
  });

  it('all-screened-out cycle commits as complete with the empty hash', () => {
    const result = runCycle(histDir, makePayload({
      scored: [], screenedOut: [{ mint: MINT_C, reasons: ['pool age > 90d'] }],
      snapshot: makeSnapshot(GENERATED_AT, []),
    }), { snapshotPath: snapPath });
    assert.equal(result.status, 'complete');
    const found = findCycle(histDir, RUN);
    assert.ok(found);
    assert.equal(found.data.cycleRecords[0].record.payloadHash, EMPTY_HASH);
    assert.equal(found.data.cycleRecords[0].record.expectedRecordCount, 0);
    const snap = JSON.parse(fs.readFileSync(snapPath, 'utf-8')) as RadarSnapshot;
    assert.equal(snap.tokens.length, 0);
  });

  it('invalid payload aborts before any append', () => {
    const payload = makePayload();
    // A score row for a mint that is not in scoredMints.
    payload.scores.push(score(RUN, STARTED_AT, MINT_B));
    assert.throws(() => runCycle(histDir, payload, { snapshotPath: snapPath }), /payload validation failed/);
    assert.equal(fs.existsSync(dayFilePath(histDir, STARTED_AT)), false);
  });

  it('a failed cycle carrying a snapshot is rejected by payload validation', () => {
    const payload = makePayload({ scored: [], failed: [MINT_B], snapshot: makeSnapshot(GENERATED_AT, []) });
    const errors = validatePayload(payload);
    assert.ok(errors.some((e) => e.includes('failed cycle must not carry a snapshot')));
  });

  it('a second runCycle with the same runId throws (already committed)', () => {
    runCycle(histDir, makePayload(), { snapshotPath: snapPath });
    const before = fs.readFileSync(dayFilePath(histDir, STARTED_AT));
    assert.throws(() => runCycle(histDir, makePayload(), { snapshotPath: snapPath }), /already committed/);
    assert.deepEqual(fs.readFileSync(dayFilePath(histDir, STARTED_AT)), before);
  });

  it('runCycle throws when the staging payload differs', () => {
    writeStaging(histDir, makePayload({ scored: [MINT_A] }));
    const other = makePayload({ scored: [MINT_A, MINT_B] });
    assert.throws(() => runCycle(histDir, other, { snapshotPath: snapPath }), /staging payload .* differs/);
  });

  it('resume after a crash mid-append: missing rows are appended, no duplicates', () => {
    const payload = makePayload({ scored: [MINT_A, MINT_B] });
    // Simulate a crash: staging written, only the first observation row appended.
    writeStaging(histDir, payload);
    appendLines(histDir, STARTED_AT, [JSON.stringify(payload.observations[0])]);
    const result = runCycle(histDir, payload, { snapshotPath: snapPath });
    assert.equal(result.resumed, true);
    assert.equal(result.status, 'complete');
    const report = historyCheck(histDir);
    assert.equal(report.valid, 1);
    // Exactly 5 lines: obs A, score A, obs B, score B, cycle.
    const lines = fs.readFileSync(dayFilePath(histDir, STARTED_AT), 'utf-8').trim().split('\n');
    assert.equal(lines.length, 5);
  });

  it('resume aborts when an existing row differs from the payload (byte mismatch)', () => {
    const payload = makePayload({ scored: [MINT_A] });
    writeStaging(histDir, payload);
    // Append a TAMPERED observation row (same key, different bytes).
    const tampered = { ...payload.observations[0], facts: { ...payload.observations[0].facts, priceUsd: 0.0099 } };
    appendLines(histDir, STARTED_AT, [JSON.stringify(tampered)]);
    assert.throws(() => runCycle(histDir, payload, { snapshotPath: snapPath }), /differs from the staging payload/);
    // Nothing else was appended (the file still has only the tampered row).
    const lines = fs.readFileSync(dayFilePath(histDir, STARTED_AT), 'utf-8').trim().split('\n');
    assert.equal(lines.length, 1);
  });

  it('resume with staging but no rows appends everything', () => {
    const payload = makePayload({ scored: [MINT_A] });
    writeStaging(histDir, payload);
    const result = runCycle(histDir, payload, { snapshotPath: snapPath });
    assert.equal(result.resumed, false);
    assert.equal(historyCheck(histDir).valid, 1);
  });
});

// ---------------------------------------------------------------------------
// Retry (retryCycle)
// ---------------------------------------------------------------------------

describe('retryCycle', () => {
  it('committed + consistent snapshot -> verified, history unchanged', () => {
    runCycle(histDir, makePayload(), { snapshotPath: snapPath });
    const before = fs.readFileSync(dayFilePath(histDir, STARTED_AT));
    const out = retryCycle(histDir, RUN, { snapshotPath: snapPath });
    assert.deepEqual(out, { outcome: 'verified', runId: RUN, status: 'complete', snapshotConsistent: true });
    assert.deepEqual(fs.readFileSync(dayFilePath(histDir, STARTED_AT)), before);
  });

  it('committed + deleted snapshot -> recovered via payload-copy', () => {
    runCycle(histDir, makePayload(), { snapshotPath: snapPath });
    fs.unlinkSync(snapPath);
    const out = retryCycle(histDir, RUN, { snapshotPath: snapPath });
    assert.deepEqual(out, { outcome: 'recovered', runId: RUN, status: 'complete', method: 'payload-copy' });
    const snap = JSON.parse(fs.readFileSync(snapPath, 'utf-8')) as RadarSnapshot;
    assert.equal(snap.generatedAt, GENERATED_AT);
    assert.equal(validateSnapshot(snap).ok, true);
    // A second retry now verifies.
    assert.deepEqual(
      retryCycle(histDir, RUN, { snapshotPath: snapPath }),
      { outcome: 'verified', runId: RUN, status: 'complete', snapshotConsistent: true },
    );
  });

  it('committed + wrong snapshot generatedAt -> recovered via payload-copy', () => {
    runCycle(histDir, makePayload(), { snapshotPath: snapPath });
    const snap = JSON.parse(fs.readFileSync(snapPath, 'utf-8')) as Record<string, unknown>;
    snap.generatedAt = '2020-01-01T00:00:00.000Z';
    fs.writeFileSync(snapPath, JSON.stringify(snap));
    const out = retryCycle(histDir, RUN, { snapshotPath: snapPath });
    assert.equal(out.outcome, 'recovered');
    assert.equal((out as { method: string }).method, 'payload-copy');
  });

  it('committed partial cycle -> verified (final, verify-only, no new rows)', () => {
    runCycle(histDir, makePayload({ scored: [MINT_A], orphans: [MINT_B], failed: [MINT_B] }), { snapshotPath: snapPath });
    const before = fs.readFileSync(dayFilePath(histDir, STARTED_AT));
    const out = retryCycle(histDir, RUN, { snapshotPath: snapPath });
    assert.deepEqual(out, { outcome: 'verified', runId: RUN, status: 'partial', snapshotConsistent: true });
    assert.deepEqual(fs.readFileSync(dayFilePath(histDir, STARTED_AT)), before);
  });

  it('committed failed cycle -> verified against the previous complete cycle', () => {
    runCycle(histDir, makePayload({ runId: `${RUN}-c1`, scored: [MINT_A] }), { snapshotPath: snapPath });
    runCycle(histDir, makePayload({ runId: `${RUN}-f1`, scored: [], failed: [MINT_B], snapshot: null }), { snapshotPath: snapPath });
    const out = retryCycle(histDir, `${RUN}-f1`, { snapshotPath: snapPath });
    assert.deepEqual(out, { outcome: 'verified', runId: `${RUN}-f1`, status: 'failed', snapshotConsistent: true });
  });

  it('uncommitted + staging present -> resumed and committed', () => {
    const payload = makePayload();
    writeStaging(histDir, payload);
    appendLines(histDir, STARTED_AT, [JSON.stringify(payload.observations[0])]);
    const out = retryCycle(histDir, RUN, { snapshotPath: snapPath });
    assert.deepEqual(out, { outcome: 'resumed', runId: RUN, status: 'complete' });
    assert.equal(historyCheck(histDir).valid, 1);
    assert.equal(fs.existsSync(stagingPath(histDir, RUN)), false);
  });

  it('no staging + no cycle record -> aborted (payload lost)', () => {
    const out = retryCycle(histDir, RUN, { snapshotPath: snapPath });
    assert.equal(out.outcome, 'aborted');
    assert.ok((out as { reason: string }).reason.includes('payload lost'));
  });

  it('committed CORRUPT cycle -> aborted (restore from backup)', () => {
    runCycle(histDir, makePayload(), { snapshotPath: snapPath });
    const fp = dayFilePath(histDir, STARTED_AT);
    fs.writeFileSync(fp, fs.readFileSync(fp, 'utf-8').replace('0.0012', '0.0013'));
    const out = retryCycle(histDir, RUN, { snapshotPath: snapPath });
    assert.equal(out.outcome, 'aborted');
    assert.ok((out as { reason: string }).reason.includes('CORRUPT'));
  });

  it('stale staging (committed + staging left over) is deleted, outcome verified', () => {
    runCycle(histDir, makePayload(), { snapshotPath: snapPath });
    // Simulate a crash between commit and staging deletion.
    writeStaging(histDir, makePayload());
    assert.equal(fs.existsSync(stagingPath(histDir, RUN)), true);
    const out = retryCycle(histDir, RUN, { snapshotPath: snapPath });
    assert.deepEqual(out, { outcome: 'verified', runId: RUN, status: 'complete', snapshotConsistent: true });
    assert.equal(fs.existsSync(stagingPath(histDir, RUN)), false);
  });

  it('payload-copy unavailable -> aborted, no structural snapshot written (Gate 4)', () => {
    runCycle(histDir, makePayload({ runId: `${RUN}-c1`, startedAt: '2026-12-02T08:00:00.000Z', generatedAt: '2026-12-02T08:02:00.000Z', scored: [MINT_A] }), { snapshotPath: snapPath });
    runCycle(histDir, makePayload({ runId: `${RUN}-c2`, startedAt: '2026-12-02T10:00:00.000Z', generatedAt: '2026-12-02T10:02:00.000Z', scored: [MINT_B] }), { snapshotPath: snapPath });
    // Crash window: both the snapshot and latest-snapshot are gone.
    // Payload-copy is unavailable, so the retry must abort — structural
    // regeneration is a Gate 4 decision and must not be performed here.
    fs.unlinkSync(snapPath);
    fs.unlinkSync(latestSnapshotPath(histDir));
    const out = retryCycle(histDir, `${RUN}-c2`, { snapshotPath: snapPath });
    assert.equal(out.outcome, 'aborted');
    assert.ok((out as { reason: string }).reason.includes('Gate 4'));
    // No regenerated snapshot was written.
    assert.equal(fs.existsSync(snapPath), false);
  });

  it('lastSnapshotCycle is the last complete/partial cycle, never a failed one', () => {
    runCycle(histDir, makePayload({ runId: `${RUN}-c1`, startedAt: '2026-12-02T08:00:00.000Z', generatedAt: '2026-12-02T08:02:00.000Z', scored: [MINT_A] }), { snapshotPath: snapPath });
    runCycle(histDir, makePayload({ runId: `${RUN}-f1`, startedAt: '2026-12-02T10:00:00.000Z', generatedAt: '2026-12-02T10:02:00.000Z', scored: [], failed: [MINT_B], snapshot: null }), { snapshotPath: snapPath });
    const last = lastSnapshotCycle(histDir);
    assert.ok(last);
    assert.equal(last.runId, `${RUN}-c1`);
    assert.equal(last.generatedAt, '2026-12-02T08:02:00.000Z');
  });

  it('checkSnapshotConsistency reports a missing snapshot as inconsistent', () => {
    runCycle(histDir, makePayload(), { snapshotPath: snapPath });
    fs.unlinkSync(snapPath);
    const c = checkSnapshotConsistency(histDir, snapPath);
    assert.equal(c.consistent, false);
    assert.ok(c.reason.includes('snapshot missing'));
  });
});

// ---------------------------------------------------------------------------
// Wrapper script (scripts/run-radar-locked.sh)
// ---------------------------------------------------------------------------

describe('run-radar-locked.sh wrapper', () => {
  const wrapper = path.join(__dirname, '..', '..', 'scripts', 'run-radar-locked.sh');
  const cliJs = path.join(__dirname, '..', 'src', 'intelligence', 'cli.js');

  function runWrapper(args: string[], cwd: string, env: Record<string, string> = {}): { stdout: string; stderr: string; code: number } {
    try {
      const stdout = execFileSync(wrapper, args, {
        encoding: 'utf-8', cwd,
        env: { ...process.env, ...env },
      });
      return { stdout, stderr: '', code: 0 };
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; status?: number };
      return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', code: err.status ?? 1 };
    }
  }

  it('runs the real CLI --help under the lock and exits 0 (no live radar)', () => {
    const r = runWrapper(['--help'], root);
    assert.equal(r.code, 0);
    assert.ok(r.stdout.includes('Meme Radar v0'));
    // The lock file was created.
    assert.equal(fs.existsSync(path.join(root, 'state', 'history', '.lock')), true);
  });

  it('exits 3 when the lock is already held (refused, no work done)', async () => {
    const lockFile = path.join(root, 'state', 'history', '.lock');
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    // Pre-hold the lock with a background holder that signals READY
    // once it has the lock (no polling loop — polling would compete
    // for the lock and could make the holder's non-blocking flock fail).
    const holder = spawn('bash', ['-c', `exec 9>>"${lockFile}"; flock -n 9 || exit 3; echo READY; sleep 5`]);
    let ready = '';
    holder.stdout.on('data', (d: Buffer) => { ready += d.toString(); });
    try {
      const start = Date.now();
      while (!ready.includes('READY') && Date.now() - start < 5000) {
        await new Promise((res) => setTimeout(res, 50));
      }
      assert.ok(ready.includes('READY'), 'the pre-holder never acquired the lock');
      const r = runWrapper(['--help'], root);
      assert.equal(r.code, 3);
    } finally {
      holder.kill('SIGKILL');
      await new Promise((res) => holder.on('exit', res));
    }
  });

  it('sets S1_LOCK_HELD=cycle inside the locked run (stub CLI)', () => {
    const stub = path.join(root, 'stub-print.js');
    fs.writeFileSync(stub, "console.log('LOCK=' + (process.env.S1_LOCK_HELD ?? 'unset'));\n");
    const r = runWrapper([], root, { RADAR_CLI: stub });
    assert.equal(r.code, 0);
    assert.ok(r.stdout.includes('LOCK=cycle'));
  });

  it('passes the command exit code through (stub exits 7)', () => {
    const stub = path.join(root, 'stub-exit7.js');
    fs.writeFileSync(stub, 'process.exit(7);\n');
    const r = runWrapper([], root, { RADAR_CLI: stub });
    assert.equal(r.code, 7);
  });

  it('holds the lock while the worker runs (second wrapper refused during a slow run)', async () => {
    const stub = path.join(root, 'stub-sleep.js');
    fs.writeFileSync(stub, "console.log('LOCK=' + (process.env.S1_LOCK_HELD ?? 'unset'));\nsetTimeout(() => console.log('done'), 3000);\n");
    const child = spawn(wrapper, [], {
      cwd: root,
      env: { ...process.env, RADAR_CLI: stub },
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    try {
      // Wait until the stub has started (its LOCK line appears).
      const start = Date.now();
      while (!out.includes('LOCK=cycle') && Date.now() - start < 5000) {
        await new Promise((res) => setTimeout(res, 50));
      }
      assert.ok(out.includes('LOCK=cycle'), 'the stub never started under the lock');
      // A second wrapper invocation must be refused while the first runs.
      const r = runWrapper(['--help'], root);
      assert.equal(r.code, 3);
    } finally {
      child.kill('SIGKILL');
      await new Promise((res) => child.on('exit', res));
    }
  });

  it('the fd+exec fallback pattern holds the lock the same way', async () => {
    // Direct test of the fallback pattern (used when flock -F is absent).
    // The holder signals READY once it has the lock; no polling loop
    // (polling would compete for the lock and could make the holder's
    // non-blocking flock fail).
    const lockFile = path.join(root, 'state', 'history', '.lock');
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    const holder = spawn('bash', ['-c', `exec 9>>"${lockFile}"; flock -n 9 || exit 3; echo READY; sleep 5`]);
    let ready = '';
    holder.stdout.on('data', (d: Buffer) => { ready += d.toString(); });
    try {
      const start = Date.now();
      while (!ready.includes('READY') && Date.now() - start < 5000) {
        await new Promise((res) => setTimeout(res, 50));
      }
      assert.ok(ready.includes('READY'), 'the fd+exec holder never acquired the lock');
      // A second acquirer is refused while the holder runs.
      assert.throws(() => execFileSync('flock', ['-n', lockFile, 'true'], { stdio: 'ignore' }));
    } finally {
      holder.kill('SIGKILL');
      await new Promise((res) => holder.on('exit', res));
    }
    // After the holder dies, the lock is free again.
    execFileSync('flock', ['-n', lockFile, 'true'], { stdio: 'ignore' });
  });

  it('the wrapper resolves the CLI from the repo (cli.js exists)', () => {
    assert.equal(fs.existsSync(cliJs), true);
  });
});
