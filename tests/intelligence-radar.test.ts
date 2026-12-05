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
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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
import { runRadar, discoverCandidates, buildCyclePayload } from '../src/intelligence/radar';
import { readCheckpoint, checkpointPath, writeCheckpoint, CheckpointV3 } from '../src/intelligence/discovery-checkpoint';
import { fetchNewPools } from '../src/intelligence/fetch';
import { validateSnapshot } from '../src/intelligence/snapshot';
import { snapshotRowsForRun } from '../src/intelligence/snapshots';
import { parseArgs, runRadarCommand, generateRunId } from '../src/intelligence/cli';
import { QuotaGuard, type QuotaCheck } from '../src/analysis/quota';
import { QuotaStore } from '../src/analysis/quota-store';
import { findCycle, LOCK_GUARD_ENV, validatePayload } from '../src/intelligence/history';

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

/**
 * P2-4 trades fixture: 3 buys from 3 distinct wallets + 1 sell.
 * Features: uniqueBuyers 3, buySellRatio 0.75, top-3 concentration
 * 100% of buy volume, 4 trades, $65 volume.
 */
function tradesBody(): Record<string, unknown> {
  const trade = (i: number, kind: 'buy' | 'sell', wallet: string, vol: string): Record<string, unknown> => ({
    id: `solana_1_${i}`,
    type: 'trade',
    attributes: {
      block_number: 1000 + i,
      block_timestamp: '2026-12-02T10:00:00Z',
      tx_hash: `hash${i}`,
      tx_from_address: wallet,
      kind,
      from_token_address: 'So11111111111111111111111111111111111111112',
      to_token_address: 'TokenMint11111111111111111111111111111111',
      from_token_amount: '1',
      to_token_amount: '100',
      price_from_in_usd: '64',
      price_to_in_usd: '0.001',
      volume_in_usd: vol,
    },
  });
  return {
    data: [
      trade(1, 'buy', 'BuyerA111111111111111111111111111111111', '10'),
      trade(2, 'buy', 'BuyerB111111111111111111111111111111111', '20'),
      trade(3, 'buy', 'BuyerC111111111111111111111111111111111', '30'),
      trade(4, 'sell', 'SellerD11111111111111111111111111111111', '5'),
    ],
  };
}

/**
 * Route key with serialized params (v1.1 §6.1): the stub must
 * distinguish page=1 from page=2 for pagination tests. Routes
 * registered under a plain path still match any params (fallback),
 * so existing fixtures keep working unchanged.
 */
