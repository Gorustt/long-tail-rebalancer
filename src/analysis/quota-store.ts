/**
 * Guardian AI v2 — persistent quota counter (P0 Stage A3).
 *
 * Baseline: Technical Specification v1.4 §3.8 (AD-22, AD-29) and P0
 * Implementation Plan v1.1 (Stage A3).
 *
 * The counter is the fallback when GET /key is unavailable. It
 * survives restarts: it lives in a durable local file (never an
 * in-memory-only counter, AD-22).
 *
 * Default path: state/quota-counter.json (relative to the process
 * working directory — the repository root for local runs). Tests
 * pass an explicit temp path.
 *
 * File format (JSON):
 * {
 *   "period": "YYYY-MM",        // UTC calendar month
 *   "used": 123,                // this app's calls in this period
 *   "monthlyLimit": 500000,     // last known monthly limit from GET /key (null if never known)
 *   "lastKeyUsed": 100000       // last known total used from GET /key (null if never known)
 * }
 *
 * Reset: the monthly call credit replenishes on the 1st day of each
 * month (CoinGecko Support, verified). A stored period that is not
 * the current UTC month reads as a fresh counter (used = 0); the
 * stale value is superseded on the next write.
 *
 * Corruption is fail-closed: a file that exists but cannot be parsed
 * (or has an invalid shape) reads as 'corrupt'. The quota guard
 * treats that as "usage cannot be reliably established" and blocks
 * new requests until an operator resets the file.
 */
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { AnalysisError } from './types';

export interface QuotaCounterState {
  period: string;
  used: number;
  monthlyLimit: number | null;
  lastKeyUsed: number | null;
}

export type QuotaReadResult =
  | { status: 'ok'; state: QuotaCounterState }
  | { status: 'corrupt'; reason: string };

function freshState(period: string): QuotaCounterState {
  return { period, used: 0, monthlyLimit: null, lastKeyUsed: null };
}

function isValidState(value: unknown): value is QuotaCounterState {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.period === 'string' &&
    /^\d{4}-\d{2}$/.test(v.period) &&
    typeof v.used === 'number' &&
    Number.isFinite(v.used) &&
    v.used >= 0 &&
    (v.monthlyLimit === null || (typeof v.monthlyLimit === 'number' && Number.isFinite(v.monthlyLimit) && v.monthlyLimit > 0)) &&
    (v.lastKeyUsed === null || (typeof v.lastKeyUsed === 'number' && Number.isFinite(v.lastKeyUsed) && v.lastKeyUsed >= 0))
  );
}

/**
 * MVP-P0-1 Phase 3 — Protocol F lock (flock-subprocess, util-linux).
 *
 * Every mutation (increment, noteKeyUsage, reset) runs in a
 * short-lived child process under `flock -n -F -E 3 <lockfile> node
 * <wrapper>`. The `-F` (--no-fork) flag makes flock exec the wrapper,
 * so the wrapper process IS the lock holder (same PID — there is no
 * separate flock parent that can die while the wrapper still lives).
 * The kernel releases the lock when the wrapper exits or is killed
 * (including SIGKILL); there is no stale lock to clean up.
 *
 * Lockfile: `<storeFilePath>.lock` — a persistent anchor that is
 * NEVER unlinked (not on release, crash, or cleanup). No auto
 * stale-lock deletion and no manual stale-lock recovery exist,
 * because the "stale lock" concept does not apply (a leftover
 * anchor file in an unlocked state is harmless).
 *
 * Exit-code contract (flock -E 3): 0 = success; 3 = contention;
 * other non-zero = wrapper/flock error (propagated). A missing
 * flock binary fails the spawn (ENOENT) → the operation throws
 * (fail-closed): no mutation ever runs without the lock.
 *
 * Contention is retried with a bounded budget (below): concurrent
 * mutations serialize through the lock (T60/T64), and a lock held
 * past the budget fails closed with QUOTA_STORE_LOCKED (T63). The
 * retry never writes without the lock.
 *
 * `read()` stays lock-free (the guard's fallback path only reads).
 */
