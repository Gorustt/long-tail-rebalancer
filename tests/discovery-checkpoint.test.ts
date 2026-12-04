/**
 * MVP-P0-1 Fase 2 — discovery checkpoint unit tests (no Radar/CLI).
 *
 * T11, T12, T31, T33, T35, T36, T37, T38, T39, T46 per the design
 * definitions (v1.1 §6.1, v1.2, v1.3, v1.4, v1.5, v1.6). Fixtures
 * only — no live API, no network.
 *
 * NOTE (file-placement deviation, flagged in the Phase 2 report):
 * T32 is NOT in this file. Its design definition is run-level
 * behaviour (write fails → snapshot warnings + firstSeenUnpersisted
 * stat + run continues in-memory) that cannot be tested without
 * runRadar, so it lives in tests/intelligence-radar.test.ts. The
 * module-level failure contract (write throws, old file intact) is
 * covered here by T33.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CHECKPOINT_CAP,
  CheckpointCorruptError,
  CheckpointV2,
  CheckpointV3,
  applyDiscoveryToCheckpoint,
  checkpointPath,
  emptyCheckpoint,
  migrateCheckpointV2toV3,
  pruneCheckpoint,
  readCheckpoint,
  validateCheckpoint,
  writeCheckpoint,
} from '../src/intelligence/discovery-checkpoint';
import { validateObservationRecord } from '../src/intelligence/history';

const BASE_MS = Date.parse('2026-12-02T10:00:00Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const MIN = 60_000;

function tmpStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ckpt-p2-'));
}

function checkpointFile(stateDir: string): string {
  return checkpointPath(stateDir);
}

function writeJsonFile(file: string, obj: unknown, mtimeMs?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
  if (mtimeMs !== undefined) {
    const d = new Date(mtimeMs);
    fs.utimesSync(file, d, d);
  }
}

function readJsonFile(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
}

function v3Checkpoint(over: Partial<CheckpointV3> = {}): CheckpointV3 {
  return {
    version: 3,
    updatedAt: iso(BASE_MS),
    watermark: null,
    firstSeen: {},
    seenPools: {},
    lastPoll: { fetchedAt: iso(BASE_MS), newPools: 0, latePools: 0, capHit: false },
    ...over,
  };
}

function v2Checkpoint(over: Partial<CheckpointV2> = {}): CheckpointV2 {
  return {
    version: 2,
    updatedAt: iso(BASE_MS),
    watermark: null,
    firstSeen: {},
    seenPools: {},
    lastPoll: { fetchedAt: iso(BASE_MS), newPools: 0, latePools: 0, capHit: false },
    ...over,
  };
}

// ---------------------------------------------------------------- T11
test('T11: mint in checkpoint fixture carries its recorded firstSeenAt; a new mint gets the poll receipt time (v3 round-trip)', () => {
  const stateDir = tmpStateDir();
  // (a) Round-trip: write v3 → read → same entries, status ok, no warnings.
  const seeded = v3Checkpoint({
    firstSeen: {
      MINT_A: { firstSeenAt: iso(BASE_MS - 30 * MIN), lastSeenAt: iso(BASE_MS - 5 * MIN), firstSource: 'new_pools' },
    },
    seenPools: { PoolA001: { firstSeenAt: iso(BASE_MS - 30 * MIN), lastSeenAt: iso(BASE_MS - 5 * MIN) } },
    watermark: '2026-12-02T09:30:00Z',
  });
  writeCheckpoint(stateDir, seeded, BASE_MS);
  const loaded = readCheckpoint(stateDir, { nowMs: BASE_MS });
  assert.equal(loaded.status, 'ok');
  assert.deepEqual(loaded.warnings, []);
  assert.equal(loaded.checkpoint.version, 3);
  assert.equal(loaded.checkpoint.firstSeen.MINT_A.firstSeenAt, iso(BASE_MS - 30 * MIN));
  assert.equal(loaded.checkpoint.firstSeen.MINT_A.lastSeenAt, iso(BASE_MS - 5 * MIN));
  assert.equal(loaded.checkpoint.firstSeen.MINT_A.firstSource, 'new_pools');
  assert.equal(loaded.checkpoint.seenPools.PoolA001.firstSeenAt, iso(BASE_MS - 30 * MIN));
  assert.equal(loaded.checkpoint.watermark, '2026-12-02T09:30:00Z');

  // (b) Step 5: known mint retains firstSeenAt (lastSeenAt advances);
  // new mint gets the poll receipt time.
  const applied = applyDiscoveryToCheckpoint(
    loaded.checkpoint,
    [
      { mint: 'MINT_A', source: 'new_pools', pools: [{ address: 'PoolA001', receipt: iso(BASE_MS), createdAt: '2026-12-02T09:30:00Z' }] },
      { mint: 'MINT_B', source: 'trending_pools', pools: [{ address: 'PoolB001', receipt: iso(BASE_MS), createdAt: '2026-12-02T09:00:00Z' }] },
    ],
    BASE_MS,
  );
  assert.equal(applied.checkpoint.firstSeen.MINT_A.firstSeenAt, iso(BASE_MS - 30 * MIN));
  assert.equal(applied.checkpoint.firstSeen.MINT_A.lastSeenAt, iso(BASE_MS));
  assert.equal(applied.checkpoint.firstSeen.MINT_A.firstSource, 'new_pools');
  assert.equal(applied.checkpoint.firstSeen.MINT_B.firstSeenAt, iso(BASE_MS));
  assert.equal(applied.checkpoint.firstSeen.MINT_B.lastSeenAt, iso(BASE_MS));
  assert.equal(applied.checkpoint.firstSeen.MINT_B.firstSource, 'trending_pools');
  assert.deepEqual(applied.newFirstSeenMints, ['MINT_B']);
});

// ---------------------------------------------------------------- T12
test('T12: checkpoint validation — missing → fresh start + warning; corrupt (malformed JSON, version=1) → REJECT, file preserved, warning names path + reason; v2/v3/unknown-fields/over-cap/future-timestamp accepted; write failure throws', () => {
  // (a) Missing file → valid empty v3 + warning.
  const missingDir = tmpStateDir();
  const missing = readCheckpoint(missingDir, { nowMs: BASE_MS });
  assert.equal(missing.status, 'missing');
  assert.equal(missing.checkpoint.version, 3);
  assert.deepEqual(missing.checkpoint.firstSeen, {});
  assert.deepEqual(missing.checkpoint.seenPools, {});
  assert.equal(missing.checkpoint.watermark, null);
  assert.match(missing.warnings.join(' '), /discovery-checkpoint-missing: discovery\/new-pools-solana\.json/);

  // (b) Malformed JSON → REJECT; file preserved byte-identical; error names path + reason.
  const badDir = tmpStateDir();
  const badFile = checkpointFile(badDir);
  fs.mkdirSync(path.dirname(badFile), { recursive: true });
  fs.writeFileSync(badFile, '{not json', 'utf8');
  const badBefore = fs.readFileSync(badFile);
  assert.throws(
    () => readCheckpoint(badDir, { nowMs: BASE_MS }),
    (err: unknown) => {
      assert.ok(err instanceof CheckpointCorruptError);
      assert.match(err.message, /discovery\/new-pools-solana\.json/);
      assert.match(err.message, /invalid JSON/);
      return true;
    },
  );
  assert.deepEqual(fs.readFileSync(badFile), badBefore, 'corrupt file must be preserved, never overwritten');

  // (c) version=1 → REJECT (corrupt), file preserved.
  const v1Dir = tmpStateDir();
  const v1File = checkpointFile(v1Dir);
  writeJsonFile(v1File, { version: 1, firstSeen: {}, seenPools: {} });
  const v1Before = fs.readFileSync(v1File);
  assert.throws(
    () => readCheckpoint(v1Dir, { nowMs: BASE_MS }),
    (err: unknown) => {
      assert.ok(err instanceof CheckpointCorruptError);
      assert.match(err.message, /unsupported version 1/);
      return true;
    },
  );
  assert.deepEqual(fs.readFileSync(v1File), v1Before);

  // (d) Valid v2 is accepted (migrated, not rejected) — see T39 for the full migration proof.
  const v2Dir = tmpStateDir();
  writeJsonFile(checkpointFile(v2Dir), v2Checkpoint());
  assert.equal(readCheckpoint(v2Dir, { nowMs: BASE_MS }).status, 'migrated');

  // (e) Valid v3 with unknown top-level fields is accepted (lenient, v1.3 R-11).
  const lenient = validateCheckpoint({ ...v3Checkpoint(), futureField: { anything: true } });
  assert.equal(lenient.ok, true);

  // (f) Over-cap is accepted by the validator (pruned on write, not rejected).
  const over: Record<string, { firstSeenAt: string; lastSeenAt: string; firstSource: string }> = {};
  for (let i = 0; i < CHECKPOINT_CAP + 1; i++) over[`M${i}`] = { firstSeenAt: iso(BASE_MS), lastSeenAt: iso(BASE_MS), firstSource: 'new_pools' };
  assert.equal(validateCheckpoint(v3Checkpoint({ firstSeen: over })).ok, true);

  // (g) Future timestamps are accepted (v1.3 R-11).
  assert.equal(
    validateCheckpoint(v3Checkpoint({ firstSeen: { MINT_F: { firstSeenAt: iso(BASE_MS + 60 * MIN), lastSeenAt: iso(BASE_MS + 60 * MIN), firstSource: 'new_pools' } } })).ok,
    true,
  );

  // (h) Write failure throws (module-level contract; the run-level
  // warning + continue-in-memory behaviour is T32 in the radar file).
  const unwritableDir = tmpStateDir();
  fs.writeFileSync(path.join(unwritableDir, 'discovery'), 'not a directory', 'utf8');
  assert.throws(
    () => writeCheckpoint(unwritableDir, v3Checkpoint(), BASE_MS),
    /discovery-checkpoint-write-failed/,
  );
});

// ---------------------------------------------------------------- T31
test('T31: retention + cap on BOTH maps, keyed on lastSeenAt — (a) seenPools >1h pruned on write; (b) cap 10,000 seenPools oldest-first + warning; (c) firstSeen >1h pruned; (d) cap 10,000 firstSeen oldest-first + warning; (e) exactly 1h kept (strict >)', () => {
  const stateDir = tmpStateDir();
  // (a)+(c)+(e): one write with an old, an exactly-1h, and a fresh entry per map.
  const seeded = v3Checkpoint({
    firstSeen: {
      MINT_OLD: { firstSeenAt: iso(BASE_MS - 2 * 60 * MIN), lastSeenAt: iso(BASE_MS - 61 * MIN), firstSource: 'new_pools' },
      MINT_EDGE: { firstSeenAt: iso(BASE_MS - 2 * 60 * MIN), lastSeenAt: iso(BASE_MS - 60 * MIN), firstSource: 'new_pools' },
      MINT_FRESH: { firstSeenAt: iso(BASE_MS - 5 * MIN), lastSeenAt: iso(BASE_MS - 5 * MIN), firstSource: 'trending_pools' },
    },
    seenPools: {
      PoolOld: { firstSeenAt: iso(BASE_MS - 2 * 60 * MIN), lastSeenAt: iso(BASE_MS - 61 * MIN) },
      PoolEdge: { firstSeenAt: iso(BASE_MS - 2 * 60 * MIN), lastSeenAt: iso(BASE_MS - 60 * MIN) },
      PoolFresh: { firstSeenAt: iso(BASE_MS - 5 * MIN), lastSeenAt: iso(BASE_MS - 5 * MIN) },
    },
  });
  writeCheckpoint(stateDir, seeded, BASE_MS);
  const after = readJsonFile(checkpointFile(stateDir)) as CheckpointV3;
  assert.equal(after.firstSeen.MINT_OLD, undefined, '(c) firstSeen >1h pruned');
  assert.ok(after.firstSeen.MINT_EDGE, '(e) firstSeen exactly 1h kept');
  assert.ok(after.firstSeen.MINT_FRESH);
  assert.equal(after.seenPools.PoolOld, undefined, '(a) seenPools >1h pruned');
  assert.ok(after.seenPools.PoolEdge, '(e) seenPools exactly 1h kept');
  assert.ok(after.seenPools.PoolFresh);

  // (b) Cap 10,000 seenPools: 10,001 distinct lastSeenAt values
  // (all within retention), oldest pruned first + warning.
  const pools: Record<string, { firstSeenAt: string; lastSeenAt: string }> = {};
  for (let i = 0; i < CHECKPOINT_CAP + 1; i++) {
    pools[`Pool${i}`] = { firstSeenAt: iso(BASE_MS - i * 300), lastSeenAt: iso(BASE_MS - i * 300) };
  }
  const poolPruned = pruneCheckpoint(v3Checkpoint({ seenPools: pools }), BASE_MS);
  assert.equal(Object.keys(poolPruned.checkpoint.seenPools).length, CHECKPOINT_CAP);
  assert.equal(poolPruned.checkpoint.seenPools[`Pool${CHECKPOINT_CAP}`], undefined, 'oldest lastSeenAt pruned first');
  assert.ok(poolPruned.checkpoint.seenPools.Pool0);
  assert.match(poolPruned.warnings.join(' '), /discovery-seen-pools-cap-hit: pruned 1 entries/);

  // (d) Cap 10,000 firstSeen: same shape, oldest first + warning.
  const mints: Record<string, { firstSeenAt: string; lastSeenAt: string; firstSource: string }> = {};
  for (let i = 0; i < CHECKPOINT_CAP + 1; i++) {
    mints[`M${i}`] = { firstSeenAt: iso(BASE_MS - i * 300), lastSeenAt: iso(BASE_MS - i * 300), firstSource: 'new_pools' };
  }
  const mintPruned = pruneCheckpoint(v3Checkpoint({ firstSeen: mints }), BASE_MS);
  assert.equal(Object.keys(mintPruned.checkpoint.firstSeen).length, CHECKPOINT_CAP);
  assert.equal(mintPruned.checkpoint.firstSeen[`M${CHECKPOINT_CAP}`], undefined, 'oldest lastSeenAt pruned first');
  assert.ok(mintPruned.checkpoint.firstSeen.M0);
  assert.match(mintPruned.warnings.join(' '), /discovery-firstseen-cap-hit: pruned 1 entries/);
});

// ---------------------------------------------------------------- T33
test('T33: atomic write — (a) success writes correct content, no .tmp left; (b) failing write (unserializable) leaves the old checkpoint byte-identical, no .tmp left; (c) mkdir failure throws', () => {
  const stateDir = tmpStateDir();
  const file = checkpointFile(stateDir);
  // (a) Successful write.
  const seeded = v3Checkpoint({
    firstSeen: { MINT_A: { firstSeenAt: iso(BASE_MS - 10 * MIN), lastSeenAt: iso(BASE_MS), firstSource: 'new_pools' } },
  });
  writeCheckpoint(stateDir, seeded, BASE_MS);
  const written = readJsonFile(file) as CheckpointV3;
  assert.equal(written.version, 3);
  assert.equal(written.firstSeen.MINT_A.firstSeenAt, iso(BASE_MS - 10 * MIN));
  assert.equal(fs.existsSync(`${file}.tmp`), false, 'no temp file left after a successful write');

  // (b) Failing write: circular reference in an unknown field makes
  // JSON.stringify throw before any file is touched.
  const before = fs.readFileSync(file);
  const circular = v3Checkpoint() as CheckpointV3 & { extra?: unknown };
  (circular as unknown as Record<string, unknown>).extra = { self: circular };
  assert.throws(() => writeCheckpoint(stateDir, circular, BASE_MS), /discovery-checkpoint-write-failed/);
  assert.deepEqual(fs.readFileSync(file), before, 'old checkpoint byte-identical after a failed write');
  assert.equal(fs.existsSync(`${file}.tmp`), false, 'no temp file left after a failed write');

  // (c) mkdir failure (the discovery path is a regular file) throws.
  const blockedDir = tmpStateDir();
  fs.writeFileSync(path.join(blockedDir, 'discovery'), 'not a directory', 'utf8');
  assert.throws(() => writeCheckpoint(blockedDir, v3Checkpoint(), BASE_MS), /discovery-checkpoint-write-failed/);
});

// ---------------------------------------------------------------- T35
test('T35: mint seen continuously >1h keeps firstSeenAt (13 polls 10:05–11:05; firstSeenAt=10:00, lastSeenAt=11:05, not pruned)', () => {
  let checkpoint = emptyCheckpoint(iso(BASE_MS));
  const sighting = (receiptMs: number) => ({
    mint: 'MINT_A',
    source: 'new_pools',
    pools: [{ address: 'PoolA001', receipt: iso(receiptMs), createdAt: '2026-12-02T09:00:00Z' }],
  });
  let result = applyDiscoveryToCheckpoint(checkpoint, [sighting(BASE_MS)], BASE_MS);
  assert.equal(result.checkpoint.firstSeen.MINT_A.firstSeenAt, iso(BASE_MS));
  checkpoint = result.checkpoint;
  for (let i = 1; i <= 13; i++) {
    result = applyDiscoveryToCheckpoint(checkpoint, [sighting(BASE_MS + i * 5 * MIN)], BASE_MS + i * 5 * MIN);
    checkpoint = result.checkpoint;
  }
  assert.equal(checkpoint.firstSeen.MINT_A.firstSeenAt, iso(BASE_MS), 'firstSeenAt constant across 14 polls');
  assert.equal(checkpoint.firstSeen.MINT_A.lastSeenAt, iso(BASE_MS + 65 * MIN), 'lastSeenAt advanced to 11:05');
  const pruned = pruneCheckpoint(checkpoint, BASE_MS + 65 * MIN);
  assert.ok(pruned.checkpoint.firstSeen.MINT_A, 'still retained at 11:05 (lastSeenAt is now)');
  assert.deepEqual(pruned.warnings, []);
});

// ---------------------------------------------------------------- T36
test('T36: mint unseen >1h then reappears — pruned after 11:00, re-discovered with a fresh firstSeenAt=11:05; history keeps the original 10:00', () => {
  // Seen once at 10:00, then absent until 11:05.
  const seeded = v3Checkpoint({
    firstSeen: { MINT_A: { firstSeenAt: iso(BASE_MS), lastSeenAt: iso(BASE_MS), firstSource: 'new_pools' } },
    seenPools: { PoolA001: { firstSeenAt: iso(BASE_MS), lastSeenAt: iso(BASE_MS) } },
  });
  const pruned = pruneCheckpoint(seeded, BASE_MS + 65 * MIN);
  assert.equal(pruned.checkpoint.firstSeen.MINT_A, undefined, 'pruned after >1h without a sighting');
  assert.equal(pruned.checkpoint.seenPools.PoolA001, undefined);

  // Reappears at 11:05 → fresh firstSeenAt (the checkpoint holds the
  // new value; the old one is gone from the checkpoint).
  const rediscovered = applyDiscoveryToCheckpoint(
    pruned.checkpoint,
    [{ mint: 'MINT_A', source: 'trending_pools', pools: [{ address: 'PoolA001', receipt: iso(BASE_MS + 65 * MIN), createdAt: '2026-12-02T09:00:00Z' }] }],
    BASE_MS + 65 * MIN,
  );
  assert.equal(rediscovered.checkpoint.firstSeen.MINT_A.firstSeenAt, iso(BASE_MS + 65 * MIN), 'fresh firstSeenAt on re-discovery');
  assert.equal(rediscovered.checkpoint.firstSeen.MINT_A.lastSeenAt, iso(BASE_MS + 65 * MIN));
  assert.equal(rediscovered.checkpoint.firstSeen.MINT_A.firstSource, 'trending_pools');

  // History keeps the original 10:00: an observation record carrying
  // the original firstSeenAt still validates (history is append-only;
  // the prune/rediscovery never touches history rows). And an OLD
  // history row without firstSeenAt at all stays valid (no schema bump).
  const originalRecord = {
    recordType: 'observation',
    schemaVersion: 1,
    runId: 'run-1',
    chainId: 'solana',
    mint: 'MINT_A',
    startedAt: iso(BASE_MS),
    observedAt: iso(BASE_MS + MIN),
    facts: {
      priceUsd: 0.001, marketCapUsd: 1_000_000, totalReserveUsd: 600_000, volumeH24Usd: 100_000,
      top10SumPct: 30, top1Pct: 10, holderCount: 1000, holderTrend7dPct: 5, uniqueTradersH24: 500,
      poolCreatedAt: '2026-12-02T09:00:00Z', poolCount: 1, mcLiqRatio: 2,
      firstSeenAt: iso(BASE_MS),
    },
    provenance: [{ endpoint: '/onchain/networks/solana/tokens/MINT_A', fetchedAt: iso(BASE_MS + MIN), timeSource: 'receipt' }],
  };
  assert.deepEqual(validateObservationRecord(originalRecord), { ok: true, errors: [] });
  const oldRow = { ...originalRecord, facts: { ...originalRecord.facts } };
  delete (oldRow.facts as Record<string, unknown>).firstSeenAt;
  assert.deepEqual(validateObservationRecord(oldRow), { ok: true, errors: [] }, 'old history rows without firstSeenAt stay valid');
});

// ---------------------------------------------------------------- T37
test('T37: pool seen continuously >1h keeps firstSeenAt and stays classified seen', () => {
  let checkpoint = emptyCheckpoint(iso(BASE_MS));
  const sighting = (receiptMs: number) => ({
    mint: 'MINT_A',
    source: 'new_pools',
    pools: [{ address: 'PoolA001', receipt: iso(receiptMs), createdAt: '2026-12-02T09:00:00Z' }],
  });
  let result = applyDiscoveryToCheckpoint(checkpoint, [sighting(BASE_MS)], BASE_MS);
  checkpoint = result.checkpoint;
  for (let i = 1; i <= 13; i++) {
    result = applyDiscoveryToCheckpoint(checkpoint, [sighting(BASE_MS + i * 5 * MIN)], BASE_MS + i * 5 * MIN);
    checkpoint = result.checkpoint;
  }
  assert.equal(checkpoint.seenPools.PoolA001.firstSeenAt, iso(BASE_MS), 'pool firstSeenAt constant');
  assert.equal(checkpoint.seenPools.PoolA001.lastSeenAt, iso(BASE_MS + 65 * MIN));
  const pruned = pruneCheckpoint(checkpoint, BASE_MS + 65 * MIN);
  assert.ok(pruned.checkpoint.seenPools.PoolA001, 'pool retained at 11:05');
  // A further sighting is NOT a new pool (stays classified seen).
  const again = applyDiscoveryToCheckpoint(pruned.checkpoint, [sighting(BASE_MS + 70 * MIN)], BASE_MS + 70 * MIN);
  assert.equal(again.newPools, 0);
  assert.equal(again.checkpoint.seenPools.PoolA001.firstSeenAt, iso(BASE_MS));
});

// ---------------------------------------------------------------- T38
test('T38: pool unseen >1h then reappears — classified new again (duplicate), firstSeenAt=11:05', () => {
  const seeded = v3Checkpoint({
    seenPools: { PoolA001: { firstSeenAt: iso(BASE_MS), lastSeenAt: iso(BASE_MS) } },
  });
  const pruned = pruneCheckpoint(seeded, BASE_MS + 65 * MIN);
  assert.equal(pruned.checkpoint.seenPools.PoolA001, undefined, 'pool pruned after >1h without a sighting');
  const rediscovered = applyDiscoveryToCheckpoint(
    pruned.checkpoint,
    [{ mint: 'MINT_A', source: 'new_pools', pools: [{ address: 'PoolA001', receipt: iso(BASE_MS + 65 * MIN), createdAt: '2026-12-02T09:00:00Z' }] }],
    BASE_MS + 65 * MIN,
  );
  assert.equal(rediscovered.newPools, 1, 'pool classified new again');
  assert.equal(rediscovered.checkpoint.seenPools.PoolA001.firstSeenAt, iso(BASE_MS + 65 * MIN), 'fresh pool firstSeenAt');
  assert.equal(rediscovered.checkpoint.seenPools.PoolA001.lastSeenAt, iso(BASE_MS + 65 * MIN));
});

// ---------------------------------------------------------------- T39
test('T39: migration v2→v3 — lastSeenAt backfilled from mtime, firstSeenAt retained, write → version 3; version=1 still rejected; v3 read directly', () => {
  const stateDir = tmpStateDir();
  const file = checkpointFile(stateDir);
  const mtimeMs = BASE_MS + 30 * MIN;
  writeJsonFile(
    file,
    v2Checkpoint({
      firstSeen: {
        MINT_A: { firstSeenAt: iso(BASE_MS - 60 * MIN), firstSource: 'new_pools' },
        MINT_B: { firstSeenAt: iso(BASE_MS - 10 * MIN), firstSource: 'trending_pools' },
      },
      seenPools: { PoolA001: iso(BASE_MS - 60 * MIN) },
    }),
    mtimeMs,
  );
  const loaded = readCheckpoint(stateDir, { nowMs: BASE_MS + 30 * MIN });
  assert.equal(loaded.status, 'migrated');
  assert.equal(loaded.migrated, true);
  assert.equal(loaded.checkpoint.version, 3);
  // lastSeenAt backfilled from the file mtime for every entry.
  assert.equal(loaded.checkpoint.firstSeen.MINT_A.lastSeenAt, iso(mtimeMs));
  assert.equal(loaded.checkpoint.firstSeen.MINT_B.lastSeenAt, iso(mtimeMs));
  assert.equal(loaded.checkpoint.seenPools.PoolA001.lastSeenAt, iso(mtimeMs));
  // firstSeenAt retained, never overwritten.
  assert.equal(loaded.checkpoint.firstSeen.MINT_A.firstSeenAt, iso(BASE_MS - 60 * MIN));
  assert.equal(loaded.checkpoint.firstSeen.MINT_B.firstSeenAt, iso(BASE_MS - 10 * MIN));
  assert.equal(loaded.checkpoint.seenPools.PoolA001.firstSeenAt, iso(BASE_MS - 60 * MIN));
  assert.match(loaded.warnings.join(' '), /discovery-checkpoint-migrated-v2-v3: 3 entries, lastSeenAt estimated from file mtime/);

  // Write → the file on disk is version 3 with lastSeenAt filled.
  writeCheckpoint(stateDir, loaded.checkpoint, BASE_MS + 30 * MIN);
  const onDisk = readJsonFile(file) as CheckpointV3;
  assert.equal(onDisk.version, 3);
  assert.equal(onDisk.firstSeen.MINT_A.lastSeenAt, iso(mtimeMs));
  assert.equal(readCheckpoint(stateDir, { nowMs: BASE_MS + 30 * MIN }).status, 'ok', 'v3 read directly after migration');

  // version=1 is still rejected as corrupt.
  const v1Dir = tmpStateDir();
  writeJsonFile(checkpointFile(v1Dir), { version: 1, firstSeen: {}, seenPools: {} });
  assert.throws(() => readCheckpoint(v1Dir, { nowMs: BASE_MS }), CheckpointCorruptError);

  // A v3 file is read directly (no migration, no warning).
  const v3Dir = tmpStateDir();
  writeJsonFile(checkpointFile(v3Dir), v3Checkpoint());
  const v3 = readCheckpoint(v3Dir, { nowMs: BASE_MS });
  assert.equal(v3.status, 'ok');
  assert.equal(v3.migrated, false);
  assert.deepEqual(v3.warnings, []);

  // The migration helper is pure (its input is untouched).
  const v2 = v2Checkpoint({
    firstSeen: { MINT_A: { firstSeenAt: iso(BASE_MS), firstSource: 'new_pools' } },
    seenPools: { PoolA001: iso(BASE_MS) },
  });
  const before = JSON.stringify(v2);
  migrateCheckpointV2toV3(v2, iso(BASE_MS + 5 * MIN));
  assert.equal(JSON.stringify(v2), before);
});

// ---------------------------------------------------------------- T46
test('T46: migration with inactive entries (v1.6 R-2/K-1) — (a) both entries get lastSeenAt = mtime (fallback estimate, NOT activity); (b) M1 retained right after migration (documented false retention); (c) after mtime+1h M1 is pruned while a re-seen M2 gets its actual lastSeenAt; (d) exact migration warning; (e) firstSeenAt unchanged', () => {
  const stateDir = tmpStateDir();
  const file = checkpointFile(stateDir);
  const mtimeMs = BASE_MS;
  writeJsonFile(
    file,
    v2Checkpoint({
      firstSeen: {
        MINT_M1: { firstSeenAt: iso(BASE_MS - 5 * 60 * MIN), firstSource: 'new_pools' },
        MINT_M2: { firstSeenAt: iso(BASE_MS - 30 * MIN), firstSource: 'trending_pools' },
      },
      seenPools: {},
    }),
    mtimeMs,
  );
  const loaded = readCheckpoint(stateDir, { nowMs: BASE_MS });
  assert.equal(loaded.status, 'migrated');
  // (a) Both entries get the SAME mtime estimate — the mtime is a
  // migration fallback estimate, NOT evidence and NOT an upper bound
  // on last activity (v1.6 R-2/K-1).
  assert.equal(loaded.checkpoint.firstSeen.MINT_M1.lastSeenAt, iso(mtimeMs));
  assert.equal(loaded.checkpoint.firstSeen.MINT_M2.lastSeenAt, iso(mtimeMs));
  // (e) firstSeenAt unchanged by migration.
  assert.equal(loaded.checkpoint.firstSeen.MINT_M1.firstSeenAt, iso(BASE_MS - 5 * 60 * MIN));
  assert.equal(loaded.checkpoint.firstSeen.MINT_M2.firstSeenAt, iso(BASE_MS - 30 * MIN));
  // (d) Exact migration warning (v1.6 R-3; the CLI + snapshot parts
  // are verified by a scratch CLI run, reported in the Phase 2 report).
  assert.deepEqual(loaded.warnings, [
    'discovery-checkpoint-migrated-v2-v3: 2 entries, lastSeenAt estimated from file mtime',
  ]);
  // (b) M1 is RETAINED right after migration — documented false
  // retention (it was actually inactive for 5h), not a failure.
  const rightAfter = pruneCheckpoint(loaded.checkpoint, BASE_MS);
  assert.ok(rightAfter.checkpoint.firstSeen.MINT_M1, 'M1 retained immediately after migration (false retention)');
  assert.ok(rightAfter.checkpoint.firstSeen.MINT_M2);

  // (c) On the next poll after mtime+1h: M1 is not re-seen → pruned;
  // M2 IS re-seen → gets its actual lastSeenAt (not the mtime estimate).
  const pollMs = BASE_MS + 60 * MIN + 1;
  const applied = applyDiscoveryToCheckpoint(
    loaded.checkpoint,
    [{ mint: 'MINT_M2', source: 'trending_pools', pools: [{ address: 'PoolM2', receipt: iso(pollMs), createdAt: '2026-12-02T09:00:00Z' }] }],
    pollMs,
  );
  const pruned = pruneCheckpoint(applied.checkpoint, pollMs);
  assert.equal(pruned.checkpoint.firstSeen.MINT_M1, undefined, 'M1 pruned after mtime+1h without a sighting');
  assert.ok(pruned.checkpoint.firstSeen.MINT_M2, 'M2 retained (re-seen)');
  assert.equal(pruned.checkpoint.firstSeen.MINT_M2.lastSeenAt, iso(pollMs), 'M2 lastSeenAt is the actual poll receipt');
  assert.equal(pruned.checkpoint.firstSeen.MINT_M2.firstSeenAt, iso(BASE_MS - 30 * MIN), 'M2 firstSeenAt still the original');
});