function routeKey(path: string, params: Record<string, string>): string {
  const sorted = Object.fromEntries(
    Object.entries(params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return `${path}?${JSON.stringify(sorted)}`;
}

class StubTransport implements CoinGeckoTransport {
  /** Every path requested, in call order (for allocation assertions). */
  readonly requested: string[] = [];
  constructor(private readonly routes: Map<string, unknown>) {}
  async get(path: string, params: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
    this.requested.push(path);
    // Use has() — a route registered with a null body is a real route
    // (T2 tests a null response body); ?? would mistake it for missing.
    const key = routeKey(path, params);
    const body = this.routes.has(key) ? this.routes.get(key) : this.routes.get(path);
    if (body === undefined) throw new Error(`stub: no route for ${path}`);
    return { status: 200, body };
  }
}

function stubRoutes(): Map<string, unknown> {
  const routes = new Map<string, unknown>();
  routes.set('/onchain/networks/solana/trending_pools', trendingBody());
  // MVP-P0-1: new_pools returns no new pools in the baseline fixture
  // (both sources succeed; the pipeline scores are unchanged).
  routes.set('/onchain/networks/solana/new_pools', { data: [], included: [] });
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
  // P2-4: latest trades, one page per token (the Opportunity inputs).
  routes.set('/onchain/networks/solana/pools/PoolA1/trades', tradesBody());
  routes.set('/onchain/networks/solana/pools/PoolB1/trades', tradesBody());
  routes.set('/onchain/networks/solana/pools/PoolC1/trades', tradesBody());
  return routes;
}

test('pipeline (stub): A ranks first (75.0, INVESTIGATE), C second (41.9, HIGH_RISK, promoted full), B third (32.7, HIGH_RISK)', async () => {
  const client = new CoinGeckoClient(new StubTransport(stubRoutes()));
  const { snapshot: snap } = await runRadar(client, { nowMs: NOW });
  assert.equal(snap.version, 1);
  assert.equal(snap.source, 'coingecko-pro');
  assert.equal(snap.mode, 'live');
  assert.deepEqual(snap.stats, {
    discoveredPools: 4,
    distinctTokens: 3,
    // C is no longer screened out: it is top-10 trending (rank 4),
    // so the trending-coverage rule scores it instead.
    screenedOut: 0,
    scored: 3,
    // MVP-P0-1: runRadar now makes one extra discovery call
    // (fetchNewPools page 1, empty in this fixture) — 16 → 17.
    // P2-4: +1 latest-trades call per token (3 tokens) — 17 → 20.
    // Promotion (owner 2026-12-05): +3 calls for the light token
    // (top_holders + holders_chart + pool trades) — 20 → 23.
    apiCalls: 23,
    discoveredPoolsTrending: 4,
    discoveredPoolsNew: 0,
    droppedCandidates: 0,
    newPoolsCalls: 1,
    discoverySources: ['trending_pools', 'new_pools'],
    discoveryWarnings: [],
  });
  assert.equal(snap.tokens.length, 3);
  const [a, c, b] = snap.tokens;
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
  // C: the full path screened it out (reserve $5,000 < $10,000), but
  // it is top-10 trending (rank 4), so the trending-coverage rule
  // scores it — and the promotion (owner 2026-12-05) fetches
  // top_holders + holders_chart + pool trades, so C is scored
  // 'full' (no RPC in this stub, so no Safety). M 70 (both
  // positive, candle capped), L 0 (reserve < 10k), H 62.8
  // (top-10 31.5%) → (70×15 + 0×20 + 62.8×20)/55 = 41.9.
  // Opportunity: age 10 + holderGrowth 60 (1,000→1,100) +
  // uniqueBuyers 0 (3 buyers) + buySellRatio 100 (3 buys / 1 sell)
  // + trending 100 → (10×15 + 60×20 + 0×15 + 100×10 + 100×5)/65
  // = 43.8, confidence 65/100.
  assert.equal(c.symbol, 'CCC');
  assert.equal(c.scoring, 'full');
  assert.equal(c.composite, 41.9);
  assert.equal(c.coveragePct, 61.1);
  assert.equal(c.confidencePct, 60);
  assert.equal(c.confidenceBand, 'LOW_CONFIDENCE');
  assert.equal(c.advice, 'HIGH_RISK');
  assert.ok(c.flags.includes('TRENDING_LIGHT'));
  assert.ok(c.flags.includes('SINGLE_POOL'));
  assert.ok(c.missing.some((m) => m.includes('promoted to full')));
  assert.ok(c.missing.some((m) => m.includes('v0 screen would fail')));
  assert.equal(c.opportunity?.score, 43.8);
  assert.equal(c.opportunity?.confidence, 65);
  assert.equal(c.safety, undefined);
  assert.equal(snap.screenedOut.length, 0);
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
  const b = snap.tokens.find((t) => t.symbol === 'BBB');
  assert.ok(b !== undefined);
  const bm = b.components.find((c) => c.key === 'M');
  assert.match((bm?.missing ?? []).join(' '), /candle close<=open/);
});

test('pipeline (stub): candle evidence cites the OHLCV endpoint, not the token pools endpoint (F-11)', async () => {
  const client = new CoinGeckoClient(new StubTransport(stubRoutes()));
  const { snapshot: snap } = await runRadar(client, { nowMs: NOW });
  // Looked up by symbol: the ranking order changed when the light
  // token was promoted (owner 2026-12-05) — A and B are no longer
  // indices 0 and 1.
  const bySymbol = new Map(snap.tokens.map((t) => [t.symbol, t]));
  for (const [token, pool] of [[bySymbol.get('AAA'), 'PoolA1'], [bySymbol.get('BBB'), 'PoolB1']] as const) {
    assert.ok(token !== undefined);
    const m = token.components.find((c) => c.key === 'M');
    const candleLines = (m?.evidence ?? []).filter((e) => e.includes('candle'));
    assert.equal(candleLines.length, 1, `${token.symbol}: exactly one candle evidence line`);
    assert.ok(
      candleLines[0].includes(`/onchain/networks/solana/pools/${pool}/ohlcv/day`),
      `${token.symbol}: candle line cites the OHLCV endpoint: ${candleLines[0]}`,
    );
    assert.ok(!candleLines[0].includes('/tokens/'), `${token.symbol}: candle line must not cite the token pools endpoint`);
    // The price-change lines still cite the pools endpoint (their values
    // come from /pools) — the fix must be scoped to the candle line only.
    const priceLines = (m?.evidence ?? []).filter((e) => e.includes('price_change'));
    assert.ok(priceLines.length > 0, `${token.symbol}: price_change lines present`);
    assert.ok(priceLines.every((e) => e.includes('/onchain/networks/solana/tokens/')), `${token.symbol}: price lines cite the pools endpoint`);
  }
});

test('pipeline (stub): exactly one holder_trend_7d row per token, sourced from holders_chart (F-11)', async () => {
  const client = new CoinGeckoClient(new StubTransport(stubRoutes()));
  const { snapshot: snap } = await runRadar(client, { nowMs: NOW });
  for (const token of snap.tokens) {
    // Light-scored tokens have no holders_chart (H is NOT_COMPUTABLE)
    // — they carry zero holder_trend_7d rows, not one.
    const rows = token.components.flatMap((c) => c.evidence).filter((e) => e.includes('holder_trend_7d'));
    if (token.scoring === 'light') {
      assert.equal(rows.length, 0, `${token.symbol}: light token has no holder_trend_7d row`);
      continue;
    }
    assert.equal(rows.length, 1, `${token.symbol}: exactly one holder_trend_7d row`);
    assert.ok(rows[0].includes('/holders_chart'), `${token.symbol}: trend row cites holders_chart: ${rows[0]}`);
    assert.ok(!rows[0].includes('/top_holders'), `${token.symbol}: trend row must not cite top_holders`);
  }
});

test('pipeline (stub): scores unchanged by the F-11 provenance fix', async () => {
  const client = new CoinGeckoClient(new StubTransport(stubRoutes()));
  const { snapshot: snap } = await runRadar(client, { nowMs: NOW });
  const bySymbol = new Map(snap.tokens.map((t) => [t.symbol, t]));
  const a = bySymbol.get('AAA');
  const b = bySymbol.get('BBB');
  assert.ok(a !== undefined && b !== undefined);
  // Same expected values as before the fix (ranking test above).
  assert.equal(a.composite, 75);
  assert.equal(a.coveragePct, 61.1);
  assert.equal(a.advice, 'INVESTIGATE');
  assert.equal(b.composite, 32.7);
  assert.equal(b.coveragePct, 61.1);
  assert.equal(b.advice, 'HIGH_RISK');
});

test('scoreHolder: no holder_trend_7d evidence row, score unchanged (F-11)', () => {
  const flat = scoreHolder({ top10Sum: 20, top1Pct: 5, holderTrend7dPct: 10, source: 's', timestamp: 't' });
  assert.equal(flat.score, 80);
  assert.ok(!flat.evidence.some((e) => e.includes('holder_trend_7d')));
  const down = scoreHolder({ top10Sum: 20, top1Pct: 5, holderTrend7dPct: -6, source: 's', timestamp: 't' });
  assert.equal(down.score, 70);
  assert.ok(!down.evidence.some((e) => e.includes('holder_trend_7d=')));
  assert.ok(down.evidence.some((e) => e.includes('penalty')));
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
test('validateSnapshot: rejects bad version, bad advice, >18 tokens, out-of-range composite, score on NOT_COMPUTABLE, secret-like string', async () => {
  const client = new CoinGeckoClient(new StubTransport(stubRoutes()));
  const { snapshot: snap } = await runRadar(client, { nowMs: NOW });
  assert.deepEqual(validateSnapshot(snap), { ok: true, errors: [] });
  const badVersion = { ...snap, version: 2 };
  assert.equal(validateSnapshot(badVersion).ok, false);
  const badAdvice = JSON.parse(JSON.stringify(snap)) as typeof snap;
  (badAdvice.tokens[0] as unknown as Record<string, unknown>).advice = 'HOLD';
  assert.equal(validateSnapshot(badAdvice).ok, false);
  const tooMany = JSON.parse(JSON.stringify(snap)) as typeof snap;
  // Cap is MAX_SNAPSHOT_TOKENS (18 = 8 full slots + 10 trending
  // ranks, owner 2026-12-05 trending coverage).
  while (tooMany.tokens.length < 19) tooMany.tokens.push(JSON.parse(JSON.stringify(tooMany.tokens[0])));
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

// ------------------------------------------------ MVP-P0-1 Phase 1
// Fixture helpers for the discovery tests (T1–T5, T5b–T5e, T25–T28,
// T34). All mints are deterministic 44-char strings built from
// fixed 6-char tags (same length, so no tag is a prefix of another
// once padded with '1').
function mkMint(tag: string): string {
  return (tag + '1'.repeat(44)).slice(0, 44);
}

interface FixtureToken {
  mint: string;
  symbol: string;
  poolAddress: string;
  createdAt: string | null;
  reserve?: number;
  mcap?: number;
  volume?: number;
  traders?: number;
}

function fixtureToken(tag: string, poolAddress: string, createdAt: string | null, overrides: Partial<FixtureToken> = {}): FixtureToken {
  return { mint: mkMint(tag), symbol: tag, poolAddress, createdAt, ...overrides };
}

/** One JSON:API discovery entry (pool item + included token). */
function discoveryEntry(t: FixtureToken): { item: Record<string, unknown>; included: Record<string, unknown> } {
  return {
    item: {
      id: `solana_${t.poolAddress}`,
      type: 'pool',
      attributes: {
        address: t.poolAddress,
        name: `${t.symbol} / SOL`,
        pool_created_at: t.createdAt,
        reserve_in_usd: t.reserve ?? 600_000,
        fdv_usd: (t.mcap ?? 1_000_000) * 1.4,
        market_cap_usd: t.mcap ?? 1_000_000,
        price_change_percentage: { h1: '2', h24: '10' },
        volume_usd: { h24: t.volume ?? 100_000 },
        transactions: { h24: { buys: 1000, sells: 800, unique_traders: t.traders ?? 500 } },
      },
      relationships: { base_token: { data: { id: `solana_${t.mint}`, type: 'token' } } },
    },
    included: {
      id: `solana_${t.mint}`,
      type: 'token',
      attributes: { address: t.mint, name: `${t.symbol} Token`, symbol: t.symbol },
    },
  };
}

/** A JSON:API discovery body ({data, included}) for a list of pools. */
function discoveryBody(tokens: FixtureToken[]): Record<string, unknown> {
  const entries = tokens.map(discoveryEntry);
  return { data: entries.map((e) => e.item), included: entries.map((e) => e.included) };
}

function emptyDiscoveryBody(): Record<string, unknown> {
  return { data: [], included: [] };
}

/**
 * Register the five per-token routes for a fixture token, with
 * screening-passing values (reserve $600k, mcap $1M, volume $100k,
 * 500 traders, pool age ≤ 90d). `extraPools` adds more pool attrs to
 * the pools route (T34); the OHLCV route is registered for
 * t.poolAddress, which the caller must make the largest-reserve pool.
 */
function addTokenRoutes(routes: Map<string, unknown>, t: FixtureToken, extraPools: Record<string, unknown>[] = []): void {
  routes.set(`/onchain/networks/solana/tokens/${t.mint}`, tokenBody(t.mint, {
    address: t.mint,
    name: `${t.symbol} Token`,
    symbol: t.symbol,
    price_usd: 0.001,
    fdv_usd: (t.mcap ?? 1_000_000) * 1.4,
    market_cap_usd: t.mcap ?? 1_000_000,
    total_reserve_in_usd: t.reserve ?? 600_000,
    volume_usd: { h24: String(t.volume ?? 100_000) },
  }));
  const poolAttrs = discoveryEntry(t).item.attributes as Record<string, unknown>;
  routes.set(`/onchain/networks/solana/tokens/${t.mint}/pools`, poolsBody([poolAttrs, ...extraPools]));
  routes.set(`/onchain/networks/solana/tokens/${t.mint}/top_holders`, holdersBody([10, 5, 4, 3, 2, 2, 1.5, 1, 0.8, 0.7]));
  routes.set(`/onchain/networks/solana/tokens/${t.mint}/holders_chart`, chartBody([['2026-11-25T00:00:00Z', 100_000], ['2026-12-02T00:00:00Z', 98_000]]));
  routes.set(`/onchain/networks/solana/pools/${t.poolAddress}/ohlcv/day`, ohlcvBody([[1796169600, 0.0009, 0.0011, 0.0008, 0.001, 1_000_000]]));
  // P2-4: latest trades, one page per token (the Opportunity inputs).
  routes.set(`/onchain/networks/solana/pools/${t.poolAddress}/trades`, tradesBody());
  // First-5-minutes capture (young tokens): the full path attempts it
  // when the pool is < 10 min old. Without this route the capture
  // fails and the token scores 'light' (the full signal set did not
  // land) — the T5 NEW tokens are 1-4 min old, so they need it.
  routes.set(`/onchain/networks/solana/pools/${t.poolAddress}/trades/range`, tradesBody());
}

/** Token-detail paths fetched, in order (the selection order). */
function fetchedMints(transport: StubTransport): string[] {
  return transport.requested
    .filter((p) => /^\/onchain\/networks\/solana\/tokens\/[^/]+$/.test(p))
    .map((p) => p.split('/').pop() as string);
}

test('T1: fetchNewPools parses JSON:API (data + included, solana_ mint, pool_created_at, dex ignored; page param flows)', async () => {
  const routes = new Map<string, unknown>();
  const m1 = mkMint('T1M001');
  const m2 = mkMint('T1M002');
  const page1 = discoveryBody([
    fixtureToken('T1M001', 'PoolT1A001', '2026-12-02T10:20:00Z'),
    fixtureToken('T1M002', 'PoolT1B001', '2026-12-02T10:15:00Z'),
  ]);
  // A dex relationship is present on one pool — the fetcher ignores it.
  const page1Data = page1.data as Record<string, unknown>[];
  page1Data[0].relationships = {
    base_token: { data: { id: `solana_${m1}`, type: 'token' } },
    dex: { data: { id: 'raydium', type: 'dex' } },
  };
  routes.set(routeKey('/onchain/networks/solana/new_pools', { include: 'base_token', page: '1' }), page1);
  const page2 = discoveryBody([fixtureToken('T1M003', 'PoolT1C001', '2026-12-02T10:10:00Z')]);
  routes.set(routeKey('/onchain/networks/solana/new_pools', { include: 'base_token', page: '2' }), page2);
  const client = new CoinGeckoClient(new StubTransport(routes));

  const r1 = await fetchNewPools(client);
  assert.equal(r1.data.length, 2);
  assert.equal(r1.data[0].mint, m1);
  assert.equal(r1.data[0].symbol, 'T1M001');
  assert.equal(r1.data[0].name, 'T1M001 Token');
  assert.equal(r1.data[0].discoverySource, 'new_pools');
  assert.equal(r1.data[0].discoveryPool.createdAt, '2026-12-02T10:20:00Z');
  assert.equal(r1.data[0].discoveryPool.address, 'PoolT1A001');
  assert.equal(r1.data[1].mint, m2);
  assert.equal(r1.data[1].discoveryPool.createdAt, '2026-12-02T10:15:00Z');
  assert.ok(!Number.isNaN(Date.parse(r1.fetchedAt))); // receipt time set

  // The page parameter reaches the transport (keyed page-2 route hit).
  const r2 = await fetchNewPools(client, { page: '2' });
  assert.equal(r2.data.length, 1);
  assert.equal(r2.data[0].symbol, 'T1M003');
});

test('T1b: discovery carries the token logo (sanitized); placeholder and foreign hosts become null', async () => {
  const routes = new Map<string, unknown>();
  const body = discoveryBody([
    fixtureToken('T1L001', 'PoolT1L001', '2026-12-02T10:20:00Z'),
    fixtureToken('T1L002', 'PoolT1L002', '2026-12-02T10:15:00Z'),
    fixtureToken('T1L003', 'PoolT1L003', '2026-12-02T10:10:00Z'),
  ]);
  const inc = body.included as { attributes: Record<string, unknown> }[];
  inc[0].attributes.image_url = 'https://assets.geckoterminal.com/t1l001.png';
  inc[1].attributes.image_url = 'missing.png';
  inc[2].attributes.image_url = 'https://evil.example/x.png';
  routes.set(routeKey('/onchain/networks/solana/new_pools', { include: 'base_token', page: '1' }), body);
  const r = await fetchNewPools(new CoinGeckoClient(new StubTransport(routes)));
  assert.deepEqual(r.data.map((c) => c.imageUrl), ['https://assets.geckoterminal.com/t1l001.png', null, null]);
});

test('T2: fetchNewPools unknown shape → items skipped; empty data → []; null body → []', async () => {
  const routes = new Map<string, unknown>();
  const good = fixtureToken('T2M002', 'PoolT2B001', '2026-12-02T10:20:00Z');
  const goodBody = discoveryBody([good]);
  const body = {
    data: [
      // No relationships → no mint → skipped.
      { id: 'solana_X1', type: 'pool', attributes: { address: 'PoolX1', name: 'XXX / SOL', pool_created_at: '2026-12-02T10:20:00Z' } },
      // Non-record item → skipped.
      'not-a-record',
      // Pool without an address → skipped.
      { id: 'solana_X2', type: 'pool', attributes: { name: 'YYY / SOL', pool_created_at: '2026-12-02T10:20:00Z' }, relationships: { base_token: { data: { id: `solana_${mkMint('T2M001')}`, type: 'token' } } } },
      ...(goodBody.data as Record<string, unknown>[]),
    ],
    included: goodBody.included,
  };
  routes.set(routeKey('/onchain/networks/solana/new_pools', { include: 'base_token', page: '1' }), body);
  routes.set(routeKey('/onchain/networks/solana/new_pools', { include: 'base_token', page: '2' }), { data: [], included: [] });
  routes.set(routeKey('/onchain/networks/solana/new_pools', { include: 'base_token', page: '3' }), null);
  const client = new CoinGeckoClient(new StubTransport(routes));

  const r1 = await fetchNewPools(client);
  assert.equal(r1.data.length, 1);
  assert.equal(r1.data[0].mint, good.mint);
  assert.deepEqual(await fetchNewPools(client, { page: '2' }).then((r) => r.data), []);
  assert.deepEqual(await fetchNewPools(client, { page: '3' }).then((r) => r.data), []);
});

test('T3: merge — mint in both sources appears once, new_pools wins, alsoInOtherSource set', async () => {
  const routes = new Map<string, unknown>();
  const m = mkMint('T3M001');
  routes.set('/onchain/networks/solana/trending_pools', discoveryBody([
    fixtureToken('T3M001', 'PoolT3T001', '2026-12-02T09:00:00Z'),
    fixtureToken('T3M002', 'PoolT3T002', '2026-12-02T09:30:00Z'),
  ]));
  routes.set('/onchain/networks/solana/new_pools', discoveryBody([
    fixtureToken('T3M001', 'PoolT3N001', '2026-12-02T10:20:00Z'),
  ]));
  const client = new CoinGeckoClient(new StubTransport(routes));
  const d = await discoverCandidates(client);

  const found = d.candidates.filter((c) => c.mint === m);
  assert.equal(found.length, 1);
  assert.equal(found[0].discoverySource, 'new_pools');
  assert.equal(found[0].alsoInOtherSource, true);
  // D-2b option (a): the retained pool is the oldest among new_pools
  // pools ONLY — the older 09:00 trending pool does not win.
  assert.equal(found[0].discoveryPool.address, 'PoolT3N001');
  assert.equal(found[0].discoveryPool.createdAt, '2026-12-02T10:20:00Z');
  assert.equal(found[0].discoveryPoolAddress, 'PoolT3N001');
  assert.ok(!Number.isNaN(Date.parse(found[0].discoveryFetchedAt ?? '')));
  assert.equal(found[0].firstSeenAt, found[0].discoveryFetchedAt);
  // Distinct mints: 2 (m + T3M002); both fit in 8 slots.
  assert.equal(d.candidates.length, 2);
  assert.equal(d.droppedCandidates.length, 0);
  assert.equal(d.discoveredPoolsTrending, 2);
  assert.equal(d.discoveredPoolsNew, 1);
  assert.equal(d.newPoolsCalls, 1);
  assert.deepEqual(d.discoverySources, ['trending_pools', 'new_pools']);
  assert.deepEqual(d.discoveryWarnings, []);
});

test('T4: merge — two pools for one mint in new_pools → one candidate, oldest pool retained', async () => {
  const routes = new Map<string, unknown>();
  const m = mkMint('T4M001');
  routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
  routes.set('/onchain/networks/solana/new_pools', discoveryBody([
    fixtureToken('T4M001', 'PoolT4P2', '2026-12-02T10:05:00Z'),
    fixtureToken('T4M001', 'PoolT4P1', '2026-12-02T10:00:00Z'),
    fixtureToken('T4M002', 'PoolT4P3', '2026-12-02T10:03:00Z'),
  ]));
  const client = new CoinGeckoClient(new StubTransport(routes));
  const d = await discoverCandidates(client);

  const found = d.candidates.filter((c) => c.mint === m);
  assert.equal(found.length, 1);
  assert.equal(found[0].discoveryPool.address, 'PoolT4P1');
  assert.equal(found[0].discoveryPool.createdAt, '2026-12-02T10:00:00Z');
  assert.equal(d.candidates.length, 2);
  assert.equal(d.droppedCandidates.length, 0);
});

test('T5: allocation MVP-P0-1-SLOT — 12 new + 7 trending → 4 newest new + 4 top trending, 11 dropped (slot-cap)', async () => {
  const routes = new Map<string, unknown>();
  // NEW mints N01..N12, createdAt 10:18..10:29 (newest 4: N09..N12).
  const newTokens: FixtureToken[] = [];
  for (let i = 1; i <= 12; i++) {
    const tag = `T5N${String(i).padStart(3, '0')}`;
    newTokens.push(fixtureToken(tag, `Pool${tag}01`, `2026-12-02T10:${String(17 + i).padStart(2, '0')}:00Z`));
  }
  // TRENDING-only mints T01..T07, API order T01 first.
  const trendingTokens: FixtureToken[] = [];
  for (let i = 1; i <= 7; i++) {
    const tag = `T5T${String(i).padStart(3, '0')}`;
    trendingTokens.push(fixtureToken(tag, `Pool${tag}01`, '2026-12-02T09:00:00Z'));
  }
  routes.set('/onchain/networks/solana/trending_pools', discoveryBody(trendingTokens));
  routes.set('/onchain/networks/solana/new_pools', discoveryBody(newTokens));
  for (const t of [...newTokens, ...trendingTokens]) addTokenRoutes(routes, t);
  const transport = new StubTransport(routes);
  const client = new CoinGeckoClient(transport);
  const run = await runRadar(client, { nowMs: NOW });

  const n = (tag: string): string => mkMint(tag);
  // NEW-selected in NEW order (descending), then TRENDING in API order.
  assert.deepEqual(fetchedMints(transport), [
    n('T5N012'), n('T5N011'), n('T5N010'), n('T5N009'),
    n('T5T001'), n('T5T002'), n('T5T003'), n('T5T004'),
  ]);
  assert.equal(run.snapshot.tokens.length, 11);
  // The snapshot is score-ranked (rankTokens: composite desc, then
  // mint asc) — with identical fixture values the four NEW tokens tie
  // and fall back to mint order. The SELECTION order is proven by the
  // fetched paths above; here only the selected SET matters — plus
  // the 3 remaining trending tokens (T05–T07), scored via the
  // trending-coverage rule and PROMOTED to full by the stub's
  // holder/chart/trades routes (owner 2026-12-05).
  assert.deepEqual(
    [...run.snapshot.tokens.map((t) => t.mint)].sort(),
    [
      n('T5N012'), n('T5N011'), n('T5N010'), n('T5N009'),
      n('T5T001'), n('T5T002'), n('T5T003'), n('T5T004'),
      n('T5T005'), n('T5T006'), n('T5T007'),
    ].sort(),
  );
  const light = run.snapshot.tokens.filter((t) => t.scoring === 'light');
  assert.deepEqual(light, []);
  const promoted = run.snapshot.tokens.filter((t) => t.scoring === 'full' && t.flags.includes('TRENDING_LIGHT'));
  assert.deepEqual(
    promoted.map((t) => t.mint).sort(),
    [n('T5T005'), n('T5T006'), n('T5T007')].sort(),
  );
  assert.ok(promoted.every((t) => t.missing.some((m) => m.includes('promoted to full'))));
  assert.deepEqual(validateSnapshot(run.snapshot), { ok: true, errors: [] });
  const dropped = run.snapshot.droppedCandidates ?? [];
  assert.equal(dropped.length, 11);
  assert.ok(dropped.every((d) => d.reason === 'slot-cap'));
  assert.deepEqual(
    dropped.map((d) => d.mint),
    [n('T5N008'), n('T5N007'), n('T5N006'), n('T5N005'), n('T5N004'), n('T5N003'), n('T5N002'), n('T5N001'), n('T5T005'), n('T5T006'), n('T5T007')],
  );
  // NEW drops in NEW order, then TRENDING drops in API order.
  assert.equal(dropped[0].discoverySource, 'new_pools');
  assert.equal(dropped[10].discoverySource, 'trending_pools');
  assert.deepEqual(run.snapshot.stats, {
    discoveredPools: 19,
    distinctTokens: 19,
    screenedOut: 0,
    // 8 full-scored + 3 trending-light (T05–T07).
    scored: 11,
    // 2 discovery calls + 8 tokens × 6 calls (P2-4 adds latest trades)
    // + 4 first-5-min range calls (the 4 selected NEW tokens were
    // created 10:26-10:29, i.e. < 10 min old at the 10:30 run).
    // Promotion (owner 2026-12-05): +3 calls per promoted token
    // (top_holders + holders_chart + pool trades) × 3 tokens.
    apiCalls: 63,
    discoveredPoolsTrending: 7,
    discoveredPoolsNew: 12,
    droppedCandidates: 11,
    newPoolsCalls: 1,
    discoverySources: ['trending_pools', 'new_pools'],
    discoveryWarnings: [],
  });
});

test('T5b: fill — 2 new + 10 trending → 2 new + 6 trending; 10 new + 1 trending → 7 new + 1 trending', async () => {
  const n = (tag: string): string => mkMint(tag);

  // Case (a): 2 new + 10 trending.
  {
    const routes = new Map<string, unknown>();
    const newTokens = [
      fixtureToken('T5B101', 'PoolT5B10101', '2026-12-02T10:28:00Z'),
      fixtureToken('T5B102', 'PoolT5B10201', '2026-12-02T10:29:00Z'),
    ];
    const trendingTokens: FixtureToken[] = [];
    for (let i = 1; i <= 10; i++) {
      const tag = `T5B2${String(i).padStart(2, '0')}`;
      trendingTokens.push(fixtureToken(tag, `Pool${tag}01`, '2026-12-02T09:00:00Z'));
    }
    routes.set('/onchain/networks/solana/trending_pools', discoveryBody(trendingTokens));
    routes.set('/onchain/networks/solana/new_pools', discoveryBody(newTokens));
    for (const t of [...newTokens, ...trendingTokens]) addTokenRoutes(routes, t);
    const transport = new StubTransport(routes);
    const run = await runRadar(new CoinGeckoClient(transport), { nowMs: NOW });
    assert.deepEqual(fetchedMints(transport), [
      n('T5B102'), n('T5B101'),
      n('T5B201'), n('T5B202'), n('T5B203'), n('T5B204'), n('T5B205'), n('T5B206'),
    ]);
    const dropped = run.snapshot.droppedCandidates ?? [];
    assert.equal(dropped.length, 4);
    assert.deepEqual(dropped.map((d) => d.mint), [n('T5B207'), n('T5B208'), n('T5B209'), n('T5B210')]);
    assert.equal(run.snapshot.stats.discoveredPools, 12);
    assert.equal(run.snapshot.stats.distinctTokens, 12);
  }

  // Case (b): 10 new + 1 trending.
  {
    const routes = new Map<string, unknown>();
    const newTokens: FixtureToken[] = [];
    for (let i = 1; i <= 10; i++) {
      const tag = `T5B3${String(i).padStart(2, '0')}`;
      newTokens.push(fixtureToken(tag, `Pool${tag}01`, `2026-12-02T10:${String(19 + i).padStart(2, '0')}:00Z`));
    }
    const trendingTokens = [fixtureToken('T5B401', 'PoolT5B40101', '2026-12-02T09:00:00Z')];
    routes.set('/onchain/networks/solana/trending_pools', discoveryBody(trendingTokens));
    routes.set('/onchain/networks/solana/new_pools', discoveryBody(newTokens));
    for (const t of [...newTokens, ...trendingTokens]) addTokenRoutes(routes, t);
    const transport = new StubTransport(routes);
    const run = await runRadar(new CoinGeckoClient(transport), { nowMs: NOW });
    assert.deepEqual(fetchedMints(transport), [
      n('T5B310'), n('T5B309'), n('T5B308'), n('T5B307'), n('T5B306'), n('T5B305'), n('T5B304'),
      n('T5B401'),
    ]);
    const dropped = run.snapshot.droppedCandidates ?? [];
    assert.equal(dropped.length, 3);
    assert.deepEqual(dropped.map((d) => d.mint), [n('T5B303'), n('T5B302'), n('T5B301')]);
    assert.equal(run.snapshot.stats.discoveredPools, 11);
    assert.equal(run.snapshot.stats.distinctTokens, 11);
  }
});

test('T5c: tie-break NEW — same poolCreatedAt → mint ascending; same result on a second run', async () => {
  const n = (tag: string): string => mkMint(tag);
  const build = (): Map<string, unknown> => {
    const routes = new Map<string, unknown>();
    const newTokens = [
      fixtureToken('T5C001', 'PoolT5C00101', '2026-12-02T10:05:00Z'),
      fixtureToken('T5C002', 'PoolT5C00201', '2026-12-02T10:04:00Z'),
      fixtureToken('T5C003', 'PoolT5C00301', '2026-12-02T10:03:00Z'),
      fixtureToken('T5C004', 'PoolT5C00401', '2026-12-02T10:02:00Z'),
      fixtureToken('T5C005', 'PoolT5C00501', '2026-12-02T10:02:00Z'),
    ];
    const trendingTokens: FixtureToken[] = [];
    for (let i = 1; i <= 4; i++) {
      const tag = `T5C1${String(i).padStart(2, '0')}`;
      trendingTokens.push(fixtureToken(tag, `Pool${tag}01`, '2026-12-02T09:00:00Z'));
    }
    routes.set('/onchain/networks/solana/trending_pools', discoveryBody(trendingTokens));
    routes.set('/onchain/networks/solana/new_pools', discoveryBody(newTokens));
    for (const t of [...newTokens, ...trendingTokens]) addTokenRoutes(routes, t);
    return routes;
  };

  const t1 = new StubTransport(build());
  const run1 = await runRadar(new CoinGeckoClient(t1), { nowMs: NOW });
  const t2 = new StubTransport(build());
  const run2 = await runRadar(new CoinGeckoClient(t2), { nowMs: NOW });
  // The tie pair (T5C004 < T5C005, same 10:02) sits at the 4th/5th
  // NEW boundary: the lower mint wins the last NEW slot.
  const expectedNew = [n('T5C001'), n('T5C002'), n('T5C003'), n('T5C004')];
  assert.deepEqual(fetchedMints(t1).slice(0, 4), expectedNew);
  assert.deepEqual(fetchedMints(t2).slice(0, 4), expectedNew);
  assert.deepEqual(fetchedMints(t1), fetchedMints(t2));
  const dropped1 = (run1.snapshot.droppedCandidates ?? []).map((d) => d.mint);
  const dropped2 = (run2.snapshot.droppedCandidates ?? []).map((d) => d.mint);
  assert.deepEqual(dropped1, [n('T5C005')]);
  assert.deepEqual(dropped2, [n('T5C005')]);
});

test('T5d: NEW ordering two steps — newest retained pool ranks first even when last in the response; null poolCreatedAt never selected; identical selection under a different response order', async () => {
  const n = (tag: string): string => mkMint(tag);
  // Six NEW mints: 10:05, 10:04, 10:03, 10:00 (tie, lower mint wins),
  // 10:00 (tie), null. The three-mint core (v1.5 §1.2): 10:00 rank
  // 3rd, 10:03 rank 2nd, 10:04 rank 1st among them.
  const newTokens: FixtureToken[] = [
    fixtureToken('T5D001', 'PoolT5D00101', '2026-12-02T10:05:00Z'),
    fixtureToken('T5D002', 'PoolT5D00201', '2026-12-02T10:04:00Z'),
    fixtureToken('T5D003', 'PoolT5D00301', '2026-12-02T10:03:00Z'),
    fixtureToken('T5D004', 'PoolT5D00401', '2026-12-02T10:00:00Z'),
    fixtureToken('T5D005', 'PoolT5D00501', '2026-12-02T10:00:00Z'),
    fixtureToken('T5D006', 'PoolT5D00601', null),
  ];
  const trendingTokens: FixtureToken[] = [];
  for (let i = 1; i <= 4; i++) {
    const tag = `T5D1${String(i).padStart(2, '0')}`;
    trendingTokens.push(fixtureToken(tag, `Pool${tag}01`, '2026-12-02T09:00:00Z'));
  }
  const build = (order: FixtureToken[]): Map<string, unknown> => {
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', discoveryBody(trendingTokens));
    routes.set('/onchain/networks/solana/new_pools', discoveryBody(order));
    for (const t of [...newTokens, ...trendingTokens]) addTokenRoutes(routes, t);
    return routes;
  };
  // Order 1: the newest pool (10:05) is LAST in the response.
  const order1 = [newTokens[2], newTokens[4], newTokens[5], newTokens[1], newTokens[3], newTokens[0]];
  // Order 2: a different shuffle (newest first this time).
  const order2 = [newTokens[0], newTokens[5], newTokens[3], newTokens[1], newTokens[4], newTokens[2]];

  const expectedNew = [n('T5D001'), n('T5D002'), n('T5D003'), n('T5D004')];
  for (const order of [order1, order2]) {
    const transport = new StubTransport(build(order));
    const run = await runRadar(new CoinGeckoClient(transport), { nowMs: NOW });
    assert.deepEqual(fetchedMints(transport).slice(0, 4), expectedNew);
    const dropped = (run.snapshot.droppedCandidates ?? []).map((d) => d.mint);
    assert.deepEqual(dropped, [n('T5D005'), n('T5D006')]);
    // The null-poolCreatedAt mint is never selected.
    assert.ok(!fetchedMints(transport).includes(n('T5D006')));
  }
});

test('T5e: NEW multi-pool canonical — mint A (pools 10:00 + 10:05) is dropped on its 10:00 retained pool; B selected; selected NEW order E, D, C, B', async () => {
  const routes = new Map<string, unknown>();
  const n = (tag: string): string => mkMint(tag);
  // Canonical example (v1.5 §1.2): A retains 10:00 (rank 3rd among
  // A/B/C), B 10:03 (rank 2nd), C 10:04 (rank 1st). D (10:05) and E
  // (10:06) are added so the 4-NEW quota cuts A off.
  const newTokens: FixtureToken[] = [
    fixtureToken('T5EA01', 'PoolT5EA0101', '2026-12-02T10:00:00Z'),
    fixtureToken('T5EA01', 'PoolT5EA0102', '2026-12-02T10:05:00Z'),
    fixtureToken('T5EB01', 'PoolT5EB0101', '2026-12-02T10:03:00Z'),
    fixtureToken('T5EC01', 'PoolT5EC0101', '2026-12-02T10:04:00Z'),
    fixtureToken('T5ED01', 'PoolT5ED0101', '2026-12-02T10:05:00Z'),
    fixtureToken('T5EE01', 'PoolT5EE0101', '2026-12-02T10:06:00Z'),
  ];
  const trendingTokens: FixtureToken[] = [];
  for (let i = 1; i <= 4; i++) {
    const tag = `T5E1${String(i).padStart(2, '0')}`;
    trendingTokens.push(fixtureToken(tag, `Pool${tag}01`, '2026-12-02T09:00:00Z'));
  }
  routes.set('/onchain/networks/solana/trending_pools', discoveryBody(trendingTokens));
  routes.set('/onchain/networks/solana/new_pools', discoveryBody(newTokens));
  // A gets no per-token routes: it must never be fetched.
  for (const t of [newTokens[2], newTokens[3], newTokens[4], newTokens[5], ...trendingTokens]) addTokenRoutes(routes, t);
  const transport = new StubTransport(routes);
  const run = await runRadar(new CoinGeckoClient(transport), { nowMs: NOW });

  // Selected NEW order: E (10:06), D (10:05), C (10:04), B (10:03).
  assert.deepEqual(fetchedMints(transport).slice(0, 4), [n('T5EE01'), n('T5ED01'), n('T5EC01'), n('T5EB01')]);
  // B selected, A never fetched.
  assert.ok(fetchedMints(transport).includes(n('T5EB01')));
  assert.ok(!fetchedMints(transport).includes(n('T5EA01')));
  // A's dropped record cites its RETAINED pool: 10:00, PoolT5EA0101 —
  // the newer 10:05 pool is irrelevant to the ranking.
  const dropped = run.snapshot.droppedCandidates ?? [];
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].mint, n('T5EA01'));
  assert.equal(dropped[0].discoverySource, 'new_pools');
  assert.equal(dropped[0].poolCreatedAt, '2026-12-02T10:00:00Z');
  assert.equal(dropped[0].discoveryPoolAddress, 'PoolT5EA0101');
  assert.equal(dropped[0].reason, 'slot-cap');
});

test('T25: dedupe in new_pools — one mint, 3 pools in random order → retained pool is the OLDEST, same result under a different order', async () => {
  const m = mkMint('T25M01');
  const pools: FixtureToken[] = [
    fixtureToken('T25M01', 'PoolT25P3', '2026-12-02T10:05:00Z'),
    fixtureToken('T25M01', 'PoolT25P1', '2026-12-02T10:00:00Z'),
    fixtureToken('T25M01', 'PoolT25P2', '2026-12-02T10:03:00Z'),
  ];
  const build = (order: FixtureToken[]): Map<string, unknown> => {
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes.set('/onchain/networks/solana/new_pools', discoveryBody(order));
    return routes;
  };
  for (const order of [pools, [pools[2], pools[0], pools[1]]]) {
    const d = await discoverCandidates(new CoinGeckoClient(new StubTransport(build(order))));
    const found = d.candidates.filter((c) => c.mint === m);
    assert.equal(found.length, 1);
    assert.equal(found[0].discoveryPool.address, 'PoolT25P1');
    assert.equal(found[0].discoveryPool.createdAt, '2026-12-02T10:00:00Z');
    assert.equal(found[0].discoveryPoolAddress, 'PoolT25P1');
    assert.equal(d.candidates.length, 1);
  }
});

test('T26: dedupe in trending_pools — one mint, 3 pools in random order → retained pool is the OLDEST, same result under a different order', async () => {
  const m = mkMint('T26M01');
  const pools: FixtureToken[] = [
    fixtureToken('T26M01', 'PoolT26P2', '2026-12-02T10:03:00Z'),
    fixtureToken('T26M01', 'PoolT26P1', '2026-12-02T10:00:00Z'),
    fixtureToken('T26M01', 'PoolT26P3', '2026-12-02T10:05:00Z'),
  ];
  const build = (order: FixtureToken[]): Map<string, unknown> => {
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', discoveryBody(order));
    routes.set('/onchain/networks/solana/new_pools', emptyDiscoveryBody());
    return routes;
  };
  for (const order of [pools, [pools[2], pools[0], pools[1]]]) {
    const d = await discoverCandidates(new CoinGeckoClient(new StubTransport(build(order))));
    const found = d.candidates.filter((c) => c.mint === m);
    assert.equal(found.length, 1);
    assert.equal(found[0].discoverySource, 'trending_pools');
    assert.equal(found[0].discoveryPool.address, 'PoolT26P1');
    assert.equal(found[0].discoveryPool.createdAt, '2026-12-02T10:00:00Z');
    assert.equal(d.candidates.length, 1);
  }
});

test('T27: dedupe cross-source — 2 pools in new_pools + 2 in trending, random order → new_pools wins, retained pool is the oldest among new_pools pools ONLY', async () => {
  const m = mkMint('T27M01');
  const newPools: FixtureToken[] = [
    fixtureToken('T27M01', 'PoolT27P1', '2026-12-02T09:55:00Z'),
    fixtureToken('T27M01', 'PoolT27P2', '2026-12-02T10:01:00Z'),
  ];
  const trendingPools: FixtureToken[] = [
    // The trending side has an OLDER pool (09:50) — it must NOT win:
    // the retained pool comes from new_pools only (D-2b option (a)).
    fixtureToken('T27M01', 'PoolT27P4', '2026-12-02T09:50:00Z'),
    fixtureToken('T27M01', 'PoolT27P5', '2026-12-02T10:03:00Z'),
  ];
  const build = (np: FixtureToken[], tp: FixtureToken[]): Map<string, unknown> => {
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', discoveryBody(tp));
    routes.set('/onchain/networks/solana/new_pools', discoveryBody(np));
    return routes;
  };
  for (const [np, tp] of [
    [newPools, trendingPools],
    [[newPools[1], newPools[0]], [trendingPools[1], trendingPools[0]]],
  ] as [FixtureToken[], FixtureToken[]][]) {
    const d = await discoverCandidates(new CoinGeckoClient(new StubTransport(build(np, tp))));
    const found = d.candidates.filter((c) => c.mint === m);
    assert.equal(found.length, 1);
    assert.equal(found[0].discoverySource, 'new_pools');
    assert.equal(found[0].alsoInOtherSource, true);
    assert.equal(found[0].discoveryPool.address, 'PoolT27P1');
    assert.equal(found[0].discoveryPool.createdAt, '2026-12-02T09:55:00Z');
    assert.equal(d.candidates.length, 1);
  }
});

test('T28: null poolCreatedAt — (a) a valued pool beats a null pool for the same mint; (b) two null pools tie-break by pool address ascending', async () => {
  // (a)
  {
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes.set('/onchain/networks/solana/new_pools', discoveryBody([
      fixtureToken('T28M01', 'PoolT28N1', null),
      fixtureToken('T28M01', 'PoolT28V1', '2026-12-02T10:00:00Z'),
    ]));
    const d = await discoverCandidates(new CoinGeckoClient(new StubTransport(routes)));
    const found = d.candidates.filter((c) => c.mint === mkMint('T28M01'));
    assert.equal(found.length, 1);
    assert.equal(found[0].discoveryPool.address, 'PoolT28V1');
    assert.equal(found[0].discoveryPool.createdAt, '2026-12-02T10:00:00Z');
  }
  // (b)
  {
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes.set('/onchain/networks/solana/new_pools', discoveryBody([
      fixtureToken('T28M02', 'PoolT28B1', null),
      fixtureToken('T28M02', 'PoolT28A1', null),
    ]));
    const d = await discoverCandidates(new CoinGeckoClient(new StubTransport(routes)));
    const found = d.candidates.filter((c) => c.mint === mkMint('T28M02'));
    assert.equal(found.length, 1);
    assert.equal(found[0].discoveryPool.address, 'PoolT28A1');
    assert.equal(found[0].discoveryPool.createdAt, null);
  }
});

test('T34: F-01 — old mint + new pool: candidate poolCreatedAt is 1h (HIGH NEW rank) while facts.poolCreatedAt is 30d (MATURE); both are recorded, not hidden', async () => {
  const routes = new Map<string, unknown>();
  const n = (tag: string): string => mkMint(tag);
  const m = fixtureToken('T34M01', 'PoolT34N01', '2026-12-02T09:30:00Z'); // new pool, 1h old
  const n2 = fixtureToken('T34N02', 'PoolT34N0201', '2026-12-02T08:30:00Z'); // 2h old
  const n3 = fixtureToken('T34N03', 'PoolT34N0301', '2026-12-02T07:30:00Z'); // 3h old
  const trendingTokens: FixtureToken[] = [];
  for (let i = 1; i <= 4; i++) {
    const tag = `T34T${String(i).padStart(2, '0')}`;
    trendingTokens.push(fixtureToken(tag, `Pool${tag}01`, '2026-12-02T09:00:00Z'));
  }
  routes.set('/onchain/networks/solana/trending_pools', discoveryBody(trendingTokens));
  routes.set('/onchain/networks/solana/new_pools', discoveryBody([m, n2, n3]));
  // M's pools route: a 30-day-old pool AND the 1-hour pool. The
  // 1-hour pool is the largest (reserve $600k vs $100k), so it is the
  // primary pool and the OHLCV pool.
  const oldPoolAttrs = discoveryEntry(
    fixtureToken('T34M01', 'PoolT34O01', '2026-11-02T10:30:00Z', { reserve: 100_000 }),
  ).item.attributes as Record<string, unknown>;
  addTokenRoutes(routes, m, [oldPoolAttrs]);
  addTokenRoutes(routes, n2);
  addTokenRoutes(routes, n3);
  for (const t of trendingTokens) addTokenRoutes(routes, t);

  // (a) Candidate side: discoverySource new_pools, candidate
  // poolCreatedAt is the 1-hour pool (pre-fetch).
  const d = await discoverCandidates(new CoinGeckoClient(new StubTransport(routes)));
  const cand = d.candidates.filter((c) => c.mint === m.mint);
  assert.equal(cand.length, 1);
  assert.equal(cand[0].discoverySource, 'new_pools');
  assert.equal(cand[0].discoveryPool.createdAt, '2026-12-02T09:30:00Z');
  assert.equal(cand[0].discoveryPool.address, 'PoolT34N01');

  // (b) Run side: M ranks FIRST in the NEW partition (1h is newest).
  const transport = new StubTransport(routes);
  const run = await runRadar(new CoinGeckoClient(transport), { nowMs: NOW });
  assert.deepEqual(fetchedMints(transport).slice(0, 3), [n('T34M01'), n('T34N02'), n('T34N03')]);

  // (c) Scored side: facts.poolCreatedAt is the 30-day pool
  // (post-fetch oldestPool), lifecycle MATURE — recorded alongside
  // the new_pools discovery source, not demoted or hidden.
  const scored = run.snapshot.tokens.find((t) => t.mint === m.mint);
  assert.ok(scored);
  assert.equal(scored.facts.poolCreatedAt, '2026-11-02T10:30:00Z');
  assert.equal(scored.lifecycle, 'MATURE');
  assert.equal(scored.facts.poolCount, 2);
  // facts.firstSeenAt is the per-poll discovery receipt (Phase 1).
  assert.ok(!Number.isNaN(Date.parse(scored.facts.firstSeenAt ?? '')));
});

// ------------------------------------------------- MVP-P0-1 Fase 2
// Checkpoint + firstSeenAt/lastSeenAt integration: T16, T17, T18,
// T19, T20, T32, T48, T49, T50, T51 per the design definitions
// (v1.1 §6.1, v1.2, v1.3, v1.4, v1.5, v1.6; Plan v2 §3.7 for
// T48–T51). Fixtures + StubTransport only — no live API, no network.
//
// NOTE (file-placement deviation, flagged in the Phase 2 report):
// T32 lives here, not in tests/discovery-checkpoint.test.ts. Its
// design definition is run-level behaviour (write fails → snapshot
// warnings + firstSeenUnpersisted stat + run continues in-memory)
// that cannot be tested without runRadar. The module-level failure
// contract (write throws, old file intact) is covered by T33 in the
// checkpoint file.

function installDeterministicDate(startMs: number): () => void {
  const RealDate = globalThis.Date;
  let tick = startMs;
  class FakeDate extends RealDate {
    constructor(...args: any[]) {
      if (args.length === 0) {
        super(tick);
        tick += 1;
      } else {
        super(Reflect.construct(RealDate, args).getTime());
      }
    }
    static now(): number {
      const value = tick;
      tick += 1;
      return value;
    }
  }
  globalThis.Date = FakeDate as unknown as typeof RealDate;
  return () => {
    globalThis.Date = RealDate;
  };
}

function tmpStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'radar-p2-'));
}

function checkpointOf(stateDir: string): CheckpointV3 {
  return readCheckpoint(stateDir).checkpoint;
}

const isoMs = (ms: number): string => new Date(ms).toISOString();

test('T16: trending-only mint still carries firstSeenAt (not null) — in the snapshot and in the checkpoint', async () => {
  const routes = new Map<string, unknown>();
  const t = fixtureToken('T16M01', 'PoolT16M01', '2026-12-02T09:00:00Z');
  routes.set('/onchain/networks/solana/trending_pools', discoveryBody([t]));
  routes.set('/onchain/networks/solana/new_pools', emptyDiscoveryBody());
  addTokenRoutes(routes, t);
  const stateDir = tmpStateDir();
  const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW, stateDir });
  const scored = run.snapshot.tokens.find((x) => x.mint === t.mint);
  assert.ok(scored);
  assert.ok(typeof scored.facts.firstSeenAt === 'string' && !Number.isNaN(Date.parse(scored.facts.firstSeenAt)));
  const cp = checkpointOf(stateDir);
  assert.ok(cp.firstSeen[t.mint]);
  assert.equal(cp.firstSeen[t.mint].firstSource, 'trending_pools');
  assert.equal(cp.firstSeen[t.mint].firstSeenAt, scored.facts.firstSeenAt);
  // The write succeeded, so no mint is unpersisted.
  assert.deepEqual(run.snapshot.stats.firstSeenUnpersisted, []);
});

