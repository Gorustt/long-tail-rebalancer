/**
 * Guardian Radar two-score tests (P2-2).
 * Pure functions only — no network, no keys. The owner rule under test:
 * data unavailable NEVER lowers the Safety score; it lowers confidence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import {
  DEFAULT_RADAR_CONFIG,
  classifyRadarToken,
  loadRadarConfig,
  parseRadarConfig,
  scoreFreshness,
  scoreOpportunity,
  scoreSafety,
  type OpportunityInput,
  type SafetyInput,
} from '../src/intelligence/radar-scores';

const SAFE_CLEAR: SafetyInput = {
  mintAuthorityActive: false,
  freezeAuthorityActive: false,
  totalReserveUsd: 200000,
  topHolderPctExclPoolBurn: 5,
  top10Pct: 22,
  lpCreatorHeldUnlocked: false,
};

const RUNNER: OpportunityInput = {
  ageHours: 24,
  holderGrowthPct: 15,
  uniqueBuyers: 120,
  volumeTrendPct: 40,
  txTrendPct: 30,
  buySellRatio: 0.6,
  liquidityTrendPct: 10,
  trending: true,
  volumeDownPolls: 0,
};

test('S1: all-clear safety scores 100 with full confidence', () => {
  const r = scoreSafety(SAFE_CLEAR);
  assert.equal(r.score, 100);
  assert.equal(r.confidence, 100);
  assert.deepEqual(r.dangers, []);
  assert.deepEqual(r.unavailable, []);
});

test('S2: active mint authority is a danger (score 40)', () => {
  const r = scoreSafety({ ...SAFE_CLEAR, mintAuthorityActive: true });
  assert.equal(r.score, 40);
  assert.deepEqual(r.dangers, ['mintAuthorityActive']);
});

test('S3: active freeze authority is a danger (score 60)', () => {
  const r = scoreSafety({ ...SAFE_CLEAR, freezeAuthorityActive: true });
  assert.equal(r.score, 60);
  assert.deepEqual(r.dangers, ['freezeAuthorityActive']);
});

test('S4: LP held by creator, not locked/burned, is a danger (score 50)', () => {
  const r = scoreSafety({ ...SAFE_CLEAR, lpCreatorHeldUnlocked: true });
  assert.equal(r.score, 50);
  assert.deepEqual(r.dangers, ['lpCreatorHeldUnlocked']);
});

test('S5: top holder over 30% is a danger signal', () => {
  const r = scoreSafety({ ...SAFE_CLEAR, topHolderPctExclPoolBurn: 32 });
  assert.ok(r.dangers.includes('topHolderPctOver30'));
  assert.equal(r.score, 60);
});

test('S6: OWNER RULE — everything unknown scores 100, confidence 0, nothing dangerous', () => {
  const r = scoreSafety({});
  assert.equal(r.score, 100);
  assert.equal(r.confidence, 0);
  assert.deepEqual(r.dangers, []);
  assert.equal(r.unavailable.length, 6);
});

test('S7: thin liquidity is a penalty, not a danger', () => {
  const r = scoreSafety({ ...SAFE_CLEAR, totalReserveUsd: 5000 });
  assert.equal(r.score, 85);
  assert.deepEqual(r.dangers, []);
});

test('O1: young organic runner scores above the runner threshold', () => {
  const r = scoreOpportunity(RUNNER);
  assert.ok(r.score >= 70, `runner score ${r.score} should be >= 70`);
  assert.equal(r.confidence, 100);
  assert.equal(r.fading, false);
});

test('O2: old flat token scores low', () => {
  const r = scoreOpportunity({
    ageHours: 2000,
    holderGrowthPct: 0,
    uniqueBuyers: 15,
    volumeTrendPct: -5,
    txTrendPct: 0,
    buySellRatio: 0.5,
    liquidityTrendPct: 0,
    trending: false,
    volumeDownPolls: 0,
  });
  assert.ok(r.score < 35, `old flat score ${r.score} should be < 35`);
  assert.equal(r.fading, false);
});

test('O3: fading rules subtract and flag fading', () => {
  const r = scoreOpportunity({ ...RUNNER, volumeDownPolls: 3, priceVsPeakPct: -80, holderDeclining: true });
  assert.equal(r.fading, true);
  assert.ok(r.score < scoreOpportunity(RUNNER).score, 'fading must reduce the score');
});

test('O4: all opportunity inputs unknown scores 0 with 0 confidence', () => {
  const r = scoreOpportunity({});
  assert.equal(r.score, 0);
  assert.equal(r.confidence, 0);
  assert.equal(r.unavailable.length, 8);
});

test('O5: a missing component redistributes weight (score still computable)', () => {
  const r = scoreOpportunity({ ...RUNNER, holderGrowthPct: null, uniqueBuyers: null });
  assert.ok(r.confidence > 0 && r.confidence < 100);
  assert.ok(r.score > 0);
  assert.deepEqual(r.unavailable.sort(), ['holderGrowth', 'uniqueBuyers']);
});

test('F1: freshness labels — fresh / stale / expired', () => {
  const now = Date.parse('2026-12-05T00:30:00.000Z');
  assert.equal(scoreFreshness('2026-12-05T00:28:00.000Z', now), 'fresh');
  assert.equal(scoreFreshness('2026-12-05T00:20:00.000Z', now), 'stale');
  assert.equal(scoreFreshness('2026-12-05T00:10:00.000Z', now), 'expired');
  assert.equal(scoreFreshness(null, now), 'expired');
});

test('C1: classification — RUNNER / SAFE_QUIET / FADING / DANGER / INSUFFICIENT_DATA', () => {
  const safe = scoreSafety(SAFE_CLEAR);
  assert.equal(classifyRadarToken(safe, scoreOpportunity(RUNNER)), 'RUNNER');
  assert.equal(
    classifyRadarToken(
      safe,
      scoreOpportunity({
        ageHours: 2000,
        holderGrowthPct: 0,
        uniqueBuyers: 15,
        volumeTrendPct: -5,
        txTrendPct: 0,
        buySellRatio: 0.5,
        liquidityTrendPct: 0,
        trending: false,
      }),
    ),
    'SAFE_QUIET',
  );
  assert.equal(
    classifyRadarToken(safe, scoreOpportunity({ ...RUNNER, volumeDownPolls: 3 })),
    'FADING',
  );
  assert.equal(
    classifyRadarToken(scoreSafety({ ...SAFE_CLEAR, mintAuthorityActive: true }), scoreOpportunity(RUNNER)),
    'DANGER',
  );
  assert.equal(classifyRadarToken(scoreSafety({}), scoreOpportunity({})), 'INSUFFICIENT_DATA');
});

test('C2: config file loads and matches the defaults', () => {
  // The runner executes from the repo root; __dirname would point at dist/tests/.
  const cfg = loadRadarConfig(path.join(process.cwd(), 'config', 'radar.json'));
  assert.equal(cfg.version, 'p3-v1');
  assert.deepEqual(cfg.safetyScreen, DEFAULT_RADAR_CONFIG.safetyScreen);
  assert.equal(cfg.schedule.cycleMinutes, 30);
  assert.equal(cfg.schedule.tokensPerCycle, 8);
  assert.equal(cfg.freshness.ttlMinutes, 15);
  assert.equal(cfg.opportunity.youngMaxAgeHours, 168);
  assert.equal(cfg.safety.dangerThreshold, 50);
  // Outcome checkpoints (owner 2026-12-05): +1/+3/+6/+12/+24h, not every 15 min.
  assert.deepEqual(cfg.outcomes.checkpointsHours, [1, 3, 6, 12, 24]);
  // Decision limits (owner 2026-12-05): locked in config as d1-v2, separate from the radar version.
  assert.equal(cfg.decision.version, 'd1-v2');
  assert.deepEqual(cfg.decision.priceImpactLimitsPct, { safe: 1, balanced: 2, degen: 5 });
  // Empty config parses to the defaults.
  const empty = parseRadarConfig({});
  assert.deepEqual(empty.safety, DEFAULT_RADAR_CONFIG.safety);
  assert.deepEqual(empty.opportunity.weights, DEFAULT_RADAR_CONFIG.opportunity.weights);
  assert.deepEqual(empty.decision, DEFAULT_RADAR_CONFIG.decision);
  // A decision section with a missing or invalid limit falls back to the default for that preset (the version string itself is kept as-is).
  assert.deepEqual(parseRadarConfig({ decision: { version: 'd9', priceImpactLimitsPct: { safe: 0, balanced: 'x', degen: -1 } } }).decision, { version: 'd9', priceImpactLimitsPct: { safe: 1, balanced: 2, degen: 5 } });
});
