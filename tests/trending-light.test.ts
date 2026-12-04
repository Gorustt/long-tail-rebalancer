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

// ------------------------------------------------------------ promotion
// (owner 2026-12-05): with a CoinGecko client the light path fetches
// top_holders + holders_chart + pool trades (+ the early range for a
// young token) and can score the token 'full'.

import { CoinGeckoClient, CoinGeckoTransport } from '../src/intelligence/coingecko';

class FakeTransport implements CoinGeckoTransport {
  constructor(private readonly routes: Map<string, unknown>) {}
  async get(path: string, _params: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
    const body = this.routes.get(path);
    if (body === undefined) throw new Error(`fake: no route for ${path}`);
    return { status: 200, body };
  }
}

function promotionRoutes(opts: { early?: boolean } = {}): Map<string, unknown> {
  const routes = new Map<string, unknown>();
  routes.set(`/onchain/networks/solana/tokens/${MINT}/top_holders`, {
    data: {
      attributes: {
        last_updated_at: new Date(NOW).toISOString(),
        holders: [
          { address: 'Holder1', percentage: '8' },
          { address: 'Holder2', percentage: '5' },
          { address: 'Holder3', percentage: '4' },
          { address: 'Holder4', percentage: '3' },
          { address: 'Holder5', percentage: '2' },
          { address: 'Holder6', percentage: '1.5' },
          { address: 'Holder7', percentage: '1' },
          { address: 'Holder8', percentage: '0.8' },
          { address: 'Holder9', percentage: '0.5' },
          { address: 'Holder10', percentage: '0.2' },
        ],
      },
    },
  });
  routes.set(`/onchain/networks/solana/tokens/${MINT}/holders_chart`, {
    data: {
      attributes: {
        token_holders_list: [
          ['2026-11-22T10:30:00Z', 1000],
          ['2026-12-02T10:30:00Z', 1100],
        ],
      },
    },
  });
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
  routes.set('/onchain/networks/solana/pools/PoolLight1/trades', {
    data: [
      trade(1, 'buy', 'BuyerA111111111111111111111111111111111', '10'),
      trade(2, 'buy', 'BuyerB111111111111111111111111111111111', '20'),
      trade(3, 'buy', 'BuyerC111111111111111111111111111111111', '30'),
      trade(4, 'sell', 'SellerD11111111111111111111111111111111', '5'),
    ],
  });
  if (opts.early) {
    // First 5 minutes: 5 buys by 5 wallets, 10 each → top-3 share
    // 30/50 = 60% (not over 60, so no Safety penalty).
    routes.set('/onchain/networks/solana/pools/PoolLight1/trades/range', {
      data: [1, 2, 3, 4, 5].map((i) =>
        trade(10 + i, 'buy', `EarlyBuyer${i}1111111111111111111111111`, '10'),
      ),
    });
  }
  return routes;
}

/** Authorities revoked; the pool account is a PumpSwap pool (kind known, so the promoted holders are counted), but the LP mint read fails (LP unknown). */
function promotedRpc(): SafetyRpc {
  return {
    getMintAuthorities: async () => ({ mintAuthority: null, freezeAuthority: null }),
    getPoolAccount: async () => ({
      owner: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
      data: Buffer.alloc(245),
    }),
    getLpMintInfo: async () => null,
  };
}