test('T17: cross-source retention — mint first via trending (poll 1: firstSeenAt=T1, firstSource=trending_pools), then in new_pools (poll 2): firstSeenAt stays T1, discoverySource=new_pools, firstSource stays trending_pools', async () => {
  const restore = installDeterministicDate(Date.now());
  try {
    const stateDir = tmpStateDir();
    const m = fixtureToken('T17M01', 'PoolT17M01', '2026-12-02T09:00:00Z');
    // Poll 1: trending only.
    const routes1 = new Map<string, unknown>();
    routes1.set('/onchain/networks/solana/trending_pools', discoveryBody([m]));
    routes1.set('/onchain/networks/solana/new_pools', emptyDiscoveryBody());
    addTokenRoutes(routes1, m);
    await runRadar(new CoinGeckoClient(new StubTransport(routes1)), { nowMs: Date.now(), stateDir });
    const cp1 = checkpointOf(stateDir);
    const t1 = cp1.firstSeen[m.mint].firstSeenAt;
    assert.equal(cp1.firstSeen[m.mint].firstSource, 'trending_pools');
    // Poll 2: new_pools only — the candidate comes from new_pools.
    const routes2 = new Map<string, unknown>();
    routes2.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes2.set('/onchain/networks/solana/new_pools', discoveryBody([m]));
    addTokenRoutes(routes2, m);
    const d2 = await discoverCandidates(new CoinGeckoClient(new StubTransport(routes2)), { checkpoint: cp1, nowMs: Date.now() });
    const cand = d2.candidates.find((c) => c.mint === m.mint);
    assert.ok(cand);
    assert.equal(cand.discoverySource, 'new_pools');
    assert.equal(cand.firstSeenAt, t1, 'firstSeenAt retained from poll 1');
    // Poll 2 end-to-end: the checkpoint keeps T1 + firstSource; lastSeenAt advances.
    await runRadar(new CoinGeckoClient(new StubTransport(routes2)), { nowMs: Date.now(), stateDir, checkpoint: cp1 });
    const cp2 = checkpointOf(stateDir);
    assert.equal(cp2.firstSeen[m.mint].firstSeenAt, t1);
    assert.equal(cp2.firstSeen[m.mint].firstSource, 'trending_pools');
    assert.ok(cp2.firstSeen[m.mint].lastSeenAt > t1, 'lastSeenAt advanced to the poll-2 receipt');
  } finally {
    restore();
  }
});

