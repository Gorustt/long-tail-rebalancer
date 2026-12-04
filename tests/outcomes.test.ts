import test from 'node:test';
import assert from 'node:assert/strict';
import { OhlcvCandle } from '../src/intelligence/fetch';
import { DEFAULT_RADAR_CONFIG } from '../src/intelligence/radar-scores';
import { FlagRow } from '../src/intelligence/flags';
import {
  evaluateOutcome,
  computePresetMetrics,
  computeRecall,
  computeBaselines,
  OutcomeResult,
} from '../src/intelligence/outcomes';
import { UniverseRow } from '../src/intelligence/universe';

const CFG = DEFAULT_RADAR_CONFIG;
const FLAG_TS = '2026-12-05T01:00:00.000Z';
const FLAG_MS = Date.parse(FLAG_TS);

function flag(over: Partial<FlagRow> = {}): FlagRow {
  return {
    flagId: 'flag-Mint1111-balanced-1000',
    kind: 'flag',
    ts: FLAG_TS,
    preset: 'balanced',
    mint: 'Mint111111111111111111111111111111111111111',
    symbol: 'TKN',
    pool: 'Pool1',
    phase: 'other',
    graduationPct: null,
    priceUsd: 0.001,
    marketCapUsd: 100_000,
    liquidityUsd: 50_000,
    holders: 1_000,
    safety: 90,
    safetyConfidence: 100,
    opportunity: 75,
    opportunityConfidence: 80,
    confidence: 80,
    reason: 'opportunity 75 >= 60, safety 90 >= 70',
    earlyTrades: null,
    safetyVersion: 'safety-v1',
    opportunityVersion: 'opportunity-v1',
    configHash: 'cfghash',
    prevHash: '',
    hash: 'h',
    ...over,
  };
}

/** 15-min candles: [unix ts, open, high, low, close, volume]. */
function candle(minAfterFlag: number, open: number, high: number, low: number, close: number): OhlcvCandle {
  return { ts: FLAG_MS / 1000 + minAfterFlag * 60, open, high, low, close, volume: 1000 };
}

test('outcomes: RUN at 2x with the lead time at 1.5x', () => {
  const candles = [
    candle(-60, 0.0009, 0.00095, 0.00085, 0.0009), // 1h before: flat (not late)
    candle(0, 0.001, 0.0011, 0.0009, 0.00105),
    candle(15, 0.00105, 0.0016, 0.001, 0.0015), // first >= 1.5x at +15 min
    candle(30, 0.0015, 0.0021, 0.0014, 0.002), // first >= 2x at +30 min
    candle(45, 0.002, 0.0022, 0.0019, 0.0021),
  ];
  const r = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 60 * 60_000);
  assert.equal(r.status, 'RUN');
  assert.equal(r.leadTimeMin, 15);
  assert.equal(r.runAtMin, 30);
  assert.equal(r.peakMultiple, 2.2);
  assert.equal(r.late, false);
});

test('outcomes: RUG on an 80% price fall within 6h', () => {
  const candles = [
    candle(0, 0.001, 0.0011, 0.0009, 0.001),
    candle(60, 0.001, 0.001, 0.0002, 0.00019), // close 0.19x at +60 min
  ];
  const r = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 2 * 3_600_000);
  assert.equal(r.status, 'RUG');
  assert.equal(r.rugAtMin, 60);
});

test('outcomes: RUG on a 70% liquidity fall (price flat)', () => {
  const candles = [candle(0, 0.001, 0.0011, 0.0009, 0.001), candle(120, 0.001, 0.0011, 0.0009, 0.001)];
  const r = evaluateOutcome(flag(), candles, 14_000, CFG, FLAG_MS + 3 * 3_600_000);
  assert.equal(r.status, 'RUG');
});

test('outcomes: a pump-then-rug is a RUN (the first event wins)', () => {
  const candles = [
    candle(0, 0.001, 0.0011, 0.0009, 0.001),
    candle(30, 0.001, 0.0021, 0.001, 0.002),
    candle(120, 0.002, 0.002, 0.0001, 0.00015), // rugs later — the trader could exit at take-profit
  ];
  const r = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 3 * 3_600_000);
  assert.equal(r.status, 'RUN');
  assert.equal(r.runAtMin, 30);
});

test('outcomes: "late" when the token already rose 50% in the hour before the flag', () => {
  const candles = [
    candle(-60, 0.0006, 0.00065, 0.0006, 0.00062), // 1h before: 0.00062; flag 0.001 = +61%
    candle(0, 0.001, 0.0011, 0.0009, 0.00105),
    candle(30, 0.00105, 0.0021, 0.001, 0.002),
  ];
  const r = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 60 * 60_000);
  assert.equal(r.status, 'RUN');
  assert.equal(r.late, true);
});

test('outcomes: NO LOOKAHEAD — a 2x before the flag does not make a RUN', () => {
  const candles = [
    candle(-120, 0.0004, 0.00045, 0.0004, 0.00042),
    candle(-60, 0.00042, 0.0022, 0.0004, 0.002), // 2x+ BEFORE the flag
    candle(0, 0.001, 0.0011, 0.0009, 0.001),
    candle(30, 0.001, 0.0011, 0.0009, 0.001),
  ];
  const r = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 60 * 60_000);
  assert.equal(r.status, 'PENDING');
  assert.equal(r.runAtMin, null);
  assert.equal(r.peakMultiple, 1.1, 'the peak counts only post-flag candles');
});

test('outcomes: EXPIRED after 24h without a 2x; PENDING inside the window', () => {
  const candles = [candle(0, 0.001, 0.0011, 0.0009, 0.001)];
  const pending = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 60 * 60_000);
  assert.equal(pending.status, 'PENDING');
  const expired = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 25 * 3_600_000);
  assert.equal(expired.status, 'EXPIRED');
});

