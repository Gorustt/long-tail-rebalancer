import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySafetyScreen, screenContextFor, DEFAULT_SAFETY_SCREEN } from '../src/intelligence/safety-screen';
import { scoreSafety, parseRadarConfig } from '../src/intelligence/radar-scores';

// QI on 5 Dec under p2-v2: every on-chain check ran and found nothing,
// so p2-v2 showed Safety 100 with confidence 100.
const QI_P2 = scoreSafety({
  mintAuthorityActive: false,
  freezeAuthorityActive: false,
  totalReserveUsd: 123_200,
  topHolderPctExclPoolBurn: 4,
  top10Pct: 22,
  lpCreatorHeldUnlocked: false,
});

test('p2-v2 baseline: a clean screen reads Safety 100 / confidence 100 (the problem)', () => {
  assert.equal(QI_P2.score, 100);
  assert.equal(QI_P2.confidence, 100);
});

test('p3-v1: a clean screen never shows 100; market checks not run lower confidence and the cap', () => {
  const s = applySafetyScreen(QI_P2, { phase: 'migrated', ageHours: 72, liquidityUsd: 123_200 });
  // Confidence: 70% x 100 on-chain + 30% x 0/3 market checks = 70.
  assert.equal(s.confidence, 70);
  // Cap: 50 + 0.4 x 70 = 78.
  assert.equal(s.score, 78);
  assert.deepEqual(s.raw, { score: 100, confidence: 100 });
  assert.ok(s.unavailable.includes('honeypot flag'));
  assert.ok(s.caps.some((c) => c.startsWith('Capped at 78')));
});

test('p3-v1: with every market check clean the score stops at the 90 ceiling', () => {
  const s = applySafetyScreen(QI_P2, {
    phase: 'migrated',
    ageHours: 72,
    liquidityUsd: 123_200,
    holderCount: 4_000,
    honeypot: 'no',
    devHoldingPct: 0,
  });
  assert.equal(s.confidence, 100);
  assert.equal(s.score, 90);
  assert.deepEqual(s.caps, ['Capped at 90: no screen can prove a token safe']);
});

test('p3-v1: honeypot flag is a danger; dev holding, few holders and shallow liquidity cost points', () => {
  const s = applySafetyScreen(QI_P2, {
    liquidityUsd: 30_000,
    holderCount: 120,
    honeypot: 'yes',
    devHoldingPct: 18,
  });
  assert.ok(s.dangers.includes('honeypotFlagged'));
  // 100 - 10 (holders) - 60 (honeypot) - 15 (dev) - 5 (shallow) = 10.
  assert.equal(s.score, 10);
  assert.ok(s.reasons.some((r) => r.includes('Developer holds 18%')));
});

test('p3-v1: bonding curve caps at 65; pools under 24h cap at 80; unknown age caps nothing', () => {
  const full = { holderCount: 4_000, honeypot: 'no' as const, devHoldingPct: 0, liquidityUsd: 200_000 };
  assert.equal(applySafetyScreen(QI_P2, { ...full, phase: 'bonding-curve', ageHours: 3 }).score, 65);
  assert.equal(applySafetyScreen(QI_P2, { ...full, phase: 'migrated', ageHours: 3 }).score, 80);
  assert.equal(applySafetyScreen(QI_P2, { ...full, phase: 'migrated', ageHours: null }).score, 90);
});

test('p3-v1 never raises a score above p2-v2 (flag set is a subset)', () => {
  for (const base of [QI_P2, scoreSafety({ mintAuthorityActive: true }), scoreSafety({})]) {
    for (const ctx of [{}, { holderCount: 10_000, honeypot: 'no' as const, devHoldingPct: 1 }, { phase: 'bonding-curve' as const }]) {
      assert.ok(applySafetyScreen(base, ctx).score <= base.score);
    }
  }
});

test('screenContextFor: token info older than 2h counts as not checked; facts win over info', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const t = { phase: 'migrated' as const, facts: { holderCount: null, totalReserveUsd: 50_000, poolCreatedAt: '2026-12-05T06:00:00Z' } };
  const info = { fetchedAt: '2026-12-05T11:30:00Z', holdersCount: 900, honeypot: 'no' as const, devHoldingPct: 2 };
  const c = screenContextFor(t, info, now);
  assert.equal(c.ageHours, 6);
  assert.equal(c.holderCount, 900);
  assert.equal(c.honeypot, 'no');
  const stale = screenContextFor(t, { ...info, fetchedAt: '2026-12-05T09:00:00Z' }, now);
  assert.equal(stale.honeypot, null);
  assert.equal(stale.holderCount, null);
  assert.equal(screenContextFor({ ...t, facts: { ...t.facts, holderCount: 50 } }, info, now).holderCount, 50);
});

test('config: a file without safetyScreen replays p2-v2 (no screen); the section parses with defaults', () => {
  assert.equal(parseRadarConfig({ version: 'p2-v2' }).safetyScreen, null);
  assert.deepEqual(parseRadarConfig({ safetyScreen: {} }).safetyScreen, DEFAULT_SAFETY_SCREEN);
  assert.equal(parseRadarConfig({ safetyScreen: { ceiling: 85 } }).safetyScreen?.ceiling, 85);
});
