import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_RADAR_CONFIG } from '../src/intelligence/radar-scores';
import { ScoredToken } from '../src/intelligence/types';
import {
  evaluateFlagsForToken,
  appendFlagRows,
  readFlagRows,
  verifyFlagChain,
  FlagRow,
} from '../src/intelligence/flags';

function scored(over: Partial<ScoredToken> & { opportunityScore: number; safetyScore: number | null; dangers?: string[] }): ScoredToken {
  return {
    mint: 'Mint111111111111111111111111111111111111111',
    symbol: 'TKN',
    name: 'Token',
    lifecycle: 'NEW',
    primaryPool: 'Pool1',
    oldestPool: 'Pool1',
    components: [],
    composite: 50,
    coveragePct: 61.1,
    scoreStatus: 'PROVISIONAL',
    confidencePct: 80,
    confidenceBand: 'FULL',
    advice: 'INVESTIGATE',
    flags: [],
    missing: [],
    facts: {
      priceUsd: 0.001,
      marketCapUsd: 100_000,
      totalReserveUsd: 50_000,
      volumeH24Usd: 100_000,
      top10SumPct: 5,
      top1Pct: 2,
      holderCount: 1_000,
      holderTrend7dPct: 10,
      uniqueTradersH24: 100,
      poolCreatedAt: '2026-12-05T00:00:00Z',
      poolCount: 1,
      mcLiqRatio: 2,
    },
    fetchedAt: '2026-12-05T01:00:00.000Z',
    safety:
      over.safetyScore === null
        ? undefined
        : { score: over.safetyScore, confidence: 100, dangers: over.dangers ?? [], reasons: [], unavailable: [] },
    opportunity: {
      score: over.opportunityScore,
      confidence: 80,
      components: [],
      fading: false,
      reasons: [],
      unavailable: [],
    },
    ...over,
  } as ScoredToken;
}

const NOW = '2026-12-05T01:00:00.000Z';

test('flags: a strong token is flagged for every preset it meets', () => {
  // Opportunity 75, safety 90: Safe (70/85) yes, Balanced (60/70) yes, Degen (50/50) yes.
  const rows = evaluateFlagsForToken(
    scored({ opportunityScore: 75, safetyScore: 90 }),
    DEFAULT_RADAR_CONFIG,
    'cfghash',
    NOW,
    null,
  );
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.preset), ['safe', 'balanced', 'degen']);
  assert.ok(rows.every((r) => r.kind === 'flag'));
  assert.equal(rows[0].reason, 'opportunity 75 >= 70, safety 90 >= 85');
  assert.equal(rows[0].safetyVersion, 'safety-v1');
  assert.equal(rows[0].opportunityVersion, 'opportunity-v1');
  assert.equal(rows[0].configHash, 'cfghash');
  assert.equal(rows[0].priceUsd, 0.001);
});

test('flags: high opportunity + low safety = BLOCK with the reason', () => {
  // Opportunity 75, safety 60: Safe blocks (60 < 85), Balanced blocks (60 < 70), Degen flags (60 >= 50).
  const rows = evaluateFlagsForToken(
    scored({ opportunityScore: 75, safetyScore: 60 }),
    DEFAULT_RADAR_CONFIG,
    'cfghash',
    NOW,
    null,
  );
  assert.equal(rows.length, 3);
  assert.equal(rows[0].kind, 'block');
  assert.match(rows[0].reason, /safety 60 < 85/);
  assert.equal(rows[1].kind, 'block');
  assert.equal(rows[2].kind, 'flag');
});

test('flags: a danger signal is never flagged, even for Degen', () => {
  const rows = evaluateFlagsForToken(
    scored({ opportunityScore: 90, safetyScore: 60, dangers: ['mintAuthorityActive'] }),
    DEFAULT_RADAR_CONFIG,
    'cfghash',
    NOW,
    null,
  );
  assert.ok(rows.length > 0);
  assert.ok(rows.every((r) => r.kind === 'block'));
  assert.match(rows[0].reason, /danger: mintAuthorityActive/);
});

test('flags: opportunity below every threshold -> no row at all', () => {
  const rows = evaluateFlagsForToken(
    scored({ opportunityScore: 40, safetyScore: 100 }),
    DEFAULT_RADAR_CONFIG,
    'cfghash',
    NOW,
    null,
  );
  assert.equal(rows.length, 0);
});

