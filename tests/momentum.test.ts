/**
 * Guardian AI v2 — cross-pool momentum predicate tests (P0 Stage B3).
 *
 * Baseline: Technical Specification v1.4 §3.4, §3.5, §5.2 (AD-18)
 * and P0 Implementation Plan v1.1 (Stage B3).
 *
 * Proven here:
 * - AD-18: fewer than 3 valid pools → momentum never confirmed.
 * - RO-02 unset (poolScope / minChangePct null) → momentum never
 *   confirmed, even with 5 rising pools — no standard invented.
 * - With a decided standard (test-only config override): the
 *   parameterized predicate works — top3 scope, all-valid scope,
 *   change threshold, and thin-pool exclusion.
 * - Momentum visible only on thin pools → unconfirmed with the
 *   §3.5 reason (thin-pool evidence cannot confirm momentum).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ANALYSIS_CONFIG, type AnalysisConfig } from '../src/analysis/config';
import { evaluateMomentum, type PoolMomentumEvidence } from '../src/analysis/momentum';

function pool(address: string, h24: number | null, thin: boolean | null = false): PoolMomentumEvidence {
  return { address, priceChangeH1: h24 === null ? null : h24 / 2, priceChangeH24: h24, thin };
}

function decidedConfig(): AnalysisConfig {
  return {
    ...DEFAULT_ANALYSIS_CONFIG,
    momentum: { minPools: 3, windowH: 24, poolScope: 'top3', minChangePct: 5 },
  };
}

test('momentum: fewer than 3 valid pools → never confirmed (AD-18)', () => {
  for (const n of [0, 1, 2]) {
    const pools = Array.from({ length: n }, (_, i) => pool(`P${i + 1}`, 50));
    const ev = evaluateMomentum({ pools, config: decidedConfig() });
    assert.equal(ev.confirmed, false);
    assert.match(ev.reason, /AD-18/);
  }
});

test('momentum: RO-02 unset → never confirmed, even with 5 rising pools', () => {
  const pools = [50, 40, 30, 20, 10].map((h, i) => pool(`P${i + 1}`, h));
  const ev = evaluateMomentum({ pools, config: DEFAULT_ANALYSIS_CONFIG });
  assert.equal(ev.confirmed, false);
  assert.match(ev.reason, /RO-02/);
  assert.equal(ev.poolsRising, 0);
});

test('momentum: decided standard — top3 scope confirms when 3 rise', () => {
  const pools = [50, 40, 30, 20, 10].map((h, i) => pool(`P${i + 1}`, h));
  const ev = evaluateMomentum({ pools, config: decidedConfig() });
  assert.equal(ev.confirmed, true);
  assert.equal(ev.poolsCounted, 3);
  assert.equal(ev.poolsRising, 3);
});

test('momentum: decided standard — change threshold is enforced', () => {
  const pools = [50, 40, 4].map((h, i) => pool(`P${i + 1}`, h));
  const ev = evaluateMomentum({ pools, config: decidedConfig() });
  assert.equal(ev.confirmed, false);
  assert.equal(ev.poolsRising, 2);
  assert.match(ev.reason, /only 2 pool\(s\) rising/);
});

test('momentum: decided standard — all-valid scope counts every pool', () => {
  const config: AnalysisConfig = {
    ...DEFAULT_ANALYSIS_CONFIG,
    momentum: { minPools: 3, windowH: 24, poolScope: 'all-valid', minChangePct: 5 },
  };
  const pools = [50, 40, 30, 20, 10].map((h, i) => pool(`P${i + 1}`, h));
  const ev = evaluateMomentum({ pools, config });
  assert.equal(ev.confirmed, true);
  assert.equal(ev.poolsCounted, 5);
  assert.equal(ev.poolsRising, 5);
});

test('momentum: thin pools are excluded — rise only on thin pools → unconfirmed (§3.5)', () => {
  const pools = [
    pool('P1', 50, true),
    pool('P2', 40, true),
    pool('P3', 30, true),
    pool('P4', 1, false),
    pool('P5', 0, false),
  ];
  const ev = evaluateMomentum({ pools, config: decidedConfig() });
  assert.equal(ev.confirmed, false);
  assert.equal(ev.poolsRising, 0);
  assert.equal(ev.thinRisingExcluded, 3);
  assert.match(ev.reason, /thin pool/);
});

test('momentum: thin pools do not block confirmation when others rise', () => {
  const pools = [
    pool('P1', 50, false),
    pool('P2', 40, false),
    pool('P3', 30, false),
    pool('P4', 90, true),
    pool('P5', 80, true),
  ];
  const ev = evaluateMomentum({ pools, config: decidedConfig() });
  assert.equal(ev.confirmed, true);
  assert.equal(ev.poolsRising, 3);
  assert.equal(ev.thinRisingExcluded, 0); // top3 scope counts only the first 3
});