test('promoted: old token with the promotion fetches scores full (Safety conf 83.3, Opportunity 43.8/conf 65)', async () => {
  const client = new CoinGeckoClient(new FakeTransport(promotionRoutes()));
  const { scored, observation, screened, earlyTrades } = await scoreTrendingLight({
    candidate: candidate(pool()),
    history: [],
    rpc: promotedRpc(),
    nowMs: NOW,
    client,
  });
  assert.equal(screened, null);
  assert.ok(scored);
  assert.equal(scored.scoring, 'full');
  assert.equal(earlyTrades, null);
  // H is now computable: top-10 26% → 71 (trend +10%, no penalty).
  // M 70 + L 90 + H 71 → (70×15 + 90×20 + 71×20)/55 = 77.6.
  assert.equal(scored.composite, 77.6);
  assert.equal(scored.coveragePct, 61.1);
  assert.equal(scored.confidencePct, 70);
  assert.equal(scored.confidenceBand, 'FULL');
  assert.deepEqual(scored.facts.top10SumPct, 26);
  assert.equal(scored.facts.top1Pct, 8);
  assert.equal(scored.facts.holderCount, 1100);
  assert.equal(scored.facts.holderTrend7dPct, 10);
  // Safety: mint + freeze revoked, reserve present, top holder 8% /
  // top-10 26% (no penalties); only LP unavailable → 5 of 6 → 83.3.
  assert.equal(scored.safety?.score, 100);
  assert.equal(scored.safety?.confidence, 83.3);
  assert.deepEqual(scored.safety?.unavailable, ['LP lock/burn state']);
  // Opportunity: age 10 + holderGrowth 60 (+10%) + uniqueBuyers 0
  // (3 buyers) + buySellRatio 100 (3 buys / 1 sell) + trending 100
  // → (10×15 + 60×20 + 0×15 + 100×10 + 100×5)/65 = 43.8, conf 65.
  assert.equal(scored.opportunity?.score, 43.8);
  assert.equal(scored.opportunity?.confidence, 65);
  assert.equal(scored.tradeVolumeUsd, 65);
  assert.equal(scored.tradeCount, 4);
  assert.ok(scored.missing.some((m) => m.includes('promoted to full')));
  // Provenance cites the promoted endpoints too.
  assert.equal(observation?.provenance.length, 4);
  assert.ok(observation?.provenance.some((p) => p.endpoint.includes('/top_holders')));
  assert.ok(observation?.provenance.some((p) => p.endpoint.includes('/holders_chart')));
  assert.ok(observation?.provenance.some((p) => p.endpoint.includes('/trades')));
  // The snapshot row carries the promoted marker + the trade volume.
  const rows = snapshotRowsForRun({ scored: [scored], generatedAt: new Date(NOW).toISOString() } as RadarRun, 'run-1');
  assert.equal(rows[0].scoring, 'full');
  assert.equal(rows[0].tradeVolumeUsd, 65);
  assert.equal(rows[0].tradeCount, 4);
});

test('promoted: young token (pool age 5 min) captures the early range — Safety conf 85.7, scoring full', async () => {
  const client = new CoinGeckoClient(new FakeTransport(promotionRoutes({ early: true })));
  const p = pool({ createdAt: new Date(NOW - 5 * 60_000).toISOString() });
  const { scored, earlyTrades } = await scoreTrendingLight({
    candidate: candidate(p),
    history: [],
    rpc: promotedRpc(),
    nowMs: NOW,
    client,
  });
  assert.ok(scored);
  assert.equal(scored.scoring, 'full');
  // Early-buyer concentration 60% (not over 60) → no penalty; 6 of
  // 7 Safety signals known (only the LP state is unavailable) → 85.7.
  assert.equal(scored.safety?.score, 100);
  assert.equal(scored.safety?.confidence, 85.7);
  assert.deepEqual(scored.safety?.unavailable, ['LP lock/burn state']);
  assert.ok(earlyTrades !== null);
  assert.equal(earlyTrades?.uniqueBuyers, 5);
  assert.equal(earlyTrades?.top3BuyerConcentrationPct, 60);
});

test('promotion fails (client throws) → stays light with the no-client values', async () => {
  const failing = new CoinGeckoClient({
    async get(): Promise<{ status: number; body: unknown }> {
      throw new Error('fake: down');
    },
  });
  const { scored } = await scoreTrendingLight({
    candidate: candidate(pool()),
    history: [],
    rpc: fakeRpc(),
    nowMs: NOW,
    client: failing,
  });
  assert.ok(scored);
  assert.equal(scored.scoring, 'light');
  assert.equal(scored.safety?.score, 100);
  assert.equal(scored.safety?.confidence, 50);
  assert.equal(scored.opportunity?.score, 44.5);
  assert.equal(scored.opportunity?.confidence, 30);
  assert.ok(scored.missing.some((m) => m.includes('promotion failed')));
});
