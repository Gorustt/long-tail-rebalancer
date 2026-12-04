/**
 * Guardian AI v2 — Analysis History (P0 Stage A4).
 *
 * Baseline: Technical Specification v1.4 §3.9 (AD-23, AD-30) and P0
 * Implementation Plan v1.1 (Stage A4).
 *
 * Rules (AD-23, AD-30):
 * - Format: JSONL, one record per analysis, separate from Radar
 *   History (state/history/). Location: state/analysis/<YYYY-MM-DD>.jsonl
 *   — one file per UTC day.
 * - Retention: 30 days, with automatic deletion. Pruning runs at
 *   application startup AND on every new write. If the application
 *   is offline, expired records are pruned when it next starts. No
 *   separate scheduler is required for P0.
 * - Writes must be safe for concurrent analyses (atomic or
 *   serialized). This module serializes all writes and prunes
 *   in-process (a promise queue) and appends with a single
 *   appendFile call (atomic on POSIX for one write).
 * - Never store API keys, private keys, unsigned transactions, or
 *   sensitive wallet data. The writer serializes ONLY the
 *   allowlisted record fields; any record containing a
 *   known-sensitive key (at any depth) is rejected with an error
 *   before anything is written.
 * - Failed analyses are also recorded (with failureReason).
 *
 * Record fields (minimum, v1.4 §3.9): runId, mint, analysis
 * timestamp, data source and endpoint, fetchedAt and freshness,
 * number of valid pools analyzed, status and decision reasons,
 * quote metadata (if applicable), scorerVersion,
 * analysisRuleVersion, policyVersion, failure reason (if the
 * analysis fails).
 */
import * as fs from 'fs';
import * as path from 'path';
import { AnalysisError } from './types';
import type { DeviationMode } from './deviation';
import type { Freshness } from '../intelligence/types';

/** Retention: records older than 30 days are pruned (AD-30). */
export const ANALYSIS_HISTORY_RETENTION_DAYS = 30;

/** Quote metadata (if a quote was taken during the analysis). */
export interface AnalysisQuote {
  /** Deviation of the quote from the CoinGecko reference, in basis points. */
  deviationBps?: number;
  /** CoinGecko reference price (same nominal as the quote). */
  referencePrice?: number;
  /** Quoted price from Jupiter (same nominal as the reference). */
  quotePrice?: number;
  /** Input amount the quote was taken for. */
  inputAmount?: number;
  /** Deviation mode the deviation was evaluated under (RO-03). */
  deviationMode?: DeviationMode | null;
}

/** One analysis history record (v1.4 §3.9 minimum fields). */
export interface AnalysisRecord {
  runId: string;
  mint: string;
  /** Analysis timestamp (ISO string). */
  timestamp: string;
  /** Data source (e.g. 'coingecko-pro'). */
  source: string;
  /** Endpoint the data came from (e.g. '/coins/markets'). */
  endpoint: string;
  /** When the data was fetched (ISO string). */
  fetchedAt: string;
  freshness: Freshness;
  /** Number of valid pools analyzed. */
  validPoolCount: number;
  /** Analysis status (e.g. 'DATA BELUM CUKUP'). */
  status: string;
  /** Decision reasons. */
  reasons: string[];
  /** Quote metadata, when a quote was taken. */
  quote?: AnalysisQuote;
  scorerVersion: string;
  analysisRuleVersion: string;
  policyVersion: string;
  /** Failure reason, when the analysis failed. */
  failureReason?: string;
  /**
   * Explicit record provenance (P0-5b). 'live' = written by a live
   * analysis path; 'fixture' = written by a seeder/test/smoke.
   * Optional on the READABLE record: legacy records stored before
   * this field existed have no origin and read as 'unknown'.
   * New records MUST declare it (see NewAnalysisRecord).
   */
  origin?: 'live' | 'fixture';
}

/** Input record for NEW writes (P0-5b): origin is REQUIRED. */
export type NewAnalysisRecord = Omit<AnalysisRecord, 'origin'> & {
  origin: 'live' | 'fixture';
};

/** Record fields that are written to the file (allowlist). */
const RECORD_FIELDS = [
  'runId',
  'mint',
  'timestamp',
  'source',
  'endpoint',
  'fetchedAt',
  'freshness',
  'validPoolCount',
  'status',
  'reasons',
  'quote',
  'scorerVersion',
  'analysisRuleVersion',
  'policyVersion',
  'failureReason',
  'origin',
] as const;