test('flags: append chains the hash and the cooldown skips a repeat within 24h', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-flags-'));
  try {
    const cfg = DEFAULT_RADAR_CONFIG;
    const rows = evaluateFlagsForToken(scored({ opportunityScore: 75, safetyScore: 90 }), cfg, 'cfghash', NOW, null);
    const nowMs = Date.parse(NOW);
    const r1 = appendFlagRows(dir, rows, cfg, nowMs);
    assert.equal(r1.written, 3);
    assert.equal(r1.skipped, 0);
    const stored = readFlagRows(dir, nowMs - 3_600_000, nowMs + 3_600_000);
    assert.equal(stored.length, 3);
    assert.ok(verifyFlagChain(stored), 'the chain verifies');
    assert.equal(stored[0].prevHash, '');
    assert.equal(stored[1].prevHash, stored[0].hash);
    // Same token + presets 1h later: cooldown skips all three.
    const rows2 = evaluateFlagsForToken(
      scored({ opportunityScore: 80, safetyScore: 95 }),
      cfg,
      'cfghash',
      '2026-12-05T02:00:00.000Z',
      null,
    );
    const r2 = appendFlagRows(dir, rows2, cfg, nowMs + 3_600_000);
    assert.equal(r2.written, 0);
    assert.equal(r2.skipped, 3);
    // 25h later the cooldown has passed: the same flag is written again, chained on.
    const r3 = appendFlagRows(dir, rows2, cfg, nowMs + 25 * 3_600_000);
    assert.equal(r3.written, 3);
    const all = readFlagRows(dir, nowMs - 3_600_000, nowMs + 26 * 3_600_000);
    assert.equal(all.length, 6);
    assert.ok(verifyFlagChain(all), 'the chain still verifies across the cooldown gap');
    // Tamper with one row: the chain fails.
    const tampered = JSON.parse(JSON.stringify(all)) as FlagRow[];
    tampered[1].opportunity = 99;
    assert.equal(verifyFlagChain(tampered), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('flags: evaluateFlagsForToken tags rows with the token scoring (light stays light, absent means full)', () => {
  const cfg = DEFAULT_RADAR_CONFIG;
  const light = evaluateFlagsForToken(
    scored({ opportunityScore: 75, safetyScore: 90, scoring: 'light' }),
    cfg,
    'cfghash',
    NOW,
    null,
  );
  assert.equal(light.length, 3);
  assert.ok(light.every((r) => r.scoring === 'light'));
  const full = evaluateFlagsForToken(scored({ opportunityScore: 75, safetyScore: 90 }), cfg, 'cfghash', NOW, null);
  assert.equal(full.length, 3);
  assert.ok(full.every((r) => r.scoring === 'full'));
});

test('flags: cooldown — a light row never blocks a later full row; a full row blocks a later light row', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-flags-light-'));
  try {
    const cfg = DEFAULT_RADAR_CONFIG;
    const nowMs = Date.parse(NOW);
    // Light rows first (provisional): 3 written.
    const lightRows = evaluateFlagsForToken(
      scored({ opportunityScore: 75, safetyScore: 90, scoring: 'light' }),
      cfg,
      'cfghash',
      NOW,
      null,
    );
    const r1 = appendFlagRows(dir, lightRows, cfg, nowMs);
    assert.equal(r1.written, 3);
    // The same token, now fully scored, 1h later: the full rows are
    // written too (the light rows do not block them).
    const fullRows = evaluateFlagsForToken(
      scored({ opportunityScore: 80, safetyScore: 95 }),
      cfg,
      'cfghash',
      '2026-12-05T02:00:00.000Z',
      null,
    );
    const r2 = appendFlagRows(dir, fullRows, cfg, nowMs + 3_600_000);
    assert.equal(r2.written, 3);
    // A light row 1h after that is skipped: the full row already
    // recorded the event with better data.
    const r3 = appendFlagRows(dir, lightRows, cfg, nowMs + 2 * 3_600_000);
    assert.equal(r3.written, 0);
    assert.equal(r3.skipped, 3);
    const stored = readFlagRows(dir, nowMs - 3_600_000, nowMs + 3 * 3_600_000);
    assert.equal(stored.length, 6);
    assert.equal(stored.filter((r) => r.scoring === 'light').length, 3);
    assert.equal(stored.filter((r) => (r.scoring ?? 'full') === 'full').length, 3);
    assert.ok(verifyFlagChain(stored), 'the chain verifies across the light/full mix');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
