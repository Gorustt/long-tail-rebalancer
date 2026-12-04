/**
 * Guardian AI v2 — multi-pool + thin-pool tests (P0 Stage B2).
 *
 * Baseline: Technical Specification v1.4 §3.4, §3.5, §5.2 (AD-04,
 * AD-05, AD-18) and P0 Implementation Plan v1.1 (Stage B2).
 *
 * Proven here:
 * - Top-5 selection ranked by liquidity; the actual analyzed count
 *   is shown; fewer than 5 → the sample-size limitation is stated.
 * - THIN_POOL boundary: below 10% of combined liquidity → thin;
 *   exactly at 10% → not thin; above → not thin.
 * - Missing liquidity is unavailable, never zero: a pool without a
 *   reserve is excluded from the valid set (not ranked, not thin).
 * - A pool without an address is excluded (cannot be identified).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ANALYSIS_CONFIG } from '../src/analysis/config';
import {
  buildPoolTable,
  isValidPool,
  largestPool,
  selectTopPools,
} from '../src/analysis/pools';
import type { PoolData } from '../src/intelligence/fetch';

function pool(address: string, reserveUsd: number | null, over: Partial<PoolData> = {}): PoolData {
  return {
    address,
    name: 'TEST / SOL',
    createdAt: '2026-11-20T00:00:00.000Z',
    reserveUsd,
    marketCapUsd: 1_000_000,
    fdvUsd: 1_200_000,
    priceChangeH1: 1,
    priceChangeH24: 5,
    volumeH24: 10_000,
    uniqueTradersH24: 50,
    buysH24: 60,
    sellsH24: 40,
    ...over,
  };
}

test('pools: valid = address + reserve; missing either is excluded', () => {
  assert.equal(isValidPool(pool('A', 100)), true);
  assert.equal(isValidPool(pool('A', null)), false);
  assert.equal(isValidPool(pool(null as unknown as string, 100)), false);
  assert.equal(isValidPool(pool(null as unknown as string, null)), false);
});

test('pools: top-5 ranked by liquidity, actual count shown', () => {
  const pools = [
    pool('P1', 100),
    pool('P2', 500),
    pool('P3', 300),
    pool('P4', 50),
    pool('P5', 200),
    pool('P6', 400),
    pool('P7', 10),
  ];
  const top = selectTopPools(pools, 5);
  assert.deepEqual(top.map((p) => p.address), ['P2', 'P6', 'P3', 'P5', 'P1']);
  const table = buildPoolTable(pools, DEFAULT_ANALYSIS_CONFIG);
  assert.equal(table.validPoolCount, 5);
  assert.equal(table.totalPoolsSeen, 7);
  assert.equal(table.combinedLiquidityUsd, 500 + 400 + 300 + 200 + 100);
  assert.equal(table.sampleSizeLimitation, null);
});

test('pools: fewer than 5 valid → sample-size limitation stated', () => {
  const pools = [pool('P1', 100), pool('P2', 50), pool('P3', null)];
  const table = buildPoolTable(pools, DEFAULT_ANALYSIS_CONFIG);
  assert.equal(table.validPoolCount, 2);
  assert.equal(table.totalPoolsSeen, 3);
  assert.match(table.sampleSizeLimitation ?? '', /only 2 valid pool\(s\) analyzed/);
});

test('pools: THIN_POOL boundary at exactly 10% of combined liquidity', () => {
  // Combined 1000: threshold 100. P1 = 99 (thin), P2 = 100 (not thin), P3 = 101 (not thin).
  const pools = [pool('P1', 99), pool('P2', 100), pool('P3', 101), pool('P4', 700)];
  const table = buildPoolTable(pools, DEFAULT_ANALYSIS_CONFIG);
  assert.equal(table.combinedLiquidityUsd, 1000);
  const byAddr = new Map(table.rows.map((r) => [r.address, r]));
  assert.equal(byAddr.get('P1')?.thin, true);
  assert.equal(byAddr.get('P2')?.thin, false);
  assert.equal(byAddr.get('P3')?.thin, false);
  assert.equal(byAddr.get('P4')?.thin, false);
  assert.equal(table.thinPoolCount, 1);
});

test('pools: missing liquidity is unavailable, never zero', () => {
  // A pool with null reserve is excluded — it is not ranked as 0
  // and it is not classified thin.
  const pools = [pool('P1', 100), pool('P2', null), pool('P3', 50)];
  const table = buildPoolTable(pools, DEFAULT_ANALYSIS_CONFIG);
  assert.equal(table.validPoolCount, 2);
  assert.deepEqual(table.rows.map((r) => r.address), ['P1', 'P3']);
  assert.equal(table.combinedLiquidityUsd, 150);
});

test('pools: empty pool list → 0 valid, combined null, thin null', () => {
  const table = buildPoolTable([], DEFAULT_ANALYSIS_CONFIG);
  assert.equal(table.validPoolCount, 0);
  assert.equal(table.combinedLiquidityUsd, null);
  assert.equal(table.thinPoolCount, 0);
  assert.match(table.sampleSizeLimitation ?? '', /only 0 valid pool/);
});

test('pools: largestPool picks the biggest reserve, falls back to any addressed pool', () => {
  const pools = [pool('P1', 10), pool('P2', 500), pool('P3', 300)];
  assert.equal(largestPool(pools)?.address, 'P2');
  const noReserve = [pool('P1', null), pool('P2', null)];
  assert.equal(largestPool(noReserve)?.address, 'P1');
  assert.equal(largestPool([]), null);
});

test('pools: OHLCV provenance is attached per pool address', () => {
  const pools = [pool('P1', 100), pool('P2', 50)];
  const ohlcvByPool = new Map([['P1', { source: '/ohlcv/P1', fetchedAt: '2026-12-03T13:00:00.000Z' }]]);
  const table = buildPoolTable(pools, DEFAULT_ANALYSIS_CONFIG, ohlcvByPool);
  const byAddr = new Map(table.rows.map((r) => [r.address, r]));
  assert.equal(byAddr.get('P1')?.ohlcvSource, '/ohlcv/P1');
  assert.equal(byAddr.get('P2')?.ohlcvSource, null);
});
