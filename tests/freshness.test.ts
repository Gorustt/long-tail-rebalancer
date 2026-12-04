/**
 * Guardian AI v2 — freshness tests (P0 Stage A2).
 *
 * Baseline: Technical Specification v1.4 §3.7 (AD-07) and P0
 * Implementation Plan v1.1 (Stage A2).
 *
 * Proven here with a fixed clock: every kind is fresh at age 0 and
 * exactly at its limit, stale 1 ms past its limit, and missing when
 * fetchedAt is absent or unparseable. A future fetchedAt (negative
 * age) is fresh.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateFreshness, MAX_AGE_MS, type DataKind } from '../src/analysis/freshness';

const NOW = new Date('2026-12-03T13:00:00.000Z');

function at(ageMs: number): string {
  return new Date(NOW.getTime() - ageMs).toISOString();
}

const LIMITS: Array<{ kind: DataKind; limitMs: number }> = [
  { kind: 'momentum', limitMs: 24 * 60 * 60 * 1000 },
  { kind: 'price', limitMs: 5 * 60 * 1000 },
  { kind: 'ohlcv', limitMs: 5 * 60 * 1000 },
  { kind: 'pool', limitMs: 5 * 60 * 1000 },
  { kind: 'holder', limitMs: 60 * 60 * 1000 },
];

test('freshness: max-age constants match v1.4 §3.7', () => {
  for (const { kind, limitMs } of LIMITS) {
    assert.equal(MAX_AGE_MS[kind], limitMs, `${kind} max age must be ${limitMs} ms`);
  }
});

for (const { kind, limitMs } of LIMITS) {
  test(`freshness: ${kind} is fresh at age 0 and exactly at its ${limitMs} ms limit`, () => {
    assert.equal(evaluateFreshness(at(0), kind, NOW), 'fresh');
    assert.equal(evaluateFreshness(at(limitMs), kind, NOW), 'fresh');
  });

  test(`freshness: ${kind} is stale 1 ms past its ${limitMs} ms limit`, () => {
    assert.equal(evaluateFreshness(at(limitMs + 1), kind, NOW), 'stale');
  });
}

test('freshness: missing when fetchedAt is null, undefined, or unparseable', () => {
  for (const kind of ['momentum', 'price', 'ohlcv', 'pool', 'holder'] as const) {
    assert.equal(evaluateFreshness(null, kind, NOW), 'missing');
    assert.equal(evaluateFreshness(undefined, kind, NOW), 'missing');
    assert.equal(evaluateFreshness('not-a-date', kind, NOW), 'missing');
    assert.equal(evaluateFreshness('', kind, NOW), 'missing');
  }
});

test('freshness: a future fetchedAt (negative age) is fresh', () => {
  const future = new Date(NOW.getTime() + 60_000).toISOString();
  for (const kind of ['momentum', 'price', 'ohlcv', 'pool', 'holder'] as const) {
    assert.equal(evaluateFreshness(future, kind, NOW), 'fresh');
  }
});

test('freshness: a Date object is accepted as fetchedAt', () => {
  assert.equal(evaluateFreshness(new Date(NOW.getTime() - 60_000), 'price', NOW), 'fresh');
  assert.equal(evaluateFreshness(new Date(NOW.getTime() - 6 * 60_000), 'price', NOW), 'stale');
});
