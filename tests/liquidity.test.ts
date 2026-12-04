/**
 * Guardian AI v2 — two-layer liquidity + AD-21 guard tests
 * (P0 Stage B2).
 *
 * Baseline: Technical Specification v1.4 §3.5, §5.2, §6.1 (AD-21)
 * and P0 Implementation Plan v1.1 (Stage B2).
 *
 * Proven here:
 * - RO-01 unset (threshold null) → absolute layer 'undecided',
 *   LAYAK DIPANTAU blocked by design — no threshold invented.
 * - With an owner-set threshold: combined >= threshold → pass;
 *   combined < threshold → fail; combined unavailable → fail.
 * - Quote layer: no quote (Stage C not implemented) →
 *   'not-available', never a pass. A missing quote is never safe.
 * - canReachLayakDipantau is false under the production config
 *   and only true when the threshold is set AND a quote exists.
 *   (The test fails if the guard is removed: it asserts the guard
 *   function itself, not just the evaluation.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ANALYSIS_CONFIG } from '../src/analysis/config';
import { canReachLayakDipantau, evaluateLiquidity } from '../src/analysis/liquidity';

test('liquidity: RO-01 unset → absolute layer undecided, LAYAK DIPANTAU blocked', () => {
  const ev = evaluateLiquidity({
    combinedLiquidityUsd: 1_000_000,
    quoteAvailable: false,
    config: DEFAULT_ANALYSIS_CONFIG,
  });
  assert.equal(ev.absoluteLayer.status, 'undecided');
  assert.match(ev.absoluteLayer.reason, /RO-01/);
  assert.equal(ev.quoteLayer.status, 'not-available');
  assert.equal(ev.layakDipantauBlocked, true);
  assert.ok(ev.reasons.length >= 2);
});

test('liquidity: absolute layer passes/fails against an owner-set threshold', () => {
  const config = { ...DEFAULT_ANALYSIS_CONFIG, absoluteLiquidityThresholdUsd: 100_000 };
  const pass = evaluateLiquidity({ combinedLiquidityUsd: 100_000, quoteAvailable: true, config });
  assert.equal(pass.absoluteLayer.status, 'pass');
  assert.equal(pass.layakDipantauBlocked, false);
  const fail = evaluateLiquidity({ combinedLiquidityUsd: 99_999, quoteAvailable: true, config });
  assert.equal(fail.absoluteLayer.status, 'fail');
  assert.equal(fail.layakDipantauBlocked, true);
  const missing = evaluateLiquidity({ combinedLiquidityUsd: null, quoteAvailable: true, config });
  assert.equal(missing.absoluteLayer.status, 'fail');
  assert.equal(missing.layakDipantauBlocked, true);
});

test('liquidity: quote layer is never a pass without a quote', () => {
  const config = { ...DEFAULT_ANALYSIS_CONFIG, absoluteLiquidityThresholdUsd: 1 };
  const ev = evaluateLiquidity({ combinedLiquidityUsd: 1_000_000, quoteAvailable: false, config });
  assert.equal(ev.absoluteLayer.status, 'pass');
  assert.equal(ev.quoteLayer.status, 'not-available');
  assert.match(ev.quoteLayer.reason, /Stage C/);
  assert.equal(ev.layakDipantauBlocked, true);
});

test('liquidity: AD-21 guard — unreachable under production config', () => {
  // Production config: threshold null, no quote.
  assert.equal(canReachLayakDipantau(DEFAULT_ANALYSIS_CONFIG, false), false);
  assert.equal(canReachLayakDipantau(DEFAULT_ANALYSIS_CONFIG, true), false);
  // Even with a quote, the guard stays closed until RO-01 is set.
  const withThreshold = { ...DEFAULT_ANALYSIS_CONFIG, absoluteLiquidityThresholdUsd: 50_000 };
  assert.equal(canReachLayakDipantau(withThreshold, false), false);
  assert.equal(canReachLayakDipantau(withThreshold, true), true);
});
