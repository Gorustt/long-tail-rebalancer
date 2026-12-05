/**
 * Guardian AI v2 — chat daily limits (P0 Stage D3).
 *
 * Baseline: Technical Specification v1.4 §3.10 / §8.1 (AD-10, AD-24)
 * and P0 Implementation Plan v1.1 (Stage D3).
 *
 * Rules (owner-approved):
 * - Maximum 20 requests per user per day (single-user local demo).
 * - Hard cap 4,000 output tokens per request (enforced in the
 *   engine/provider path; this module owns only the daily count).
 * - The limit check runs BEFORE the provider is called; a request
 *   that exceeds the limit never reaches Gemini and is answered by
 *   the deterministic rules fallback with a clear "limit reached"
 *   message.
 *
 * Storage: a durable local JSON file (same pattern as the Stage A3
 * QuotaStore — atomic tmp + rename writes). Default path:
 * state/chat-limits.json (under the repository's state directory,
 * which is gitignored). Tests pass an explicit temp path.
 *
 * File format (JSON): { "date": "YYYY-MM-DD", "used": 0 }
 * The date is the UTC calendar day. A stored date that is not
 * today reads as a fresh counter (used = 0); the stale value is
 * superseded on the next write.
 *
 * Corruption is fail-closed: a file that exists but cannot be
 * parsed (or has an invalid shape) denies new provider calls
 * (allowed = false) until an operator resets the file. It never
 * silently resets to 0.
 *
 * Concurrency: the local demo server is a single process; the
 * read-then-write here is serialized by the server's single
 * request loop in practice. This is NOT safe for multi-process or
 * multi-user deployment — Stage D is single-user local demo only
 * (RO-07, RO-09 open).
 */
import * as fs from 'fs';
import * as path from 'path';

/** Default chat requests per UTC day (AD-10, AD-24; owner-approved 20). */
export const DEFAULT_CHAT_DAILY_LIMIT = 20;

/**
 * The daily cap, from CHAT_DAILY_LIMIT when it is a whole number from
 * 1 to 500 (an operator with a paid Gemini plan can raise it); anything
 * else keeps the default of 20.
 */
export function chatDailyLimitFromEnv(raw: string | undefined): number {
  const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 500 ? n : DEFAULT_CHAT_DAILY_LIMIT;
}

/** Maximum chat requests per user per UTC day. */
export const CHAT_DAILY_LIMIT = chatDailyLimitFromEnv(process.env.CHAT_DAILY_LIMIT);

/** Hard cap on output tokens per request (AD-10, AD-24). */
export const CHAT_OUTPUT_HARD_CAP_TOKENS = 4000;

export interface ChatLimitCheck {
  /** False when the daily limit is reached or the file is corrupt. */
  allowed: boolean;
  /** Requests already counted for this UTC day. */
  used: number;
  /** Requests remaining for this UTC day (0 when not allowed). */
  remaining: number;
  /** UTC date (YYYY-MM-DD) the count belongs to. */
  date: string;
}

interface ChatLimitState {
  date: string;
  used: number;
}

function isValidState(value: unknown): value is ChatLimitState {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.date === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(v.date) &&
    typeof v.used === 'number' &&
    Number.isFinite(v.used) &&
    Number.isInteger(v.used) &&
    v.used >= 0
  );
}

/** Durable local daily chat counter (JSON file, atomic writes). */
export class ChatLimits {
  constructor(private readonly filePath: string = ChatLimits.defaultPath()) {}

  /** Default counter path under the repository's state directory. */
  static defaultPath(): string {
    return path.join(process.cwd(), 'state', 'chat-limits.json');
  }

  /** UTC date (YYYY-MM-DD) for a reference time. */
  static dateFor(now: Date = new Date()): string {
    return now.toISOString().slice(0, 10);
  }

  /**
   * Read the counter for today without incrementing. Missing file
   * → fresh counter (used = 0). Stored date is not today → fresh
   * counter. Unparseable/invalid file → denied (fail closed).
   */
  async read(now: Date = new Date()): Promise<ChatLimitCheck> {
    const date = ChatLimits.dateFor(now);
    const state = await this.readState(date);
    if (state === null) {
      return { allowed: false, used: CHAT_DAILY_LIMIT, remaining: 0, date };
    }
    return {
      allowed: state.used < CHAT_DAILY_LIMIT,
      used: state.used,
      remaining: Math.max(0, CHAT_DAILY_LIMIT - state.used),
      date,
    };
  }

  /**
   * Check the limit and, when allowed, count one request. Returns
   * the post-increment count. A corrupt file denies the request
   * (allowed = false) and writes nothing.
   */
  async checkAndRecord(now: Date = new Date()): Promise<ChatLimitCheck> {
    const date = ChatLimits.dateFor(now);
    const state = await this.readState(date);
    if (state === null) {
      return { allowed: false, used: CHAT_DAILY_LIMIT, remaining: 0, date };
    }
    if (state.used >= CHAT_DAILY_LIMIT) {
      return { allowed: false, used: state.used, remaining: 0, date };
    }
    const next: ChatLimitState = { date, used: state.used + 1 };
    await this.write(next);
    return { allowed: true, used: next.used, remaining: CHAT_DAILY_LIMIT - next.used, date };
  }

  /** Explicitly reset the counter for today (operator / tests). */
  async reset(now: Date = new Date()): Promise<void> {
    await this.write({ date: ChatLimits.dateFor(now), used: 0 });
  }

  /**
   * Read the stored state for today. Returns a fresh state when the
   * file is missing or belongs to another day; returns null when
   * the file is corrupt (fail closed).
   */
  private async readState(date: string): Promise<ChatLimitState | null> {
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { date, used: 0 };
      }
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
    if (!isValidState(parsed)) return null;
    if (parsed.date !== date) return { date, used: 0 };
    return parsed;
  }

  /** Atomic write: temp file + rename, parent directory created as needed. */
  private async write(state: ChatLimitState): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.promises.writeFile(tmp, JSON.stringify(state, null, 2) + '\n', 'utf-8');
    await fs.promises.rename(tmp, this.filePath);
  }
}
