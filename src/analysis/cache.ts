/**
 * Guardian AI v2 — CoinGecko response cache (P0 Stage A3).
 *
 * Baseline: Technical Specification v1.4 §3.8 (AD-08, AD-28) and P0
 * Implementation Plan v1.1 (Stage A3).
 *
 * Cache TTL (v1.4 §3.8, controls refetch timing only):
 * - Price/OHLCV: 60 seconds.
 * - Pool/liquidity: 60 seconds.
 * - Holder data: 5 minutes.
 *
 * Cache fallback (AD-28): an entry past its TTL may still be used
 * while it satisfies the §3.7 freshness limits (TTL controls
 * refetch timing, not data validity). Data beyond the freshness
 * limits must not be used — it is a miss.
 *
 * In-memory only. The cache is a read-through helper for the
 * Analysis Engine (B1); it never fabricates data.
 */
import { evaluateFreshness, type DataKind } from './freshness';

/** Cacheable data kinds (same names as the freshness kinds). */
export type CacheKind = 'price' | 'ohlcv' | 'pool' | 'holder';

/** Cache TTL per kind, in milliseconds (v1.4 §3.8). */
export const CACHE_TTL_MS: Record<CacheKind, number> = {
  price: 60 * 1000,
  ohlcv: 60 * 1000,
  pool: 60 * 1000,
  holder: 5 * 60 * 1000,
};

export type CacheGetStatus = 'hit' | 'hit-fallback' | 'miss';

export interface CacheGetResult<T> {
  status: CacheGetStatus;
  value: T | null;
}

interface CacheEntry {
  value: unknown;
  kind: CacheKind;
  fetchedAt: Date;
}

/** In-memory CoinGecko response cache with AD-28 fallback. */
export class Cache {
  private readonly entries = new Map<string, CacheEntry>();

  /** Number of entries currently held. */
  get size(): number {
    return this.entries.size;
  }

  /** Store a value with its kind and fetch time (defaults to now). */
  set<T>(key: string, value: T, kind: CacheKind, fetchedAt: Date = new Date()): void {
    this.entries.set(key, { value, kind, fetchedAt });
  }

  /**
   * Read a value.
   * - 'hit': entry exists and is within its TTL.
   * - 'hit-fallback': entry is past its TTL but still within its
   *   §3.7 freshness limit (AD-28) — usable, but a refetch is due.
   * - 'miss': no entry, or the entry is beyond its freshness limit.
   */
  get<T>(key: string, now: Date = new Date()): CacheGetResult<T> {
    const entry = this.entries.get(key);
    if (!entry) return { status: 'miss', value: null };
    const ageMs = now.getTime() - entry.fetchedAt.getTime();
    if (ageMs <= CACHE_TTL_MS[entry.kind]) {
      return { status: 'hit', value: entry.value as T };
    }
    const freshness = evaluateFreshness(entry.fetchedAt, entry.kind as DataKind, now);
    if (freshness === 'fresh') {
      return { status: 'hit-fallback', value: entry.value as T };
    }
    return { status: 'miss', value: null };
  }

  /** Drop all entries (tests / explicit invalidation only). */
  clear(): void {
    this.entries.clear();
  }
}
