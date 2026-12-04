/**
 * Trending-light scoring — tests. Pure + fake RPC, no live network.
 * Owner 2026-12-05: every top-10 trending token gets Safety +
 * Opportunity and enters the snapshot, from the trending_pools
 * response + RPC only (0 extra CoinGecko calls).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreTrendingLight } from '../src/intelligence/trending-light';
import { snapshotRowsForRun, SnapshotRow } from '../src/intelligence/snapshots';
import { TrendingCandidate, PoolData } from '../src/intelligence/fetch';
import { SafetyRpc } from '../src/intelligence/safety';
import type { RadarRun } from '../src/intelligence/radar';

const NOW = Date.parse('2026-12-02T10:30:00Z');
const MINT = 'LightMint1111111111111111111111111111111111';

function pool(overrides: Partial<PoolData> = {}): PoolData {
  return {
    address: 'PoolLight1',
    name: 'LIGHT / SOL',
    dexId: 'raydium',
    createdAt: new Date(NOW - 250 * 3_600_000).toISOString(),
    priceUsd: 0.001,
    reserveUsd: 600_000,
    marketCapUsd: 1_000_000,
    fdvUsd: 1_400_000,
    priceChangeH1: 2,
    priceChangeH24: 10,
    volumeH24: 100_000,
    uniqueTradersH24: 5_000,
    buysH24: 5_000,
    sellsH24: 4_000,
    ...overrides,
  };
}

function candidate(p: PoolData, trendingRank: number | null = 3): TrendingCandidate {
  return {
    mint: MINT,
    symbol: 'LIGHT',
    name: 'Light Token',
    discoveryPool: p,
    discoverySource: 'trending_pools',
    discoveryFetchedAt: new Date(NOW).toISOString(),
    discoveryPoolAddress: p.address,
    alsoInOtherSource: false,
    trendingRank,
    firstSeenAt: new Date(NOW).toISOString(),
  };
}

/** Authorities revoked; the pool-account read fails (LP unknown). */
function fakeRpc(): SafetyRpc {
  return {
    getMintAuthorities: async () => ({ mintAuthority: null, freezeAuthority: null }),
    getPoolAccount: async () => null,
    getLpMintInfo: async () => null,
  };
}

