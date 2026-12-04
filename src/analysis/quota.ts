/**
 * Guardian AI v2 — hybrid quota guard (P0 Stage A3).
 *
 * Baseline: Technical Specification v1.4 §3.8 (AD-08, AD-22, AD-29)
 * and P0 Implementation Plan v1.1 (Stage A3, G-3).
 *
 * Rules (AD-22, AD-29):
 * - Maximum usage is 80% of the monthly quota, reserving 20%.
 *   The ceiling is fixed (QUOTA_CEILING_PCT = 80) — it is not a
 *   tunable that may be raised to make a test pass.
 * - GET /key is the source of truth for usage. A persistent local
 *   counter (QuotaStore) is the fallback when /key is unavailable;
 *   the counter survives restarts (a per-process counter alone is
 *   not sufficient, AD-22).
 * - Reset follows the verified CoinGecko quota period: monthly call
 *   credit replenishes on the 1st day of each month, regardless of
 *   billing cycle (CoinGecko Support).
 * - Fail closed if quota usage cannot be reliably established.
 *
 * Decisions:
 * - 'ok': under the ceiling — new API requests are allowed.
 * - 'cache-only': at or over the ceiling (known) — no new requests;
 *   only still-valid cache may be used (AD-22).
 * - 'blocked': usage cannot be established (no /key, no usable
 *   counter, or no known monthly limit) — no new requests. Valid
 *   cache may still be read (it consumes no quota); the caller must
 *   not claim fresh data.
 *
 * Fallback accounting: the counter tracks this app's own calls.
 * The effective used count is max(counter.used, lastKeyUsed) — the
 * last known account-wide total from /key — so the fallback never
 * undercounts below the last verified account-wide value.
 *
 * This module never calls the network itself: the caller injects a
 * usage provider (normally the intelligence client's usage(), GET
 * /key) so tests use a fake provider.
 */
import { QuotaStore } from './quota-store';

/** Usage as reported by GET /key (or a fake provider in tests). */
export interface QuotaUsage {
  /** Total calls used in the current monthly period. */
  used: number;
  /** Monthly call credit (limit) for the current period. */
  limit: number;
}

/** Returns current usage, or null when /key is unavailable. */
export type QuotaUsageProvider = () => Promise<QuotaUsage | null>;

export type QuotaDecision = 'ok' | 'cache-only' | 'blocked';

export interface QuotaCheck {
  decision: QuotaDecision;
  /** Where the usage figure came from ('none' when unestablished). */
  source: 'key' | 'counter' | 'none';
  /** Effective used count (null when unestablished). */
  used: number | null;
  /** Monthly limit the decision was measured against (null when unknown). */
  limit: number | null;
  /**
   * MVP-P0-1 Phase 3: set ONLY when persisting the /key result
   * (noteKeyUsage) failed. The decision still comes from the live
   * /key data — a storage failure never changes it and never throws.
   * Absent when there is no failure, so existing deepEqual tests on
   * QuotaCheck still pass. Surfaced by the Radar as
   * `discovery-quota-persist-failed: <reason>`.
   */
  persistWarning?: string;
}

/** Fixed ceiling: 80% of the monthly quota, reserving 20% (AD-29). */
export const QUOTA_CEILING_PCT = 80;

/**
 * Slow ceiling (owner 2026-12-05): above 70% of the monthly quota,
 * the outcome-check cycle and the 60-min slow-tier scoring are
 * skipped first (discovery + flag log keep running — they are the
 * backtest dataset). The hard guard above (80%) still applies on
 * top: at >= 80% new_pools is skipped too.
 */
export const QUOTA_SLOW_CEILING_PCT = 70;

/** True when a quota check reports usage above the 70% slow ceiling. */
export function isOverSlowCeiling(check: QuotaCheck): boolean {
  return (
    check.used !== null &&
    check.limit !== null &&
    check.limit > 0 &&
    check.used > (QUOTA_SLOW_CEILING_PCT / 100) * check.limit
  );
}

function isValidUsage(value: unknown): value is QuotaUsage {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.used === 'number' &&
    Number.isFinite(v.used) &&
    v.used >= 0 &&
    typeof v.limit === 'number' &&
    Number.isFinite(v.limit) &&
    v.limit > 0
  );
}

/** Hybrid quota guard (AD-29): GET /key first, persistent counter as fallback. */
export class QuotaGuard {
  constructor(
    private readonly usageProvider: QuotaUsageProvider,
    private readonly store: QuotaStore,
  ) {}

  /** Decide whether a new API request may be made. */
  async check(now: Date = new Date()): Promise<QuotaCheck> {
    // 1. GET /key is the source of truth.
    let keyUsage: QuotaUsage | null = null;
    try {
      const provided = await this.usageProvider();
      if (isValidUsage(provided)) keyUsage = provided;
    } catch {
      keyUsage = null; // /key unavailable → fall back to the counter
    }
    if (keyUsage !== null) {
      // Phase 3 (persistWarning): persisting the /key result must
      // never throw out of check() and never change the decision.
      // The decision comes from the live, authoritative /key data;
      // a storage failure (e.g. lock contention) is reported via
      // persistWarning instead. It is NOT mapped to 'blocked' —
      // the /key data was obtained, so the quota state IS known.
      let persistWarning: string | undefined;
      try {
        await this.store.noteKeyUsage(keyUsage.used, keyUsage.limit, now);
      } catch (err) {
        persistWarning = err instanceof Error ? err.message : String(err);
      }
      const ceiling = (QUOTA_CEILING_PCT / 100) * keyUsage.limit;
      if (keyUsage.used >= ceiling) {
        const result: QuotaCheck = { decision: 'cache-only', source: 'key', used: keyUsage.used, limit: keyUsage.limit };
        if (persistWarning !== undefined) result.persistWarning = persistWarning;
        return result;
      }
      const result: QuotaCheck = { decision: 'ok', source: 'key', used: keyUsage.used, limit: keyUsage.limit };
      if (persistWarning !== undefined) result.persistWarning = persistWarning;
      return result;
    }

    // 2. Fallback: persistent local counter.
    const read = await this.store.read(now);
    if (read.status === 'corrupt') {
      return { decision: 'blocked', source: 'none', used: null, limit: null };
    }
    const { state } = read;
    if (state.monthlyLimit === null || state.monthlyLimit <= 0) {
      // No known monthly limit — the ceiling cannot be established.
      return { decision: 'blocked', source: 'none', used: null, limit: null };
    }
    const effectiveUsed = Math.max(state.used, state.lastKeyUsed ?? 0);
    const ceiling = (QUOTA_CEILING_PCT / 100) * state.monthlyLimit;
    if (effectiveUsed >= ceiling) {
      return { decision: 'cache-only', source: 'counter', used: effectiveUsed, limit: state.monthlyLimit };
    }
    return { decision: 'ok', source: 'counter', used: effectiveUsed, limit: state.monthlyLimit };
  }

  /** Record n API calls just made (increments the persistent counter). */
  async recordCalls(n: number, now: Date = new Date()): Promise<void> {
    await this.store.increment(n, now);
  }
}
