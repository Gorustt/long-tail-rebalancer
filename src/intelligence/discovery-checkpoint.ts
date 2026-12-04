/**
 * MVP-P0-1 Fase 2 — Discovery checkpoint (schema v3).
 *
 * The checkpoint is the SOLE persistent record of `firstSeenAt` for
 * non-scored candidates (dropped, screened-out, failed-fetch). History
 * stores `firstSeenAt` only for scored tokens (facts.firstSeenAt);
 * there is NO history backup for non-scored candidates — an accepted
 * MVP design limitation (v1.7 §2.2).
 *
 * Rules (owner's Phase 2 §2, binding):
 * - `firstSeenAt` is IMMUTABLE once recorded (retained from the
 *   checkpoint; a new mint gets the poll receipt time).
 * - `lastSeenAt` is updated every time a mint is re-sighted in
 *   discovery (any source, any pool); a pool's `lastSeenAt` only when
 *   that pool address appears on a fetched page.
 * - Retention is keyed on `lastSeenAt` (v1.4): prune when
 *   `now − lastSeenAt > 1h` (exactly 1h is kept); cap 10,000 entries
 *   per map, oldest `lastSeenAt` first (tie: address ascending).
 * - Checkpoint NOT FOUND → the caller may use a valid empty
 *   CheckpointV3 (fresh start + warning).
 * - Checkpoint FOUND BUT CORRUPT/INVALID → REJECT: the file is
 *   preserved (never overwritten/deleted/replaced), a clear warning
 *   names the path + the validation reason, and NO unrecoverable
 *   data is claimed reconstructed. The run ABORTS (fail-closed,
 *   consistent with AD-29/AD-30) — the CLI catches
 *   `CheckpointCorruptError` and exits 1 before any API call.
 * - Migration v2 → v3 backfills `lastSeenAt` from the checkpoint
 *   file mtime. That mtime value is a MIGRATION FALLBACK ESTIMATE
 *   (owner's definition, v1.6 R-2/K-1): it is NOT evidence and NOT
 *   an upper bound on last activity. Entries that were actually
 *   inactive can be retained until ~1h after migration plus at most
 *   one poll interval; that is an accepted fallback consequence.
 *   The migration warning MUST appear in the CLI at migration time
 *   (v1.6 R-3); the snapshot stores it only IF the snapshot is
 *   successfully written.
 * - The rebuild function (Option A, pure function) is Fase 5 — this
 *   module only provides the CheckpointV3 type + readCheckpoint
 *   that the future rebuild caller will use. It is NOT built here.
 *
 * All functions here are pure except readCheckpoint/writeCheckpoint
 * (file I/O). No live API, no network.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export const CHECKPOINT_VERSION = 3;
export const CHECKPOINT_REL_PATH = 'discovery/new-pools-solana.json';
export const CHECKPOINT_RETENTION_MS = 3_600_000; // 1h
export const CHECKPOINT_CAP = 10_000;

export interface FirstSeenEntry {
  firstSeenAt: string;
  lastSeenAt: string;
  firstSource: string;
}

export interface SeenPoolEntry {
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface CheckpointLastPoll {
  fetchedAt: string;
  newPools: number;
  latePools: number;
  capHit: boolean;
}

export interface CheckpointV3 {
  version: 3;
  updatedAt: string;
  watermark: string | null;
  firstSeen: Record<string, FirstSeenEntry>;
  seenPools: Record<string, SeenPoolEntry>;
  lastPoll: CheckpointLastPoll;
}

/** v2 shape: firstSeen entries have no lastSeenAt; seenPools values are plain ISO strings. */
export interface CheckpointV2 {
  version: 2;
  updatedAt?: string;
  watermark?: string | null;
  firstSeen: Record<string, { firstSeenAt: string; firstSource?: string }>;
  seenPools: Record<string, string>;
  lastPoll?: Record<string, unknown>;
}