/** Keys that must never be stored (checked at any depth). */
const SENSITIVE_KEYS = new Set([
  'apiKey',
  'api_key',
  'apikey',
  'privateKey',
  'private_key',
  'seed',
  'seedPhrase',
  'mnemonic',
  'unsignedTx',
  'unsignedTransaction',
  'unsigned_transaction',
  'signedTx',
  'signedTransaction',
  'signature',
  'walletSecretKey',
  'WALLET_SECRET_KEY',
  'COINGECKO_API_KEY',
  'secretKey',
  'secret_key',
]);

/** Default history directory under the repository's state directory. */
export function defaultStateDir(): string {
  return path.join(process.cwd(), 'state', 'analysis');
}

/** File path for one UTC day (YYYY-MM-DD). */
export function analysisHistoryPath(stateDir: string, date: Date): string {
  const day = date.toISOString().slice(0, 10);
  return path.join(stateDir, `${day}.jsonl`);
}

/** UTC date (YYYY-MM-DD) of an ISO timestamp. Throws on an invalid timestamp. */
function utcDayOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new AnalysisError('INVALID_RECORD', `invalid ISO timestamp: "${iso}"`);
  return d.toISOString().slice(0, 10);
}

/** Recursively reject any record containing a sensitive key. */
function assertNoSensitiveData(value: unknown, where: string): void {
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.has(key)) {
      throw new AnalysisError(
        'SENSITIVE_DATA_REJECTED',
        `refusing to store sensitive data in Analysis History (key "${key}" at ${where})`,
      );
    }
    assertNoSensitiveData(child, `${where}.${key}`);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Validate the record's required fields; throws AnalysisError on any problem. */
function validateRecord(record: AnalysisRecord): void {
  assertNoSensitiveData(record, 'record');
  const missing: string[] = [];
  for (const field of ['runId', 'mint', 'timestamp', 'source', 'endpoint', 'fetchedAt', 'scorerVersion', 'analysisRuleVersion', 'policyVersion'] as const) {
    if (!isNonEmptyString(record[field])) missing.push(field);
  }
  if (missing.length > 0) {
    throw new AnalysisError('INVALID_RECORD', `analysis record is missing required fields: ${missing.join(', ')}`);
  }
  if (Number.isNaN(new Date(record.timestamp).getTime())) {
    throw new AnalysisError('INVALID_RECORD', `analysis record has an invalid timestamp: "${record.timestamp}"`);
  }
  if (Number.isNaN(new Date(record.fetchedAt).getTime())) {
    throw new AnalysisError('INVALID_RECORD', `analysis record has an invalid fetchedAt: "${record.fetchedAt}"`);
  }
  if (!['fresh', 'stale', 'missing'].includes(record.freshness)) {
    throw new AnalysisError('INVALID_RECORD', `analysis record has an invalid freshness: "${record.freshness}"`);
  }
  if (!Number.isInteger(record.validPoolCount) || record.validPoolCount < 0) {
    throw new AnalysisError('INVALID_RECORD', `analysis record has an invalid validPoolCount: ${record.validPoolCount}`);
  }
  if (!isNonEmptyString(record.status)) {
    throw new AnalysisError('INVALID_RECORD', 'analysis record has an empty status');
  }
  if (!Array.isArray(record.reasons) || !record.reasons.every((r) => typeof r === 'string')) {
    throw new AnalysisError('INVALID_RECORD', 'analysis record reasons must be an array of strings');
  }
  if (record.quote !== undefined && (record.quote === null || typeof record.quote !== 'object')) {
    throw new AnalysisError('INVALID_RECORD', 'analysis record quote must be an object when present');
  }
  // P0-5b (write path only): a new record MUST declare a valid
  // origin. Absence included — legacy records are tolerated by the
  // READ path (parseRecordLine), never by the writer.
  if (record.origin !== 'live' && record.origin !== 'fixture') {
    throw new AnalysisError('INVALID_RECORD', `analysis record must declare a valid origin ('live' | 'fixture')`);
  }
}

/** Serialize only the allowlisted fields (unknown extras are dropped). */
function serializeRecord(record: AnalysisRecord): string {
  const out: Record<string, unknown> = {};
  for (const field of RECORD_FIELDS) {
    const value = record[field];
    if (value !== undefined) out[field] = value;
  }
  return JSON.stringify(out);
}

/** In-process serialization queue: appends and prunes never interleave. */
let queue: Promise<void> = Promise.resolve();

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Delete day-files older than the retention window.
 * A file dated exactly 30 days ago is kept ("older than 30 days"
 * means strictly older). Returns the deleted file paths.
 */