test('T18: reverse cross-source — mint first via new_pools (poll 1), then in BOTH sources (poll 2): firstSeenAt stays T1, discoverySource stays new_pools', async () => {
  const restore = installDeterministicDate(Date.now());
  try {
    const stateDir = tmpStateDir();
    const m = fixtureToken('T18M01', 'PoolT18M01', '2026-12-02T09:00:00Z');
    // Poll 1: new_pools only.
    const routes1 = new Map<string, unknown>();
    routes1.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes1.set('/onchain/networks/solana/new_pools', discoveryBody([m]));
    addTokenRoutes(routes1, m);
    await runRadar(new CoinGeckoClient(new StubTransport(routes1)), { nowMs: Date.now(), stateDir });
    const cp1 = checkpointOf(stateDir);
    const t1 = cp1.firstSeen[m.mint].firstSeenAt;
    assert.equal(cp1.firstSeen[m.mint].firstSource, 'new_pools');
    // Poll 2: both sources — new_pools wins the cross-source mint.
    const routes2 = new Map<string, unknown>();
    routes2.set('/onchain/networks/solana/trending_pools', discoveryBody([m]));
    routes2.set('/onchain/networks/solana/new_pools', discoveryBody([m]));
    addTokenRoutes(routes2, m);
    const d2 = await discoverCandidates(new CoinGeckoClient(new StubTransport(routes2)), { checkpoint: cp1, nowMs: Date.now() });
    const cand = d2.candidates.find((c) => c.mint === m.mint);
    assert.ok(cand);
    assert.equal(cand.discoverySource, 'new_pools');
    assert.equal(cand.firstSeenAt, t1, 'firstSeenAt retained from poll 1');
    // Poll 2 end-to-end: the checkpoint keeps T1 + firstSource.
    await runRadar(new CoinGeckoClient(new StubTransport(routes2)), { nowMs: Date.now(), stateDir, checkpoint: cp1 });
    const cp2 = checkpointOf(stateDir);
    assert.equal(cp2.firstSeen[m.mint].firstSeenAt, t1);
    assert.equal(cp2.firstSeen[m.mint].firstSource, 'new_pools');
    assert.ok(cp2.firstSeen[m.mint].lastSeenAt > t1, 'lastSeenAt advanced to the poll-2 receipt');
  } finally {
    restore();
  }
});

test('T19: same mint on polls 1, 2, 3 → firstSeenAt constant (write-success path)', async () => {
  const restore = installDeterministicDate(Date.now());
  try {
    const stateDir = tmpStateDir();
    const m = fixtureToken('T19M01', 'PoolT19M01', '2026-12-02T09:00:00Z');
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes.set('/onchain/networks/solana/new_pools', discoveryBody([m]));
    addTokenRoutes(routes, m);
    const seen: string[] = [];
    let checkpoint: CheckpointV3 | undefined;
    for (let poll = 0; poll < 3; poll++) {
      await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: Date.now(), stateDir, checkpoint });
      checkpoint = checkpointOf(stateDir);
      seen.push(checkpoint.firstSeen[m.mint].firstSeenAt);
    }
    assert.equal(seen[0], seen[1]);
    assert.equal(seen[1], seen[2]);
    assert.ok(checkpoint);
    assert.ok(checkpoint.firstSeen[m.mint].lastSeenAt > seen[0], 'lastSeenAt advanced across the three polls');
  } finally {
    restore();
  }
});

