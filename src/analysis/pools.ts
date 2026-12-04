/**
 * Guardian AI v2 — multi-pool selection + thin-pool classification
 * (P0 Stage B2).
 *
 * Baseline: Technical Specification v1.4 §3.4, §3.5, §5.2 (AD-04,
 * AD-05, AD-18, AD-21) and P0 Implementation Plan v1.1 (Stage B2).
 *
 * Rules:
 * - Analyze up to the top 5 valid pools ranked by liquidity (§3.4).
 *   A pool is valid when it has an address AND a reserve (liquidity)
 *   — without an address it cannot be identified or fetched; without
 *   a reserve it cannot be ranked by liquidity. Invalid pools are
 *   excluded from the table but counted in totalPoolsSeen.
 * - Show the actual number of valid pools analyzed; when fewer than
 *   maxPools exist, disclose the sample-size limitation (§3.4).
 * - THIN_POOL: a pool's liquidity below thinPoolPct% of the combined
 *   liquidity of the analyzed pools (§3.5: 10%). Missing liquidity
 *   stays unavailable, never zero — a pool without a reserve is not
 *   in the valid set at all, so it is never classified thin or not.
 * - Combined liquidity is the sum of the analyzed pools' reserves.
 *   When it is 0 or unavailable, thin classification is impossible
 *   (thin = null, not false).
 *
 * This module is pure (no I/O). It never fetches, never signs,
 * never executes.
 */
import type { PoolData } from '../intelligence/fetch';
import type { AnalysisConfig } from './config';

/** One row of the per-pool analysis table (§5.2). */
export interface PoolRow {
  address: string;
  reserveUsd: number;
  volumeH24: number | null;
  priceChangeH1: number | null;
  priceChangeH24: number | null;
  createdAt: string | null;
  /** THIN_POOL (§3.5); null when thin cannot be determined. */
  thin: boolean | null;
  /** Data quality for this row. */
  dataQuality: 'ok' | 'partial';
  /** OHLCV provenance (endpoint), when OHLCV was fetched for it. */
  ohlcvSource: string | null;
  ohlcvFetchedAt: string | null;
}

/** The analyzed pool table (§3.4, §5.2). */
export interface PoolTable {
  rows: PoolRow[];
  /** Number of valid pools actually analyzed. */
  validPoolCount: number;
  /** Pools the API returned (valid + invalid). */
  totalPoolsSeen: number;
  /** Combined liquidity of the analyzed pools (USD), or null. */
  combinedLiquidityUsd: number | null;
  /** Sample-size limitation, when fewer than maxPools were analyzed. */
  sampleSizeLimitation: string | null;
  /** Number of analyzed pools classified THIN_POOL. */
  thinPoolCount: number;
}

/**
 * True when a pool can be ranked and analyzed: it has an address
 * and a reserve. A pool missing either is not "valid" (§3.4) and is
 * excluded from the table (never treated as zero-liquidity).
 */
export function isValidPool(pool: PoolData): boolean {
  return pool.address !== null && pool.reserveUsd !== null;
}

/** Largest pool by reserve; ties keep the first. Null when none. */
export function largestPool(pools: PoolData[]): PoolData | null {
  const withReserve = pools.filter((p) => p.address !== null && p.reserveUsd !== null);
  if (withReserve.length > 0) {
    return withReserve.reduce((a, b) =>
      (b.reserveUsd as number) > (a.reserveUsd as number) ? b : a,
    );
  }
  return pools.find((p) => p.address !== null) ?? null;
}

/** Oldest pool by createdAt; null when no pool carries a date. */
export function oldestPool(pools: PoolData[]): PoolData | null {
  const dated = pools.filter((p) => p.address !== null && p.createdAt !== null);
  if (dated.length === 0) return null;
  return dated.reduce((a, b) =>
    Date.parse(b.createdAt as string) < Date.parse(a.createdAt as string) ? b : a,
  );
}

/**
 * Select the top `maxPools` valid pools ranked by liquidity
 * (descending reserve). Returns them in rank order.
 */
export function selectTopPools(pools: PoolData[], maxPools: number): PoolData[] {
  return pools
    .filter(isValidPool)
    .sort((a, b) => (b.reserveUsd as number) - (a.reserveUsd as number))
    .slice(0, Math.max(0, maxPools));
}

/**
 * Build the analyzed pool table from the fetched pools.
 *
 * @param pools  Pools returned by the API (any order, any validity).
 * @param config  Analysis config (maxPools, thinPoolPct).
 * @param ohlcvByPool  Optional OHLCV provenance per pool address
 *   ({ source, fetchedAt }); pools without an entry have null
 *   OHLCV provenance.
 */
export function buildPoolTable(
  pools: PoolData[],
  config: AnalysisConfig,
  ohlcvByPool: Map<string, { source: string; fetchedAt: string }> = new Map(),
): PoolTable {
  const selected = selectTopPools(pools, config.maxPools);
  const combined = selected.reduce((s, p) => s + (p.reserveUsd as number), 0);
  const combinedLiquidityUsd = selected.length > 0 ? combined : null;
  const threshold =
    combinedLiquidityUsd !== null && combinedLiquidityUsd > 0
      ? (config.thinPoolPct / 100) * combinedLiquidityUsd
      : null;
  const rows: PoolRow[] = selected.map((p) => {
    const ohlcv = ohlcvByPool.get(p.address as string);
    const thin = threshold === null ? null : (p.reserveUsd as number) < threshold;
    const partial =
      p.volumeH24 === null || p.priceChangeH1 === null || p.priceChangeH24 === null;
    return {
      address: p.address as string,
      reserveUsd: p.reserveUsd as number,
      volumeH24: p.volumeH24,
      priceChangeH1: p.priceChangeH1,
      priceChangeH24: p.priceChangeH24,
      createdAt: p.createdAt,
      thin,
      dataQuality: partial ? 'partial' : 'ok',
      ohlcvSource: ohlcv?.source ?? null,
      ohlcvFetchedAt: ohlcv?.fetchedAt ?? null,
    };
  });
  const thinPoolCount = rows.filter((r) => r.thin === true).length;
  const sampleSizeLimitation =
    selected.length < config.maxPools
      ? `only ${selected.length} valid pool(s) analyzed (max ${config.maxPools}); sample-size limitation`
      : null;
  return {
    rows,
    validPoolCount: selected.length,
    totalPoolsSeen: pools.length,
    combinedLiquidityUsd,
    sampleSizeLimitation,
    thinPoolCount,
  };
}