const LOCK_RETRY_ATTEMPTS = 100;
const LOCK_RETRY_DELAY_MS = 10;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Lockfile for a store file: the store path plus a `.lock` suffix. */
export function quotaStoreLockfile(filePath: string): string {
  return `${filePath}.lock`;
}

/** Durable local quota counter (JSON file, atomic writes). */
export class QuotaStore {
  constructor(private readonly filePath: string) {}

  /** Default counter path under the repository's state directory. */
  static defaultPath(): string {
    return path.join(process.cwd(), 'state', 'quota-counter.json');
  }

  /**
   * Resolve the flock wrapper script (scripts/quota-store-op.cjs).
   * Primary: relative to this compiled module (dist/src/analysis).
   * Fallback: relative to the working directory (repo root).
   */
  static wrapperPath(): string {
    const fromDist = path.join(__dirname, '..', '..', '..', 'scripts', 'quota-store-op.cjs');
    if (fs.existsSync(fromDist)) return fromDist;
    return path.join(process.cwd(), 'scripts', 'quota-store-op.cjs');
  }

  /** Current quota period (UTC year-month) for a reference time. */
  static periodFor(now: Date = new Date()): string {
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    return `${year}-${month}`;
  }

  /**
   * Read the counter for the current period. Missing file → fresh
   * counter (used = 0). Stored period is not the current period →
   * fresh counter. Unparseable/invalid file → 'corrupt'.
   */
  async read(now: Date = new Date()): Promise<QuotaReadResult> {
    const period = QuotaStore.periodFor(now);
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { status: 'ok', state: freshState(period) };
      }
      return { status: 'corrupt', reason: `quota counter file could not be read: ${(err as Error).message}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return { status: 'corrupt', reason: 'quota counter file is not valid JSON' };
    }
    if (!isValidState(parsed)) {
      return { status: 'corrupt', reason: 'quota counter file has an invalid shape' };
    }
    if (parsed.period !== period) {
      // New quota period — the old count is superseded.
      return { status: 'ok', state: freshState(period) };
    }
    return { status: 'ok', state: parsed };
  }

  /**
   * Add n calls to this period's counter. Throws on a corrupt file
   * (fail closed). Runs under the Protocol F lock (flock wrapper).
   */
  async increment(n: number, now: Date = new Date()): Promise<QuotaCounterState> {
    const out = await this.runLocked('increment', [String(n), String(now.getTime())]);
    return JSON.parse(out) as QuotaCounterState;
  }

  /**
   * Persist the last known usage from GET /key (source of truth).
   * Keeps this app's own call count; updates the monthly limit and
   * the last known total used. A corrupt file is replaced with a
   * fresh state seeded from the /key data (the /key values are
   * authoritative, so this cannot undercount). Runs under the
   * Protocol F lock (flock wrapper).
   */
  async noteKeyUsage(used: number, limit: number, now: Date = new Date()): Promise<QuotaCounterState> {
    const out = await this.runLocked('noteKeyUsage', [String(used), String(limit), String(now.getTime())]);
    return JSON.parse(out) as QuotaCounterState;
  }

  /**
   * Explicitly reset the counter for the current period (operator /
   * tests). Runs under the Protocol F lock (flock wrapper) like every
   * other mutation — a reset must never race a concurrent write.
   */
  async reset(now: Date = new Date()): Promise<void> {
    await this.runLocked('reset', [String(now.getTime())]);
  }

  // ------------------------------------------------------- direct (locked)
  // The methods below are the read-modify-write bodies. They are
  // invoked ONLY by the flock wrapper subprocess
  // (scripts/quota-store-op.cjs), which runs under the lock. Never
  // call them directly from CLI/server code — use increment() /
  // noteKeyUsage() / reset(), which acquire the lock first.

  /** Direct increment (wrapper only — see above). */
  async incrementDirect(n: number, now: Date = new Date()): Promise<QuotaCounterState> {
    const read = await this.read(now);
    if (read.status === 'corrupt') {
      throw new AnalysisError(
        'QUOTA_STORE_CORRUPT',
        `Quota counter file is corrupt (${read.reason}) — refusing to record calls; reset the counter file first.`,
      );
    }
    const next: QuotaCounterState = { ...read.state, used: read.state.used + n };
    await this.write(next);
    return next;
  }

  /** Direct noteKeyUsage (wrapper only — see above). */
  async noteKeyUsageDirect(used: number, limit: number, now: Date = new Date()): Promise<QuotaCounterState> {
    const read = await this.read(now);
    const base = read.status === 'ok' ? read.state : freshState(QuotaStore.periodFor(now));
    const next: QuotaCounterState = { ...base, monthlyLimit: limit, lastKeyUsed: used };
    await this.write(next);
    return next;
  }

  /** Direct reset (wrapper only — see above). */
  async resetDirect(now: Date = new Date()): Promise<void> {
    await this.write(freshState(QuotaStore.periodFor(now)));
  }

  // ------------------------------------------------------- Protocol F
  /**
   * Run one mutation under `flock -n -F -E 3`. The wrapper prints the
   * resulting state as JSON on stdout (increment / noteKeyUsage) or
   * nothing (reset). Returns the wrapper's stdout on success.
   * Contention (exit 3) is retried with a bounded budget, then fails
   * closed with QUOTA_STORE_LOCKED. Any other non-zero exit
   * propagates the wrapper's error (reconstructed with its code).
   * A spawn failure (e.g. flock missing, ENOENT) rejects — the
   * operation never runs without the lock.
   */
  private async runLocked(op: string, args: string[]): Promise<string> {
    const lockfile = quotaStoreLockfile(this.filePath);
    const wrapper = QuotaStore.wrapperPath();
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < LOCK_RETRY_ATTEMPTS; attempt++) {
      const result = await this.spawnFlock(lockfile, wrapper, op, args);
      if (result.code === 0) return result.stdout;
      if (result.code === 3) {
        lastError = new AnalysisError(
          'QUOTA_STORE_LOCKED',
          `Quota counter is locked by another operation (flock conflict on ${lockfile})`,
        );
        await sleep(LOCK_RETRY_DELAY_MS);
        continue;
      }
      throw QuotaStore.errorFromWrapper(result.stderr, result.code);
    }
    throw lastError ?? new AnalysisError('QUOTA_STORE_LOCKED', `Quota counter lock could not be acquired (${lockfile})`);
  }

  /** One flock invocation; resolves on process exit (never rejects on exit code). */
  private spawnFlock(
    lockfile: string,
    wrapper: string,
    op: string,
    args: string[],
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        'flock',
        ['-n', '-F', '-E', '3', lockfile, process.execPath, wrapper, op, this.filePath, ...args],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      let settled = false;
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString('utf-8');
      });
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString('utf-8');
      });
      child.on('error', (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      child.on('close', (code: number | null) => {
        if (!settled) {
          settled = true;
          resolve({ code, stdout, stderr });
        }
      });
    });
  }

  /**
   * Reconstruct the wrapper's error from its stderr. The wrapper
   * prints one JSON line `{"code","message"}` on failure; a structured
   * line becomes an AnalysisError with the same code (so
   * QUOTA_STORE_CORRUPT survives the subprocess boundary), anything
   * else becomes a plain Error carrying the stderr text.
   */
  private static errorFromWrapper(stderr: string, code: number | null): Error {
    const line = stderr.trim().split('\n').pop() ?? '';
    try {
      const parsed = JSON.parse(line) as { code?: unknown; message?: unknown };
      if (typeof parsed.code === 'string' && typeof parsed.message === 'string') {
        return new AnalysisError(parsed.code, parsed.message);
      }
    } catch {
      // Not structured — fall through to the plain error below.
    }
    const detail = stderr.trim() ? `: ${stderr.trim()}` : '';
    return new Error(`quota store operation failed (exit ${code ?? 'unknown'})${detail}`);
  }

  /** Atomic write: temp file + rename, parent directory created as needed. */
  private async write(state: QuotaCounterState): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.promises.writeFile(tmp, JSON.stringify(state, null, 2) + '\n', 'utf-8');
    await fs.promises.rename(tmp, this.filePath);
  }
}
