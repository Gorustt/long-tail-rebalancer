/**
 * Meme Radar history — Part A (Storage/History Foundation), Gate 1.
 *
 * Design basis: S1 final revision (2026-12-02) — local private append-only
 * JSONL in state/history/, one file per UTC day (file date = the cycle's
 * startedAt UTC date), plus latest-snapshot.json, .staging/, .lock.
 *
 * SCOPE (Gate 1, Stages 1-3 only):
 * - Record types + cycle-record validation (Stage 1, this file).
 * - Append / verify / read + history:check (Stage 2).
 * - Lock guard, staging, cycle flow, retry (Stage 3).
 *
 * NOT in Gate 1 (do not add here):
 * - Radar integration / provenance population (Stage 4, Gate 2).
 * - STALE / freshness / scorerVersion changes (Stage 5, Gate 4) — this
 *   file must NOT touch types.ts or snapshot.ts.
 * - Backup / HMAC / restore / prune (Stage 6, Gate 5).
 *
 * Invariants (final S1 revision):
 * - Observation = raw API values; null = unavailable, NEVER 0 (writer
 *   rule; the validator cannot distinguish a real 0 from a fabricated
 *   one, so it accepts any finite number).
 * - Score = computed values; carries schemaVersion + scorerVersion.
 *   Full evidence strings live ONLY in the active snapshot (direction
 *   A.6); history score components carry no evidence[].
 * - Cycle record = commit marker, written LAST. payloadHash = SHA-256
 *   over the exact appended bytes of ALL rows for the runId (scored
 *   pairs + orphan observations, in append order, each line incl. '\n').
 *   expectedRecordCount = 2 * len(scoredMints) + len(orphanMints).
 * - Status (final):
 *     complete ⟺ failedMints == [] AND errors == []
 *       (hence orphanMints == []; all-screened-out is complete)
 *     partial  ⟺ failedMints != [] AND (scoredMints != [] OR orphanMints != [])
 *       (orphans-only is partial, never failed)
 *     failed   ⟺ scoredMints == [] AND orphanMints == []
 *       AND expectedRecordCount == 0 AND payloadHash == null
 *       AND (failedMints != [] OR errors != [])
 *   No cycle record (crash) = INCOMPLETE, which is NOT the failed status.
 * - orphanMints ⊆ failedMints; scoredMints ∩ failedMints == ∅;
 *   scoredMints ∩ orphanMints == ∅; no duplicates inside any list.
 * - A complete cycle with no rows (all screened out) has
 *   expectedRecordCount == 0 and payloadHash == SHA-256("") (the empty
 *   hash), NOT null. payloadHash is null ONLY for the failed status.
 * - Duplicate runId / duplicate (runId, mint, recordType) keys are
 *   CORRUPT, never silently deduped (revision 2026-12-02 18:22 WIB).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { validateSnapshot } from './snapshot';
import type { RadarSnapshot } from './types';

/** Record-format version. Readers reject an unknown schemaVersion. */
export const HISTORY_SCHEMA_VERSION = 1;
/** Scoring-formula version (Tahap 2 §8). Independent of schemaVersion. */
export const SCORER_VERSION = 'tahap2-s8-v0';
export const HISTORY_CHAIN_ID = 'solana';

export type CycleStatus = 'complete' | 'partial' | 'failed';

/** SHA-256 of the empty string (a complete cycle with no rows). */
export const EMPTY_HASH = crypto.createHash('sha256').update('').digest('hex');

export function sha256Hex(data: string): string {
  return crypto.createHash('sha256').update(data, 'utf-8').digest('hex');
}

/**
 * SHA-256 over the exact appended bytes of ALL rows for one runId, in
 * append order. Each row is its JSON line including the trailing '\n'.
 * The reader recomputes this over the raw line bytes it read (it never
 * re-serialises), so field order inside a row does not affect the hash.
 */
export function computePayloadHash(rowBytes: string[]): string {
  return sha256Hex(rowBytes.join(''));
}

/** Raw numbers behind a score (mirrors ScoredToken.facts, types.ts). */
export interface ObservationFacts {
  priceUsd: number | null;
  marketCapUsd: number | null;
  totalReserveUsd: number | null;
  volumeH24Usd: number | null;
  top10SumPct: number | null;
  top1Pct: number | null;
  holderCount: number | null;
  holderTrend7dPct: number | null;
  uniqueTradersH24: number | null;
  poolCreatedAt: string | null;
  poolCount: number;
  mcLiqRatio: number | null;
}

/**
 * Compact provenance for one source (direction A.6). Full evidence
 * strings live only in the active snapshot, never in history.
 * timeSource: 'api' = the response carried the timestamp;
 * 'receipt' = receipt time (CoinGecko onchain carries no per-value ts).
 */
export interface ObservationProvenance {
  endpoint: string;
  fetchedAt: string;
  timeSource: 'api' | 'receipt';
}

export interface ObservationRecord {
  recordType: 'observation';
  schemaVersion: 1;
  runId: string;
  chainId: 'solana';
  mint: string;
  /** Cycle start (UTC ISO). Determines the partition file. */
  startedAt: string;
  /** When this observation was ASSEMBLED (after its last required fetch). */
  observedAt: string;
  facts: ObservationFacts;
  provenance: ObservationProvenance[];
}

/**
 * Computed score for one token. Components carry NO evidence[] (full
 * evidence strings live only in the active snapshot, direction A.6);
 * auditability rests on the observation facts + scorerVersion.
 */
export interface HistoryComponentResult {
  key: 'M' | 'L' | 'O' | 'H' | 'D' | 'A';
  name: string;
  weight: number;
  status: 'COMPUTABLE' | 'NOT_COMPUTABLE';
  /** 0-100 when COMPUTABLE, null otherwise. Never 0 as a guess. */
  score: number | null;
  band: string | null;
  missing: string[];
}

export interface ScoreRecord {
  recordType: 'score';
  schemaVersion: 1;
  scorerVersion: string;
  runId: string;
  chainId: 'solana';
  mint: string;
  startedAt: string;
  /** Same as the paired observation's observedAt. */
  observedAt: string;
  symbol: string | null;
  name: string | null;
  lifecycle: 'NEW_POOL' | 'ESTABLISHED' | 'MATURE' | 'UNKNOWN';
  primaryPool: string | null;
  oldestPool: string | null;
  components: HistoryComponentResult[];
  composite: number | null;
  coveragePct: number;
  scoreStatus: 'PROVISIONAL' | 'FINAL';
  confidencePct: number;
  confidenceBand: 'FULL' | 'LOW_CONFIDENCE' | 'INSUFFICIENT_DATA';
  advice: 'INSUFFICIENT_DATA' | 'AVOID' | 'HIGH_RISK' | 'INVESTIGATE' | 'WATCHLIST';
  flags: string[];
  missing: string[];
}

/** Screened-out token in history: mint + reasons only (no full object). */
export interface ScreenedOutHistory {
  mint: string;
  reasons: string[];
}

export interface CycleRecord {
  recordType: 'cycle';
  schemaVersion: 1;
  runId: string;
  chainId: 'solana';
  /** Cycle start (UTC ISO). Determines the partition file. */
  startedAt: string;
  /** When the snapshot payload was produced (UTC ISO). */
  generatedAt: string;
  status: CycleStatus;
  /** Tokens with BOTH an observation row and a score row appended. */
  scoredMints: string[];
  /** Tokens with an observation row but NO score row. ⊆ failedMints. */
  orphanMints: string[];
  /** Tokens that failed (fetch / validation / append). */
  failedMints: string[];
  /** Cycle-level failures (fetch-failed / validation-failed / append-failed). */
  errors: string[];
  /** 2 * len(scoredMints) + len(orphanMints). */
  expectedRecordCount: number;
  /** SHA-256 over all row bytes for the runId; null ONLY when failed. */
  payloadHash: string | null;
  screenedOut: ScreenedOutHistory[];
}