test('T20: four distinct timestamps — pool created 2h ago (poolCreatedAt), first seen 1h ago (firstSeenAt), response received now (fetchedAt), assembly after (observedAt)', async () => {
  const restore = installDeterministicDate(Date.now());
  try {
    const start = Date.now();
    const poolCreatedAt = isoMs(start - 2 * 60 * 60 * 1000);
    const firstSeenAt = isoMs(start - 60 * 60 * 1000);
    const m = fixtureToken('T20M01', 'PoolT20M01', poolCreatedAt);
    const stateDir = tmpStateDir();
    const seeded: CheckpointV3 = {
      version: 3,
      updatedAt: isoMs(start),
      watermark: null,
      firstSeen: { [m.mint]: { firstSeenAt, lastSeenAt: firstSeenAt, firstSource: 'new_pools' } },
      seenPools: { [m.poolAddress]: { firstSeenAt, lastSeenAt: firstSeenAt } },
      lastPoll: { fetchedAt: firstSeenAt, newPools: 0, latePools: 0, capHit: false },
    };
    writeCheckpoint(stateDir, seeded, start);
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes.set('/onchain/networks/solana/new_pools', discoveryBody([m]));
    addTokenRoutes(routes, m);
    const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), {
      nowMs: Date.now(),
      stateDir,
      checkpoint: readCheckpoint(stateDir).checkpoint,
    });
    const scored = run.snapshot.tokens.find((x) => x.mint === m.mint);
    assert.ok(scored);
    assert.equal(scored.facts.poolCreatedAt, poolCreatedAt, 'pool created 2h ago');
    assert.equal(scored.facts.firstSeenAt, firstSeenAt, 'first seen 1h ago (retained from the checkpoint)');
    const cp = checkpointOf(stateDir);
    const fetchedAt = cp.lastPoll.fetchedAt;
    const observedAt = run.observations.find((o) => o.mint === m.mint)?.observedAt;
    assert.ok(observedAt);
    const four = [poolCreatedAt, firstSeenAt, fetchedAt, observedAt as string];
    assert.equal(new Set(four).size, 4, 'all four timestamps distinct');
    assert.ok(poolCreatedAt < firstSeenAt && firstSeenAt < fetchedAt && fetchedAt < (observedAt as string), 'ordered: created < firstSeen < fetched < observed');
  } finally {
    restore();
  }
});

test('T32: checkpoint write fails → warnings discovery-checkpoint-write-failed + discovery-firstseen-unpersisted, firstSeenUnpersisted stat set, run continues in-memory, old checkpoint intact', async () => {
  const stateDir = tmpStateDir();
  // Seed a valid checkpoint file (an old mint, first seen 1h ago).
  const oldMint = fixtureToken('T32OLD1', 'PoolT32OLD1', '2026-12-02T09:00:00Z');
  const seeded: CheckpointV3 = {
    version: 3,
    updatedAt: isoMs(NOW),
    watermark: null,
    firstSeen: { [oldMint.mint]: { firstSeenAt: isoMs(NOW - 60 * 60 * 1000), lastSeenAt: isoMs(NOW - 60 * 60 * 1000), firstSource: 'new_pools' } },
    seenPools: { [oldMint.poolAddress]: { firstSeenAt: isoMs(NOW - 60 * 60 * 1000), lastSeenAt: isoMs(NOW - 60 * 60 * 1000) } },
    lastPoll: { fetchedAt: isoMs(NOW - 60 * 60 * 1000), newPools: 0, latePools: 0, capHit: false },
  };
  writeCheckpoint(stateDir, seeded, NOW);
  const beforeBytes = fs.readFileSync(checkpointPath(stateDir));
  // Block the temp file: make <file>.tmp a directory, so the atomic
  // write fails at the temp write (EISDIR) before any rename.
  fs.mkdirSync(`${checkpointPath(stateDir)}.tmp`);
  // Poll with a NEW mint (not in the seeded checkpoint).
  const routes = new Map<string, unknown>();
  const m = fixtureToken('T32M01', 'PoolT32M01', '2026-12-02T09:00:00Z');
  routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
  routes.set('/onchain/networks/solana/new_pools', discoveryBody([m]));
  addTokenRoutes(routes, m);
  const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), {
    nowMs: NOW,
    stateDir,
    checkpoint: readCheckpoint(stateDir).checkpoint,
  });
  // The run continued in-memory: the new token scored.
  assert.ok(run.snapshot.tokens.find((x) => x.mint === m.mint));
  const warnings = run.snapshot.stats.discoveryWarnings ?? [];
  assert.ok(warnings.some((w) => w.startsWith('discovery-checkpoint-write-failed: ')), `write-failed warning present: ${warnings.join(' | ')}`);
  assert.ok(warnings.some((w) => w === `discovery-firstseen-unpersisted: ${m.mint}`), `unpersisted warning names the new mint: ${warnings.join(' | ')}`);
  assert.deepEqual(run.snapshot.stats.firstSeenUnpersisted, [m.mint]);
  // The old checkpoint file is byte-identical (the failed write never touched it).
  assert.deepEqual(fs.readFileSync(checkpointPath(stateDir)), beforeBytes);
  // The new mint's firstSeenAt was never persisted.
  assert.equal(readCheckpoint(stateDir).checkpoint.firstSeen[m.mint], undefined);
  // ...but it IS in the in-memory snapshot (the run continued in-memory).
  const scored = run.snapshot.tokens.find((x) => x.mint === m.mint);
  assert.ok(scored && typeof scored.facts.firstSeenAt === 'string' && !Number.isNaN(Date.parse(scored.facts.firstSeenAt)));
});

test('T48: dropped firstSeenAt persists — 12 new + 7 trending (19 candidates, 8 slots, 11 dropped); checkpoint firstSeen holds all 11 dropped mints; unchanged on the next poll', async () => {
  const restore = installDeterministicDate(Date.now());
  try {
    const routes = new Map<string, unknown>();
    const newTokens: FixtureToken[] = [];
    for (let i = 1; i <= 12; i++) {
      const tag = `T48N${String(i).padStart(3, '0')}`;
      newTokens.push(fixtureToken(tag, `Pool${tag}01`, `2026-12-02T10:${String(17 + i).padStart(2, '0')}:00Z`));
    }
    const trendingTokens: FixtureToken[] = [];
    for (let i = 1; i <= 7; i++) {
      const tag = `T48T${String(i).padStart(3, '0')}`;
      trendingTokens.push(fixtureToken(tag, `Pool${tag}01`, '2026-12-02T09:00:00Z'));
    }
    routes.set('/onchain/networks/solana/trending_pools', discoveryBody(trendingTokens));
    routes.set('/onchain/networks/solana/new_pools', discoveryBody(newTokens));
    for (const t of [...newTokens, ...trendingTokens]) addTokenRoutes(routes, t);
    const stateDir = tmpStateDir();
    const run1 = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: Date.now(), stateDir });
    const dropped1 = run1.snapshot.droppedCandidates;
    assert.ok(dropped1);
    assert.equal(dropped1.length, 11);
    const cp1 = checkpointOf(stateDir);
    const droppedMints = dropped1.map((d) => d.mint);
    for (const d of dropped1) {
      assert.ok(cp1.firstSeen[d.mint], `dropped ${d.mint} recorded in the checkpoint`);
      assert.equal(cp1.firstSeen[d.mint].firstSeenAt, d.firstSeenAt, 'checkpoint firstSeenAt matches the dropped candidate receipt');
    }
    const firstSeenAfterPoll1 = Object.fromEntries(droppedMints.map((mint) => [mint, cp1.firstSeen[mint].firstSeenAt]));
    // Poll 2 (same stub): the dropped mints' firstSeenAt is unchanged.
    await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: Date.now(), stateDir, checkpoint: cp1 });
    const cp2 = checkpointOf(stateDir);
    for (const mint of droppedMints) {
      assert.equal(cp2.firstSeen[mint].firstSeenAt, firstSeenAfterPoll1[mint], 'dropped firstSeenAt unchanged on the next poll');
    }
  } finally {
    restore();
  }
});

test('T49: screened-out firstSeenAt persists — the mint is in screenedOut (mint + reasons, no timestamp) but its firstSeenAt is recoverable only from the checkpoint', async () => {
  const routes = new Map<string, unknown>();
  const good = fixtureToken('T49GOOD', 'PoolT49G01', '2026-12-02T09:00:00Z');
  const bad = fixtureToken('T49BAD', 'PoolT49B01', '2026-12-02T09:00:00Z', { reserve: 5_000 });
  routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
  routes.set('/onchain/networks/solana/new_pools', discoveryBody([good, bad]));
  addTokenRoutes(routes, good);
  addTokenRoutes(routes, bad);
  const stateDir = tmpStateDir();
  const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW, stateDir });
  // The bad mint is screened out (reserve $5,000 < $10,000).
  const screened = run.screenedOut.find((s) => s.mint === bad.mint);
  assert.ok(screened);
  assert.ok(screened.reasons.some((r) => /reserve \$5,000 < \$10,000/.test(r)));
  // The checkpoint holds its firstSeenAt.
  const cp = checkpointOf(stateDir);
  assert.ok(cp.firstSeen[bad.mint]);
  assert.ok(!Number.isNaN(Date.parse(cp.firstSeen[bad.mint].firstSeenAt)));
  // The cycle payload's screenedOut entry is exactly {mint, reasons} — no timestamp.
  const payload = buildCyclePayload(run, 'run-t49');
  const payloadScreened = payload.screenedOut.find((s) => s.mint === bad.mint);
  assert.ok(payloadScreened);
  assert.deepEqual(Object.keys(payloadScreened).sort(), ['mint', 'reasons']);
  // No observation exists for the screened-out mint, so its
  // firstSeenAt is recoverable ONLY from the checkpoint.
  assert.equal(payload.observations.find((o) => o.mint === bad.mint), undefined);
});

test('T50: failed-fetch firstSeenAt persists — the mint is in the checkpoint; disposition is screenedOut, failedMints empty (owner decision, Option 1)', async () => {
  // T50 RESOLVED — screenedOut (owner decision, Option 1, 2026-12-04
  // ~20:27 WIB). Plan v2 §3.7 / v1.7 §2.2 said a fetch-failed
  // candidate is in failedMints, but the accepted code classifies a
  // token whose fetches all fail as screenedOut, not failedMints:
  // screening runs FIRST in scoreOneToken, and with token === null,
  // volumeH24 and marketCapUsd are null, so screening always fails
  // — the fetch-errors branch in scoreOneToken is unreachable for a
  // fully-failed fetch. Gate 2 test (3) (FINAL ACCEPTED) asserts
  // exactly this: all-fetch-failed + a $5,000-reserve discovery
  // pool → screenedOut with a 'reserve' reason, cycle status
  // 'complete', failedMints []. The owner chose Option 1: accept the
  // Gate 2 behaviour as the failure classification. This test
  // therefore proves the Phase 2 point (the checkpoint persists the
  // fetch-failed mint's firstSeenAt) and asserts the ACCEPTED
  // disposition (screenedOut, failedMints empty). If the failure
  // classification is ever redefined, this test's assertions (2)
  // and (3) and this comment must change together.
  const routes = new Map<string, unknown>();
  const good = fixtureToken('T50GOOD', 'PoolT50G01', '2026-12-02T09:00:00Z');
  const bad = fixtureToken('T50BAD', 'PoolT50B01', '2026-12-02T09:00:00Z');
  routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
  routes.set('/onchain/networks/solana/new_pools', discoveryBody([good, bad]));
  addTokenRoutes(routes, good);
  // NO per-token routes for `bad` — the stub throws for every
  // per-token fetch (token, pools, top_holders, holders_chart, ohlcv).
  const stateDir = tmpStateDir();
  const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW, stateDir });
  // (1) The checkpoint persists the fetch-failed mint's firstSeenAt.
  const cp = checkpointOf(stateDir);
  assert.ok(cp.firstSeen[bad.mint], 'fetch-failed mint recorded in the checkpoint');
  assert.ok(!Number.isNaN(Date.parse(cp.firstSeen[bad.mint].firstSeenAt)));
  // (2) Accepted disposition (owner Option 1; Gate 2 test (3)
  // behaviour): screenedOut with screening reasons. Same-pool rule
  // (2026-12-05): reserve/volume now come from the primary pool,
  // which falls back to the discovery pool when the per-token pools
  // fetch fails — so a fully-failed fetch is screened out for the
  // token-endpoint fields only (market cap unknown), not for volume
  // or reserve, which the discovery pool does provide. The
  // disposition (screenedOut, failedMints empty) is unchanged.
  const screened = run.screenedOut.find((s) => s.mint === bad.mint);
  assert.ok(screened, 'fetch-failed mint is screenedOut (owner Option 1; Gate 2 test (3) behaviour)');
  assert.ok(!screened.reasons.some((r) => r === 'volume h24 unknown'), 'volume known from the discovery pool');
  assert.ok(screened.reasons.some((r) => r === 'market cap unknown'));
  // (3) failedMints stays empty — the accepted Gate 2 behaviour.
  assert.deepEqual(run.failedMints, []);
});

test('T51: lastSeenAt advances for a re-sighted dropped candidate while firstSeenAt stays fixed', async () => {
  const restore = installDeterministicDate(Date.now());
  try {
    const tokens: FixtureToken[] = [];
    for (let i = 1; i <= 9; i++) {
      const tag = `T51M${String(i).padStart(2, '0')}`;
      tokens.push(fixtureToken(tag, `Pool${tag}01`, '2026-12-02T09:00:00Z'));
    }
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes.set('/onchain/networks/solana/new_pools', discoveryBody(tokens));
    for (const t of tokens) addTokenRoutes(routes, t);
    const stateDir = tmpStateDir();
    const run1 = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: Date.now(), stateDir });
    const dropped1 = run1.snapshot.droppedCandidates;
    assert.ok(dropped1);
    assert.equal(dropped1.length, 1);
    const droppedMint = dropped1[0].mint;
    const cp1 = checkpointOf(stateDir);
    const firstSeenN = cp1.firstSeen[droppedMint].firstSeenAt;
    const lastSeenN = cp1.firstSeen[droppedMint].lastSeenAt;
    assert.equal(firstSeenN, lastSeenN, 'poll N: firstSeen == lastSeen (first sighting)');
    // Poll N+1 (same stub): dropped again.
    await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: Date.now(), stateDir, checkpoint: cp1 });
    const cp2 = checkpointOf(stateDir);
    assert.equal(cp2.firstSeen[droppedMint].firstSeenAt, firstSeenN, 'firstSeenAt fixed');
    assert.ok(cp2.firstSeen[droppedMint].lastSeenAt > lastSeenN, 'lastSeenAt advanced to the poll N+1 receipt');
  } finally {
    restore();
  }
});

// ------------------------------------------------ MVP-P0-1 Phase 3 (1/4): fallback + provenance
// These tests cover behaviour already implemented in Phase 1 (D-3
// fallback, F-2 provenance); no production change is needed for them.
// The stub has no route for a failing source, so the transport throws
// a plain Error — statusOf() reports it as 'network' and describeErr()
// reports the stub message. That is the verified failure shape here.