export async function pruneAnalysisHistory(
  stateDir: string = defaultStateDir(),
  now: Date = new Date(),
): Promise<string[]> {
  return enqueue(async () => {
    let names: string[];
    try {
      names = await fs.promises.readdir(stateDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const cutoff = new Date(now);
    cutoff.setUTCDate(cutoff.getUTCDate() - ANALYSIS_HISTORY_RETENTION_DAYS);
    const cutoffDay = cutoff.toISOString().slice(0, 10);
    const deleted: string[] = [];
    for (const name of names) {
      const match = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (!match) continue;
      if (match[1] < cutoffDay) {
        const file = path.join(stateDir, name);
        await fs.promises.unlink(file);
        deleted.push(file);
      }
    }
    return deleted;
  });
}

export interface AppendResult {
  /** File the record was appended to. */
  file: string;
  /** UTC day the file was filed under. */
  day: string;
}

/**
 * Append one analysis record to the day-file for the record's
 * timestamp (UTC). Prunes expired day-files on every write (AD-30).
 * Throws AnalysisError for an invalid record or sensitive data —
 * nothing is written in that case.
 */
export async function appendAnalysis(
  record: NewAnalysisRecord,
  opts: { stateDir?: string; now?: Date } = {},
): Promise<AppendResult> {
  const stateDir = opts.stateDir ?? defaultStateDir();
  const now = opts.now ?? new Date();
  validateRecord(record);
  const day = utcDayOf(record.timestamp);
  const file = path.join(stateDir, `${day}.jsonl`);
  const line = serializeRecord(record) + '\n';
  await enqueue(async () => {
    await fs.promises.mkdir(stateDir, { recursive: true });
    await fs.promises.appendFile(file, line, 'utf-8');
    // Prune on every write (AD-30), inside the same serialized step.
    const cutoff = new Date(now);
    cutoff.setUTCDate(cutoff.getUTCDate() - ANALYSIS_HISTORY_RETENTION_DAYS);
    const cutoffDay = cutoff.toISOString().slice(0, 10);
    let names: string[];
    try {
      names = await fs.promises.readdir(stateDir);
    } catch {
      return;
    }
    for (const name of names) {
      const match = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (!match) continue;
      if (match[1] < cutoffDay) {
        await fs.promises.unlink(path.join(stateDir, name));
      }
    }
  });
  return { file, day };
}

// ---------------------------------------------------------------------------
// Read-only lookups (Stage D1). These functions NEVER write, never
// prune, and never change any existing behavior: they only scan the
// day-files and return matching records. Lines that do not parse,
// or that lack the fields a lookup needs, are skipped leniently.
// ---------------------------------------------------------------------------

/** Day-files (<YYYY-MM-DD>.jsonl) in a directory, sorted oldest first. */
function listDayFiles(analysisDir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(analysisDir);
  } catch {
    return [];
  }
  return names
    .filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))
    .sort()
    .map((n) => path.join(analysisDir, n));
}

/** Parse one JSONL line into an AnalysisRecord, or null when unusable. */
function parseRecordLine(line: string): AnalysisRecord | null {
  if (line.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const rec = parsed as Partial<AnalysisRecord>;
  if (typeof rec.runId !== 'string' || typeof rec.mint !== 'string') return null;
  return parsed as AnalysisRecord;
}

/** All records in one day-file, in file order. */
function readDayFile(file: string): AnalysisRecord[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch {
    return [];
  }
  const out: AnalysisRecord[] = [];
  for (const line of raw.split('\n')) {
    const rec = parseRecordLine(line);
    if (rec !== null) out.push(rec);
  }
  return out;
}

/**
 * Find the stored record for one runId (exact match), or null when
 * no day-file holds it. Read-only; malformed lines are skipped.
 */
export function findAnalysisByRunId(analysisDir: string, runId: string): AnalysisRecord | null {
  for (const file of listDayFiles(analysisDir)) {
    for (const rec of readDayFile(file)) {
      if (rec.runId === runId) return rec;
    }
  }
  return null;
}

/**
 * Find the newest stored record for one mint (exact match), or null
 * when no day-file holds it. Newest = latest day-file first, and
 * within a day the last appended line first (the history is
 * append-only, so file order is chronological). Read-only;
 * malformed lines are skipped.
 */
export function findLatestAnalysisByMint(analysisDir: string, mint: string): AnalysisRecord | null {
  const files = listDayFiles(analysisDir).reverse();
  for (const file of files) {
    const records = readDayFile(file);
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].mint === mint) return records[i];
    }
  }
  return null;
}
