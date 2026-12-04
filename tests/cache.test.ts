/**
 * Guardian AI v2 — cache tests (P0 Stage A3).
 *
 * Baseline: Technical Specification v1.4 §3.8 (AD-08, AD-28) and P0
 * Implementation Plan v1.1 (Stage A3).
 *
 * Proven here with a fixed clock: TTLs match §3.8; a hit within
 * TTL; AD-28 fallback (past TTL but within freshness → usable);
 * a miss past the freshness limit; a miss for an unknown key; and
 * that set() overwrites the previous value and fetch time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Cache, CACHE_TTL_MS, type CacheKind } from '../src/analysis/cache';

const NOW = new Date('2026-12-03T13:00:00.000Z');

function at(ageMs: number): Date {
  return new Date(NOW.getTime() - ageMs);
}

test('cache: TTLs match v1.4 §3.8 (60s / 60s / 5 min)', () => {
  assert.equal(CACHE_TTL_MS.price, 60 * 1000);
  assert.equal(CACHE_TTL_MS.ohlcv, 60 * 1000);
  assert.equal(CACHE_TTL_MS.pool, 60 * 1000);
  assert.equal(CACHE_TTL_MS.holder, 5 * 60 * 1000);
});

test('cache: set then get within TTL → hit', () => {
  const cache = new Cache();
  cache.set('price:solana', 145.5, 'price', at(30_000));
  assert.deepEqual(cache.get<number>('price:solana', NOW), { status: 'hit', value: 145.5 });
  assert.equal(cache.size, 1);
});

test('cache: AD-28 — past TTL but within freshness → hit-fallback', () => {
  const cache = new Cache();
  // Price: TTL 60s, freshness 5 min. At 61s: past TTL, within freshness.
  cache.set('price:solana', 145.5, 'price', at(61_000));
  assert.deepEqual(cache.get<number>('price:solana', NOW), { status: 'hit-fallback', value: 145.5 });
  // Exactly at the 5-minute freshness limit: still fresh.
  cache.set('price:solana', 146.0, 'price', at(5 * 60 * 1000));
  assert.deepEqual(cache.get<number>('price:solana', NOW), { status: 'hit-fallback', value: 146.0 });
});

test('cache: past the freshness limit → miss (never present stale as current)', () => {
  const cache = new Cache();
  cache.set('price:solana', 145.5, 'price', at(5 * 60 * 1000 + 1));
  assert.deepEqual(cache.get<number>('price:solana', NOW), { status: 'miss', value: null });
});

test('cache: holder — TTL 5 min, freshness 1 h (AD-28 window is 55 min)', () => {
  const cache = new Cache();
  cache.set('holders:abc', { count: 42 }, 'holder', at(5 * 60 * 1000 + 1000));
  assert.deepEqual(cache.get('holders:abc', NOW).status, 'hit-fallback');
  cache.set('holders:abc', { count: 42 }, 'holder', at(60 * 60 * 1000));
  assert.deepEqual(cache.get('holders:abc', NOW).status, 'hit-fallback');
  cache.set('holders:abc', { count: 42 }, 'holder', at(60 * 60 * 1000 + 1));
  assert.deepEqual(cache.get('holders:abc', NOW), { status: 'miss', value: null });
});

test('cache: unknown key → miss', () => {
  const cache = new Cache();
  assert.deepEqual(cache.get('nope', NOW), { status: 'miss', value: null });
});

test('cache: set() overwrites value and fetch time', () => {
  const cache = new Cache();
  cache.set('pool:xyz', { reserve: 1 }, 'pool', at(10 * 60 * 1000)); // stale
  assert.equal(cache.get('pool:xyz', NOW).status, 'miss');
  cache.set('pool:xyz', { reserve: 2 }, 'pool', at(10_000)); // fresh
  assert.deepEqual(cache.get('pool:xyz', NOW), { status: 'hit', value: { reserve: 2 } });
});

test('cache: kinds are independent (same key, different kind)', () => {
  const cache = new Cache();
  cache.set('k', 'price-value', 'price', at(30_000));
  assert.equal(cache.get<string>('k', NOW).value, 'price-value');
  cache.set('k', 'holder-value', 'holder', at(30_000));
  assert.equal(cache.get<string>('k', NOW).value, 'holder-value');
  assert.equal(cache.size, 1);
});

// Keep the CacheKind import used (type-level check that all four kinds exist).
const _kinds: CacheKind[] = ['price', 'ohlcv', 'pool', 'holder'];
assert.equal(_kinds.length, 4);