test('T6: trending fails, new_pools succeeds → run continues new_pools-only + warning', async () => {
  const routes = new Map<string, unknown>();
  const t = fixtureToken('T6M001', 'PoolT6M01', '2026-12-02T10:20:00Z');
  // NO trending_pools route — the stub throws for it.
  routes.set('/onchain/networks/solana/new_pools', discoveryBody([t]));
  addTokenRoutes(routes, t);
  const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW });
  assert.equal(run.snapshot.tokens.length, 1);
  assert.equal(run.snapshot.tokens[0].mint, t.mint);
  const warnings = run.snapshot.stats.discoveryWarnings ?? [];
  assert.ok(
    warnings.includes('discovery-trending-pools-failed: network'),
    `expected trending-failed warning, got: ${JSON.stringify(warnings)}`,
  );
  const sources = run.snapshot.stats.discoverySources ?? [];
  assert.ok(sources.includes('new_pools'));
  assert.ok(!sources.includes('trending_pools'));
});

test('T7: new_pools fails (page 1), trending succeeds → run continues trending-only + warning', async () => {
  const routes = new Map<string, unknown>();
  const t = fixtureToken('T7M001', 'PoolT7M01', '2026-12-02T09:00:00Z');
  routes.set('/onchain/networks/solana/trending_pools', discoveryBody([t]));
  // NO new_pools route — page 1 fails, the loop breaks, newErr set.
  addTokenRoutes(routes, t);
  const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW });
  assert.equal(run.snapshot.tokens.length, 1);
  assert.equal(run.snapshot.tokens[0].mint, t.mint);
  const warnings = run.snapshot.stats.discoveryWarnings ?? [];
  assert.ok(
    warnings.includes('discovery-new-pools-failed: network'),
    `expected new-pools-failed warning, got: ${JSON.stringify(warnings)}`,
  );
  const sources = run.snapshot.stats.discoverySources ?? [];
  assert.ok(sources.includes('trending_pools'));
  assert.ok(!sources.includes('new_pools'));
});

test('T8: both discovery sources fail → runRadar throws the both-failed error', async () => {
  const routes = new Map<string, unknown>();
  const client = new CoinGeckoClient(new StubTransport(routes));
  await assert.rejects(
    () => runRadar(client, { nowMs: NOW }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(
        err.message,
        'discovery failed: trending_pools (stub: no route for /onchain/networks/solana/trending_pools) and new_pools (stub: no route for /onchain/networks/solana/new_pools)',
      );
      return true;
    },
  );
});

/**
 * Register the per-token routes for a fixture token EXCEPT the pools
 * route, so the pools fetch fails (stub: no route) while the token
 * detail / holders / chart / ohlcv fetches succeed. The token still
 * passes screening (its values come from the token route), so it is
 * scored — and its provenance must cite the discovery source (F-2),
 * because the pool data came from the discovery pool.
 */
function addTokenRoutesNoPools(routes: Map<string, unknown>, t: FixtureToken): void {
  routes.set(`/onchain/networks/solana/tokens/${t.mint}`, tokenBody(t.mint, {
    address: t.mint,
    name: `${t.symbol} Token`,
    symbol: t.symbol,
    price_usd: 0.001,
    fdv_usd: (t.mcap ?? 1_000_000) * 1.4,
    market_cap_usd: t.mcap ?? 1_000_000,
    total_reserve_in_usd: t.reserve ?? 600_000,
    volume_usd: { h24: String(t.volume ?? 100_000) },
  }));
  routes.set(`/onchain/networks/solana/tokens/${t.mint}/top_holders`, holdersBody([10, 5, 4, 3, 2, 2, 1.5, 1, 0.8, 0.7]));
  routes.set(`/onchain/networks/solana/tokens/${t.mint}/holders_chart`, chartBody([['2026-11-25T00:00:00Z', 100_000], ['2026-12-02T00:00:00Z', 98_000]]));
  routes.set(`/onchain/networks/solana/pools/${t.poolAddress}/ohlcv/day`, ohlcvBody([[1796169600, 0.0009, 0.0011, 0.0008, 0.001, 1_000_000]]));
  // P2-4: latest trades, one page per token (the Opportunity inputs).
  routes.set(`/onchain/networks/solana/pools/${t.poolAddress}/trades`, tradesBody());
}

test('T21: new_pools-source candidate, pools fetch fails → provenance cites new_pools with its receipt', async () => {
  // Deterministic clock: with nowMs passed, the first no-arg Date()
  // is the trending receipt (startMs) and the second is the new_pools
  // page-1 receipt (startMs+1). The candidate comes from new_pools.
  const restore = installDeterministicDate(NOW);
  try {
    const t = fixtureToken('T21M01', 'PoolT21M01', '2026-12-02T10:20:00Z');
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes.set('/onchain/networks/solana/new_pools', discoveryBody([t]));
    addTokenRoutesNoPools(routes, t);
    const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW });
    const obs = run.observations.find((o) => o.mint === t.mint);
    assert.ok(obs, 'scored token has an observation');
    const entry = obs.provenance.find((p) => p.endpoint === '/onchain/networks/solana/new_pools');
    assert.ok(entry, `provenance cites new_pools: ${JSON.stringify(obs.provenance)}`);
    assert.equal(entry.fetchedAt, new Date(NOW + 1).toISOString(), 'fetchedAt is the new_pools page-1 receipt');
    assert.equal(entry.timeSource, 'receipt');
    // The failed pools endpoint is NOT listed (its fetch failed).
    assert.ok(!obs.provenance.some((p) => p.endpoint.endsWith('/pools')), 'no pools endpoint in provenance');
  } finally {
    restore();
  }
});

test('T22: trending-source candidate, pools fetch fails → provenance cites trending_pools with its receipt', async () => {
  const restore = installDeterministicDate(NOW);
  try {
    const t = fixtureToken('T22M01', 'PoolT22M01', '2026-12-02T09:00:00Z');
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', discoveryBody([t]));
    routes.set('/onchain/networks/solana/new_pools', emptyDiscoveryBody());
    addTokenRoutesNoPools(routes, t);
    const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW });
    const obs = run.observations.find((o) => o.mint === t.mint);
    assert.ok(obs, 'scored token has an observation');
    const entry = obs.provenance.find((p) => p.endpoint === '/onchain/networks/solana/trending_pools');
    assert.ok(entry, `provenance cites trending_pools: ${JSON.stringify(obs.provenance)}`);
    assert.equal(entry.fetchedAt, new Date(NOW).toISOString(), 'fetchedAt is the trending receipt');
    assert.equal(entry.timeSource, 'receipt');
    assert.ok(!obs.provenance.some((p) => p.endpoint.endsWith('/pools')), 'no pools endpoint in provenance');
  } finally {
    restore();
  }
});

test('T13: provenance, BOTH-source sub-cases — a new_pools and a trending candidate whose pools fetch fails', async () => {
  const restore = installDeterministicDate(NOW);
  try {
    const n = fixtureToken('T13N01', 'PoolT13N01', '2026-12-02T10:20:00Z');
    const t = fixtureToken('T13T01', 'PoolT13T01', '2026-12-02T09:00:00Z');
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', discoveryBody([t]));
    routes.set('/onchain/networks/solana/new_pools', discoveryBody([n]));
    addTokenRoutesNoPools(routes, n);
    addTokenRoutesNoPools(routes, t);
    const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW });
    // (a) new_pools-source candidate → new_pools endpoint + receipt.
    const obsN = run.observations.find((o) => o.mint === n.mint);
    assert.ok(obsN, 'new_pools candidate has an observation');
    const entryN = obsN.provenance.find((p) => p.endpoint === '/onchain/networks/solana/new_pools');
    assert.ok(entryN, `new_pools provenance: ${JSON.stringify(obsN.provenance)}`);
    assert.equal(entryN.fetchedAt, new Date(NOW + 1).toISOString());
    assert.equal(entryN.timeSource, 'receipt');
    // (b) trending-source candidate → trending_pools endpoint + receipt.
    const obsT = run.observations.find((o) => o.mint === t.mint);
    assert.ok(obsT, 'trending candidate has an observation');
    const entryT = obsT.provenance.find((p) => p.endpoint === '/onchain/networks/solana/trending_pools');
    assert.ok(entryT, `trending provenance: ${JSON.stringify(obsT.provenance)}`);
    assert.equal(entryT.fetchedAt, new Date(NOW).toISOString());
    assert.equal(entryT.timeSource, 'receipt');
  } finally {
    restore();
  }
});

test('T23: new_pools cap-hit — 5 full pages (100 pools) → cap-hit warning', async () => {
  const routes = new Map<string, unknown>();
  routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
  for (let page = 1; page <= 5; page++) {
    const tokens: FixtureToken[] = [];
    for (let i = 1; i <= 20; i++) {
      const tag = `T23P${page}T${String(i).padStart(2, '0')}`;
      tokens.push(fixtureToken(tag, `Pool${tag}01`, '2026-12-02T10:20:00Z'));
    }
    routes.set(
      routeKey('/onchain/networks/solana/new_pools', { include: 'base_token', page: String(page) }),
      discoveryBody(tokens),
    );
  }
  const d = await discoverCandidates(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW });
  assert.equal(d.newPoolsCalls, 5);
  assert.equal(d.discoveredPoolsNew, 100);
  assert.ok(
    d.discoveryWarnings.includes('discovery-new-pools-cap-hit: fetched 5 pages (100 pools), more pages may exist'),
    `expected cap-hit warning, got: ${JSON.stringify(d.discoveryWarnings)}`,
  );
});

test('T24: new_pools partial — page 1 full (20 pools), page 2 fails → partial warning + pages kept + receipt', async () => {
  const restore = installDeterministicDate(NOW);
  try {
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    const tokens: FixtureToken[] = [];
    for (let i = 1; i <= 20; i++) {
      const tag = `T24P1T${String(i).padStart(2, '0')}`;
      tokens.push(fixtureToken(tag, `Pool${tag}01`, '2026-12-02T10:20:00Z'));
    }
    routes.set(
      routeKey('/onchain/networks/solana/new_pools', { include: 'base_token', page: '1' }),
      discoveryBody(tokens),
    );
    // NO page-2 route — the loop fails on page 2 and keeps page 1.
    const d = await discoverCandidates(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW });
    assert.ok(
      d.discoveryWarnings.includes('discovery-new-pools-partial: fetched 1 pages, page 2 failed (network)'),
      `expected partial warning, got: ${JSON.stringify(d.discoveryWarnings)}`,
    );
    assert.equal(d.discoveredPoolsNew, 20, 'page 1 pools are kept');
    assert.equal(d.newPoolsCalls, 2, 'page 2 was attempted');
    // The kept page's candidates cite the successful page's receipt
    // (new_pools page 1 = second no-arg Date() = NOW+1).
    const cand = d.candidates.find((c) => c.discoverySource === 'new_pools');
    assert.ok(cand, 'a new_pools candidate is kept');
    assert.equal(cand.discoveryFetchedAt, new Date(NOW + 1).toISOString(), 'cited receipt is the successful page-1 fetchedAt');
  } finally {
    restore();
  }
});

// ------------------------------------------------ MVP-P0-1 Phase 3 (3/4): quota guard
// A QuotaGuard with a fake /key provider and a temp counter file.
// The provider (not the client) supplies the /key data, so no /key
// route is needed on the stub transport.

function tmpQuotaFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-p3-guard-'));
  return path.join(dir, 'quota-counter.json');
}

function quotaGuardFor(usage: { used: number; limit: number } | null, storeFile: string): QuotaGuard {
  const store = new QuotaStore(storeFile);
  const provider = async () => usage;
  return new QuotaGuard(provider, store);
}

test('T52: guard ok → both sources requested (new_pools + trending)', async () => {
  const guard = quotaGuardFor({ used: 100, limit: 500_000 }, tmpQuotaFile());
  const transport = new StubTransport(stubRoutes());
  const d = await discoverCandidates(new CoinGeckoClient(transport), { nowMs: NOW, quotaGuard: guard });
  assert.ok(transport.requested.includes('/onchain/networks/solana/trending_pools'), 'trending requested');
  assert.ok(transport.requested.includes('/onchain/networks/solana/new_pools'), 'new_pools requested');
  assert.ok(!d.discoveryWarnings.some((w) => w.startsWith('discovery-quota-guard-tripped')), 'no guard-tripped warning');
  assert.ok(!d.discoveryWarnings.some((w) => w.startsWith('discovery-quota-persist-failed')), 'no persist warning');
});

test('T53: guard blocked → hard stop: NO trending request, NO new_pools request, discoverCandidates throws', async () => {
  // /key unavailable (provider null) + a fresh counter with no known
  // limit → the guard decides 'blocked'.
  const guard = quotaGuardFor(null, tmpQuotaFile());
  const transport = new StubTransport(stubRoutes());
  await assert.rejects(
    () => discoverCandidates(new CoinGeckoClient(transport), { nowMs: NOW, quotaGuard: guard }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'discovery-quota-blocked: quota state unverifiable');
      return true;
    },
  );
  assert.deepEqual(transport.requested, [], 'no discovery request was made (hard stop before all fetches)');
});

test('T54: guard absent → behaviour unchanged (both sources, no guard warning)', async () => {
  const transport = new StubTransport(stubRoutes());
  const d = await discoverCandidates(new CoinGeckoClient(transport), { nowMs: NOW });
  assert.ok(transport.requested.includes('/onchain/networks/solana/trending_pools'), 'trending requested');
  assert.ok(transport.requested.includes('/onchain/networks/solana/new_pools'), 'new_pools requested');
  assert.ok(!d.discoveryWarnings.some((w) => w.startsWith('discovery-quota-guard-tripped')), 'no guard-tripped warning');
  assert.ok(!d.discoveryWarnings.some((w) => w.startsWith('discovery-quota-persist-failed')), 'no persist warning');
});

test('T14: guard cache-only → NO new_pools request, trending-only + warning', async () => {
  // /key used 450,000 of 500,000 (90% ≥ 80% ceiling) → 'cache-only'.
  const guard = quotaGuardFor({ used: 450_000, limit: 500_000 }, tmpQuotaFile());
  const transport = new StubTransport(stubRoutes());
  const d = await discoverCandidates(new CoinGeckoClient(transport), { nowMs: NOW, quotaGuard: guard });
  assert.ok(transport.requested.includes('/onchain/networks/solana/trending_pools'), 'trending requested');
  assert.ok(!transport.requested.includes('/onchain/networks/solana/new_pools'), 'new_pools NOT requested');
  assert.ok(
    d.discoveryWarnings.includes('discovery-quota-guard-tripped: cache-only (key) used 450000/500000'),
    `expected cache-only warning, got: ${JSON.stringify(d.discoveryWarnings)}`,
  );
  assert.deepEqual(d.discoverySources, ['trending_pools']);
});

// ------------------------------------------------ MVP-P0-1 Phase 3 (4/4): accounting
// Helpers for the runRadarCommand accounting tests (T55–T59, T68, T69).
// runRadarCommand is exercised end-to-end with a stub client, a temp
// state/history dir, and the S1 lock guard — the accounting finally
// runs inside it, and the snapshot / failed-cycle record are read
// back from disk (never just the in-memory object).

function tmpCommandState(): { dir: string; stateDir: string; historyDir: string; snapshotPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-p3-cmd-'));
  const stateDir = path.join(dir, 'state');
  const historyDir = path.join(stateDir, 'history');
  const snapshotPath = path.join(stateDir, 'intelligence.json');
  return { dir, stateDir, historyDir, snapshotPath };
}