test('metrics: precision, median lead, late %, rugs avoided, false blocks, confidence split', () => {
  const flags: FlagRow[] = [
    flag({ flagId: 'f1', preset: 'balanced', safetyConfidence: 90 }),
    flag({ flagId: 'f2', preset: 'balanced', safetyConfidence: 60 }),
    flag({ flagId: 'f3', preset: 'balanced', safetyConfidence: 30 }),
    flag({ flagId: 'b1', kind: 'block', preset: 'balanced', safetyConfidence: 90 }),
    flag({ flagId: 'b2', kind: 'block', preset: 'balanced', safetyConfidence: 90 }),
  ];
  const outcomes = new Map<string, OutcomeResult>([
    ['f1', { status: 'RUN', leadTimeMin: 20, peakMultiple: 2.5, late: false, runAtMin: 30, rugAtMin: null, reason: '' }],
    ['f2', { status: 'EXPIRED', leadTimeMin: null, peakMultiple: 1.2, late: true, runAtMin: null, rugAtMin: null, reason: '' }],
    ['f3', { status: 'PENDING', leadTimeMin: null, peakMultiple: 1.1, late: false, runAtMin: null, rugAtMin: null, reason: '' }],
    ['b1', { status: 'RUG', leadTimeMin: null, peakMultiple: 1.0, late: false, runAtMin: null, rugAtMin: 60, reason: '' }],
    ['b2', { status: 'RUN', leadTimeMin: 10, peakMultiple: 2.1, late: false, runAtMin: 15, rugAtMin: null, reason: '' }],
  ]);
  const m = computePresetMetrics('balanced', flags, outcomes);
  assert.equal(m.nFlags, 3);
  assert.equal(m.nResolved, 2);
  assert.equal(m.precision, 50); // 1 RUN of 2 resolved
  assert.equal(m.medianLeadMin, 20);
  assert.equal(m.pctLate, 33.3); // 1 of 3 flags late
  assert.equal(m.rugsAvoided, 1);
  assert.equal(m.falseBlocks, 1);
  const high = m.byConfidence.find((b) => b.bucket === 'high');
  assert.equal(high?.n, 1);
  assert.equal(high?.precision, 100);
  const low = m.byConfidence.find((b) => b.bucket === 'low');
  assert.equal(low?.n, 1);
  assert.equal(low?.precision, null, 'the low-confidence flag is still pending');
});

test('recall: universe RUNs vs flags before the crossing', () => {
  const universe: UniverseRow[] = [
    { ts: '2026-12-05T01:00:00.000Z', runId: 'r1', mint: 'A', symbol: 'A', pool: 'PA', dexId: null, priceUsd: 0.001, liquidityUsd: 50_000, volumeH24Usd: 100_000, poolCreatedAt: null, ageHours: 1, source: 'new_pools' },
    { ts: '2026-12-05T01:15:00.000Z', runId: 'r2', mint: 'A', symbol: 'A', pool: 'PA', dexId: null, priceUsd: 0.0021, liquidityUsd: 50_000, volumeH24Usd: 100_000, poolCreatedAt: null, ageHours: 1.25, source: 'new_pools' },
    { ts: '2026-12-05T01:00:00.000Z', runId: 'r1', mint: 'B', symbol: 'B', pool: 'PB', dexId: null, priceUsd: 0.001, liquidityUsd: 50_000, volumeH24Usd: 100_000, poolCreatedAt: null, ageHours: 1, source: 'new_pools' },
    { ts: '2026-12-05T01:15:00.000Z', runId: 'r2', mint: 'B', symbol: 'B', pool: 'PB', dexId: null, priceUsd: 0.0025, liquidityUsd: 50_000, volumeH24Usd: 100_000, poolCreatedAt: null, ageHours: 1.25, source: 'new_pools' },
  ];
  const flags: FlagRow[] = [
    flag({ flagId: 'fa', mint: 'A', ts: '2026-12-05T01:05:00.000Z' }),
  ];
  const r = computeRecall(universe, flags, CFG);
  assert.equal(r.universeRuns, 2);
  assert.equal(r.flaggedFirst, 1, 'A was flagged before its 2x; B was not flagged');
  assert.equal(r.recall, 50);
});

test('baselines: random (seeded) and trending, same universe and window', () => {
  const universe: UniverseRow[] = [];
  for (let i = 0; i < 10; i++) {
    const mint = `M${i}`;
    const runs = i < 2; // M0, M1 run; the rest do not
    universe.push(
      { ts: '2026-12-05T01:00:00.000Z', runId: 'r1', mint, symbol: mint, pool: `P${i}`, dexId: null, priceUsd: 0.001, liquidityUsd: 50_000, volumeH24Usd: 100_000, poolCreatedAt: null, ageHours: 1, source: i < 3 ? 'trending_pools' : 'new_pools' },
      { ts: '2026-12-05T01:15:00.000Z', runId: 'r2', mint, symbol: mint, pool: `P${i}`, dexId: null, priceUsd: runs ? 0.0021 : 0.0011, liquidityUsd: 50_000, volumeH24Usd: 100_000, poolCreatedAt: null, ageHours: 1.25, source: i < 3 ? 'trending_pools' : 'new_pools' },
    );
  }
  const b = computeBaselines(universe, 4, CFG);
  assert.equal(b.randomN, 4);
  assert.ok(b.randomPrecision !== null);
  // Trending: M0, M1, M2 — 2 of 3 run.
  assert.equal(b.trendingN, 3);
  assert.equal(b.trendingPrecision, 66.7);
  // Deterministic: the same seed picks the same mints.
  const b2 = computeBaselines(universe, 4, CFG);
  assert.equal(b2.randomPrecision, b.randomPrecision);
});
