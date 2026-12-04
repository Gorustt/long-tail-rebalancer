/**
 * MVP integration — Token Radar read-only reader.
 * Fixture snapshot copies the shape of the real `state/intelligence.json`
 * (Gate 3, 6 scored tokens), reduced to 2 tokens.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadRadarSummary, topRadarTokens } from '../src/signals/radar-read';
import type { RadarSnapshot, ScoredToken } from '../src/intelligence/types';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-radar-read-'));
}

function token(overrides: Partial<ScoredToken> & { mint: string }): ScoredToken {
  return {
    advice: 'INVESTIGATE',
    components: [],
    composite: 50,
    confidenceBand: 'LOW_CONFIDENCE',
    confidencePct: 61.1,
    coveragePct: 61.1,
    facts: {
      holderCount: null,
      holderTrend7dPct: null,
      marketCapUsd: null,
      mcLiqRatio: null,
      poolCount: 1,
      poolCreatedAt: null,
      priceUsd: null,
      top10SumPct: null,
      top1Pct: null,
      totalReserveUsd: null,
      uniqueTradersH24: null,
      volumeH24Usd: null,
    },
    fetchedAt: '2026-12-02T13:31:06.691Z',
    flags: [],
    lifecycle: 'MATURE',
    missing: [],
    name: 'Token',
    oldestPool: null,
    primaryPool: null,
    scoreStatus: 'PROVISIONAL',
    symbol: 'TOK',
    ...overrides,
  };
}

function snapshot(tokens: ScoredToken[]): RadarSnapshot {
  return {
    generatedAt: '2026-12-02T13:31:06.691Z',
    mode: 'live',
    screenedOut: [],
    source: 'coingecko-pro',
    stats: { apiCalls: 10, discoveredPools: 2, distinctTokens: 2, scored: tokens.length, screenedOut: 0 },
    tokens,
    version: 1,
  };
}

test('topRadarTokens: sorted by score desc, n limit respected', () => {
  const snap = snapshot([
    token({ composite: 55.8, mint: 'mint-low', name: 'Delia', symbol: 'DELIA' }),
    token({ composite: 89.1, mint: 'mint-high', name: 'Super Inu', symbol: 'SI' }),
  ]);
  const top = topRadarTokens(snap, 5);
  assert.equal(top.length, 2);
  assert.equal(top[0].symbol, 'SI');
  assert.equal(top[0].score, 89.1);
  assert.equal(top[0].name, 'Super Inu');
  assert.equal(top[0].advice, 'INVESTIGATE');
  assert.equal(top[0].lifecycle, 'MATURE');
  assert.equal(top[0].mint, 'mint-high');
  assert.equal(top[1].symbol, 'DELIA');
  assert.equal(topRadarTokens(snap, 1).length, 1);
  assert.equal(topRadarTokens(snap, 1)[0].symbol, 'SI');
});

test('topRadarTokens: null composite maps to 0, null symbol/name to —', () => {
  const snap = snapshot([token({ composite: null, mint: 'mint-null', name: null, symbol: null })]);
  const [t] = topRadarTokens(snap);
  assert.equal(t.score, 0);
  assert.equal(t.symbol, '—');
  assert.equal(t.name, '—');
});

test('loadRadarSummary: reads the file, returns top 5 + counts', () => {
  const dir = tmpDir();
  fs.writeFileSync(
    path.join(dir, 'intelligence.json'),
    JSON.stringify(snapshot([
      token({ composite: 89.1, mint: 'mint-high', name: 'Super Inu', symbol: 'SI' }),
      token({ composite: 55.8, mint: 'mint-low', name: 'Delia', symbol: 'DELIA' }),
    ])),
  );
  const summary = loadRadarSummary(dir);
  assert.ok(summary);
  assert.equal(summary.generatedAt, '2026-12-02T13:31:06.691Z');
  assert.equal(summary.tokenCount, 2);
  assert.equal(summary.top[0].symbol, 'SI');
});

test('loadRadarSummary: missing file -> null', () => {
  assert.equal(loadRadarSummary(tmpDir()), null);
});

test('loadRadarSummary: malformed JSON -> throws', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'intelligence.json'), '{not json');
  assert.throws(() => loadRadarSummary(dir), /malformed JSON/);
});

test('loadRadarSummary: validateSnapshot failing -> throws', () => {
  const dir = tmpDir();
  const bad = snapshot([token({ composite: 50, mint: 'mint-x' })]);
  // 'coingecko-demo' is a VALID source now (Demo tier); use a
  // genuinely unknown one to make validation fail.
  (bad as unknown as Record<string, unknown>).source = 'coingecko-unknown';
  fs.writeFileSync(path.join(dir, 'intelligence.json'), JSON.stringify(bad));
  assert.throws(() => loadRadarSummary(dir), /failed validation/);
});

test('topRadarTokens: empty tokens -> empty top list', () => {
  assert.deepEqual(topRadarTokens(snapshot([])), []);
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'intelligence.json'), JSON.stringify(snapshot([])));
  const summary = loadRadarSummary(dir);
  assert.ok(summary);
  assert.equal(summary.tokenCount, 0);
  assert.deepEqual(summary.top, []);
});