/** Sets the S1 lock guard for the duration of the test; returns a restore fn. */
function withGuard(): () => void {
  const prev = process.env[LOCK_GUARD_ENV];
  process.env[LOCK_GUARD_ENV] = 'cycle';
  return () => {
    if (prev === undefined) delete process.env[LOCK_GUARD_ENV];
    else process.env[LOCK_GUARD_ENV] = prev;
  };
}

/** Routes for a runRadarCommand test: baseline stub + /ping + /key. */
function commandRoutes(usage: { used: number; limit: number }): Map<string, unknown> {
  const routes = stubRoutes();
  routes.set('/ping', { gecko_says: '(V3) To the Moon!' });
  routes.set('/key', { plan: 'Other', monthly_call_credit: usage.limit, total_call_used: usage.used });
  return routes;
}

/** A guard whose recordCalls always throws (simulates an accounting failure). */
class FailingRecordGuard extends QuotaGuard {
  override async recordCalls(): Promise<void> {
    throw new Error('simulated accounting failure');
  }
}

/** A guard whose check() returns a canned result with a persistWarning (isolates the Radar/CLI surfacing of persistWarning on the failure path, T72). */
class PersistWarningGuard extends QuotaGuard {
  override async check(): Promise<QuotaCheck> {
    return {
      decision: 'ok',
      source: 'key',
      used: 100,
      limit: 500_000,
      persistWarning: 'simulated persist failure',
    };
  }
}

/** Build a guard for a runRadarCommand test (provider = the client's usage(), as in production main()). */
function guardForClient(client: CoinGeckoClient, storeFile: string): QuotaGuard {
  return new QuotaGuard(
    () => client.usage().then((u) => ({ used: u.total_call_used, limit: u.monthly_call_credit })),
    new QuotaStore(storeFile),
  );
}

/** Read a store file's used count (0 when the file does not exist yet). */
async function usedOf(storeFile: string): Promise<number> {
  const read = await new QuotaStore(storeFile).read(new Date(NOW));
  return read.status === 'ok' ? read.state.used : -1;
}

test('T55: run succeeds → delta recorded exactly once (store used increases by exactly the run call delta)', async () => {
  const { stateDir, historyDir, snapshotPath } = tmpCommandState();
  const restore = withGuard();
  try {
    const nowMs = NOW;
    const runId = generateRunId(new Date(nowMs).toISOString());
    const storeFile = tmpQuotaFile();
    const client = new CoinGeckoClient(new StubTransport(commandRoutes({ used: 100, limit: 500_000 })));
    const guard = guardForClient(client, storeFile);
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, stateDir, nowMs, quotaGuard: guard });
    assert.equal(code, 0);
    // Baseline stub: ping 1 + /key 1 + trending 1 + new_pools 1 +
    // per-token 18 (A/B/C × 6, P2-4 adds latest trades) + promotion
    // 3 (C: top_holders + holders_chart + pool trades) = 25 calls;
    // callsBefore was 0.
    assert.equal(client.callCount, 25, 'call delta is 25');
    assert.equal(await usedOf(storeFile), 25, 'store used increased by exactly the delta (once, not twice)');
  } finally {
    restore();
  }
});

test('T56: run fails (runRadar throws after API calls) → delta still recorded; main error preserved', async () => {
  const { stateDir, historyDir, snapshotPath } = tmpCommandState();
  const restore = withGuard();
  try {
    const nowMs = NOW;
    const runId = generateRunId(new Date(nowMs).toISOString());
    // Discovery returns one token, but it has NO per-token routes —
    // every fetch fails, nothing can be scored, runRadar throws.
    const t = fixtureToken('T56M01', 'PoolT56M01', '2026-12-02T10:20:00Z');
    const routes = commandRoutes({ used: 100, limit: 500_000 });
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes.set('/onchain/networks/solana/new_pools', discoveryBody([t]));
    const storeFile = tmpQuotaFile();
    const client = new CoinGeckoClient(new StubTransport(routes));
    const guard = guardForClient(client, storeFile);
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, stateDir, nowMs, quotaGuard: guard });
    assert.equal(code, 1, 'failed cycle, exit 1');
    // ping 1 + /key 1 + trending 1 + new_pools 1 + per-token 6
    // (token, pools, top_holders, holders_chart, ohlcv, trades — all
    // attempted, all failed, but each counts) = 10 calls, still recorded.
    assert.equal(client.callCount, 10, 'call delta is 10');
    assert.equal(await usedOf(storeFile), 10, 'delta recorded even though the run failed');
    // The main error is preserved in the failed-cycle record (disk).
    const found = findCycle(historyDir, runId);
    assert.ok(found, 'failed cycle recorded');
    const cycle = found.data.cycleRecords[0].record;
    assert.equal(cycle.status, 'failed');
    assert.ok(cycle.errors[0].startsWith('radar-failed:'), `main error first: ${cycle.errors[0]}`);
    assert.match(cycle.errors[0], /no token could be scored/);
    assert.equal(fs.existsSync(snapshotPath), false, 'failed cycles write no snapshot');
  } finally {
    restore();
  }
});

test('T57: run succeeds + recordCalls fails → run stands (snapshot written, exit 0) + accounting warning in snapshot', async () => {
  const { stateDir, historyDir, snapshotPath } = tmpCommandState();
  const restore = withGuard();
  try {
    const nowMs = NOW;
    const runId = generateRunId(new Date(nowMs).toISOString());
    const storeFile = tmpQuotaFile();
    const client = new CoinGeckoClient(new StubTransport(commandRoutes({ used: 100, limit: 500_000 })));
    const guard = new FailingRecordGuard(
      () => client.usage().then((u) => ({ used: u.total_call_used, limit: u.monthly_call_credit })),
      new QuotaStore(storeFile),
    );
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, stateDir, nowMs, quotaGuard: guard });
    assert.equal(code, 0, 'run stands, exit 0');
    assert.ok(fs.existsSync(snapshotPath), 'snapshot written');
    const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as { stats: { discoveryWarnings?: string[] } };
    const warnings = snap.stats.discoveryWarnings ?? [];
    assert.ok(
      warnings.some((w) => w.startsWith('discovery-quota-accounting-failed: simulated accounting failure')),
      `accounting warning in snapshot: ${JSON.stringify(warnings)}`,
    );
    assert.equal(await usedOf(storeFile), 0, 'no calls recorded (recordCalls failed)');
  } finally {
    restore();
  }
});

test('T58: run fails + recordCalls fails → main error preserved, accounting failure reported separately (never masking)', async () => {
  const { stateDir, historyDir, snapshotPath } = tmpCommandState();
  const restore = withGuard();
  try {
    const nowMs = NOW;
    const runId = generateRunId(new Date(nowMs).toISOString());
    const t = fixtureToken('T58M01', 'PoolT58M01', '2026-12-02T10:20:00Z');
    const routes = commandRoutes({ used: 100, limit: 500_000 });
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes.set('/onchain/networks/solana/new_pools', discoveryBody([t]));
    const storeFile = tmpQuotaFile();
    const client = new CoinGeckoClient(new StubTransport(routes));
    const guard = new FailingRecordGuard(
      () => client.usage().then((u) => ({ used: u.total_call_used, limit: u.monthly_call_credit })),
      new QuotaStore(storeFile),
    );
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, stateDir, nowMs, quotaGuard: guard });
    assert.equal(code, 1, 'failed cycle, exit 1');
    const found = findCycle(historyDir, runId);
    assert.ok(found, 'failed cycle recorded');
    const cycle = found.data.cycleRecords[0].record;
    assert.equal(cycle.status, 'failed');
    // Main error first and intact; accounting failure reported
    // separately, never masking it.
    assert.ok(cycle.errors[0].startsWith('radar-failed:'), `main error first: ${cycle.errors[0]}`);
    assert.match(cycle.errors[0], /no token could be scored/);
    assert.ok(
      cycle.errors.some((e: string) => e.startsWith('discovery-quota-accounting-failed: simulated accounting failure')),
      `accounting failure reported separately: ${JSON.stringify(cycle.errors)}`,
    );
  } finally {
    restore();
  }
});

test('T59: exactly-once across exit paths — guard absent → no recording; retry path → no recording; delta > 0 → exactly one recording', async () => {
  // (a) Guard absent → no recording (a seeded store is untouched).
  {
    const { stateDir, historyDir, snapshotPath } = tmpCommandState();
    const restore = withGuard();
    try {
      const nowMs = NOW;
      const runId = generateRunId(new Date(nowMs).toISOString());
      const storeFile = tmpQuotaFile();
      const seed = new QuotaStore(storeFile);
      await seed.noteKeyUsage(0, 500_000, new Date(nowMs));
      await seed.increment(5, new Date(nowMs));
      const client = new CoinGeckoClient(new StubTransport(commandRoutes({ used: 100, limit: 500_000 })));
      const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, stateDir, nowMs });
      assert.equal(code, 0);
      assert.equal(await usedOf(storeFile), 5, 'guard absent: store untouched');
    } finally {
      restore();
    }
  }
  // (b) Retry path (already-committed runId, delta 0) → no recording.
  // (c) Guard present + run OK → exactly one recording.
  {
    const { stateDir, historyDir, snapshotPath } = tmpCommandState();
    const restore = withGuard();
    try {
      const nowMs = NOW;
      const runId = generateRunId(new Date(nowMs).toISOString());
      const storeFile = tmpQuotaFile();
      const client = new CoinGeckoClient(new StubTransport(commandRoutes({ used: 100, limit: 500_000 })));
      const guard = guardForClient(client, storeFile);
      const code1 = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, stateDir, nowMs, quotaGuard: guard });
      assert.equal(code1, 0);
      assert.equal(await usedOf(storeFile), 25, 'first run: delta recorded once');
      // Second run with the same runId takes the retry path (already
      // committed) — it never reaches the accounting finally.
      const client2 = new CoinGeckoClient(new StubTransport(commandRoutes({ used: 100, limit: 500_000 })));
      const guard2 = guardForClient(client2, storeFile);
      const code2 = await runRadarCommand(client2, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, stateDir, nowMs, quotaGuard: guard2 });
      assert.equal(code2, 0, 'retry path verifies the committed cycle');
      assert.equal(await usedOf(storeFile), 25, 'retry path: no second recording');
    } finally {
      restore();
    }
  }
  // (d) Guard present + run FAIL → exactly one recording.
  {
    const { stateDir, historyDir, snapshotPath } = tmpCommandState();
    const restore = withGuard();
    try {
      const nowMs = NOW;
      const runId = generateRunId(new Date(nowMs).toISOString());
      const t = fixtureToken('T59M01', 'PoolT59M01', '2026-12-02T10:20:00Z');
      const routes = commandRoutes({ used: 100, limit: 500_000 });
      routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
      routes.set('/onchain/networks/solana/new_pools', discoveryBody([t]));
      const storeFile = tmpQuotaFile();
      const client = new CoinGeckoClient(new StubTransport(routes));
      const guard = guardForClient(client, storeFile);
      const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, stateDir, nowMs, quotaGuard: guard });
      assert.equal(code, 1);
      assert.equal(await usedOf(storeFile), 10, 'failed run: delta recorded exactly once');
    } finally {
      restore();
    }
  }
});

test('T68: run succeeds + recordCalls fails → warning is in the ACTUALLY WRITTEN snapshot file (read back from disk)', async () => {
  const { stateDir, historyDir, snapshotPath } = tmpCommandState();
  const restore = withGuard();
  try {
    const nowMs = NOW;
    const runId = generateRunId(new Date(nowMs).toISOString());
    const storeFile = tmpQuotaFile();
    const client = new CoinGeckoClient(new StubTransport(commandRoutes({ used: 100, limit: 500_000 })));
    const guard = new FailingRecordGuard(
      () => client.usage().then((u) => ({ used: u.total_call_used, limit: u.monthly_call_credit })),
      new QuotaStore(storeFile),
    );
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, stateDir, nowMs, quotaGuard: guard });
    assert.equal(code, 0, 'run stands, exit 0');
    // Durability proof: read the raw bytes from disk (not an
    // in-memory object) and assert the warning is in them.
    const raw = fs.readFileSync(snapshotPath, 'utf-8');
    assert.ok(
      raw.includes('discovery-quota-accounting-failed: simulated accounting failure'),
      'warning bytes are in the written snapshot file',
    );
    const snap = JSON.parse(raw) as { stats: { discoveryWarnings?: string[] } };
    assert.ok(
      (snap.stats.discoveryWarnings ?? []).some((w) => w.startsWith('discovery-quota-accounting-failed:')),
      'warning is in the written snapshot discoveryWarnings',
    );
  } finally {
    restore();
  }
});

test('T69: runRadar failure after API calls + accounting failure → warning is in the ACTUALLY WRITTEN failed-cycle record (read back from disk)', async () => {
  const { stateDir, historyDir, snapshotPath } = tmpCommandState();
  const restore = withGuard();
  try {
    const nowMs = NOW;
    const runId = generateRunId(new Date(nowMs).toISOString());
    const t = fixtureToken('T69M01', 'PoolT69M01', '2026-12-02T10:20:00Z');
    const routes = commandRoutes({ used: 100, limit: 500_000 });
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes.set('/onchain/networks/solana/new_pools', discoveryBody([t]));
    const storeFile = tmpQuotaFile();
    const client = new CoinGeckoClient(new StubTransport(routes));
    const guard = new FailingRecordGuard(
      () => client.usage().then((u) => ({ used: u.total_call_used, limit: u.monthly_call_credit })),
      new QuotaStore(storeFile),
    );
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, stateDir, nowMs, quotaGuard: guard });
    assert.equal(code, 1, 'failed cycle, exit 1');
    // Durability proof: read the failed-cycle record back from the
    // history day file on disk (findCycle reads the .jsonl).
    const found = findCycle(historyDir, runId);
    assert.ok(found, 'failed cycle record exists on disk');
    const cycle = found.data.cycleRecords[0].record;
    assert.equal(cycle.status, 'failed');
    assert.ok(cycle.errors[0].startsWith('radar-failed:'), `main error preserved: ${cycle.errors[0]}`);
    assert.ok(
      cycle.errors.some((e: string) => e.startsWith('discovery-quota-accounting-failed: simulated accounting failure')),
      `accounting warning in the written failed-cycle record: ${JSON.stringify(cycle.errors)}`,
    );
    // Scope note (T69, revised): this covers ONLY a runRadar failure
    // after API calls occurred. A buildCyclePayload / runCycle failure
    // may itself prevent the failed-cycle record — that path is a
    // known limitation, not covered here.
  } finally {
    restore();
  }
});