test('light: old trending token scores Safety 100/conf 50 + Opportunity 44.5/conf 30, marked light', async () => {
  const { scored, observation, screened } = await scoreTrendingLight({
    candidate: candidate(pool()),
    history: [],
    rpc: fakeRpc(),
    nowMs: NOW,
  });
  assert.equal(screened, null);
  assert.ok(scored);
  assert.equal(scored.scoring, 'light');
  assert.ok(scored.flags.includes('TRENDING_LIGHT'));
  // Safety: mint + freeze revoked, reserve present; top-10 + LP
  // unavailable → 3 of 6 known → confidence 50, score 100.
  assert.equal(scored.safety?.score, 100);
  assert.equal(scored.safety?.confidence, 50);
  assert.deepEqual(scored.safety?.unavailable, ['top holder share', 'top-10 holder share', 'LP lock/burn state']);
  // Opportunity: age 250h (> 168h) + buySellRatio 5/9 + trending →
  // (10×15 + 68.5×10 + 100×5)/30 = 44.5, confidence 30/100.
  assert.equal(scored.opportunity?.score, 44.5);
  assert.equal(scored.opportunity?.confidence, 30);
  // v0: M 70 (both positive, candle capped) + L 90 (reserve 600k,
  // single-pool −10) → (70×15 + 90×20)/35 = 81.4, coverage 35/90.
  assert.equal(scored.composite, 81.4);
  assert.equal(scored.coveragePct, 38.9);
  assert.equal(scored.confidencePct, 60);
  assert.equal(scored.confidenceBand, 'LOW_CONFIDENCE');
  assert.equal(scored.advice, 'HIGH_RISK');
  assert.equal(scored.trendingRank, 3);
  // History observation cites the trending_pools receipt only.
  assert.equal(observation?.mint, MINT);
  assert.deepEqual(observation?.provenance, [
    { endpoint: '/onchain/networks/solana/trending_pools', fetchedAt: new Date(NOW).toISOString(), timeSource: 'receipt' },
  ]);
  // The snapshot row carries the coverage-change marker.
  const rows = snapshotRowsForRun({ scored: [scored], generatedAt: new Date(NOW).toISOString() } as RadarRun, 'run-1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].scoring, 'light');
  assert.equal(rows[0].safety, 100);
  assert.equal(rows[0].opportunity, 44.5);
  assert.equal(rows[0].tradeVolumeUsd, null);
});

test('light: young token (pool age 30 min) counts the early-buyer signal as unavailable (3 of 7 → 42.9)', async () => {
  const p = pool({ createdAt: new Date(NOW - 30 * 60_000).toISOString() });
  const { scored } = await scoreTrendingLight({
    candidate: candidate(p),
    history: [],
    rpc: fakeRpc(),
    nowMs: NOW,
  });
  assert.ok(scored);
  assert.equal(scored.safety?.score, 100);
  assert.equal(scored.safety?.confidence, 42.9);
  assert.ok((scored.safety?.unavailable ?? []).includes('early buyer concentration'));
  // Age 0.5h scores near the top of the Opportunity age component.
  assert.ok((scored.opportunity?.score ?? 0) > 80);
});

test('light: no RPC → no Safety, Opportunity still computed', async () => {
  const { scored } = await scoreTrendingLight({
    candidate: candidate(pool()),
    history: [],
    nowMs: NOW,
  });
  assert.ok(scored);
  assert.equal(scored.safety, undefined);
  assert.equal(scored.opportunity?.score, 44.5);
  assert.equal(scored.scoring, 'light');
});

test('light: screen-failing trending token (pool age 436d) is scored anyway, screen reason recorded', async () => {
  const p = pool({ createdAt: '2025-09-25T05:26:21Z' });
  const { scored, screened } = await scoreTrendingLight({
    candidate: candidate(p),
    history: [],
    rpc: fakeRpc(),
    nowMs: NOW,
  });
  assert.equal(screened, null);
  assert.ok(scored);
  assert.ok(scored.missing.some((m) => m.includes('v0 screen would fail')));
  assert.ok(scored.missing.some((m) => m.includes('pool age 433d > 90d')));
  // Old pool → the Opportunity age component is 10, not a rejection.
  assert.ok(scored.opportunity !== undefined);
});

test('light: no usable trending data (price, reserve and volume all null) → screened, not scored', async () => {
  const p = pool({ priceUsd: null, reserveUsd: null, volumeH24: null, marketCapUsd: null });
  const { scored, screened } = await scoreTrendingLight({
    candidate: candidate(p),
    history: [],
    rpc: fakeRpc(),
    nowMs: NOW,
  });
  assert.equal(scored, null);
  assert.ok(screened);
  assert.match(screened.reasons.join(' '), /no usable trending data/);
});

test('light: history fills the liquidity trend + peaks (reserve and price are the same quantity in every row)', async () => {
  const past: SnapshotRow = {
    ts: new Date(NOW - 900_000).toISOString(),
    runId: 'run-0',
    mint: MINT,
    symbol: 'LIGHT',
    pool: 'PoolLight1',
    phase: 'other',
    graduationPct: null,
    priceUsd: 0.0005,
    volumeH24Usd: 50_000,
    liquidityUsd: 300_000,
    holders: null,
    safety: null,
    safetyConfidence: null,
    opportunity: null,
    opportunityConfidence: null,
    confidence: 60,
    tradeVolumeUsd: null,
    tradeCount: null,
    trendingRank: 3,
    scoring: 'full',
  };
  const { scored } = await scoreTrendingLight({
    candidate: candidate(pool()),
    history: [past],
    rpc: fakeRpc(),
    nowMs: NOW,
  });
  assert.ok(scored);
  const liq = scored.opportunity?.components.find((c) => c.key === 'liquidityTrend');
  assert.notEqual(liq?.score, null);
  // Liquidity doubled (+100%) and price doubled vs the peak — the
  // liquidity trend is present, so confidence rises 30 → 40.
  assert.equal(scored.opportunity?.confidence, 40);
  assert.equal(scored.opportunity?.fading, false);
});
