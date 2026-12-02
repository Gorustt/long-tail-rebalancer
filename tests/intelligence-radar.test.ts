/**
 * Meme Radar v0 — tests.
 *
 * Covers (owner condition 9): calculations, missing data, coverage,
 * confidence, and evidence. All tests are pure or stub-transported —
 * no live network, no API key.
 *
 * Expected values below are hand-computed from Tahap 2 §8 (see the
 * comments). If a formula changes, these numbers must change too.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CoinGeckoClient, CoinGeckoTransport } from '../src/intelligence/coingecko';
import {
  scoreMomentum,
  scoreLiquidity,
  scoreHolder,
  notComputable,
  computeComposite,
  computeConfidence,
  computeCoverage,
  classifyAdvice,
  lifecycleStage,
  holderTrendPct,
  screenToken,
  rankTokens,
  detectSymbolDuplicates,
  AdviceInput,
} from '../src/intelligence/score';
import { ComponentResult } from '../src/intelligence/types';
import { runRadar } from '../src/intelligence/radar';
import { validateSnapshot } from '../src/intelligence/snapshot';
import { parseArgs } from '../src/intelligence/cli';

const NOW = Date.parse('2026-12-02T10:30:00Z');

function baseAdvice(over: Partial<AdviceInput> = {}): AdviceInput {
  return {
    confidencePct: 85,
    composite: 70,
    priceUsd: 0.001,
    marketCapUsd: 1_000_000,
    totalReserveUsd: 500_000,
    top10Sum: 30,
    top1Pct: 10,
    totalLiquidity: 500_000,
    mcLiqRatio: 2,
    componentHScore: 65,
    componentAScore: null,
    hasDivergence: false,
    symbolDuplicate: false,
    lifecycle: 'ESTABLISHED',
    dNotComputable: true,
    anyComponentWeak: false,
    mixedSignals: false,
    singlePool: false,
    keyFieldNull: false,
    allComputableAtLeast60: false,
    poolAgeSeconds: 10 * 86_400,
    ...over,
  };
}

// ---------------------------------------------------------------- M
test('M: both positive + candle up → 85', () => {
  const r = scoreMomentum({ h1: 2, h24: 10, candleUp: true, source: 's', timestamp: 't' });
  assert.equal(r.status, 'COMPUTABLE');
  assert.equal(r.score, 85);
  assert.equal(r.band, 'M:both-positive+candle-up');
});

test('M: both positive + candle down → capped at 70 with reason', () => {
  const r = scoreMomentum({ h1: 2, h24: 10, candleUp: false, source: 's', timestamp: 't' });
  assert.equal(r.score, 70);
  assert.match(r.missing.join(' '), /candle close<=open/);
});

test('M: both positive + candle unknown → capped at 70 with reason', () => {
  const r = scoreMomentum({ h1: 2, h24: 10, candleUp: null, source: 's', timestamp: 't' });
  assert.equal(r.score, 70);
  assert.match(r.missing.join(' '), /Candle direction unavailable/);
});

test('M: one positive → 55; both negative → 10; both zero → 10', () => {
  assert.equal(scoreMomentum({ h1: -1, h24: 5, candleUp: true, source: 's', timestamp: 't' }).score, 55);
  assert.equal(scoreMomentum({ h1: -1, h24: -5, candleUp: true, source: 's', timestamp: 't' }).score, 10);
  assert.equal(scoreMomentum({ h1: 0, h24: 0, candleUp: true, source: 's', timestamp: 't' }).score, 10);
});

test('M: h1 missing → h24-only bands; h24 missing → NOT_COMPUTABLE', () => {
  const a = scoreMomentum({ h1: null, h24: 5, candleUp: true, source: 's', timestamp: 't' });
  assert.equal(a.score, 55);
  assert.match(a.missing.join(' '), /h1 unavailable/);
  const b = scoreMomentum({ h1: null, h24: -5, candleUp: true, source: 's', timestamp: 't' });
  assert.equal(b.score, 10);
  const c = scoreMomentum({ h1: 2, h24: null, candleUp: true, source: 's', timestamp: 't' });
  assert.equal(c.status, 'NOT_COMPUTABLE');
  assert.equal(c.score, null);
  assert.match(c.missing.join(' '), /h24 missing/);
});

// ---------------------------------------------------------------- L
test('L: reserve bands interpolate (10k→20, 30k→30, 50k→40, 125k→55, 200k→70, 350k→100)', () => {
  const at = (reserve: number): number | null =>
    scoreLiquidity({ totalReserve: reserve, poolCount: 2, marketCap: reserve, source: 's', timestamp: 't' }).score;
  assert.equal(at(5_000), 0);
  assert.equal(at(10_000), 20);
  assert.equal(at(30_000), 30);
  assert.equal(at(50_000), 40);
  assert.equal(at(125_000), 55);
  assert.equal(at(200_000), 70);
  assert.equal(at(350_000), 100);
  assert.equal(at(1_400_000), 100);
});

test('L: single-pool −10; mc/liq > 100 → −20; clamped at 0', () => {
  const single = scoreLiquidity({ totalReserve: 30_000, poolCount: 1, marketCap: 30_000, source: 's', timestamp: 't' });
  assert.equal(single.score, 20); // 30 − 10
  const ratio = scoreLiquidity({ totalReserve: 30_000, poolCount: 2, marketCap: 4_500_000, source: 's', timestamp: 't' });
  assert.equal(ratio.score, 10); // 30 − 20
  const both = scoreLiquidity({ totalReserve: 5_000, poolCount: 1, marketCap: 1_000_000, source: 's', timestamp: 't' });
  assert.equal(both.score, 0); // 0 − 10 − 20, clamped
});

test('L: reserve missing → NOT_COMPUTABLE; mcap missing → penalty skipped with note', () => {
  const a = scoreLiquidity({ totalReserve: null, poolCount: 2, marketCap: 1_000_000, source: 's', timestamp: 't' });
  assert.equal(a.status, 'NOT_COMPUTABLE');
  assert.equal(a.score, null);
  const b = scoreLiquidity({ totalReserve: 30_000, poolCount: null, marketCap: null, source: 's', timestamp: 't' });
  assert.equal(b.score, 30);
  assert.match(b.missing.join(' '), /mc\/liq penalty not applied/);
  assert.match(b.missing.join(' '), /single-pool penalty not applied/);
});

// ---------------------------------------------------------------- H
test('H: top10 bands interpolate (0→100, 20→80, 30→65, 40→50, 50→35, 60→20, 80→10)', () => {
  const at = (top10: number): number | null =>
    scoreHolder({ top10Sum: top10, top1Pct: 5, holderTrend7dPct: 0, source: 's', timestamp: 't' }).score;
  assert.equal(at(0), 100);
  assert.equal(at(20), 80);
  assert.equal(at(30), 65);
  assert.equal(at(40), 50);
  assert.equal(at(50), 35);
  assert.equal(at(60), 20);
  assert.equal(at(80), 10);
  assert.equal(at(100), 0);
});

test('H: holder trend down >5% → −10; trend missing → no penalty with note', () => {
  const down = scoreHolder({ top10Sum: 20, top1Pct: 5, holderTrend7dPct: -6, source: 's', timestamp: 't' });
  assert.equal(down.score, 70); // 80 − 10
  const flat = scoreHolder({ top10Sum: 20, top1Pct: 5, holderTrend7dPct: -2, source: 's', timestamp: 't' });
  assert.equal(flat.score, 80);
  const unknown = scoreHolder({ top10Sum: 20, top1Pct: 5, holderTrend7dPct: null, source: 's', timestamp: 't' });
  assert.equal(unknown.score, 80);
  assert.match(unknown.missing.join(' '), /trend unavailable/);
});

test('H: top10 missing → NOT_COMPUTABLE', () => {
  const r = scoreHolder({ top10Sum: null, top1Pct: null, holderTrend7dPct: null, source: 's', timestamp: 't' });
  assert.equal(r.status, 'NOT_COMPUTABLE');
  assert.equal(r.score, null);
});

// ------------------------------------------------- composite/coverage
function v0Components(m: number, l: number, h: number): ComponentResult[] {
  return [
    { key: 'M', name: 'Momentum', weight: 15, status: 'COMPUTABLE', score: m, band: 'x', evidence: [], missing: [] },
    { key: 'L', name: 'Liquidity Quality', weight: 20, status: 'COMPUTABLE', score: l, band: 'x', evidence: [], missing: [] },
    notComputable('O', 'o'),
    { key: 'H', name: 'Holder Distribution', weight: 20, status: 'COMPUTABLE', score: h, band: 'x', evidence: [], missing: [] },
    notComputable('D', 'd'),
    notComputable('A', 'a'),
  ];
}

test('composite: v0 weights redistribute — (55×15 + 100×20 + 65×20)/55 = 75.0', () => {
  const { composite, redistributed } = computeComposite(v0Components(55, 100, 65));
  assert.equal(composite, 75);
  assert.deepEqual(redistributed, [
    { key: 'O', weight: 15 },
    { key: 'D', weight: 10 },
    { key: 'A', weight: 10 },
  ]);
});

test('composite: no computable component → null', () => {
  const all = ['M', 'L', 'O', 'H', 'D', 'A'].map((k) => notComputable(k as 'M', 'x'));
  assert.equal(computeComposite(all).composite, null);
});

test('coverage: v0 set = 55/90 = 61.1% PROVISIONAL; full set = 100% FINAL', () => {
  const v0 = computeCoverage(v0Components(55, 100, 65));
  assert.equal(v0.coveragePct, 61.1);
  assert.equal(v0.scoreStatus, 'PROVISIONAL');
  const full = computeCoverage(
    (['M', 'L', 'O', 'H', 'D', 'A'] as const).map((k) => ({
      key: k,
      name: k,
      weight: 15,
      status: 'COMPUTABLE' as const,
      score: 80,
      band: 'x',
      evidence: [],
      missing: [],
    })),
  );
  assert.equal(full.coveragePct, 100);
  assert.equal(full.scoreStatus, 'FINAL');
  const none = computeCoverage(['M', 'L', 'O', 'H', 'D', 'A'].map((k) => notComputable(k as 'M', 'x')));
  assert.equal(none.coveragePct, 0);
  assert.equal(none.scoreStatus, 'PROVISIONAL');
});

// ---------------------------------------------------------- confidence
test('confidence: 7/7 agree → 100; single source → 70; divergent → 50; 6/7 → 85.7; 3/7 → 42.9', () => {
  const all = [true, true, true, true, true, true, true];
  assert.equal(computeConfidence(all, 'agree'), 100);
  assert.equal(computeConfidence(all, 'single'), 70);
  assert.equal(computeConfidence(all, 'divergent'), 50);
  assert.equal(computeConfidence([true, true, true, true, true, true, false], 'agree'), 85.7);
  assert.equal(computeConfidence([true, true, true, false, false, false, false], 'agree'), 42.9);
  assert.equal(computeConfidence([false, false, false, false, false, false, false], 'agree'), 0);
});

// -------------------------------------------------------------- advice
test('advice: composite null → INSUFFICIENT_DATA; confidence < 50 → INSUFFICIENT_DATA', () => {
  assert.equal(classifyAdvice(baseAdvice({ composite: null })), 'INSUFFICIENT_DATA');
  assert.equal(classifyAdvice(baseAdvice({ confidencePct: 40 })), 'INSUFFICIENT_DATA');
  assert.equal(
    classifyAdvice(baseAdvice({ priceUsd: null, marketCapUsd: null, totalReserveUsd: null, top10Sum: null })),
    'INSUFFICIENT_DATA',
  );
});

test('advice: AVOID via top10 > 70, liquidity < $5k, mc/liq > 500', () => {
  assert.equal(classifyAdvice(baseAdvice({ top10Sum: 75 })), 'AVOID');
  assert.equal(classifyAdvice(baseAdvice({ totalLiquidity: 4_000 })), 'AVOID');
  assert.equal(classifyAdvice(baseAdvice({ mcLiqRatio: 600 })), 'AVOID');
});

test('advice: HIGH RISK via top10 50–70, top1 20–30, liq 5–20k, conf 50–70, H 0–20, single-pool + liq < 50k', () => {
  assert.equal(classifyAdvice(baseAdvice({ top10Sum: 55 })), 'HIGH_RISK');
  assert.equal(classifyAdvice(baseAdvice({ top1Pct: 25 })), 'HIGH_RISK');
  assert.equal(classifyAdvice(baseAdvice({ totalLiquidity: 10_000 })), 'HIGH_RISK');
  assert.equal(classifyAdvice(baseAdvice({ confidencePct: 60 })), 'HIGH_RISK');
  assert.equal(classifyAdvice(baseAdvice({ componentHScore: 15 })), 'HIGH_RISK');
  assert.equal(classifyAdvice(baseAdvice({ singlePool: true, totalLiquidity: 30_000 })), 'HIGH_RISK');
});

test('advice: INVESTIGATE via NEW_POOL, D NOT_COMPUTABLE + weak, mixed signals, duplicate, divergence, key field null', () => {
  assert.equal(classifyAdvice(baseAdvice({ lifecycle: 'NEW_POOL' })), 'INVESTIGATE');
  assert.equal(classifyAdvice(baseAdvice({ dNotComputable: true, anyComponentWeak: true })), 'INVESTIGATE');
  assert.equal(classifyAdvice(baseAdvice({ mixedSignals: true })), 'INVESTIGATE');
  assert.equal(classifyAdvice(baseAdvice({ symbolDuplicate: true })), 'INVESTIGATE');
  assert.equal(classifyAdvice(baseAdvice({ hasDivergence: true })), 'INVESTIGATE');
  assert.equal(classifyAdvice(baseAdvice({ keyFieldNull: true })), 'INVESTIGATE');
});

test('advice: WATCHLIST rule exists (synthetic all-computable) but v0 ceiling is INVESTIGATE', () => {
  const watch = classifyAdvice(
    baseAdvice({ allComputableAtLeast60: true, confidencePct: 80, lifecycle: 'MATURE', totalLiquidity: 100_000 }),
  );
  assert.equal(watch, 'WATCHLIST');
  // Same inputs, but v0 (O/D/A NOT_COMPUTABLE → allComputableAtLeast60 false):
  assert.equal(classifyAdvice(baseAdvice({ confidencePct: 85 })), 'INVESTIGATE');
});

test('advice: LOW_CONFIDENCE reconciliation — conf 60 with WATCHLIST-eligible inputs → HIGH RISK, never WATCHLIST', () => {
  const r = classifyAdvice(
    baseAdvice({ allComputableAtLeast60: true, confidencePct: 60, lifecycle: 'MATURE', totalLiquidity: 100_000 }),
  );
  assert.equal(r, 'HIGH_RISK');
});

// ---------------------------------------------------- lifecycle/screen
test('lifecycle: 23h NEW_POOL; 24h ESTABLISHED; 29d ESTABLISHED; 30d MATURE; null/invalid UNKNOWN', () => {
  assert.equal(lifecycleStage(new Date(NOW - 23 * 3_600_000).toISOString(), NOW), 'NEW_POOL');
  assert.equal(lifecycleStage(new Date(NOW - 24 * 3_600_000).toISOString(), NOW), 'ESTABLISHED');
  assert.equal(lifecycleStage(new Date(NOW - 29 * 86_400_000).toISOString(), NOW), 'ESTABLISHED');
  assert.equal(lifecycleStage(new Date(NOW - 30 * 86_400_000).toISOString(), NOW), 'MATURE');
  assert.equal(lifecycleStage(null, NOW), 'UNKNOWN');
  assert.equal(lifecycleStage('not-a-date', NOW), 'UNKNOWN');
});

test('screening: all pass; each threshold fails with its reason; nulls fail; age > 90d fails', () => {
  const ok = { reserve: 20_000, volumeH24: 10_000, marketCap: 100_000, uniqueTraders: 50, poolAgeDays: 10 };
  assert.deepEqual(screenToken(ok), { pass: true, reasons: [] });
  assert.match(screenToken({ ...ok, reserve: 9_999 }).reasons.join(' '), /reserve/);
  assert.match(screenToken({ ...ok, volumeH24: 4_999 }).reasons.join(' '), /volume/);
  assert.match(screenToken({ ...ok, marketCap: 49_999 }).reasons.join(' '), /market cap/);
  assert.match(screenToken({ ...ok, uniqueTraders: 19 }).reasons.join(' '), /unique traders/);
  assert.match(screenToken({ ...ok, poolAgeDays: 91 }).reasons.join(' '), /pool age/);
  assert.equal(screenToken({ ...ok, reserve: null }).pass, false);
});

test('holderTrendPct: (100000, 98000) → −2.0; first 0 → null', () => {
  assert.equal(holderTrendPct(100_000, 98_000), -2);
  assert.equal(holderTrendPct(0, 100), null);
});

// ------------------------------------------------------------ ranking
test('rankTokens: composite desc, then confidence, then reserve, nulls last, mint tiebreak', () => {
  const mk = (mint: string, composite: number | null, conf: number, reserve: number | null) => ({
    mint,
    composite,
    confidencePct: conf,
    facts: { totalReserveUsd: reserve },
  });
  const sorted = rankTokens([
    mk('m3', null, 90, 1_000_000),
    mk('m2', 70, 80, 500_000),
    mk('m1', 70, 90, 100_000),
    mk('m4', 70, 90, 900_000),
  ] as never[]);
  assert.deepEqual(sorted.map((t) => (t as { mint: string }).mint), ['m4', 'm1', 'm2', 'm3']);
});

test('detectSymbolDuplicates: same symbol on two mints flags both; null symbol ignored', () => {
  const dups = detectSymbolDuplicates([
    { mint: 'a', symbol: 'AAA' },
    { mint: 'b', symbol: 'BBB' },
    { mint: 'c', symbol: 'AAA' },
    { mint: 'd', symbol: null },
  ]);
  assert.deepEqual([...dups].sort(), ['a', 'c']);
});

// ------------------------------------------------- pipeline (stubbed)
// Fixtures mirror the live-verified response shapes (2026-12-02):
// price changes are strings; top-holder percentages are strings;
// holders_chart points are [ISO, count]; OHLCV candles are
// [unix ts, open, high, low, close, volume], newest first.
const MINT_A = 'AAA11111111111111111111111111111111111111111';
const MINT_B = 'BBB22222222222222222222222222222222222222222';
const MINT_C = 'CCC33333333333333333333333333333333333333333';

function poolAttrs(o: Record<string, unknown>): Record<string, unknown> {
  return o;
}

function trendingBody(): Record<string, unknown> {
  return {
    data: [
      {
        id: 'solana_PoolA1',
        type: 'pool',
        attributes: poolAttrs({
          address: 'PoolA1',
          name: 'AAA / SOL',
          pool_created_at: '2026-10-07T01:44:30Z',
          reserve_in_usd: 600_000,
          fdv_usd: 14_000_000,
          market_cap_usd: 14_000_000,
          price_change_percentage: { h1: '-4.7', h24: '108.1' },
          volume_usd: { h24: 10_900_000 },
          transactions: { h24: { buys: 47_000, sells: 37_000, buyers: 10_000, sellers: 9_000, unique_traders: 13_309 } },
        }),
        relationships: { base_token: { data: { id: `solana_${MINT_A}`, type: 'token' } } },
      },
      {
        id: 'solana_PoolA2',
        type: 'pool',
        attributes: poolAttrs({
          address: 'PoolA2',
          name: 'AAA / USDC',
          pool_created_at: '2026-11-01T00:00:00Z',
          reserve_in_usd: 200_000,
          fdv_usd: 14_200_000,
          market_cap_usd: 14_200_000,
          price_change_percentage: { h1: '2', h24: '50' },
          volume_usd: { h24: 2_000_000 },
          transactions: { h24: { buys: 5_000, sells: 4_000, unique_traders: 5_000 } },
        }),
        relationships: { base_token: { data: { id: `solana_${MINT_A}`, type: 'token' } } },
      },
      {
        id: 'solana_PoolB1',
        type: 'pool',
        attributes: poolAttrs({
          address: 'PoolB1',
          name: 'BBB / SOL',
          pool_created_at: '2026-12-01T10:00:00Z',
          reserve_in_usd: 30_000,
          fdv_usd: 90_000,
          market_cap_usd: 80_000,
          price_change_percentage: { h1: '3', h24: '20' },
          volume_usd: { h24: 8_000 },
          transactions: { h24: { buys: 100, sells: 80, unique_traders: 150 } },
        }),
        relationships: { base_token: { data: { id: `solana_${MINT_B}`, type: 'token' } } },
      },
      {
        id: 'solana_PoolC1',
        type: 'pool',
        attributes: poolAttrs({
          address: 'PoolC1',
          name: 'CCC / SOL',
          pool_created_at: '2026-11-22T00:00:00Z',
          reserve_in_usd: 5_000,
          fdv_usd: 60_000,
          market_cap_usd: 60_000,
          price_change_percentage: { h1: '1', h24: '5' },
          volume_usd: { h24: 6_000 },
          transactions: { h24: { buys: 50, sells: 40, unique_traders: 30 } },
        }),
        relationships: { base_token: { data: { id: `solana_${MINT_C}`, type: 'token' } } },
      },
    ],
    included: [
      { id: `solana_${MINT_A}`, type: 'token', attributes: { address: MINT_A, name: 'AAA Token', symbol: 'AAA' } },
      { id: `solana_${MINT_B}`, type: 'token', attributes: { address: MINT_B, name: 'BBB Token', symbol: 'BBB' } },
      { id: `solana_${MINT_C}`, type: 'token', attributes: { address: MINT_C, name: 'CCC Token', symbol: 'CCC' } },
    ],
  };
}

function tokenBody(mint: string, o: Record<string, unknown>): Record<string, unknown> {
  return { data: { id: `solana_${mint}`, type: 'token', attributes: o } };
}

function poolsBody(pools: Record<string, unknown>[]): Record<string, unknown> {
  return {
    data: pools.map((a, i) => ({
      id: `solana_pool${i}`,
      type: 'pool',
      attributes: a,
      relationships: {},
    })),
  };
}

function holdersBody(pcts: number[]): Record<string, unknown> {
  return {
    data: {
      id: 'x',
      type: 'top_holder',
      attributes: {
        last_updated_at: '2026-12-02T10:10:36.211Z',
        holders: pcts.map((p, i) => ({
          rank: i + 1,
          address: `Holder${i + 1}1111111111111111111111111111111111`,
          label: null,
          amount: '1000000',
          percentage: String(p),
          value: '1000',
        })),
      },
    },
  };
}

function chartBody(points: [string, number][]): Record<string, unknown> {
  return {
    data: {
      id: 'x',
      type: 'token_holders_snapshot',
      attributes: { token_holders_list: points },
    },
    meta: { token: 'x' },
  };
}

function ohlcvBody(candles: number[][]): Record<string, unknown> {
  return {
    data: {
      id: 'x',
      type: 'ohlcv_request_response',
      attributes: { ohlcv_list: candles },
    },
    meta: {},
  };
}

class StubTransport implements CoinGeckoTransport {
  constructor(private readonly routes: Map<string, unknown>) {}
  async get(path: string): Promise<{ status: number; body: unknown }> {
    const body = this.routes.get(path);
    if (body === undefined) throw new Error(`stub: no route for ${path}`);
    return { status: 200, body };
  }
}

function stubRoutes(): Map<string, unknown> {
  const routes = new Map<string, unknown>();
  routes.set('/onchain/networks/solana/trending_pools', trendingBody());
  routes.set(
    `/onchain/networks/solana/tokens/${MINT_A}`,
    tokenBody(MINT_A, {
      address: MINT_A, name: 'AAA Token', symbol: 'AAA', price_usd: 0.001,
      fdv_usd: 14_000_000, market_cap_usd: 14_000_000, total_reserve_in_usd: 1_400_000,
      volume_usd: { h24: '10900000' },
    }),
  );
  routes.set(
    `/onchain/networks/solana/tokens/${MINT_B}`,
    tokenBody(MINT_B, {
      address: MINT_B, name: 'BBB Token', symbol: 'BBB', price_usd: 0.0001,
      fdv_usd: 90_000, market_cap_usd: 80_000, total_reserve_in_usd: 30_000,
      volume_usd: { h24: '8000' },
    }),
  );
  routes.set(
    `/onchain/networks/solana/tokens/${MINT_C}`,
    tokenBody(MINT_C, {
      address: MINT_C, name: 'CCC Token', symbol: 'CCC', price_usd: 0.0002,
      fdv_usd: 70_000, market_cap_usd: 60_000, total_reserve_in_usd: 5_000,
      volume_usd: { h24: '6000' },
    }),
  );
  const poolA1 = (trendingBody().data as Record<string, unknown>[])[0].attributes as Record<string, unknown>;
  const poolA2 = (trendingBody().data as Record<string, unknown>[])[1].attributes as Record<string, unknown>;
  const poolB1 = (trendingBody().data as Record<string, unknown>[])[2].attributes as Record<string, unknown>;
  const poolC1 = (trendingBody().data as Record<string, unknown>[])[3].attributes as Record<string, unknown>;
  routes.set(`/onchain/networks/solana/tokens/${MINT_A}/pools`, poolsBody([poolA1, poolA2]));
  routes.set(`/onchain/networks/solana/tokens/${MINT_B}/pools`, poolsBody([poolB1]));
  routes.set(`/onchain/networks/solana/tokens/${MINT_C}/pools`, poolsBody([poolC1]));
  routes.set(`/onchain/networks/solana/tokens/${MINT_A}/top_holders`, holdersBody([10, 5, 4, 3, 2, 2, 1.5, 1, 0.8, 0.7]));
  routes.set(`/onchain/networks/solana/tokens/${MINT_B}/top_holders`, holdersBody([25, 10, 8, 5, 3, 2, 1, 0.5, 0.3, 0.2]));
  routes.set(`/onchain/networks/solana/tokens/${MINT_C}/top_holders`, holdersBody([15, 5, 4, 3, 2, 1, 0.5, 0.5, 0.3, 0.2]));
  routes.set(
    `/onchain/networks/solana/tokens/${MINT_A}/holders_chart`,
    chartBody([['2026-11-25T00:00:00Z', 100_000], ['2026-12-02T00:00:00Z', 98_000]]),
  );
  routes.set(
    `/onchain/networks/solana/tokens/${MINT_B}/holders_chart`,
    chartBody([['2026-11-25T00:00:00Z', 5_000], ['2026-12-02T00:00:00Z', 4_600]]),
  );
  routes.set(
    `/onchain/networks/solana/tokens/${MINT_C}/holders_chart`,
    chartBody([['2026-11-25T00:00:00Z', 1_000], ['2026-12-02T00:00:00Z', 1_100]]),
  );
  routes.set(
    '/onchain/networks/solana/pools/PoolA1/ohlcv/day',
    ohlcvBody([[1796169600, 0.0009, 0.0011, 0.0008, 0.001, 1_000_000]]),
  );
  routes.set(
    '/onchain/networks/solana/pools/PoolB1/ohlcv/day',
    ohlcvBody([[1796169600, 0.00012, 0.00013, 0.00009, 0.0001, 50_000]]),
  );
  routes.set(
    '/onchain/networks/solana/pools/PoolC1/ohlcv/day',
    ohlcvBody([[1796169600, 0.0002, 0.0003, 0.0001, 0.00025, 10_000]]),
  );
  return routes;
}

test('pipeline (stub): A ranks first (75.0, INVESTIGATE), B second (32.7, HIGH RISK), C screened out', async () => {
  const client = new CoinGeckoClient(new StubTransport(stubRoutes()));
  const { snapshot: snap } = await runRadar(client, { nowMs: NOW });
  assert.equal(snap.version, 1);
  assert.equal(snap.source, 'coingecko-pro');
  assert.equal(snap.mode, 'live');
  assert.deepEqual(snap.stats, {
    discoveredPools: 4,
    distinctTokens: 3,
    screenedOut: 1,
    scored: 2,
    apiCalls: 16,
  });
  assert.equal(snap.tokens.length, 2);
  const [a, b] = snap.tokens;
  // A: M 55 (one positive), L 100, H 65 → (55×15+100×20+65×20)/55 = 75.0
  assert.equal(a.symbol, 'AAA');
  assert.equal(a.composite, 75);
  assert.equal(a.coveragePct, 61.1);
  assert.equal(a.scoreStatus, 'PROVISIONAL');
  assert.equal(a.confidencePct, 100);
  assert.equal(a.confidenceBand, 'FULL');
  assert.equal(a.advice, 'INVESTIGATE');
  assert.equal(a.lifecycle, 'MATURE');
  assert.deepEqual(a.flags, []);
  // B: M 70 (both positive, candle capped), L 20, H 17.5 → 32.7
  assert.equal(b.symbol, 'BBB');
  assert.equal(b.composite, 32.7);
  assert.equal(b.coveragePct, 61.1);
  assert.equal(b.scoreStatus, 'PROVISIONAL');
  assert.equal(b.confidencePct, 100);
  assert.equal(b.advice, 'HIGH_RISK');
  assert.equal(b.lifecycle, 'ESTABLISHED');
  assert.deepEqual(b.flags, ['SINGLE_POOL']);
  // C screened out on reserve only.
  assert.equal(snap.screenedOut.length, 1);
  assert.equal(snap.screenedOut[0].mint, MINT_C);
  assert.deepEqual(snap.screenedOut[0].reasons, ['reserve $5,000 < $10,000']);
  // Snapshot validates.
  assert.deepEqual(validateSnapshot(snap), { ok: true, errors: [] });
});

test('pipeline (stub): evidence carries source + timestamp; missing lists the v0 NOT_COMPUTABLE reasons', async () => {
  const client = new CoinGeckoClient(new StubTransport(stubRoutes()));
  const { snapshot: snap } = await runRadar(client, { nowMs: NOW });
  const a = snap.tokens[0];
  const m = a.components.find((c) => c.key === 'M');
  assert.ok(m?.evidence.some((e) => e.includes('price_change h24=108.1%')));
  assert.ok(m?.evidence.some((e) => e.includes('/onchain/networks/solana/tokens/')));
  const l = a.components.find((c) => c.key === 'L');
  assert.ok(l?.evidence.some((e) => e.includes('total_reserve=')));
  const h = a.components.find((c) => c.key === 'H');
  assert.ok(h?.evidence.some((e) => e.includes('top10_sum=30%')));
  for (const key of ['O', 'D', 'A'] as const) {
    const c = a.components.find((x) => x.key === key);
    assert.equal(c?.status, 'NOT_COMPUTABLE');
    assert.equal(c?.score, null);
    assert.ok((c?.missing.length ?? 0) > 0);
  }
  const b = snap.tokens[1];
  const bm = b.components.find((c) => c.key === 'M');
  assert.match((bm?.missing ?? []).join(' '), /candle close<=open/);
});

test('pipeline (stub): --limit 1 returns only the top token', async () => {
  const client = new CoinGeckoClient(new StubTransport(stubRoutes()));
  const { snapshot: snap } = await runRadar(client, { nowMs: NOW, limit: 1 });
  assert.equal(snap.tokens.length, 1);
  assert.equal(snap.tokens[0].symbol, 'AAA');
});

test('pipeline (stub): discovery failure throws (no mock fallback)', async () => {
  const client = new CoinGeckoClient(new StubTransport(new Map()));
  await assert.rejects(() => runRadar(client, { nowMs: NOW }), /stub: no route/);
});

// ------------------------------------------------------- snapshot check
test('validateSnapshot: rejects bad version, bad advice, >8 tokens, out-of-range composite, score on NOT_COMPUTABLE, secret-like string', async () => {
  const client = new CoinGeckoClient(new StubTransport(stubRoutes()));
  const { snapshot: snap } = await runRadar(client, { nowMs: NOW });
  assert.deepEqual(validateSnapshot(snap), { ok: true, errors: [] });
  const badVersion = { ...snap, version: 2 };
  assert.equal(validateSnapshot(badVersion).ok, false);
  const badAdvice = JSON.parse(JSON.stringify(snap)) as typeof snap;
  (badAdvice.tokens[0] as unknown as Record<string, unknown>).advice = 'HOLD';
  assert.equal(validateSnapshot(badAdvice).ok, false);
  const tooMany = JSON.parse(JSON.stringify(snap)) as typeof snap;
  while (tooMany.tokens.length < 9) tooMany.tokens.push(JSON.parse(JSON.stringify(tooMany.tokens[0])));
  assert.equal(validateSnapshot(tooMany).ok, false);
  const badComposite = JSON.parse(JSON.stringify(snap)) as typeof snap;
  (badComposite.tokens[0] as unknown as Record<string, unknown>).composite = 150;
  assert.equal(validateSnapshot(badComposite).ok, false);
  const badScore = JSON.parse(JSON.stringify(snap)) as typeof snap;
  const comp = (badScore.tokens[0] as unknown as Record<string, unknown>).components as Record<string, unknown>[];
  const nc = comp.find((c) => c.status === 'NOT_COMPUTABLE') as Record<string, unknown>;
  nc.score = 50;
  assert.equal(validateSnapshot(badScore).ok, false);
  const secret = JSON.parse(JSON.stringify(snap)) as typeof snap;
  // Constructed dynamically (not as one literal) so this repo's own
  // secret scanner — which scans this test file — does not flag the
  // test value itself. The runtime value still carries the canary
  // prefix and must trip the snapshot validator.
  (secret.tokens[0] as unknown as Record<string, unknown>).symbol = 'CG-' + 'abcdefgh1234';
  assert.equal(validateSnapshot(secret).ok, false);
});

// ------------------------------------------------------------ CLI args
test('parseArgs: --limit clamps to 1–8; --json and --help parsed', () => {
  assert.equal(parseArgs(['--limit', '20']).limit, 8);
  assert.equal(parseArgs(['--limit', '0']).limit, 1);
  assert.equal(parseArgs(['--limit', '3']).limit, 3);
  assert.equal(parseArgs([]).limit, 8);
  assert.equal(parseArgs(['--json']).json, true);
  assert.equal(parseArgs(['--help']).help, true);
});