test('T72: runRadar fails after the guard returned a persistWarning → warning is in the ACTUALLY WRITTEN failed-cycle record AND on stderr, main error first, no snapshot', async () => {
  const { stateDir, historyDir, snapshotPath } = tmpCommandState();
  const restore = withGuard();
  // Capture stderr (the CLI prints FATAL + the preserved warnings
  // there); restore in the finally.
  const captured: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    captured.push(args.map((a) => String(a)).join(' '));
  };
  try {
    const nowMs = NOW;
    const runId = generateRunId(new Date(nowMs).toISOString());
    // Same failure fixture as T69: the token is discovered but scores
    // nothing (its per-token fetch is not stubbed, so it screens out),
    // so runRadar throws 'no token could be scored' AFTER
    // discoverCandidates returned the persistWarning.
    const t = fixtureToken('T72M01', 'PoolT72M01', '2026-12-02T10:20:00Z');
    const routes = commandRoutes({ used: 100, limit: 500_000 });
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes.set('/onchain/networks/solana/new_pools', discoveryBody([t]));
    const storeFile = tmpQuotaFile();
    const client = new CoinGeckoClient(new StubTransport(routes));
    const guard = new PersistWarningGuard(
      () => client.usage().then((u) => ({ used: u.total_call_used, limit: u.monthly_call_credit })),
      new QuotaStore(storeFile),
    );
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, stateDir, nowMs, quotaGuard: guard });
    assert.equal(code, 1, 'failed cycle, exit 1');
    // Durability proof: read the failed-cycle record back from the
    // history day file on disk (findCycle reads the .jsonl).
    const found = findCycle(historyDir, runId);
    assert.ok(found, 'failed cycle record exists on disk');
    const cycle = found.data.cycleRecords[0].record;
    assert.equal(cycle.status, 'failed');
    // (1) Main error first, never masked.
    assert.ok(cycle.errors[0].startsWith('radar-failed:'), `main error first: ${cycle.errors[0]}`);
    assert.ok(cycle.errors[0].includes('no token could be scored'), `main error is the scored failure: ${cycle.errors[0]}`);
    // (2) The persistWarning is in the failed-cycle errors, exactly
    // once (no duplication). (The preserved array also carries the
    // checkpoint-missing warning from the fresh temp dir; only the
    // persistWarning is asserted here.)
    const persistCount = cycle.errors.filter((e: string) => e.startsWith('discovery-quota-persist-failed:')).length;
    assert.equal(persistCount, 1, `persistWarning exactly once in errors: ${JSON.stringify(cycle.errors)}`);
    assert.ok(
      cycle.errors.some((e: string) => e === 'discovery-quota-persist-failed: simulated persist failure'),
      `persistWarning in the written failed-cycle record: ${JSON.stringify(cycle.errors)}`,
    );
    // (3) The warning is on stderr (the CLI output).
    assert.ok(
      captured.some((line) => line.includes('discovery-quota-persist-failed: simulated persist failure')),
      `persistWarning on stderr: ${JSON.stringify(captured)}`,
    );
    // (4) No snapshot was written on the failure path.
    assert.ok(!fs.existsSync(snapshotPath), 'no snapshot file on the failure path');
  } finally {
    console.error = origError;
    restore();
  }
});

// ------------------------------------------------- Same-pool price rule
// (2026-12-05, Part B): price, liquidity and volume come from ONE
// pool — the primary pool (largest reserve among live pools) — never
// from the token-endpoint aggregates, which can be a different market
// after a pump.fun graduation (the VIDA artifact: bonding-curve price
// $0.00000606 paired with the Raydium pool at $0.0272).

/** Per-token routes for a token with a custom token-endpoint price and custom pools. */
function addSamePoolTokenRoutes(
  routes: Map<string, unknown>,
  t: FixtureToken,
  tokenPriceUsd: number,
  pools: Record<string, unknown>[],
  primaryPoolAddress: string,
): void {
  routes.set(`/onchain/networks/solana/tokens/${t.mint}`, tokenBody(t.mint, {
    address: t.mint,
    name: `${t.symbol} Token`,
    symbol: t.symbol,
    price_usd: tokenPriceUsd,
    fdv_usd: (t.mcap ?? 1_000_000) * 1.4,
    market_cap_usd: t.mcap ?? 1_000_000,
    total_reserve_in_usd: t.reserve ?? 600_000,
    volume_usd: { h24: String(t.volume ?? 100_000) },
  }));
  routes.set(`/onchain/networks/solana/tokens/${t.mint}/pools`, poolsBody(pools));
  routes.set(`/onchain/networks/solana/tokens/${t.mint}/top_holders`, holdersBody([10, 5, 4, 3, 2, 2, 1.5, 1, 0.8, 0.7]));
  routes.set(`/onchain/networks/solana/tokens/${t.mint}/holders_chart`, chartBody([['2026-11-25T00:00:00Z', 100_000], ['2026-12-02T00:00:00Z', 98_000]]));
  routes.set(`/onchain/networks/solana/pools/${primaryPoolAddress}/ohlcv/day`, ohlcvBody([[1796169600, 0.0009, 0.0011, 0.0008, 0.001, 1_000_000]]));
  routes.set(`/onchain/networks/solana/pools/${primaryPoolAddress}/trades`, tradesBody());
}

function samePoolAttrs(address: string, createdAt: string, priceUsd: number, reserveUsd: number, volumeH24: number, uniqueTraders: number): Record<string, unknown> {
  return {
    address,
    name: `SP / SOL`,
    pool_created_at: createdAt,
    base_token_price_usd: String(priceUsd),
    reserve_in_usd: reserveUsd,
    fdv_usd: 1_400_000,
    market_cap_usd: 1_000_000,
    price_change_percentage: { h1: '2', h24: '10' },
    volume_usd: { h24: volumeH24 },
    transactions: { h24: { buys: 1000, sells: 800, unique_traders: uniqueTraders } },
  };
}

test('SP1: graduated token (curve $0 + Raydium pool) — price, liquidity and pool come from the Raydium pool, token-endpoint price kept for audit', async () => {
  const t = fixtureToken('SP1GRAD', 'PoolSP1CURVE', '2026-12-02T09:00:00Z', { reserve: 0, mcap: 1_000_000, volume: 100_000 });
  const routes = new Map<string, unknown>();
  routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
  routes.set('/onchain/networks/solana/new_pools', discoveryBody([t]));
  const curve = samePoolAttrs('PoolSP1CURVE', '2026-12-02T09:00:00Z', 0.00000606, 0, 1000, 12);
  const raydium = samePoolAttrs('PoolSP1RAYD', '2026-12-02T09:30:00Z', 0.0272, 333_000, 100_000, 500);
  // Token endpoint returns the STALE curve price, as in the VIDA case.
  addSamePoolTokenRoutes(routes, t, 0.00000606, [curve, raydium], 'PoolSP1RAYD');
  const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW });
  const scored = run.snapshot.tokens.find((x) => x.mint === t.mint);
  assert.ok(scored, 'graduated token scored');
  // Primary pool is the live Raydium pool, never the $0 curve.
  assert.equal(scored.primaryPool, 'PoolSP1RAYD');
  // Price, liquidity and volume are the Raydium pool's own values.
  assert.equal(scored.facts.priceUsd, 0.0272);
  assert.equal(scored.facts.totalReserveUsd, 333_000);
  assert.equal(scored.facts.volumeH24Usd, 100_000);
  // The token-endpoint (curve) price is kept for audit only.
  assert.equal(scored.facts.tokenPriceUsd, 0.00000606);
});

test('SP2: >2x price mismatch — PRICE_SOURCE_MISMATCH flag, confidence lowered (never Safety), reason recorded', async () => {
  const build = (tokenPriceUsd: number): Map<string, unknown> => {
    const t = fixtureToken('SP2GRAD', 'PoolSP2CURVE', '2026-12-02T09:00:00Z', { reserve: 0, mcap: 1_000_000, volume: 100_000 });
    const routes = new Map<string, unknown>();
    routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
    routes.set('/onchain/networks/solana/new_pools', discoveryBody([t]));
    const curve = samePoolAttrs('PoolSP2CURVE', '2026-12-02T09:00:00Z', 0.00000606, 0, 1000, 12);
    const raydium = samePoolAttrs('PoolSP2RAYD', '2026-12-02T09:30:00Z', 0.0272, 333_000, 100_000, 500);
    addSamePoolTokenRoutes(routes, t, tokenPriceUsd, [curve, raydium], 'PoolSP2RAYD');
    return routes;
  };
  // Mismatched: token endpoint $0.00000606 vs pool $0.0272 (>2x).
  const mismatched = await runRadar(new CoinGeckoClient(new StubTransport(build(0.00000606))), { nowMs: NOW });
  const bad = mismatched.snapshot.tokens.find((x) => x.symbol === 'SP2GRAD');
  assert.ok(bad, 'mismatched token scored');
  assert.ok(bad.flags.includes('PRICE_SOURCE_MISMATCH'), `mismatch flag present: ${bad.flags.join(', ')}`);
  assert.ok(bad.missing.some((m) => m.startsWith('price source mismatch:')), `mismatch reason recorded: ${bad.missing.join(' | ')}`);
  // Matching: token endpoint $0.0272 agrees with the pool — no flag.
  const matched = await runRadar(new CoinGeckoClient(new StubTransport(build(0.0272))), { nowMs: NOW });
  const good = matched.snapshot.tokens.find((x) => x.symbol === 'SP2GRAD');
  assert.ok(good, 'matching token scored');
  assert.ok(!good.flags.includes('PRICE_SOURCE_MISMATCH'), `no mismatch flag when prices agree: ${good.flags.join(', ')}`);
  // Confidence is lowered by the mismatch (divergent agreement factor
  // 0.5 vs agree 1.0, all 7 required fields present: 50 vs 100).
  assert.ok(bad.confidencePct < good.confidencePct, `mismatch confidence ${bad.confidencePct} < matching ${good.confidencePct}`);
  assert.equal(bad.confidencePct, 50);
  assert.equal(good.confidencePct, 100);
  // Safety is never lowered by the mismatch: the Safety score is the
  // same in both runs (it does not depend on the price source).
  assert.equal(bad.safety?.score ?? null, good.safety?.score ?? null);
});

test('SP3: normal token (single pool, prices agree) — price from the pool, no mismatch flag, confidence unchanged', async () => {
  const t = fixtureToken('SP3NORM', 'PoolSP3P01', '2026-12-02T09:00:00Z', { reserve: 600_000, mcap: 1_000_000, volume: 100_000 });
  const routes = new Map<string, unknown>();
  routes.set('/onchain/networks/solana/trending_pools', emptyDiscoveryBody());
  routes.set('/onchain/networks/solana/new_pools', discoveryBody([t]));
  const pool = samePoolAttrs('PoolSP3P01', '2026-12-02T09:00:00Z', 0.001, 600_000, 100_000, 500);
  addSamePoolTokenRoutes(routes, t, 0.001, [pool], 'PoolSP3P01');
  const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW });
  const scored = run.snapshot.tokens.find((x) => x.mint === t.mint);
  assert.ok(scored, 'normal token scored');
  assert.equal(scored.primaryPool, 'PoolSP3P01');
  assert.equal(scored.facts.priceUsd, 0.001);
  assert.equal(scored.facts.tokenPriceUsd, 0.001);
  assert.ok(!scored.flags.includes('PRICE_SOURCE_MISMATCH'), `no mismatch flag: ${scored.flags.join(', ')}`);
  assert.equal(scored.confidencePct, 100);
});

// Radar p4-v1 (test mode): the extra lane scores Guardian-list tokens
// with the same code but never adds them to the live snapshot, the
// scored list or the locked flag rows.
test('p4 extra lane: Guardian-list tokens are scored apart from the live radar', async () => {
  const routes = stubRoutes();
  const x = fixtureToken('XTRAAA', 'PoolX1', '2026-12-01T10:00:00Z');
  addTokenRoutes(routes, x);
  const pool = discoveryEntry(x).item.attributes as Record<string, unknown>;
  const extra = {
    mint: x.mint,
    symbol: x.symbol,
    name: `${x.symbol} Token`,
    discoveryPool: {
      address: x.poolAddress, name: null, createdAt: x.createdAt, reserveUsd: pool.reserve_in_usd as number,
      marketCapUsd: null, fdvUsd: null, priceChangeH1: null, priceChangeH24: null, volumeH24: null,
      uniqueTradersH24: null, buysH24: null, sellsH24: null,
    },
    discoverySource: 'new_pools' as const,
    discoveryFetchedAt: new Date(NOW).toISOString(),
    discoveryPoolAddress: x.poolAddress,
    alsoInOtherSource: false,
    trendingRank: null,
    firstSeenAt: new Date(NOW).toISOString(),
  };
  const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW, extraCandidates: [extra, { ...extra, mint: MINT_A }] });
  assert.equal(run.extra?.length, 1); // MINT_A is already live: not scored twice
  assert.equal(run.extra?.[0].token.mint, x.mint);
  assert.equal(run.extra?.[0].oldest?.address, x.poolAddress);
  assert.ok(!run.scored.some((t) => t.mint === x.mint));
  assert.ok(!run.snapshot.tokens.some((t) => t.mint === x.mint));
  assert.ok(!run.flagRows.some((r) => r.mint === x.mint));
  assert.equal(run.liveInputs?.size, run.scored.length);
});

// Second look (recheck.ts): a low-confidence token seen 30 min ago is
// fetched again with the same code; it gets snapshot rows and history
// records but never a flag row and never the p4 lane.
test('second look: a low-confidence token is read again, shown, never flagged', async () => {
  const routes = stubRoutes();
  const x = fixtureToken('AGAINN', 'PoolAG1', '2026-12-01T10:00:00Z');
  addTokenRoutes(routes, x);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-recheck-'));
  fs.mkdirSync(path.join(dir, 'snapshots'));
  const seen = new Date(NOW - 30 * 60_000).toISOString();
  const prev = { ts: seen, runId: 'r0', mint: x.mint, symbol: x.symbol, pool: x.poolAddress, phase: 'bonding-curve', graduationPct: null,
    priceUsd: 1, tokenPriceUsd: null, volumeH24Usd: 10, liquidityUsd: null, holders: null, safety: 70, safetyConfidence: 30,
    opportunity: 40, opportunityConfidence: 45, confidence: 40, tradeVolumeUsd: null, tradeCount: null, trendingRank: null, scoring: 'full' };
  fs.writeFileSync(path.join(dir, 'snapshots', `${seen.slice(0, 10)}.jsonl`), JSON.stringify(prev) + '\n');
  const run = await runRadar(new CoinGeckoClient(new StubTransport(routes)), { nowMs: NOW, stateDir: dir, recheck: true });
  assert.equal(run.recheck?.length, 1);
  assert.equal(run.recheck?.[0].mint, x.mint);
  assert.ok(!run.scored.some((t) => t.mint === x.mint));
  assert.ok(!run.flagRows.some((r) => r.mint === x.mint));
  assert.ok(run.observations.some((o) => o.mint === x.mint));
  assert.equal(run.snapshot.recheck?.[0].mint, x.mint);
  assert.ok(snapshotRowsForRun(run, 'r1').some((r) => r.mint === x.mint));
  assert.ok(buildCyclePayload(run, 'r1').observations.some((o) => o.mint === x.mint));
  // The history accepts the cycle (a second-look row once failed every cycle here).
  assert.deepEqual(validatePayload(buildCyclePayload(run, 'r1')), []);
  // Off by default: the same state, no second look.
  const off = await runRadar(new CoinGeckoClient(new StubTransport(stubRoutes())), { nowMs: NOW, stateDir: dir });
  assert.equal(off.recheck?.length ?? 0, 0);
});
