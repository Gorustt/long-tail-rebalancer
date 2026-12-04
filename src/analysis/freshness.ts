/**
 * Guardian AI v2 — data freshness (P0 Stage A2).
 *
 * Baseline: Technical Specification v1.4 §3.7 (AD-07) and P0
 * Implementation Plan v1.1 (Stage A2).
 *
 * Freshness limits (owner-approved, §3.7):
 * - Momentum analysis window: 24 hours.
 * - Price and OHLCV data: maximum age 5 minutes.
 * - Pool and liquidity data: maximum age 5 minutes.
 * - Holder data: maximum age 1 hour.
 *
 * Critical data outside its freshness limit must result in
 * DATA BELUM CUKUP (a B1 rule that consumes this function). Never
 * present stale data as current or real-time.
 *
 * This module reuses the Freshness type from
 * src/intelligence/types.ts and the Fetched<T> shape from
 * src/intelligence/fetch.ts (fetchedAt is an ISO timestamp string).
 * It defines the max-age constants here so src/intelligence/types.ts
 * is not touched by Stage A.
 */

/** Data kinds with a freshness limit (v1.4 §3.7). */
export type DataKind = 'momentum' | 'price' | 'ohlcv' | 'pool' | 'holder';

/** Maximum age per data kind, in milliseconds (v1.4 §3.7). */
export const MAX_AGE_MS: Record<DataKind, number> = {
  momentum: 24 * 60 * 60 * 1000, // 24 hours
  price: 5 * 60 * 1000, // 5 minutes
  ohlcv: 5 * 60 * 1000, // 5 minutes
  pool: 5 * 60 * 1000, // 5 minutes
  holder: 60 * 60 * 1000, // 1 hour
};

export type { Freshness } from '../intelligence/types';

/**
 * Evaluate the freshness of a value fetched at `fetchedAt`.
 *
 * @param fetchedAt  ISO timestamp string (or Date) of the fetch, or
 *   null/undefined when the value was never fetched.
 * @param kind  Data kind, which selects the max-age limit.
 * @param now  Reference time (defaults to now). Tests pass a fixed
 *   clock; production callers omit it.
 * @returns 'fresh' when age <= the limit (age exactly at the limit
 *   is fresh), 'stale' when older, 'missing' when fetchedAt is
 *   absent or unparseable.
 */
export function evaluateFreshness(
  fetchedAt: string | Date | null | undefined,
  kind: DataKind,
  now: Date = new Date(),
): import('../intelligence/types').Freshness {
  if (fetchedAt === null || fetchedAt === undefined) return 'missing';
  const fetched = fetchedAt instanceof Date ? fetchedAt : new Date(fetchedAt);
  if (Number.isNaN(fetched.getTime())) return 'missing';
  const ageMs = now.getTime() - fetched.getTime();
  return ageMs <= MAX_AGE_MS[kind] ? 'fresh' : 'stale';
}
