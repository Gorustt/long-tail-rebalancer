/**
 * Guardian AI v2 — Stage C deviation tests (D1–D16).
 *
 * Baseline: P0 Stage C Implementation Plan v1.2 §5.3.
 * Buy baseline: nominal "100" USDC, reference price $0.50/token,
 * token decimals 9 → reference output 200 tokens
 * (200000000000 raw). All arithmetic is exact BigInt rational;
 * the only float is the reference price itself (a JSON double).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeDeviation, type DeviationInput } from '../src/analysis/deviation';
import type { QuoteResult } from '../src/analysis/quote';
import { USDC_MINT_MAINNET } from '../src/solana/wallet';
import { DEFAULT_ANALYSIS_CONFIG, parseAnalysisConfig } from '../src/analysis/config';
import { decideStatus, type StatusEvidence } from '../src/analysis/strategies';
import { AnalysisError } from '../src/analysis/types';
import { TEST_MINT } from './fake-coingecko';

/** Predicate: the thrown error is an AnalysisError with the given code. */
function isCode(code: string) {
  return (err: unknown) => err instanceof AnalysisError && err.code === code;
}

function makeQuoteResult(over: Partial<QuoteResult> = {}): QuoteResult {
  return {
    inputMint: USDC_MINT_MAINNET,
    outputMint: TEST_MINT,
    inAmountRaw: '100000000',
    outAmountRaw: '200000000000',
    effectivePriceUsd: 0.5,
    router: 'metis',
    quotedAt: '2026-12-03T13:00:00.000Z',
    quoteAvailable: true,
    ...over,
  };
}

function buyInput(over: Partial<DeviationInput> = {}): DeviationInput {
  return {
    quote: makeQuoteResult(),
    referencePriceUsd: 0.5,
    amountUsdc: '100',
    direction: 'buy',
    tokenDecimals: 9,
    mode: 'absolute',
    thresholdBps: 300,
    ...over,
  };
}

/** StatusEvidence with sufficient data (mirrors tests/strategies.test.ts). */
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

// --- D1–D5: boundary + both modes, both signs ---

test('deviation D1: exactly 300 bps, absolute → not a red flag', () => {
  const d = computeDeviation(buyInput({ quote: makeQuoteResult({ outAmountRaw: '206000000000' }) }));
  assert.equal(d.signedBps, 300);
  assert.equal(d.absoluteBps, 300);
  assert.equal(d.isRedFlag, false);
  assert.equal(d.referenceOutput, 200);
  assert.equal(d.quotedOutput, 206);
});

test('deviation D2: 301 bps, absolute → red flag on both signs', () => {
  const over = computeDeviation(buyInput({ quote: makeQuoteResult({ outAmountRaw: '206020000000' }) }));
  assert.equal(over.signedBps, 301);
  assert.equal(over.isRedFlag, true);
  const under = computeDeviation(buyInput({ quote: makeQuoteResult({ outAmountRaw: '193980000000' }) }));
  assert.equal(under.signedBps, -301);
  assert.equal(under.isRedFlag, true);
});

test('deviation D3: −500 bps (worse), signed → red flag', () => {
  const d = computeDeviation(
    buyInput({ quote: makeQuoteResult({ outAmountRaw: '190000000000' }), mode: 'signed' }),
  );
  assert.equal(d.signedBps, -500);
  assert.equal(d.isRedFlag, true);
});

test('deviation D4: +500 bps (better), signed → not a red flag', () => {
  const d = computeDeviation(
    buyInput({ quote: makeQuoteResult({ outAmountRaw: '210000000000' }), mode: 'signed' }),
  );
  assert.equal(d.signedBps, 500);
  assert.equal(d.isRedFlag, false);
});

test('deviation D5: +500 bps, absolute → red flag', () => {
  const d = computeDeviation(buyInput({ quote: makeQuoteResult({ outAmountRaw: '210000000000' }) }));
  assert.equal(d.signedBps, 500);
  assert.equal(d.isRedFlag, true);
});

// --- D6: buy vs sell, same deviation ---

test('deviation D6: buy vs sell, same −500 bps; negative = worse in both directions', () => {
  const buy = computeDeviation(
    buyInput({ quote: makeQuoteResult({ outAmountRaw: '190000000000', effectivePriceUsd: 100 / 190 }) }),
  );
  assert.equal(buy.signedBps, -500);
  assert.equal(buy.referenceOutput, 200);
  assert.equal(buy.quotedOutput, 190);
  // Sell: 200 tokens in (inAmountRaw), 95 USDC out (outAmountRaw).
  const sellQuote = makeQuoteResult({
    inputMint: TEST_MINT,
    outputMint: USDC_MINT_MAINNET,
    inAmountRaw: '200000000000',
    outAmountRaw: '95000000',
    effectivePriceUsd: 0.475,
  });
  const sell = computeDeviation(
    buyInput({ quote: sellQuote, direction: 'sell' }),
  );
  assert.equal(sell.signedBps, -500);
  assert.equal(sell.referenceOutput, 100);
  assert.equal(sell.quotedOutput, 95);
  // Effective prices are consistent with the same deviation:
  // buy 100/190 ≈ 0.5263 (worse than 0.5), sell 95/200 = 0.475.
  assert.equal(sellQuote.effectivePriceUsd, 0.475);
});

// --- D7–D9: fail-closed + decimal sensitivity ---