export type HistoryRecord = ObservationRecord | ScoreRecord | CycleRecord;

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function isIso(s: unknown): s is string {
  return typeof s === 'string' && !Number.isNaN(Date.parse(s));
}

function isNumOrNull(v: unknown): boolean {
  return v === null || (typeof v === 'number' && Number.isFinite(v));
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function hasNoDuplicates(list: string[]): boolean {
  return new Set(list).size === list.length;
}

const HEX64 = /^[0-9a-f]{64}$/;
const COMPONENT_KEYS = new Set(['M', 'L', 'O', 'H', 'D', 'A']);
const COMPONENT_STATUS = new Set(['COMPUTABLE', 'NOT_COMPUTABLE']);
const LIFECYCLE = new Set(['NEW_POOL', 'ESTABLISHED', 'MATURE', 'UNKNOWN']);
const SCORE_STATUS = new Set(['PROVISIONAL', 'FINAL']);
const CONFIDENCE_BAND = new Set(['FULL', 'LOW_CONFIDENCE', 'INSUFFICIENT_DATA']);
const ADVICE = new Set(['INSUFFICIENT_DATA', 'AVOID', 'HIGH_RISK', 'INVESTIGATE', 'WATCHLIST']);
const CYCLE_STATUS = new Set(['complete', 'partial', 'failed']);

function validateFacts(f: unknown, errors: string[], where: string): void {
  if (typeof f !== 'object' || f === null || Array.isArray(f)) {
    errors.push(`${where} must be an object`);
    return;
  }
  const facts = f as Record<string, unknown>;
  const numFields = [
    'priceUsd', 'marketCapUsd', 'totalReserveUsd', 'volumeH24Usd',
    'top10SumPct', 'top1Pct', 'holderCount', 'holderTrend7dPct',
    'uniqueTradersH24', 'mcLiqRatio',
  ];
  for (const k of numFields) {
    if (!isNumOrNull(facts[k])) errors.push(`${where}.${k} must be a number or null`);
  }
  if (facts.poolCreatedAt !== null && !isIso(facts.poolCreatedAt)) {
    errors.push(`${where}.poolCreatedAt must be an ISO timestamp or null`);
  }
  // MVP-P0-1 Fase 2: firstSeenAt is ISO-or-null-or-absent (same
  // pattern as poolCreatedAt). Old history rows without the field
  // stay valid — no history schema bump.
  if (facts.firstSeenAt !== undefined && facts.firstSeenAt !== null && !isIso(facts.firstSeenAt)) {
    errors.push(`${where}.firstSeenAt must be an ISO timestamp or null`);
  }
  if (typeof facts.poolCount !== 'number' || !Number.isInteger(facts.poolCount) || facts.poolCount < 0) {
    errors.push(`${where}.poolCount must be a non-negative integer`);
  }
}

function validateProvenance(p: unknown, errors: string[], where: string): void {
  if (!Array.isArray(p)) {
    errors.push(`${where} must be an array`);
    return;
  }
  p.forEach((entry, i) => {
    const e = entry as Record<string, unknown>;
    const ew = `${where}[${i}]`;
    if (typeof e !== 'object' || e === null) {
      errors.push(`${ew} must be an object`);
      return;
    }
    if (typeof e.endpoint !== 'string' || e.endpoint.length === 0) errors.push(`${ew}.endpoint must be a non-empty string`);
    if (!isIso(e.fetchedAt)) errors.push(`${ew}.fetchedAt must be an ISO timestamp`);
    if (e.timeSource !== 'api' && e.timeSource !== 'receipt') errors.push(`${ew}.timeSource must be 'api' or 'receipt'`);
  });
}

function validateComponents(cs: unknown, errors: string[], where: string): void {
  if (!Array.isArray(cs)) {
    errors.push(`${where} must be an array`);
    return;
  }
  cs.forEach((c, i) => {
    const comp = c as Record<string, unknown>;
    const cw = `${where}[${i}]`;
    if (typeof comp !== 'object' || comp === null) {
      errors.push(`${cw} must be an object`);
      return;
    }
    if (!COMPONENT_KEYS.has(comp.key as string)) errors.push(`${cw}.key not in allowlist`);
    if (typeof comp.name !== 'string' || comp.name.length === 0) errors.push(`${cw}.name must be a non-empty string`);
    if (typeof comp.weight !== 'number' || !Number.isFinite(comp.weight) || comp.weight < 0) errors.push(`${cw}.weight must be a non-negative number`);
    if (!COMPONENT_STATUS.has(comp.status as string)) errors.push(`${cw}.status not in allowlist`);
    if (!isNumOrNull(comp.score)) errors.push(`${cw}.score must be a number or null`);
    if (comp.status === 'COMPUTABLE' && typeof comp.score !== 'number') errors.push(`${cw}.score must be a number when COMPUTABLE`);
    if (comp.status === 'NOT_COMPUTABLE' && comp.score !== null) errors.push(`${cw}.score must be null when NOT_COMPUTABLE`);
    if (comp.band !== null && typeof comp.band !== 'string') errors.push(`${cw}.band must be a string or null`);
    if (!isStringArray(comp.missing)) errors.push(`${cw}.missing must be a string array`);
  });
}

// ---------------------------------------------------------------------------
// Record validation
// ---------------------------------------------------------------------------

export function validateObservationRecord(r: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (typeof r !== 'object' || r === null || Array.isArray(r)) {
    return { ok: false, errors: ['observation record is not an object'] };
  }
  const rec = r as Record<string, unknown>;
  if (rec.recordType !== 'observation') errors.push('recordType must be observation');
  if (rec.schemaVersion !== HISTORY_SCHEMA_VERSION) errors.push(`schemaVersion must be ${HISTORY_SCHEMA_VERSION}`);
  if (typeof rec.runId !== 'string' || rec.runId.length === 0) errors.push('runId must be a non-empty string');
  if (rec.chainId !== HISTORY_CHAIN_ID) errors.push(`chainId must be ${HISTORY_CHAIN_ID}`);
  if (typeof rec.mint !== 'string' || rec.mint.length === 0) errors.push('mint must be a non-empty string');
  if (!isIso(rec.startedAt)) errors.push('startedAt must be an ISO timestamp');
  if (!isIso(rec.observedAt)) errors.push('observedAt must be an ISO timestamp');
  validateFacts(rec.facts, errors, 'facts');
  validateProvenance(rec.provenance, errors, 'provenance');
  return { ok: errors.length === 0, errors };
}

export function validateScoreRecord(r: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (typeof r !== 'object' || r === null || Array.isArray(r)) {
    return { ok: false, errors: ['score record is not an object'] };
  }
  const rec = r as Record<string, unknown>;
  if (rec.recordType !== 'score') errors.push('recordType must be score');
  if (rec.schemaVersion !== HISTORY_SCHEMA_VERSION) errors.push(`schemaVersion must be ${HISTORY_SCHEMA_VERSION}`);
  if (typeof rec.scorerVersion !== 'string' || rec.scorerVersion.length === 0) errors.push('scorerVersion must be a non-empty string');
  if (typeof rec.runId !== 'string' || rec.runId.length === 0) errors.push('runId must be a non-empty string');
  if (rec.chainId !== HISTORY_CHAIN_ID) errors.push(`chainId must be ${HISTORY_CHAIN_ID}`);
  if (typeof rec.mint !== 'string' || rec.mint.length === 0) errors.push('mint must be a non-empty string');
  if (!isIso(rec.startedAt)) errors.push('startedAt must be an ISO timestamp');
  if (!isIso(rec.observedAt)) errors.push('observedAt must be an ISO timestamp');
  if (rec.symbol !== null && typeof rec.symbol !== 'string') errors.push('symbol must be a string or null');
  if (rec.name !== null && typeof rec.name !== 'string') errors.push('name must be a string or null');
  if (!LIFECYCLE.has(rec.lifecycle as string)) errors.push('lifecycle not in allowlist');
  if (rec.primaryPool !== null && typeof rec.primaryPool !== 'string') errors.push('primaryPool must be a string or null');
  if (rec.oldestPool !== null && typeof rec.oldestPool !== 'string') errors.push('oldestPool must be a string or null');
  validateComponents(rec.components, errors, 'components');
  if (!isNumOrNull(rec.composite)) errors.push('composite must be a number or null');
  if (rec.composite !== null && ((rec.composite as number) < 0 || (rec.composite as number) > 100)) {
    errors.push('composite must be 0-100');
  }
  if (typeof rec.coveragePct !== 'number' || rec.coveragePct < 0 || rec.coveragePct > 100) {
    errors.push('coveragePct must be 0-100');
  }
  if (!SCORE_STATUS.has(rec.scoreStatus as string)) errors.push('scoreStatus not in allowlist');
  if (typeof rec.confidencePct !== 'number' || rec.confidencePct < 0 || rec.confidencePct > 100) {
    errors.push('confidencePct must be 0-100');
  }
  if (!CONFIDENCE_BAND.has(rec.confidenceBand as string)) errors.push('confidenceBand not in allowlist');
  if (!ADVICE.has(rec.advice as string)) errors.push('advice not in allowlist');
  if (!isStringArray(rec.flags)) errors.push('flags must be a string array');
  if (!isStringArray(rec.missing)) errors.push('missing must be a string array');
  return { ok: errors.length === 0, errors };
}

/**
 * Pure status derivation from a cycle's mint lists + errors.
 *   complete ⟺ failed empty AND errors empty
 *   failed   ⟺ scored empty AND orphans empty (and failed/errors non-empty,
 *              checked by the invariant — derivation alone returns 'failed'
 *              whenever nothing was appended and something failed)
 *   partial  ⟺ otherwise (something failed AND something was appended)
 */
export function deriveCycleStatus(
  scoredMints: string[],
  orphanMints: string[],
  failedMints: string[],
  errors: string[],
): CycleStatus {
  if (failedMints.length === 0 && errors.length === 0) return 'complete';
  if (scoredMints.length === 0 && orphanMints.length === 0) return 'failed';
  return 'partial';
}

/**
 * Verifies a cycle record's status invariant against its own fields.
 * Returns the list of invariant violations (empty = invariant holds).
 * This is the same rule the reader (history:check) enforces; a cycle
 * record that violates it is CORRUPT, never silently re-derived.
 */
export function checkCycleStatusInvariant(cycle: CycleRecord): string[] {
  const violations: string[] = [];
  const { scoredMints, orphanMints, failedMints, errors, expectedRecordCount, payloadHash, status } = cycle;

  if (!hasNoDuplicates(scoredMints)) violations.push('scoredMints has duplicates');
  if (!hasNoDuplicates(orphanMints)) violations.push('orphanMints has duplicates');
  if (!hasNoDuplicates(failedMints)) violations.push('failedMints has duplicates');
  const scoredSet = new Set(scoredMints);
  const orphanSet = new Set(orphanMints);
  const failedSet = new Set(failedMints);
  for (const m of orphanMints) {
    if (!failedSet.has(m)) violations.push(`orphanMint ${m} is not in failedMints`);
  }
  for (const m of scoredMints) {
    if (failedSet.has(m)) violations.push(`scoredMint ${m} is also in failedMints`);
    if (orphanSet.has(m)) violations.push(`scoredMint ${m} is also in orphanMints`);
  }
  if (expectedRecordCount !== 2 * scoredMints.length + orphanMints.length) {
    violations.push(`expectedRecordCount ${expectedRecordCount} != 2*${scoredMints.length}+${orphanMints.length}`);
  }

  const derived = deriveCycleStatus(scoredMints, orphanMints, failedMints, errors);
  if (derived !== status) {
    violations.push(`status ${status} != derived ${derived}`);
  }

  if (status === 'complete') {
    if (failedMints.length !== 0) violations.push('complete requires failedMints empty');
    if (errors.length !== 0) violations.push('complete requires errors empty');
    if (orphanMints.length !== 0) violations.push('complete requires orphanMints empty');
    if (payloadHash === null) violations.push('complete requires payloadHash non-null');
    else if (!HEX64.test(payloadHash)) violations.push('complete requires payloadHash to be 64-hex');
  } else if (status === 'partial') {
    if (failedMints.length === 0) violations.push('partial requires failedMints non-empty');
    if (scoredMints.length === 0 && orphanMints.length === 0) violations.push('partial requires scoredMints or orphanMints non-empty');
    if (payloadHash === null) violations.push('partial requires payloadHash non-null');
    else if (!HEX64.test(payloadHash)) violations.push('partial requires payloadHash to be 64-hex');
  } else if (status === 'failed') {
    if (scoredMints.length !== 0) violations.push('failed requires scoredMints empty');
    if (orphanMints.length !== 0) violations.push('failed requires orphanMints empty');
    if (expectedRecordCount !== 0) violations.push('failed requires expectedRecordCount 0');
    if (payloadHash !== null) violations.push('failed requires payloadHash null');
    if (failedMints.length === 0 && errors.length === 0) violations.push('failed requires failedMints or errors non-empty');
  }
  return violations;
}

export function validateCycleRecord(r: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (typeof r !== 'object' || r === null || Array.isArray(r)) {
    return { ok: false, errors: ['cycle record is not an object'] };
  }
  const rec = r as Record<string, unknown>;
  if (rec.recordType !== 'cycle') errors.push('recordType must be cycle');
  if (rec.schemaVersion !== HISTORY_SCHEMA_VERSION) errors.push(`schemaVersion must be ${HISTORY_SCHEMA_VERSION}`);
  if (typeof rec.runId !== 'string' || rec.runId.length === 0) errors.push('runId must be a non-empty string');
  if (rec.chainId !== HISTORY_CHAIN_ID) errors.push(`chainId must be ${HISTORY_CHAIN_ID}`);
  if (!isIso(rec.startedAt)) errors.push('startedAt must be an ISO timestamp');
  if (!isIso(rec.generatedAt)) errors.push('generatedAt must be an ISO timestamp');
  if (!CYCLE_STATUS.has(rec.status as string)) errors.push('status not in allowlist');
  if (!isStringArray(rec.scoredMints)) errors.push('scoredMints must be a string array');
  if (!isStringArray(rec.orphanMints)) errors.push('orphanMints must be a string array');
  if (!isStringArray(rec.failedMints)) errors.push('failedMints must be a string array');
  if (!isStringArray(rec.errors)) errors.push('errors must be a string array');
  if (typeof rec.expectedRecordCount !== 'number' || !Number.isInteger(rec.expectedRecordCount) || rec.expectedRecordCount < 0) {
    errors.push('expectedRecordCount must be a non-negative integer');
  }
  if (rec.payloadHash !== null && (typeof rec.payloadHash !== 'string' || !HEX64.test(rec.payloadHash))) {
    errors.push('payloadHash must be null or a 64-hex string');
  }
  if (!Array.isArray(rec.screenedOut)) {
    errors.push('screenedOut must be an array');
  } else {
    (rec.screenedOut as unknown[]).forEach((s, i) => {
      const so = s as Record<string, unknown>;
      if (typeof so !== 'object' || so === null) {
        errors.push(`screenedOut[${i}] must be an object`);
        return;
      }
      if (typeof so.mint !== 'string' || so.mint.length === 0) errors.push(`screenedOut[${i}].mint must be a non-empty string`);
      if (!isStringArray(so.reasons)) errors.push(`screenedOut[${i}].reasons must be a string array`);
    });
  }
  if (errors.length === 0) {
    // Structural checks pass — now enforce the status invariant.
    errors.push(...checkCycleStatusInvariant(rec as unknown as CycleRecord));
  }
  return { ok: errors.length === 0, errors };
}

/** Dispatches on recordType; unknown types are invalid (fail-closed). */
export function validateHistoryRecord(r: unknown): { ok: boolean; errors: string[] } {
  if (typeof r !== 'object' || r === null || Array.isArray(r)) {
    return { ok: false, errors: ['history record is not an object'] };
  }
  const rec = r as Record<string, unknown>;
  if (rec.recordType === 'observation') return validateObservationRecord(r);
  if (rec.recordType === 'score') return validateScoreRecord(r);
  if (rec.recordType === 'cycle') return validateCycleRecord(r);
  return { ok: false, errors: [`unknown recordType ${String(rec.recordType)}`] };
}

// ---------------------------------------------------------------------------
// Stage 2 — Paths, append, verify, read
// ---------------------------------------------------------------------------

/** File name for a cycle's startedAt UTC date (the partition rule). */
export function dayFileName(startedAt: string): string {
  const d = new Date(startedAt);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}.jsonl`;
}

/** Full path of the day file for a cycle's startedAt (UTC). */
export function dayFilePath(historyDir: string, startedAt: string): string {
  return path.join(historyDir, dayFileName(startedAt));
}

/** History root under a state dir (e.g. `<cwd>/state/history`). */
export function resolveHistoryDir(stateDir: string): string {
  return path.join(stateDir, 'history');
}

/**
 * Incremental writer for one cycle's rows. Opens the day file once
 * (append mode), writes lines, and fsyncs ONCE after the commit marker
 * (the cycle flow calls fsync() after the cycle record, then close()).
 * A single writeSync loop guarantees a whole line reaches the kernel
 * buffer (a power loss can still tear it — see the torn-line rule).
 */
export class HistoryWriter {
  readonly filePath: string;
  private fd: number;
  private closed = false;

  constructor(historyDir: string, startedAt: string) {
    this.filePath = dayFilePath(historyDir, startedAt);
    fs.mkdirSync(historyDir, { recursive: true });
    this.fd = fs.openSync(this.filePath, 'a');
  }

  appendLine(line: string): void {
    if (this.closed) throw new Error('HistoryWriter is closed');
    const buf = Buffer.from(line + '\n', 'utf-8');
    let off = 0;
    while (off < buf.length) {
      off += fs.writeSync(this.fd, buf, off, buf.length - off);
    }
  }

  fsync(): void {
    if (this.closed) throw new Error('HistoryWriter is closed');
    fs.fsyncSync(this.fd);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      fs.closeSync(this.fd);
    }
  }
}

/** Appends a batch of lines (each + '\n'), fsyncs once, closes. */
export function appendLines(historyDir: string, startedAt: string, lines: string[]): string {
  const w = new HistoryWriter(historyDir, startedAt);
  try {
    for (const line of lines) w.appendLine(line);
    w.fsync();
    return w.filePath;
  } finally {
    w.close();
  }
}

// ---------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------

export interface HistoryRow {
  /** Exact bytes as stored (line + '\n'; a torn last line has no '\n'). */
  raw: string;
  /** JSON.parse result, or null when unparseable. */
  parsed: unknown;
  parseOk: boolean;
  /** 1-based line number. */
  lineNo: number;
  /** True only for a trailing fragment: last line, no '\n', unparseable. */
  torn: boolean;
}

export interface HistoryFileRead {
  filePath: string;
  exists: boolean;
  rows: HistoryRow[];
  endsWithNewline: boolean;
}

/**
 * Reads a day file, keeping every row's exact bytes (for the hash).
 * A file that does not exist reads as empty (not an error).
 * A trailing fragment (last line, no '\n', unparseable) is flagged torn;
 * it is reported by the verifier, never silently dropped.
 */
export function readHistoryFile(filePath: string): HistoryFileRead {
  if (!fs.existsSync(filePath)) {
    return { filePath, exists: false, rows: [], endsWithNewline: true };
  }
  const raw = fs.readFileSync(filePath, 'utf-8');
  const endsWithNewline = raw.length === 0 || raw.endsWith('\n');
  const parts = raw.split('\n');
  // A trailing '' after the final '\n' is not a row.
  if (endsWithNewline && parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  const rows: HistoryRow[] = parts.map((line, i) => {
    const isLast = i === parts.length - 1;
    const hasNewline = !isLast || endsWithNewline;
    let parsed: unknown = null;
    let parseOk = false;
    try {
      parsed = JSON.parse(line);
      parseOk = true;
    } catch {
      parseOk = false;
    }
    return {
      raw: hasNewline ? line + '\n' : line,
      parsed,
      parseOk,
      lineNo: i + 1,
      torn: isLast && !endsWithNewline && !parseOk,
    };
  });
  return { filePath, exists: true, rows, endsWithNewline };
}

export interface CycleDataRow<T> {
  record: T;
  raw: string;
  lineNo: number;
}

export interface CycleData {
  runId: string;
  /** startedAt from the cycle record, else from the first data row. */
  startedAt: string;
  observations: CycleDataRow<ObservationRecord>[];
  scores: CycleDataRow<ScoreRecord>[];
  cycleRecords: CycleDataRow<CycleRecord>[];
  /** Data-row raws in file order (for the hash). */
  dataRowRaws: string[];
}

export interface GroupedFile {
  cycles: Map<string, CycleData>;
  /** Rows that could not be attributed to any runId (unparseable, etc.). */
  fileErrors: string[];
}

/** Groups one file's rows by runId. Unattributable rows become file errors. */
export function groupFileRows(read: HistoryFileRead): GroupedFile {
  const cycles = new Map<string, CycleData>();
  const fileErrors: string[] = [];
  const getOrCreate = (runId: string, startedAt: string): CycleData => {
    let c = cycles.get(runId);
    if (!c) {
      c = { runId, startedAt, observations: [], scores: [], cycleRecords: [], dataRowRaws: [] };
      cycles.set(runId, c);
    }
    return c;
  };
  for (const row of read.rows) {
    if (!row.parseOk) {
      fileErrors.push(`line ${row.lineNo}: unparseable JSON${row.torn ? ' (torn trailing fragment)' : ''}`);
      continue;
    }
    const rec = row.parsed as Record<string, unknown>;
    if (typeof rec !== 'object' || rec === null) {
      fileErrors.push(`line ${row.lineNo}: record is not an object`);
      continue;
    }
    if (typeof rec.runId !== 'string' || rec.runId.length === 0) {
      fileErrors.push(`line ${row.lineNo}: missing runId`);
      continue;
    }
    if (typeof rec.startedAt !== 'string' || rec.startedAt.length === 0) {
      fileErrors.push(`line ${row.lineNo}: missing startedAt`);
      continue;
    }
    const c = getOrCreate(rec.runId, rec.startedAt);
    if (rec.recordType === 'observation') {
      c.observations.push({ record: rec as unknown as ObservationRecord, raw: row.raw, lineNo: row.lineNo });
      c.dataRowRaws.push(row.raw);
    } else if (rec.recordType === 'score') {
      c.scores.push({ record: rec as unknown as ScoreRecord, raw: row.raw, lineNo: row.lineNo });
      c.dataRowRaws.push(row.raw);
    } else if (rec.recordType === 'cycle') {
      c.cycleRecords.push({ record: rec as unknown as CycleRecord, raw: row.raw, lineNo: row.lineNo });
    } else {
      fileErrors.push(`line ${row.lineNo}: unknown recordType ${String(rec.recordType)}`);
    }
  }
  return { cycles, fileErrors };
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export type CycleVerdict = 'VALID' | 'CORRUPT' | 'INCOMPLETE';

export interface CycleVerification {
  runId: string;
  verdict: CycleVerdict;
  /** The cycle record's status (null when INCOMPLETE — no record). */
  status: CycleStatus | null;
  errors: string[];
  filePath: string;
  expectedRecordCount: number | null;
  actualRecordCount: number | null;
}

/**
 * Verifies ONE cycle (one runId, one file). A cycle is VALID only if:
 * a cycle record exists AND count matches AND the key set equals
 * {scoredMints × {observation, score}} ∪ {orphanMints × {observation}}
 * AND the recomputed hash equals payloadHash AND the status invariant
 * holds AND there are no duplicate keys AND the partition holds.
 * Marker present but verification fails → CORRUPT. No marker → INCOMPLETE.
 * Duplicate runId / duplicate (runId, mint, recordType) keys → CORRUPT
 * (never silently deduped).
 */
export function verifyCycleData(data: CycleData, fileDate: string, filePath: string): CycleVerification {
  const base: Omit<CycleVerification, 'verdict' | 'status' | 'errors'> = {
    runId: data.runId,
    filePath,
    expectedRecordCount: null,
    actualRecordCount: null,
  };
  const fail = (errors: string[], status: CycleStatus | null = null): CycleVerification => ({
    ...base,
    verdict: 'CORRUPT',
    status,
    errors,
  });

  if (data.cycleRecords.length === 0) {
    const errors = ['no cycle record (INCOMPLETE)'];
    if (data.observations.length > 0 || data.scores.length > 0) {
      errors.push(`${data.observations.length + data.scores.length} orphan row(s) ignored`);
    }
    return { ...base, verdict: 'INCOMPLETE', status: null, errors };
  }
  if (data.cycleRecords.length > 1) {
    return fail([`duplicate cycle record for runId (found ${data.cycleRecords.length})`]);
  }
  const cycle = data.cycleRecords[0].record;
  const errors: string[] = [];

  // Structural validation of the cycle record (incl. status invariant).
  const cycleCheck = validateCycleRecord(cycle);
  if (!cycleCheck.ok) errors.push(...cycleCheck.errors.map((e) => `cycle record: ${e}`));

  // Each data row must validate.
  for (const o of data.observations) {
    const v = validateObservationRecord(o.record);
    if (!v.ok) errors.push(...v.errors.map((e) => `observation line ${o.lineNo}: ${e}`));
  }
  for (const s of data.scores) {
    const v = validateScoreRecord(s.record);
    if (!v.ok) errors.push(...v.errors.map((e) => `score line ${s.lineNo}: ${e}`));
  }

  // Duplicate (mint, recordType) keys.
  const seen = new Map<string, number>();
  for (const o of data.observations) {
    const k = `${o.record.mint}:observation`;
    if (seen.has(k)) errors.push(`duplicate row key ${k} (lines ${seen.get(k)} and ${o.lineNo})`);
    else seen.set(k, o.lineNo);
  }
  for (const s of data.scores) {
    const k = `${s.record.mint}:score`;
    if (seen.has(k)) errors.push(`duplicate row key ${k} (lines ${seen.get(k)} and ${s.lineNo})`);
    else seen.set(k, s.lineNo);
  }

  // Partition: the file date must equal the cycle's startedAt UTC date,
  // and every data row's startedAt must equal the cycle's startedAt.
  const cycleDate = dayFileName(cycle.startedAt).replace('.jsonl', '');
  if (cycleDate !== fileDate) {
    errors.push(`partition violation: cycle startedAt ${cycle.startedAt} belongs in ${cycleDate}.jsonl, found in ${fileDate}.jsonl`);
  }
  for (const o of data.observations) {
    if (o.record.startedAt !== cycle.startedAt) errors.push(`observation line ${o.lineNo}: startedAt ${o.record.startedAt} != cycle startedAt ${cycle.startedAt}`);
  }
  for (const s of data.scores) {
    if (s.record.startedAt !== cycle.startedAt) errors.push(`score line ${s.lineNo}: startedAt ${s.record.startedAt} != cycle startedAt ${cycle.startedAt}`);
  }

  // Count.
  const actual = data.observations.length + data.scores.length;
  if (actual !== cycle.expectedRecordCount) {
    errors.push(`count mismatch: expected ${cycle.expectedRecordCount} data rows, found ${actual}`);
  }

  // Key set.
  const expectedKeys = new Set<string>();
  for (const m of cycle.scoredMints) {
    expectedKeys.add(`${m}:observation`);
    expectedKeys.add(`${m}:score`);
  }
  for (const m of cycle.orphanMints) {
    expectedKeys.add(`${m}:observation`);
  }
  const actualKeys = new Set<string>([...seen.keys()]);
  for (const k of expectedKeys) {
    if (!actualKeys.has(k)) errors.push(`missing row for key ${k}`);
  }
  for (const k of actualKeys) {
    if (!expectedKeys.has(k)) errors.push(`unexpected row for key ${k}`);
  }

  // Hash (skipped only when payloadHash is null — the failed status,
  // which the invariant already enforces).
  if (cycle.payloadHash !== null) {
    const recomputed = computePayloadHash(data.dataRowRaws);
    if (recomputed !== cycle.payloadHash) {
      errors.push(`payloadHash mismatch: record ${cycle.payloadHash}, recomputed ${recomputed}`);
    }
  }

  if (errors.length > 0) {
    return {
      ...base,
      verdict: 'CORRUPT',
      status: cycle.status,
      errors,
      expectedRecordCount: cycle.expectedRecordCount,
      actualRecordCount: actual,
    };
  }
  return {
    ...base,
    verdict: 'VALID',
    status: cycle.status,
    errors: [],
    expectedRecordCount: cycle.expectedRecordCount,
    actualRecordCount: actual,
  };
}

export interface HistoryFileVerification {
  filePath: string;
  date: string;
  cycles: CycleVerification[];
  errors: string[];
}

/** Verifies all cycles in one day file. */
export function verifyHistoryFile(filePath: string): HistoryFileVerification {
  const date = path.basename(filePath).replace('.jsonl', '');
  const read = readHistoryFile(filePath);
  const { cycles, fileErrors } = groupFileRows(read);
  const verifications: CycleVerification[] = [];
  for (const data of cycles.values()) {
    verifications.push(verifyCycleData(data, date, filePath));
  }
  return { filePath, date, cycles: verifications, errors: fileErrors };
}

export interface HistoryCheckReport {
  historyDir: string;
  files: HistoryFileVerification[];
  totalCycles: number;
  valid: number;
  corrupt: number;
  incomplete: number;
  /** Cross-file errors (a runId split across files, etc.). */
  errors: string[];
  /** True iff no CORRUPT, no INCOMPLETE, and no errors at all. */
  ok: boolean;
}

const DAY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

/**
 * Verifies every day file in the history dir. A runId appearing in more
 * than one file is a split-runId violation (CORRUPT in each file).
 * Non-day files (.lock, latest-snapshot.json, .staging/) are ignored.
 */
export function historyCheck(historyDir: string): HistoryCheckReport {
  const files: HistoryFileVerification[] = [];
  const errors: string[] = [];
  if (!fs.existsSync(historyDir)) {
    return { historyDir, files, totalCycles: 0, valid: 0, corrupt: 0, incomplete: 0, errors, ok: true };
  }
  const names = fs.readdirSync(historyDir).filter((n) => DAY_FILE_RE.test(n)).sort();
  const runIdFiles = new Map<string, string[]>();
  for (const name of names) {
    const fv = verifyHistoryFile(path.join(historyDir, name));
    files.push(fv);
    for (const c of fv.cycles) {
      const list = runIdFiles.get(c.runId) ?? [];
      list.push(fv.filePath);
      runIdFiles.set(c.runId, list);
    }
  }
  // Split runId: one runId in more than one file → CORRUPT in each.
  for (const [runId, fps] of runIdFiles) {
    if (fps.length > 1) {
      errors.push(`split runId ${runId} across files: ${fps.join(', ')}`);
      for (const fv of files) {
        for (const c of fv.cycles) {
          if (c.runId === runId && c.verdict !== 'CORRUPT') {
            c.verdict = 'CORRUPT';
            c.errors.push(`split runId across files: ${fps.join(', ')}`);
          }
        }
      }
    }
  }
  let totalCycles = 0;
  let valid = 0;
  let corrupt = 0;
  let incomplete = 0;
  for (const fv of files) {
    for (const c of fv.cycles) {
      totalCycles++;
      if (c.verdict === 'VALID') valid++;
      else if (c.verdict === 'CORRUPT') corrupt++;
      else incomplete++;
    }
    if (fv.errors.length > 0) errors.push(...fv.errors.map((e) => `${fv.filePath}: ${e}`));
  }
  return {
    historyDir,
    files,
    totalCycles,
    valid,
    corrupt,
    incomplete,
    errors,
    ok: corrupt === 0 && incomplete === 0 && errors.length === 0,
  };
}

// ---------------------------------------------------------------------------
// Read (ΔM source)
// ---------------------------------------------------------------------------

/**
 * Observations usable for ΔM: only complete + VALID cycles.
 * Partial / failed / CORRUPT / INCOMPLETE cycles are never a ΔM source.
 * Sorted by observedAt (never trust file order).
 */
export function readDeltaMObservations(historyDir: string): ObservationRecord[] {
  const report = historyCheck(historyDir);
  const out: ObservationRecord[] = [];
  for (const fv of report.files) {
    for (const c of fv.cycles) {
      if (c.verdict !== 'VALID' || c.status !== 'complete') continue;
      const read = readHistoryFile(fv.filePath);
      const { cycles } = groupFileRows(read);
      const data = cycles.get(c.runId);
      if (!data) continue;
      for (const o of data.observations) out.push(o.record);
    }
  }
  out.sort((a, b) => (a.observedAt < b.observedAt ? -1 : a.observedAt > b.observedAt ? 1 : 0));
  return out;
}

// ---------------------------------------------------------------------------
// Stage 3 — Lock guard, staging, cycle flow, retry
// ---------------------------------------------------------------------------

/**
 * Lock guard. The lock itself is held by the flock(1) wrapper
 * (scripts/run-radar-locked.sh), NOT by Node (Node's fs has no flock).
 * The wrapper sets S1_LOCK_HELD=cycle (or =maintenance) before exec'ing
 * Node; the writer refuses to touch history without the marker. This
 * prevents ACCIDENTAL bypass (running node directly). A deliberate fake
 * by the machine owner is still possible and voids the single-writer
 * guarantee (documented, not prevented).
 */
export const LOCK_GUARD_ENV = 'S1_LOCK_HELD';

export function requireLockGuard(expected: 'cycle' | 'maintenance'): void {
  if (process.env[LOCK_GUARD_ENV] !== expected) {
    throw new Error(
      `history write requires the flock wrapper (S1_LOCK_HELD=${expected} not set) — ` +
      `run via the locked wrapper (npm run radar), not node directly`,
    );
  }
}

// ---------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------

/**
 * The payload for one cycle, computed + validated in memory as a unit
 * BEFORE any append. The snapshot is the full validated RadarSnapshot
 * payload for this cycle (it becomes latest-snapshot.json + the snapshot
 * file on commit).
 */
export interface CyclePayload {
  runId: string;
  startedAt: string;
  generatedAt: string;
  observations: ObservationRecord[];
  scores: ScoreRecord[];
  scoredMints: string[];
  orphanMints: string[];
  failedMints: string[];
  errors: string[];
  screenedOut: ScreenedOutHistory[];
  /**
   * The full validated RadarSnapshot payload for this cycle. Null ONLY
   * for a failed cycle (a failed cycle writes NO snapshot). Complete
   * and partial cycles always carry a snapshot.
   */
  snapshot: RadarSnapshot | null;
}

/**
 * Staging file content. payloadJson is the EXACT JSON text of the
 * CyclePayload; payloadHash is its SHA-256. The retry verifies the
 * checksum before loading (a mismatch → ABORT → new runId).
 */
export interface StagingFile {
  payloadJson: string;
  payloadHash: string;
}

export function stagingPath(historyDir: string, runId: string): string {
  return path.join(historyDir, '.staging', `${runId}.json`);
}

function fsyncFile(filePath: string): void {
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDir(dirPath: string): void {
  const fd = fs.openSync(dirPath, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Writes a file atomically (tmp + fsync + rename + dir fsync). */
function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fsyncFile(tmpPath);
  fs.renameSync(tmpPath, filePath);
  fsyncDir(dir);
}

/**
 * Writes the staging file (tmp + rename + fsync) BEFORE the first
 * append. Includes the payload checksum. Overwrites any existing
 * staging for the same runId only when the payload is identical
 * (the caller checks); a different payload is a conflict (ABORT).
 */
export function writeStaging(historyDir: string, payload: CyclePayload): string {
  const payloadJson = JSON.stringify(payload);
  const staging: StagingFile = { payloadJson, payloadHash: sha256Hex(payloadJson) };
  const finalPath = stagingPath(historyDir, payload.runId);
  writeFileAtomic(finalPath, JSON.stringify(staging));
  return finalPath;
}

/**
 * Reads + verifies a staging file. Returns null when the file is
 * missing, unparseable, or its checksum mismatches (corrupt → ABORT).
 */
export function readStaging(historyDir: string, runId: string): { payload: CyclePayload } | null {
  const p = stagingPath(historyDir, runId);
  if (!fs.existsSync(p)) return null;
  let staging: StagingFile;
  try {
    staging = JSON.parse(fs.readFileSync(p, 'utf-8')) as StagingFile;
  } catch {
    return null;
  }
  if (typeof staging.payloadJson !== 'string' || typeof staging.payloadHash !== 'string') return null;
  if (sha256Hex(staging.payloadJson) !== staging.payloadHash) return null;
  try {
    const payload = JSON.parse(staging.payloadJson) as CyclePayload;
    return { payload };
  } catch {
    return null;
  }
}

export function deleteStaging(historyDir: string, runId: string): void {
  const p = stagingPath(historyDir, runId);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

/** Validates a payload's records + mint-list consistency. Returns errors. */
export function validatePayload(payload: CyclePayload): string[] {
  const errors: string[] = [];
  if (typeof payload.runId !== 'string' || payload.runId.length === 0) errors.push('runId must be a non-empty string');
  const seenObs = new Set<string>();
  const seenScore = new Set<string>();
  for (const o of payload.observations) {
    const v = validateObservationRecord(o);
    if (!v.ok) errors.push(...v.errors.map((e) => `observation ${o.mint}: ${e}`));
    if (o.runId !== payload.runId) errors.push(`observation ${o.mint}: runId ${o.runId} != payload runId ${payload.runId}`);
    if (o.startedAt !== payload.startedAt) errors.push(`observation ${o.mint}: startedAt != payload startedAt`);
    if (seenObs.has(o.mint)) errors.push(`duplicate observation for mint ${o.mint}`);
    seenObs.add(o.mint);
  }
  for (const s of payload.scores) {
    const v = validateScoreRecord(s);
    if (!v.ok) errors.push(...v.errors.map((e) => `score ${s.mint}: ${e}`));
    if (s.runId !== payload.runId) errors.push(`score ${s.mint}: runId ${s.runId} != payload runId ${payload.runId}`);
    if (s.startedAt !== payload.startedAt) errors.push(`score ${s.mint}: startedAt != payload startedAt`);
    if (seenScore.has(s.mint)) errors.push(`duplicate score for mint ${s.mint}`);
    seenScore.add(s.mint);
  }
  // Mint-list consistency: scored = mints with BOTH rows; orphans = mints
  // with an observation but no score; orphans ⊆ failedMints.
  const scoredSet = new Set(payload.scoredMints);
  const orphanSet = new Set(payload.orphanMints);
  const failedSet = new Set(payload.failedMints);
  for (const m of payload.scoredMints) {
    if (!seenObs.has(m) || !seenScore.has(m)) errors.push(`scoredMint ${m} lacks an observation or a score row`);
    if (failedSet.has(m)) errors.push(`scoredMint ${m} is also in failedMints`);
  }
  for (const m of payload.orphanMints) {
    if (!seenObs.has(m)) errors.push(`orphanMint ${m} lacks an observation row`);
    if (seenScore.has(m)) errors.push(`orphanMint ${m} has a score row`);
    if (!failedSet.has(m)) errors.push(`orphanMint ${m} is not in failedMints`);
  }
  for (const m of seenObs) {
    if (!scoredSet.has(m) && !orphanSet.has(m)) errors.push(`observation for mint ${m} is neither scored nor orphan`);
  }
  for (const m of seenScore) {
    if (!scoredSet.has(m)) errors.push(`score for mint ${m} is not in scoredMints`);
  }
  // Snapshot: non-null for complete/partial, null ONLY for failed.
  const status = deriveCycleStatus(payload.scoredMints, payload.orphanMints, payload.failedMints, payload.errors);
  if (status === 'failed') {
    if (payload.snapshot !== null) errors.push('failed cycle must not carry a snapshot');
  } else {
    if (payload.snapshot === null) errors.push(`${status} cycle must carry a snapshot`);
    else {
      const snapCheck = validateSnapshot(payload.snapshot);
      if (!snapCheck.ok) errors.push(...snapCheck.errors.map((e) => `snapshot: ${e}`));
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Latest snapshot (Option A recovery payload)
// ---------------------------------------------------------------------------

export interface LatestSnapshotFile {
  runId: string;
  generatedAt: string;
  snapshot: RadarSnapshot;
}

export function latestSnapshotPath(historyDir: string): string {
  return path.join(historyDir, 'latest-snapshot.json');
}

export function writeLatestSnapshot(historyDir: string, runId: string, generatedAt: string, snapshot: RadarSnapshot): string {
  const file: LatestSnapshotFile = { runId, generatedAt, snapshot };
  const p = latestSnapshotPath(historyDir);
  writeFileAtomic(p, JSON.stringify(file, null, 2) + '\n');
  return p;
}

export function readLatestSnapshot(historyDir: string): LatestSnapshotFile | null {
  const p = latestSnapshotPath(historyDir);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8')) as LatestSnapshotFile;
  } catch {
    return null;
  }
}

/** Writes the snapshot file atomically (tmp + rename + fsync). */
export function writeSnapshotAtomic(snapshotPath: string, snapshot: RadarSnapshot): string {
  const check = validateSnapshot(snapshot);
  if (!check.ok) throw new Error(`Snapshot validation failed: ${check.errors.join('; ')}`);
  writeFileAtomic(snapshotPath, JSON.stringify(snapshot, null, 2) + '\n');
  return snapshotPath;
}

// ---------------------------------------------------------------------------
// Cycle lookup + last snapshot cycle
// ---------------------------------------------------------------------------

export interface FoundCycle {
  data: CycleData;
  verification: CycleVerification;
  filePath: string;
}

/** Finds a cycle by runId across all day files (the retry's lookup). */
export function findCycle(historyDir: string, runId: string): FoundCycle | null {
  if (!fs.existsSync(historyDir)) return null;
  const names = fs.readdirSync(historyDir).filter((n) => DAY_FILE_RE.test(n)).sort();
  for (const name of names) {
    const filePath = path.join(historyDir, name);
    const date = name.replace('.jsonl', '');
    const read = readHistoryFile(filePath);
    const { cycles } = groupFileRows(read);
    const data = cycles.get(runId);
    if (!data) continue;
    return { data, verification: verifyCycleData(data, date, filePath), filePath };
  }
  return null;
}

/**
 * The last complete/partial cycle (by generatedAt, then startedAt) —
 * the cycle the snapshot is judged against. Failed cycles write no
 * snapshot and are never the snapshot cycle.
 */
export function lastSnapshotCycle(historyDir: string): { runId: string; generatedAt: string; startedAt: string; status: CycleStatus } | null {
  if (!fs.existsSync(historyDir)) return null;
  const names = fs.readdirSync(historyDir).filter((n) => DAY_FILE_RE.test(n)).sort();
  let best: { runId: string; generatedAt: string; startedAt: string; status: CycleStatus } | null = null;
  for (const name of names) {
    const filePath = path.join(historyDir, name);
    const date = name.replace('.jsonl', '');
    const read = readHistoryFile(filePath);
    const { cycles } = groupFileRows(read);
    for (const data of cycles.values()) {
      if (data.cycleRecords.length !== 1) continue;
      const c = data.cycleRecords[0].record;
      if (c.status !== 'complete' && c.status !== 'partial') continue;
      const v = verifyCycleData(data, date, filePath);
      if (v.verdict !== 'VALID') continue;
      if (!best || c.generatedAt > best.generatedAt || (c.generatedAt === best.generatedAt && c.startedAt > best.startedAt)) {
        best = { runId: c.runId, generatedAt: c.generatedAt, startedAt: c.startedAt, status: c.status };
      }
    }
  }
  return best;
}

/**
 * Snapshot consistency: the snapshot file's generatedAt must equal the
 * last complete/partial cycle's generatedAt. Returns the verdict + why.
 */
export function checkSnapshotConsistency(
  historyDir: string,
  snapshotPath: string,
): { consistent: boolean; reason: string; lastCycle: { runId: string; generatedAt: string } | null } {
  const last = lastSnapshotCycle(historyDir);
  if (!last) return { consistent: true, reason: 'no committed cycle yet (no snapshot expected)', lastCycle: null };
  if (!fs.existsSync(snapshotPath)) {
    return { consistent: false, reason: `snapshot missing; last committed cycle is ${last.runId} (${last.generatedAt})`, lastCycle: last };
  }
  let snap: { generatedAt?: unknown };
  try {
    snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as { generatedAt?: unknown };
  } catch {
    return { consistent: false, reason: 'snapshot is unparseable', lastCycle: last };
  }
  if (snap.generatedAt !== last.generatedAt) {
    return {
      consistent: false,
      reason: `snapshot generatedAt ${String(snap.generatedAt)} != last committed cycle ${last.runId} generatedAt ${last.generatedAt}`,
      lastCycle: last,
    };
  }
  return { consistent: true, reason: `snapshot matches last committed cycle ${last.runId}`, lastCycle: last };
}

// ---------------------------------------------------------------------------
// Cycle flow (runCycle) + retry (retryCycle)
// ---------------------------------------------------------------------------

export interface CycleRunOptions {
  /** Full path of the snapshot file (default: <parent of historyDir>/intelligence.json). */
  snapshotPath?: string;
}

function defaultSnapshotPath(historyDir: string): string {
  return path.join(path.dirname(historyDir), 'intelligence.json');
}

function buildCycleRecord(payload: CyclePayload, payloadHash: string): CycleRecord {
  const status = deriveCycleStatus(payload.scoredMints, payload.orphanMints, payload.failedMints, payload.errors);
  const hasRows = payload.scoredMints.length > 0 || payload.orphanMints.length > 0;
  // No rows + failed → null. No rows + complete (all screened out) → empty hash.
  const hash = hasRows ? payloadHash : status === 'failed' ? null : computePayloadHash([]);
  return {
    recordType: 'cycle',
    schemaVersion: 1,
    runId: payload.runId,
    chainId: 'solana',
    startedAt: payload.startedAt,
    generatedAt: payload.generatedAt,
    status,
    scoredMints: payload.scoredMints,
    orphanMints: payload.orphanMints,
    failedMints: payload.failedMints,
    errors: payload.errors,
    expectedRecordCount: 2 * payload.scoredMints.length + payload.orphanMints.length,
    payloadHash: hash,
    screenedOut: payload.screenedOut,
  };
}

/**
 * Appends the missing rows for a payload, verifying every existing row
 * matches the payload byte-for-byte. Any mismatch → ABORT (CORRUPT).
 * Returns the data-row raws in append order (for the hash).
 */
function appendMissingRows(
  historyDir: string,
  payload: CyclePayload,
  existing: CycleData | null,
): string[] {
  const rows: { key: string; line: string }[] = [];
  for (const o of payload.observations) {
    rows.push({ key: `${o.mint}:observation`, line: JSON.stringify(o) });
  }
  for (const s of payload.scores) {
    rows.push({ key: `${s.mint}:score`, line: JSON.stringify(s) });
  }
  const raws: string[] = [];
  const existingByKey = new Map<string, string>();
  if (existing) {
    for (const o of existing.observations) existingByKey.set(`${o.record.mint}:observation`, o.raw);
    for (const s of existing.scores) existingByKey.set(`${s.record.mint}:score`, s.raw);
  }
  const writer = new HistoryWriter(historyDir, payload.startedAt);
  try {
    for (const { key, line } of rows) {
      const raw = line + '\n';
      const prev = existingByKey.get(key);
      if (prev !== undefined) {
        if (prev !== raw) throw new Error(`existing row for ${key} differs from the staging payload (CORRUPT) — abort`);
        raws.push(prev);
        continue;
      }
      writer.appendLine(line);
      raws.push(raw);
    }
    return raws;
  } finally {
    writer.close();
  }
}

export interface CycleRunResult {
  runId: string;
  status: CycleStatus;
  filePath: string;
  snapshotPath: string;
  resumed: boolean;
}

/**
 * Runs one cycle (new attempt, or resume of an uncommitted one).
 * Order: guard → validate payload → staging (write, or verify existing)
 * → append missing rows (byte-match) → cycle record LAST (commit marker)
 * → fsync → latest-snapshot payload → snapshot → delete staging.
 * Throws (aborts, nothing committed) when: the guard is missing, the
 * payload is invalid, a cycle record already exists for the runId
 * (use retryCycle for committed runIds), the staging payload differs,
 * or an existing row differs from the payload.
 */
export function runCycle(historyDir: string, payload: CyclePayload, opts: CycleRunOptions = {}): CycleRunResult {
  requireLockGuard('cycle');
  const payloadErrors = validatePayload(payload);
  if (payloadErrors.length > 0) {
    throw new Error(`payload validation failed: ${payloadErrors.join('; ')}`);
  }
  const snapshotPath = opts.snapshotPath ?? defaultSnapshotPath(historyDir);

  const existing = findCycle(historyDir, payload.runId);
  if (existing && existing.data.cycleRecords.length > 0) {
    throw new Error(`runId ${payload.runId} already committed (use retryCycle for committed runIds)`);
  }

  const staged = readStaging(historyDir, payload.runId);
  if (staged) {
    if (JSON.stringify(staged.payload) !== JSON.stringify(payload)) {
      throw new Error(`staging payload for ${payload.runId} differs from the given payload (ABORT)`);
    }
  } else {
    writeStaging(historyDir, payload);
  }

  const resumed = existing !== null && (existing.data.observations.length > 0 || existing.data.scores.length > 0);
  const dataRaws = appendMissingRows(historyDir, payload, existing ? existing.data : null);
  const payloadHash = computePayloadHash(dataRaws);
  const cycle = buildCycleRecord(payload, payloadHash);
  const cycleCheck = validateCycleRecord(cycle);
  if (!cycleCheck.ok) {
    throw new Error(`cycle record validation failed: ${cycleCheck.errors.join('; ')}`);
  }

  const writer = new HistoryWriter(historyDir, payload.startedAt);
  try {
    writer.appendLine(JSON.stringify(cycle));
    writer.fsync();
  } finally {
    writer.close();
  }

  // Safety net (fail-closed): the committed cycle must verify. If it
  // does not, do NOT write a snapshot — report it (the cycle is already
  // in the file; recovery is a backup restore, out of Gate 1 scope).
  const committed = findCycle(historyDir, payload.runId);
  if (!committed || committed.verification.verdict !== 'VALID') {
    throw new Error(
      `committed cycle ${payload.runId} failed verification: ` +
      (committed ? committed.verification.errors.join('; ') : 'cycle not found after commit'),
    );
  }

  // Failed cycles write NO snapshot (the snapshot stays with the last
  // complete/partial cycle). Complete/partial cycles write the snapshot.
  if (cycle.status !== 'failed') {
    if (payload.snapshot === null) throw new Error(`cycle ${payload.runId} is ${cycle.status} but carries no snapshot`);
    writeLatestSnapshot(historyDir, payload.runId, payload.generatedAt, payload.snapshot);
    writeSnapshotAtomic(snapshotPath, payload.snapshot);
  }
  deleteStaging(historyDir, payload.runId);

  return {
    runId: payload.runId,
    status: cycle.status,
    filePath: dayFilePath(historyDir, payload.startedAt),
    snapshotPath,
    resumed,
  };
}

export type RetryOutcome =
  | { outcome: 'verified'; runId: string; status: CycleStatus; snapshotConsistent: boolean }
  | { outcome: 'resumed'; runId: string; status: CycleStatus }
  | { outcome: 'recovered'; runId: string; status: CycleStatus; method: 'payload-copy' }
  | { outcome: 'aborted'; runId: string; reason: string };

/**
 * Retry for a runId. Committed cycles are verify-only (never re-append,
 * never complete pairs). Uncommitted cycles resume ONLY from the staged
 * payload (never re-fetch). Staging missing + no cycle record → ABORT
 * (payload lost; re-run with a NEW runId). A stale staging left over
 * from a crash after commit is deleted after verification.
 */
export function retryCycle(historyDir: string, runId: string, opts: CycleRunOptions = {}): RetryOutcome {
  requireLockGuard('cycle');
  const snapshotPath = opts.snapshotPath ?? defaultSnapshotPath(historyDir);
  const staged = readStaging(historyDir, runId);
  const found = findCycle(historyDir, runId);
  const committed = found !== null && found.data.cycleRecords.length > 0;

  if (!committed) {
    if (!staged) {
      return { outcome: 'aborted', runId, reason: 'staging missing and no cycle record — payload lost; re-run with a new runId' };
    }
    // Uncommitted: resume from the staged payload (never re-fetch).
    const payloadErrors = validatePayload(staged.payload);
    if (payloadErrors.length > 0) {
      return { outcome: 'aborted', runId, reason: `staged payload invalid: ${payloadErrors.join('; ')}` };
    }
    try {
      const result = runCycle(historyDir, staged.payload, opts);
      return { outcome: 'resumed', runId, status: result.status };
    } catch (e) {
      return { outcome: 'aborted', runId, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  // Committed: verify-only.
  if (found.verification.verdict !== 'VALID') {
    return {
      outcome: 'aborted',
      runId,
      reason: `committed cycle is ${found.verification.verdict}: ${found.verification.errors.join('; ')} (restore from backup)`,
    };
  }
  const status = found.data.cycleRecords[0].record.status;
  // A stale staging file (crash between commit and staging deletion).
  if (staged) deleteStaging(historyDir, runId);

  const consistency = checkSnapshotConsistency(historyDir, snapshotPath);
  if (consistency.consistent) {
    return { outcome: 'verified', runId, status, snapshotConsistent: true };
  }

  // Snapshot inconsistent → recover it (payload-copy first).
  const latest = readLatestSnapshot(historyDir);
  const last = lastSnapshotCycle(historyDir);
  if (latest && last && latest.runId === last.runId && latest.generatedAt === last.generatedAt) {
    try {
      writeSnapshotAtomic(snapshotPath, latest.snapshot);
      return { outcome: 'recovered', runId, status, method: 'payload-copy' };
    } catch (e) {
      return { outcome: 'aborted', runId, reason: `payload-copy recovery failed: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  // Payload stale/missing: structural regeneration is a Part C (Gate 4)
  // decision — Gate 1 recovery is payload-copy only. Abort without
  // writing any regenerated snapshot.
  return {
    outcome: 'aborted',
    runId,
    reason: `snapshot inconsistent (${consistency.reason}) and payload-copy unavailable — structural recovery awaits Gate 4`,
  };
}