/** Error thrown by readCheckpoint when the file exists but is corrupt/invalid. */
export class CheckpointCorruptError extends Error {
  readonly path: string;
  readonly reason: string;
  constructor(relPath: string, reason: string) {
    super(`discovery-checkpoint-corrupt: ${relPath}: ${reason}`);
    this.name = 'CheckpointCorruptError';
    this.path = relPath;
    this.reason = reason;
  }
}

export function checkpointPath(stateDir: string): string {
  return path.join(stateDir, CHECKPOINT_REL_PATH);
}

export function emptyCheckpoint(nowIso: string): CheckpointV3 {
  return {
    version: 3,
    updatedAt: nowIso,
    watermark: null,
    firstSeen: {},
    seenPools: {},
    lastPoll: { fetchedAt: nowIso, newPools: 0, latePools: 0, capHit: false },
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidIso(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && !Number.isNaN(Date.parse(v));
}

/**
 * Validate a parsed checkpoint (lenient on unknown fields, v1.3 R-11):
 * over-cap is accepted (pruned on write), future timestamps are
 * accepted. Only truly corrupt content is rejected: wrong shape,
 * unsupported version, or non-ISO timestamp values.
 * Returns { ok: true, checkpoint } or { ok: false, reason }.
 */
export function validateCheckpoint(
  data: unknown,
): { ok: true; checkpoint: CheckpointV2 | CheckpointV3 } | { ok: false; reason: string } {
  if (!isRecord(data)) return { ok: false, reason: 'top-level value is not an object' };
  if (data.version !== 2 && data.version !== 3) {
    return { ok: false, reason: `unsupported version ${String(data.version)} (expected 2 or 3)` };
  }
  if (data.updatedAt !== undefined && !isValidIso(data.updatedAt)) {
    return { ok: false, reason: 'updatedAt is not a valid ISO timestamp' };
  }
  if (data.watermark !== undefined && data.watermark !== null && typeof data.watermark !== 'string') {
    return { ok: false, reason: 'watermark is not a string or null' };
  }
  if (data.firstSeen !== undefined && !isRecord(data.firstSeen)) {
    return { ok: false, reason: 'firstSeen is not an object' };
  }
  if (data.seenPools !== undefined && !isRecord(data.seenPools)) {
    return { ok: false, reason: 'seenPools is not an object' };
  }
  if (data.lastPoll !== undefined && !isRecord(data.lastPoll)) {
    return { ok: false, reason: 'lastPoll is not an object' };
  }
  const firstSeen = (data.firstSeen ?? {}) as Record<string, unknown>;
  for (const [mint, entry] of Object.entries(firstSeen)) {
    if (!isRecord(entry)) return { ok: false, reason: `firstSeen[${mint}] is not an object` };
    if (!isValidIso(entry.firstSeenAt)) {
      return { ok: false, reason: `firstSeen[${mint}].firstSeenAt is not a valid ISO timestamp` };
    }
    if (data.version === 3) {
      if (!isValidIso(entry.lastSeenAt)) {
        return { ok: false, reason: `firstSeen[${mint}].lastSeenAt is not a valid ISO timestamp` };
      }
      if (entry.firstSource !== undefined && typeof entry.firstSource !== 'string') {
        return { ok: false, reason: `firstSeen[${mint}].firstSource is not a string` };
      }
    } else if (entry.firstSource !== undefined && typeof entry.firstSource !== 'string') {
      return { ok: false, reason: `firstSeen[${mint}].firstSource is not a string` };
    }
  }
  const seenPools = (data.seenPools ?? {}) as Record<string, unknown>;
  for (const [addr, entry] of Object.entries(seenPools)) {
    if (data.version === 3) {
      if (!isRecord(entry)) return { ok: false, reason: `seenPools[${addr}] is not an object` };
      if (!isValidIso(entry.firstSeenAt)) {
        return { ok: false, reason: `seenPools[${addr}].firstSeenAt is not a valid ISO timestamp` };
      }
      if (!isValidIso(entry.lastSeenAt)) {
        return { ok: false, reason: `seenPools[${addr}].lastSeenAt is not a valid ISO timestamp` };
      }
    } else if (!isValidIso(entry)) {
      return { ok: false, reason: `seenPools[${addr}] is not a valid ISO timestamp` };
    }
  }
  return { ok: true, checkpoint: data as unknown as CheckpointV2 | CheckpointV3 };
}

/**
 * Migrate a v2 checkpoint to v3 in memory. Every entry lacking
 * `lastSeenAt` gets `lastSeenAt` = the file mtime (a migration
 * fallback estimate — NOT evidence, NOT an upper bound; v1.6 R-2/K-1).
 * `firstSeenAt` is retained, never overwritten. The writer always
 * writes v3; the file on disk is NOT changed by migration alone.
 * Returns the migrated checkpoint and the number of entries backfilled.
 */
export function migrateCheckpointV2toV3(
  data: CheckpointV2,
  mtimeIso: string,
): { checkpoint: CheckpointV3; backfilled: number } {
  let backfilled = 0;
  const firstSeen: Record<string, FirstSeenEntry> = {};
  for (const [mint, entry] of Object.entries(data.firstSeen ?? {})) {
    firstSeen[mint] = {
      firstSeenAt: entry.firstSeenAt,
      lastSeenAt: mtimeIso,
      firstSource: entry.firstSource ?? 'new_pools',
    };
    backfilled += 1;
  }
  const seenPools: Record<string, SeenPoolEntry> = {};
  for (const [addr, firstSeenAt] of Object.entries(data.seenPools ?? {})) {
    seenPools[addr] = { firstSeenAt, lastSeenAt: mtimeIso };
    backfilled += 1;
  }
  const lastPollRaw = isRecord(data.lastPoll) ? data.lastPoll : null;
  const lastPoll: CheckpointLastPoll = {
    fetchedAt: isValidIso(lastPollRaw?.fetchedAt) ? (lastPollRaw.fetchedAt as string) : mtimeIso,
    newPools: typeof lastPollRaw?.newPools === 'number' ? lastPollRaw.newPools : 0,
    latePools: typeof lastPollRaw?.latePools === 'number' ? lastPollRaw.latePools : 0,
    capHit: lastPollRaw?.capHit === true,
  };
  return {
    checkpoint: {
      version: 3,
      updatedAt: isValidIso(data.updatedAt) ? (data.updatedAt as string) : mtimeIso,
      watermark: typeof data.watermark === 'string' ? data.watermark : null,
      firstSeen,
      seenPools,
      lastPoll,
    },
    backfilled,
  };
}

export type CheckpointLoadStatus = 'ok' | 'missing' | 'migrated';

export interface CheckpointLoadResult {
  status: CheckpointLoadStatus;
  checkpoint: CheckpointV3;
  warnings: string[];
  migrated: boolean;
}

/**
 * Read + validate the checkpoint. Missing → a valid empty
 * CheckpointV3 + a warning (fresh start is allowed). Corrupt →
 * throws CheckpointCorruptError; the file is preserved. v2 →
 * migrated in memory (file untouched) + a migration warning.
 */
export function readCheckpoint(stateDir: string, opts: { nowMs?: number } = {}): CheckpointLoadResult {
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const file = checkpointPath(stateDir);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        status: 'missing',
        checkpoint: emptyCheckpoint(nowIso),
        warnings: [`discovery-checkpoint-missing: ${CHECKPOINT_REL_PATH} (fresh start)`],
        migrated: false,
      };
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (err) {
    throw new CheckpointCorruptError(
      CHECKPOINT_REL_PATH,
      `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const validated = validateCheckpoint(parsed);
  if (!validated.ok) throw new CheckpointCorruptError(CHECKPOINT_REL_PATH, validated.reason);
  if (validated.checkpoint.version === 3) {
    const c = validated.checkpoint;
    return {
      status: 'ok',
      checkpoint: {
        version: 3,
        updatedAt: c.updatedAt,
        watermark: c.watermark,
        firstSeen: c.firstSeen,
        seenPools: c.seenPools,
        lastPoll: c.lastPoll,
      },
      warnings: [],
      migrated: false,
    };
  }
  // v2 → migrate in memory; lastSeenAt estimated from the file mtime.
  let mtimeIso = nowIso;
  try {
    mtimeIso = fs.statSync(file).mtime.toISOString();
  } catch {
    // Fall back to the read time if the mtime is unavailable.
  }
  const { checkpoint, backfilled } = migrateCheckpointV2toV3(validated.checkpoint, mtimeIso);
  return {
    status: 'migrated',
    checkpoint,
    warnings: [
      `discovery-checkpoint-migrated-v2-v3: ${backfilled} entries, lastSeenAt estimated from file mtime`,
    ],
    migrated: true,
  };
}

/**
 * Pure retention + cap prune (v1.4 §1.3). Retention: prune when
 * `now − lastSeenAt > 1h`; an entry with `lastSeenAt` exactly 1h is
 * kept (strict `>`). Cap: keep the 10,000 entries with the newest
 * `lastSeenAt` (tie: address ascending), oldest pruned first.
 * Does NOT mutate its input.
 */
export function pruneCheckpoint(
  data: CheckpointV3,
  nowMs: number,
): { checkpoint: CheckpointV3; warnings: string[] } {
  const warnings: string[] = [];
  const keep = (lastSeenAt: string): boolean => nowMs - Date.parse(lastSeenAt) <= CHECKPOINT_RETENTION_MS;
  const firstSeen: Record<string, FirstSeenEntry> = {};
  for (const [mint, entry] of Object.entries(data.firstSeen)) {
    if (keep(entry.lastSeenAt)) firstSeen[mint] = entry;
  }
  const seenPools: Record<string, SeenPoolEntry> = {};
  for (const [addr, entry] of Object.entries(data.seenPools)) {
    if (keep(entry.lastSeenAt)) seenPools[addr] = entry;
  }
  const cap = <T>(map: Record<string, T & { lastSeenAt: string }>, kind: 'firstSeen' | 'seenPools'): Record<string, T> => {
    const keys = Object.keys(map);
    if (keys.length <= CHECKPOINT_CAP) return map as Record<string, T>;
    const sorted = keys.sort((a, b) => {
      const d = Date.parse(map[a].lastSeenAt) - Date.parse(map[b].lastSeenAt);
      return d !== 0 ? d : a < b ? -1 : a > b ? 1 : 0;
    });
    const pruned = sorted.length - CHECKPOINT_CAP;
    const kept = sorted.slice(pruned);
    warnings.push(
      kind === 'firstSeen'
        ? `discovery-firstseen-cap-hit: pruned ${pruned} entries (cap ${CHECKPOINT_CAP})`
        : `discovery-seen-pools-cap-hit: pruned ${pruned} entries (cap ${CHECKPOINT_CAP})`,
    );
    return Object.fromEntries(kept.map((k) => [k, map[k]])) as Record<string, T>;
  };
  return {
    checkpoint: {
      ...data,
      firstSeen: cap(firstSeen, 'firstSeen'),
      seenPools: cap(seenPools, 'seenPools'),
    },
    warnings,
  };
}

/** One mint sighted on a fetched discovery page. */
export interface PoolSighting {
  address: string | null;
  receipt: string;
  createdAt: string | null;
}

export interface MintSighting {
  mint: string;
  source: string;
  pools: PoolSighting[];
}

export interface ApplyDiscoveryResult {
  checkpoint: CheckpointV3;
  newFirstSeenMints: string[];
  newPools: number;
  watermark: string | null;
}

/**
 * Pure discovery step 5 (v1.2 §4.5): merge one poll's sightings
 * into the checkpoint. `firstSeenAt` is retained for known mints
 * and is the earliest receipt among the mint's pools for new mints;
 * `lastSeenAt` is the latest receipt among the mint's pools.
 * `firstSource` is retained for known mints, set for new ones.
 * Every pool address on a fetched page updates `seenPools`
 * (`firstSeenAt` retained, `lastSeenAt` = latest receipt for that
 * address). The watermark is the max `poolCreatedAt` across sighted
 * pools (or the previous watermark when none). `latePools` is 0 —
 * late classification via the watermark is Fase 4 (T29/T30).
 * Does NOT prune (pruning happens at write time).
 */
export function applyDiscoveryToCheckpoint(
  checkpoint: CheckpointV3,
  sightings: MintSighting[],
  nowMs: number,
): ApplyDiscoveryResult {
  const nowIso = new Date(nowMs).toISOString();
  const firstSeen: Record<string, FirstSeenEntry> = { ...checkpoint.firstSeen };
  const seenPools: Record<string, SeenPoolEntry> = { ...checkpoint.seenPools };
  const newFirstSeenMints: string[] = [];
  let newPools = 0;
  let watermark = checkpoint.watermark;
  let latestReceipt: string | null = null;
  for (const sighting of sightings) {
    if (sighting.pools.length === 0) continue;
    const receipts = sighting.pools.map((p) => p.receipt).sort();
    const firstReceipt = receipts[0];
    const lastReceipt = receipts[receipts.length - 1];
    if (latestReceipt === null || lastReceipt > latestReceipt) latestReceipt = lastReceipt;
    const existing = firstSeen[sighting.mint];
    if (existing) {
      firstSeen[sighting.mint] = { ...existing, lastSeenAt: lastReceipt };
    } else {
      firstSeen[sighting.mint] = {
        firstSeenAt: firstReceipt,
        lastSeenAt: lastReceipt,
        firstSource: sighting.source,
      };
      newFirstSeenMints.push(sighting.mint);
    }
    for (const pool of sighting.pools) {
      if (pool.createdAt !== null && (watermark === null || pool.createdAt > watermark)) {
        watermark = pool.createdAt;
      }
      if (pool.address === null) continue;
      const poolExisting = seenPools[pool.address];
      if (poolExisting) {
        seenPools[pool.address] = { ...poolExisting, lastSeenAt: pool.receipt };
      } else {
        seenPools[pool.address] = { firstSeenAt: pool.receipt, lastSeenAt: pool.receipt };
        newPools += 1;
      }
    }
  }
  return {
    checkpoint: {
      ...checkpoint,
      updatedAt: nowIso,
      watermark,
      firstSeen,
      seenPools,
      lastPoll: {
        fetchedAt: latestReceipt ?? nowIso,
        newPools,
        latePools: 0,
        capHit: false,
      },
    },
    newFirstSeenMints,
    newPools,
    watermark,
  };
}

export interface CheckpointWriteResult {
  warnings: string[];
  checkpoint: CheckpointV3;
}

/**
 * Atomic checkpoint write (v1.2 §4.4): prune (retention + cap),
 * then write to a temp file in the same directory and rename over
 * the target (temp + rename; best-effort fsync, temp cleaned up on
 * failure). A failed write leaves the old checkpoint intact and
 * throws. The returned checkpoint is the pruned copy actually
 * written. `lastPoll.capHit` is set when cap pruning dropped entries.
 */
export function writeCheckpoint(
  stateDir: string,
  data: CheckpointV3,
  nowMs: number,
): CheckpointWriteResult {
  const { checkpoint: pruned, warnings } = pruneCheckpoint(data, nowMs);
  const nowIso = new Date(nowMs).toISOString();
  const capHit = warnings.length > 0;
  const toWrite: CheckpointV3 = {
    ...pruned,
    updatedAt: nowIso,
    lastPoll: { ...pruned.lastPoll, capHit },
  };
  const file = checkpointPath(stateDir);
  const dir = path.dirname(file);
  const tmp = `${file}.tmp`;
  let serialized: string;
  try {
    serialized = JSON.stringify(toWrite);
  } catch (err) {
    throw new Error(`discovery-checkpoint-write-failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, serialized, 'utf8');
    try {
      const fd = fs.openSync(tmp, 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Best-effort fsync; the rename below is the atomicity guarantee.
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Temp file may not exist (mkdir failed first); ignore.
    }
    throw new Error(
      `discovery-checkpoint-write-failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return { warnings, checkpoint: toWrite };
}