test('deviation D7: reference null / ≤ 0 / non-finite → REFERENCE_UNAVAILABLE, never 0 bps', () => {
  for (const bad of [null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => computeDeviation(buyInput({ referencePriceUsd: bad })),
      isCode('REFERENCE_UNAVAILABLE'),
      `reference ${String(bad)} must throw REFERENCE_UNAVAILABLE`,
    );
  }
});

test('deviation D8: nominal 0 → reference output 0 → throw, never 0 bps', () => {
  assert.throws(
    () => computeDeviation(buyInput({ amountUsdc: '0' })),
    isCode('INVALID_AMOUNT'),
  );
});

test('deviation D9: wrong tokenDecimals (6 instead of 9) → systematically wrong deviation', () => {
  // The quote's outAmountRaw was produced for 9 decimals, but the
  // caller passes 6: the reference output becomes 200 tokens ×
  // 10^6 while the quoted output is read as 200000 tokens —
  // signedBps 9990000 instead of 0. This documents why
  // getMintDecimals must read the real decimals (§1.5).
  const d = computeDeviation(
    buyInput({ quote: makeQuoteResult({ outAmountRaw: '200000000000' }), tokenDecimals: 6 }),
  );
  assert.equal(d.signedBps, 9_990_000);
  assert.equal(d.referenceOutput, 200);
  assert.equal(d.quotedOutput, 200_000);
});

// --- D10–D13, D15: decideStatus integration ---

test('deviation D10: mode null + quote ok + reference available → TUNGGU (RO-03 undecided)', () => {
  const d = decideStatus(
    evidence({
      quoteDeviationBps: 301,
      deviationMode: null,
      deviationModeUndecided: true,
      momentumConfirmed: true,
      liquidityAdequate: true,
      liquidityReasons: [],
    }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(d.status, 'TUNGGU');
  assert.match(d.reasons[0], /RO-03 mode undecided/);
});

test('deviation D11: deviation > 3% + data sufficient → SKIP in both modes (matching sign)', () => {
  const absOver = decideStatus(
    evidence({ quoteDeviationBps: 301, deviationMode: 'absolute' }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(absOver.status, 'SKIP');
  assert.match(absOver.reasons[0], /AD-19/);
  const absUnder = decideStatus(
    evidence({ quoteDeviationBps: -301, deviationMode: 'absolute' }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(absUnder.status, 'SKIP');
  const signedUnder = decideStatus(
    evidence({ quoteDeviationBps: -301, deviationMode: 'signed' }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(signedUnder.status, 'SKIP');
  // Signed mode does NOT flag a better-than-reference quote.
  const signedOver = decideStatus(
    evidence({ quoteDeviationBps: 301, deviationMode: 'signed' }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.notEqual(signedOver.status, 'SKIP');
});

test('deviation D12: deviation > 3% + critical data insufficient → DATA BELUM CUKUP (AD-17)', () => {
  const d = decideStatus(
    evidence({
      quoteDeviationBps: 301,
      deviationMode: 'absolute',
      criticalDataMissing: ['token detail (tokens/{mint})'],
    }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(d.status, 'DATA BELUM CUKUP');
});

test('deviation D13: deviation > 3% + mcap null → DATA BELUM CUKUP', () => {
  const d = decideStatus(
    evidence({ quoteDeviationBps: 301, deviationMode: 'absolute', mcapNull: true }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(d.status, 'DATA BELUM CUKUP');
});

test('deviation D15: mode null + reference missing/stale → DATA BELUM CUKUP (step 1 beats TUNGGU)', () => {
  const missing = decideStatus(
    evidence({
      quoteDeviationBps: 301,
      deviationMode: null,
      deviationModeUndecided: true,
      criticalDataMissing: ['reference price (price_usd)'],
    }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(missing.status, 'DATA BELUM CUKUP');
  const stale = decideStatus(
    evidence({
      quoteDeviationBps: 301,
      deviationMode: null,
      deviationModeUndecided: true,
      criticalDataStale: ['token detail (stale)'],
    }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(stale.status, 'DATA BELUM CUKUP');
});

// --- D14: config validation ---

test('deviation D14: bad deviationMode in config → INVALID_CONFIG', () => {
  assert.throws(
    () => parseAnalysisConfig({ ...DEFAULT_ANALYSIS_CONFIG, deviationMode: 'sideways' }),
    isCode('INVALID_CONFIG'),
  );
  assert.equal(
    parseAnalysisConfig({ ...DEFAULT_ANALYSIS_CONFIG, deviationMode: 'signed' }).deviationMode,
    'signed',
  );
  assert.equal(
    parseAnalysisConfig({ ...DEFAULT_ANALYSIS_CONFIG, deviationMode: null }).deviationMode,
    null,
  );
});

// --- D16: reference null → caller maps to criticalDataMissing ---

test('deviation D16: computeDeviation throws REFERENCE_UNAVAILABLE; caller maps to DATA BELUM CUKUP', () => {
  assert.throws(
    () => computeDeviation(buyInput({ referencePriceUsd: null })),
    isCode('REFERENCE_UNAVAILABLE'),
  );
  const d = decideStatus(
    evidence({ criticalDataMissing: ['reference price (price_usd)'] }),
    DEFAULT_ANALYSIS_CONFIG,
  );
  assert.equal(d.status, 'DATA BELUM CUKUP');
  assert.match(d.reasons[0], /critical data missing/);
});
