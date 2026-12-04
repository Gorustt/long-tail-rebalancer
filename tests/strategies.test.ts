/**
 * Guardian AI v2 — Strategies status mapping + precedence tests
 * (P0 Stage B3).
 *
 * Baseline: Technical Specification v1.4 §6.1, §6.2 (AD-17, AD-18,
 * AD-19, AD-20, AD-21) and P0 Implementation Plan v1.1 (Stage B3,
 * G-6).
 *
 * Proven here:
 * - Every §6.1 condition maps to the right status, in the total
 *   precedence order DATA BELUM CUKUP → SKIP → TUNGGU →
 *   LAYAK DIPANTAU (first match wins).
 * - Precedence overlaps: insufficient data beats a critical risk;
 *   mcap null beats a > 3% deviation; a missing quote with a
 *   nominal beats everything except insufficient data.
 * - SKIP is never set when critical data is insufficient (AD-17).
 * - Radar advice AVOID/HIGH_RISK alone never forces SKIP (RO-10):
 *   advice is evidence, not a trigger.
 * - LAYAK DIPANTAU is unreachable under the production config
 *   (RO-01 + RO-02 unset, no quote) — the best possible evidence
 *   still yields TUNGGU, with the AD-21 reason.
 * - Deviation boundary: exactly 300 bps is not a red flag; 301
 *   bps is (AD-19).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ANALYSIS_CONFIG } from '../src/analysis/config';
import { decideStatus, type StatusEvidence } from '../src/analysis/strategies';

function evidence(over: Partial<StatusEvidence> = {}): StatusEvidence {
  return {
    mintValid: true,
    mintOutcome: 'VALID_MINT',
    mcapNull: false,
    criticalDataMissing: [],
    criticalDataStale: [],
    quoteUnavailableWithAmount: false,
    quoteDeviationBps: null,
    deviationMode: 'absolute',
    deviationModeUndecided: false,
    momentumConfirmed: false,
    momentumReason: 'per-pool momentum evidence standard not decided (RO-02)',
    validPoolCount: 5,
    thinPoolOnlyMomentum: false,
    liquidityAdequate: false,
    liquidityReasons: ['absolute liquidity threshold not set (RO-01)'],
    radarAdvice: 'INVESTIGATE',
    dataConflicts: [],
    ...over,
  };
}

test('strategies: mint not validated → DATA BELUM CUKUP, no analysis', () => {
  const d = decideStatus(evidence({ mintValid: false, mintOutcome: 'POOL_ADDRESS' }), DEFAULT_ANALYSIS_CONFIG);
  assert.equal(d.status, 'DATA BELUM CUKUP');
  assert.match(d.reasons[0], /POOL_ADDRESS/);
});

test('strategies: market cap null → DATA BELUM CUKUP (FDV never substitutes)', () => {
  const d = decideStatus(evidence({ mcapNull: true }), DEFAULT_ANALYSIS_CONFIG);
  assert.equal(d.status, 'DATA BELUM CUKUP');
  assert.match(d.reasons[0], /AD-01/);
});

test('strategies: critical data missing or stale → DATA BELUM CUKUP', () => {
  const d1 = decideStatus(
    evidence({ criticalDataMissing: ['token detail (tokens/{mint})'] }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(d1.status, 'DATA BELUM CUKUP');
  const d2 = decideStatus(
    evidence({ criticalDataStale: ['token pools (stale)'] }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(d2.status, 'DATA BELUM CUKUP');
});

test('strategies: nominal + quote unavailable → DATA BELUM CUKUP (AD-20)', () => {
  const d = decideStatus(evidence({ quoteUnavailableWithAmount: true }), DEFAULT_ANALYSIS_CONFIG);
  assert.equal(d.status, 'DATA BELUM CUKUP');
  assert.match(d.reasons[0], /AD-20/);
});

test('strategies: data conflicts block a conclusion → DATA BELUM CUKUP', () => {
  const d = decideStatus(
    evidence({ dataConflicts: ['market cap differs by 60% between token and pool'] }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(d.status, 'DATA BELUM CUKUP');
});

test('strategies: deviation boundary — 300 bps is not a red flag, 301 bps is SKIP', () => {
  const at = decideStatus(evidence({ quoteDeviationBps: 300 }), DEFAULT_ANALYSIS_CONFIG);
  assert.notEqual(at.status, 'SKIP');
  const over = decideStatus(evidence({ quoteDeviationBps: 301 }), DEFAULT_ANALYSIS_CONFIG);
  assert.equal(over.status, 'SKIP');
  assert.match(over.reasons[0], /AD-19/);
});

test('strategies: precedence — insufficient data beats a critical risk', () => {
  const d = decideStatus(
    evidence({ mcapNull: true, quoteDeviationBps: 500 }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(d.status, 'DATA BELUM CUKUP');
});

test('strategies: precedence — SKIP is never set when critical data is insufficient (AD-17)', () => {
  const d = decideStatus(
    evidence({ criticalDataMissing: ['token pools'], quoteDeviationBps: 900 }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(d.status, 'DATA BELUM CUKUP');
  assert.notEqual(d.status, 'SKIP');
});

test('strategies: 1–2 valid pools → max TUNGGU (AD-18)', () => {
  for (const n of [0, 1, 2]) {
    const d = decideStatus(evidence({ validPoolCount: n }), DEFAULT_ANALYSIS_CONFIG);
    assert.equal(d.status, 'TUNGGU');
    assert.match(d.reasons[0], /AD-18/);
  }
});

test('strategies: momentum unconfirmed → TUNGGU', () => {
  const d = decideStatus(evidence(), DEFAULT_ANALYSIS_CONFIG);
  assert.equal(d.status, 'TUNGGU');
  assert.match(d.reasons[0], /momentum unconfirmed/);
});

test('strategies: thin-pool-only momentum → TUNGGU', () => {
  const d = decideStatus(
    evidence({ momentumConfirmed: true, momentumReason: 'confirmed', thinPoolOnlyMomentum: true }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(d.status, 'TUNGGU');
  assert.match(d.reasons[0], /thin pool/);
});

test('strategies: Radar advice alone never forces SKIP (RO-10)', () => {
  for (const advice of ['AVOID', 'HIGH_RISK'] as const) {
    const d = decideStatus(evidence({ radarAdvice: advice }), DEFAULT_ANALYSIS_CONFIG);
    assert.notEqual(d.status, 'SKIP');
    // With unconfirmed momentum the status is TUNGGU, not SKIP.
    assert.equal(d.status, 'TUNGGU');
  }
  // Even with confirmed momentum and adequate liquidity, advice
  // alone must not produce SKIP (it would be LAYAK DIPANTAU if the
  // other gates passed — here they cannot, so TUNGGU).
  const d = decideStatus(
    evidence({ radarAdvice: 'AVOID', momentumConfirmed: true, momentumReason: 'confirmed' }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.notEqual(d.status, 'SKIP');
});

test('strategies: LAYAK DIPANTAU unreachable under the production config', () => {
  // The best possible evidence under the production config: data
  // sufficient, momentum confirmed, no deviation, no conflicts.
  // Liquidity is inadequate (RO-01 unset, no quote) → TUNGGU.
  const d = decideStatus(
    evidence({
      momentumConfirmed: true,
      momentumReason: 'confirmed',
      liquidityAdequate: false,
      liquidityReasons: ['absolute liquidity threshold not set (RO-01)'],
    }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(d.status, 'TUNGGU');
  assert.match(d.reasons[0], /AD-21/);
});

test('strategies: LAYAK DIPANTAU reachable only when every gate passes', () => {
  const d = decideStatus(
    evidence({
      momentumConfirmed: true,
      momentumReason: '3 pools rising',
      liquidityAdequate: true,
      liquidityReasons: [],
    }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(d.status, 'LAYAK DIPANTAU');
});
