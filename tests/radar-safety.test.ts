/**
 * P2-3 wiring — tests. runRadar with a stub CoinGecko transport + a fake
 * Solana RPC: bonding-curve tokens enter the radar (labelled), safety
 * scores attach to the snapshot tokens. No live network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { CoinGeckoClient, CoinGeckoTransport } from '../src/intelligence/coingecko';
import { runRadar } from '../src/intelligence/radar';
import { validateSnapshot } from '../src/intelligence/snapshot';
import { SafetyRpc, MintAuthorityInfo, PoolAccountInfo, LpMintInfo, gatherSafety, BURN_ADDRESS } from '../src/intelligence/safety';
import { RAYDIUM_CPMM_PROGRAM, PUMP_PROGRAM, RAYDIUM_CPMM_AUTHORITY } from '../src/intelligence/pool-state';
import { TopHoldersData } from '../src/intelligence/fetch';

const NOW = Date.parse('2026-12-05T00:30:00Z');
const MINT_BOND = bs58.encode(Buffer.alloc(32, 21));
const MINT_CLEAN = bs58.encode(Buffer.alloc(32, 22));
const POOL_BOND = 'PoolBond';
const POOL_CLEAN = 'PoolClean';
const LP_CLEAN = bs58.encode(Buffer.alloc(32, 23));
const CREATOR = bs58.encode(Buffer.alloc(32, 24));

function putMint(buf: Buffer, offset: number, mint: string): void {
  Buffer.from(bs58.decode(mint)).copy(buf, offset);
}

const VAULT0 = bs58.encode(Buffer.alloc(32, 25));
const VAULT1 = bs58.encode(Buffer.alloc(32, 26));

function cpmmBuffer(lpSupply: bigint): Buffer {
  const buf = Buffer.alloc(637);
  putMint(buf, 72, VAULT0);
  putMint(buf, 104, VAULT1);
  putMint(buf, 136, LP_CLEAN);
  putMint(buf, 168, MINT_CLEAN);
  putMint(buf, 200, 'So11111111111111111111111111111111111111112');
  putMint(buf, 40, CREATOR);
  buf.writeBigUInt64LE(lpSupply, 333);
  buf.writeUInt8(0, 329);
  return buf;
}

class FakeRpc implements SafetyRpc {
  constructor(
    private readonly authorities: Map<string, MintAuthorityInfo | null>,
    private readonly pools: Map<string, PoolAccountInfo | null>,
    private readonly lpMints: Map<string, LpMintInfo | null>,
  ) {}
  async getMintAuthorities(mint: string): Promise<MintAuthorityInfo | null> {
    return this.authorities.get(mint) ?? null;
  }
  async getPoolAccount(address: string): Promise<PoolAccountInfo | null> {
    return this.pools.get(address) ?? null;
  }
  async getLpMintInfo(lpMint: string): Promise<LpMintInfo | null> {
    return this.lpMints.get(lpMint) ?? null;
  }
}

function routeKey(path: string, params: Record<string, string>): string {
  const sorted = Object.fromEntries(
    Object.entries(params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return `${path}?${JSON.stringify(sorted)}`;
}

class StubTransport implements CoinGeckoTransport {
  constructor(private readonly routes: Map<string, unknown>) {}
  async get(path: string, params: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
    const key = routeKey(path, params);
    const body = this.routes.has(key) ? this.routes.get(key) : this.routes.get(path);
    if (body === undefined) throw new Error(`stub: no route for ${path}`);
    return { status: 200, body };
  }
}

function poolAttrs(o: Record<string, unknown>): Record<string, unknown> {
  return {
    address: o.address,
    name: o.name,
    pool_created_at: o.pool_created_at,
    reserve_in_usd: o.reserve_in_usd,
    fdv_usd: o.fdv_usd,
    market_cap_usd: o.market_cap_usd,
    price_change_percentage: o.price_change_percentage,
    volume_usd: { h24: o.volume_h24 },
    transactions: { h24: { buys: 60, sells: 40, unique_traders: o.unique_traders } },
  };
}

function poolItem(poolAddr: string, mint: string, o: Record<string, unknown>, dexId: string): Record<string, unknown> {
  return {
    id: `solana_${poolAddr}`,
    type: 'pool',
    attributes: poolAttrs({ address: poolAddr, ...o }),
    relationships: {
      base_token: { data: { id: `solana_${mint}`, type: 'token' } },
      dex: { data: { id: dexId, type: 'dex' } },
    },
  };
}

function tokenBody(mint: string, o: Record<string, unknown>): Record<string, unknown> {
  return { data: { id: `solana_${mint}`, type: 'token', attributes: o } };
}

function poolsBody(pools: Record<string, unknown>[]): Record<string, unknown> {
  return { data: pools };
}

function holdersBody(pcts: number[]): Record<string, unknown> {
  return {
    data: {
      id: 'x',
      type: 'top_holder',
      attributes: {
        last_updated_at: '2026-12-05T00:10:00Z',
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
    data: { id: 'x', type: 'token_holders_snapshot', attributes: { token_holders_list: points } },
    meta: { token: 'x' },
  };
}

function ohlcvBody(candles: number[][]): Record<string, unknown> {
  return {
    data: { id: 'x', type: 'ohlcv_request_response', attributes: { ohlcv_list: candles } },
    meta: {},
  };
}

function stubRoutes(): Map<string, unknown> {
  const routes = new Map<string, unknown>();
  const bondPool = {
    name: 'BOND / SOL',
    pool_created_at: '2026-12-05T00:25:00Z',
    reserve_in_usd: 1_574,
    fdv_usd: 120_000,
    market_cap_usd: 100_000,
    price_change_percentage: { h1: '2', h24: '10' },
    volume_h24: 6_000,
    unique_traders: 30,
  };
  const cleanPool = {
    name: 'CLEAN / SOL',
    pool_created_at: '2026-11-25T00:00:00Z',
    reserve_in_usd: 500_000,
    fdv_usd: 1_200_000,
    market_cap_usd: 1_000_000,
    price_change_percentage: { h1: '1', h24: '8' },
    volume_h24: 100_000,
    unique_traders: 500,
  };
  routes.set('/onchain/networks/solana/trending_pools', {
    data: [
      poolItem(POOL_BOND, MINT_BOND, bondPool, 'pump-fun'),
      poolItem(POOL_CLEAN, MINT_CLEAN, cleanPool, 'raydium'),
    ],
    included: [
      { id: `solana_${MINT_BOND}`, type: 'token', attributes: { address: MINT_BOND, name: 'Bond Token', symbol: 'BOND' } },
      { id: `solana_${MINT_CLEAN}`, type: 'token', attributes: { address: MINT_CLEAN, name: 'Clean Token', symbol: 'CLEAN' } },
    ],
  });
  routes.set('/onchain/networks/solana/new_pools', { data: [], included: [] });
  routes.set(
    `/onchain/networks/solana/tokens/${MINT_BOND}`,
    tokenBody(MINT_BOND, {
      address: MINT_BOND, name: 'Bond Token', symbol: 'BOND', price_usd: 0.0001,
      fdv_usd: 120_000, market_cap_usd: 100_000, total_reserve_in_usd: 1_574,
      volume_usd: { h24: '6000' },
      launchpad_details: { completed: false, graduation_percentage: 12.5, migrated_destination_pool_address: null },
    }),
  );
  routes.set(
    `/onchain/networks/solana/tokens/${MINT_CLEAN}`,
    tokenBody(MINT_CLEAN, {
      address: MINT_CLEAN, name: 'Clean Token', symbol: 'CLEAN', price_usd: 0.001,
      fdv_usd: 1_200_000, market_cap_usd: 1_000_000, total_reserve_in_usd: 500_000,
      volume_usd: { h24: '100000' },
    }),
  );
  routes.set(`/onchain/networks/solana/tokens/${MINT_BOND}/pools`, poolsBody([poolItem(POOL_BOND, MINT_BOND, bondPool, 'pump-fun')]));
  routes.set(`/onchain/networks/solana/tokens/${MINT_CLEAN}/pools`, poolsBody([poolItem(POOL_CLEAN, MINT_CLEAN, cleanPool, 'raydium')]));
  routes.set(`/onchain/networks/solana/tokens/${MINT_BOND}/top_holders`, holdersBody([5, 3]));
  routes.set(`/onchain/networks/solana/tokens/${MINT_CLEAN}/top_holders`, holdersBody([2, 1]));
  routes.set(
    `/onchain/networks/solana/tokens/${MINT_BOND}/holders_chart`,
    chartBody([['2026-12-05T00:25:00Z', 100], ['2026-12-05T00:30:00Z', 150]]),
  );
  routes.set(
    `/onchain/networks/solana/tokens/${MINT_CLEAN}/holders_chart`,
    chartBody([['2026-11-25T00:00:00Z', 5_000], ['2026-12-05T00:00:00Z', 5_100]]),
  );
  routes.set('/onchain/networks/solana/pools/PoolBond/ohlcv/day', ohlcvBody([[1796169600, 0.00009, 0.00011, 0.00008, 0.0001, 50_000]]));
  routes.set('/onchain/networks/solana/pools/PoolClean/ohlcv/day', ohlcvBody([[1796169600, 0.0009, 0.0011, 0.0008, 0.001, 1_000_000]]));
  // P2-4: latest trades, one page per token (the Opportunity inputs).
  routes.set('/onchain/networks/solana/pools/PoolBond/trades', tradesBody());
  routes.set('/onchain/networks/solana/pools/PoolClean/trades', tradesBody());
  // P2-4: BOND is first-seen and young (bonding curve) — the range
  // fetch captures its first 5 minutes. The fixture has 10 equal
  // buyers, so the top-3 concentration is 30% (no safety penalty).
  routes.set('/onchain/networks/solana/pools/PoolBond/trades/range', earlyTradesBody());
  return routes;
}

/** Latest-trades fixture: 3 buys (3 wallets) + 1 sell. */
function tradesBody(): Record<string, unknown> {
  const trade = (i: number, kind: 'buy' | 'sell', wallet: string, vol: string): Record<string, unknown> => ({
    id: `solana_1_${i}`,
    type: 'trade',
    attributes: {
      block_number: 1000 + i,
      block_timestamp: '2026-12-04T10:00:00Z',
      tx_hash: `hash${i}`,
      tx_from_address: wallet,
      kind,
      from_token_address: 'So11111111111111111111111111111111111111112',
      to_token_address: 'TokenMint11111111111111111111111111111111',
      from_token_amount: '1',
      to_token_amount: '100',
      price_from_in_usd: '64',
      price_to_in_usd: '0.0001',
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

/** First-5-minutes fixture: 10 equal buys from 10 wallets (top-3 = 30%). */
function earlyTradesBody(): Record<string, unknown> {
  const data = [];
  for (let i = 1; i <= 10; i++) {
    data.push({
      id: `solana_early_${i}`,
      type: 'trade',
      attributes: {
        block_number: 2000 + i,
        block_timestamp: '2026-12-04T10:01:00Z',
        tx_hash: `early${i}`,
        tx_from_address: `EarlyBuyer${i}11111111111111111111111111111`,
        kind: 'buy',
        from_token_address: 'So11111111111111111111111111111111111111112',
        to_token_address: 'TokenMint11111111111111111111111111111111',
        from_token_amount: '1',
        to_token_amount: '100',
        price_from_in_usd: '64',
        price_to_in_usd: '0.0001',
        volume_in_usd: '10',
      },
    });
  }
  return { data };
}

function fakeRpc(): SafetyRpc {
  const revoked: MintAuthorityInfo = { mintAuthority: null, freezeAuthority: null };
  return new FakeRpc(
    new Map([
      [MINT_BOND, revoked],
      [MINT_CLEAN, revoked],
    ]),
    new Map([
      [POOL_BOND, { owner: PUMP_PROGRAM, data: Buffer.alloc(206) }],
      [POOL_CLEAN, { owner: RAYDIUM_CPMM_PROGRAM, data: cpmmBuffer(1000n) }],
    ]),
    new Map([[LP_CLEAN, { supply: 0n, mintAuthority: null }]]),
  );
}

test('P2-3 wiring: bonding-curve token enters the radar, labelled; safety attaches to both', async () => {
  const client = new CoinGeckoClient(new StubTransport(stubRoutes()));
  const { snapshot: snap } = await runRadar(client, { nowMs: NOW, rpc: fakeRpc() });
  assert.equal(snap.tokens.length, 2, 'bonding token must not be screened out');
  const bond = snap.tokens.find((t) => t.symbol === 'BOND');
  const clean = snap.tokens.find((t) => t.symbol === 'CLEAN');
  assert.ok(bond, 'BOND scored');
  assert.ok(clean, 'CLEAN scored');
  // Bonding curve: labelled, graduation carried, safety 100 (thin
  // liquidity does not apply to a curve; LP check not run).
  assert.equal(bond?.phase, 'bonding-curve');
  assert.equal(bond?.graduationPct, 12.5);
  assert.ok(bond?.flags.includes('BONDING_CURVE'));
  assert.equal(bond?.safety?.raw?.score, 100);
  // P2-4: the early-buyer signal is now known (10 equal buyers, top-3
  // 30% < 60% — no penalty), so 5 of 7 signals are known: 71.4.
  assert.equal(bond?.safety?.raw?.confidence, 71.4);
  // p3-v1: still on the curve -> capped at 65.
  assert.equal(bond?.safety?.score, 65);
  assert.ok(bond?.safety?.caps?.some((c) => c.includes('bonding curve')));
  // Clean token: every p2 signal present -> 100 / 100 before the
  // screen; p3-v1 never shows 100 (ceiling 90, and the confidence
  // cap when CoinGecko's market checks did not run).
  assert.equal(clean?.safety?.raw?.score, 100);
  assert.equal(clean?.safety?.raw?.confidence, 100);
  assert.ok((clean?.safety?.score ?? 100) <= 90);
  assert.ok((clean?.safety?.confidence ?? 100) < 100);
  assert.equal(clean?.phase, undefined);
  assert.deepEqual(validateSnapshot(snap), { ok: true, errors: [] });
});

test('P2-3 wiring: without an RPC the snapshot keeps the v0 shape', async () => {
  const client = new CoinGeckoClient(new StubTransport(stubRoutes()));
  const { snapshot: snap } = await runRadar(client, { nowMs: NOW });
  // Bonding token still enters (phase from launchpad_details), but no safety.
  const bond = snap.tokens.find((t) => t.symbol === 'BOND');
  assert.equal(bond?.phase, 'bonding-curve');
  assert.equal(bond?.safety, undefined);
  assert.deepEqual(validateSnapshot(snap), { ok: true, errors: [] });
});

test('holder concentration: pool/program accounts are excluded from the top-10 (BB84 live case)', async () => {
  // Live 2026-12-05: BB84's top-10 was 72.94% but the #2 holder
  // (11.42%) was the Raydium CPMM authority — the pool vault's
  // owner — so the pool itself was counted. The real top-10 is
  // 61.52%. The fixture mirrors it: authority + burn + vaults +
  // two real holders.
  const rpc = fakeRpc();
  const holders: TopHoldersData = {
    holders: [
      { address: RAYDIUM_CPMM_AUTHORITY, percentage: 11.42 },
      { address: BURN_ADDRESS, percentage: 5 },
      { address: VAULT0, percentage: 3 },
      { address: VAULT1, percentage: 2 },
      { address: 'RealHolder11111111111111111111111111111111', percentage: 11.55 },
      { address: 'RealHolder21111111111111111111111111111111', percentage: 8.22 },
    ],
    lastUpdatedAt: '2026-12-05T00:10:00Z',
  };
  const g = await gatherSafety({
    mint: MINT_CLEAN,
    primaryPoolAddress: POOL_CLEAN,
    primaryPoolDexId: 'raydium',
    holders,
    totalReserveUsd: 500_000,
    rpc,
  });
  // The pool/program accounts (authority 11.42 + burn 5 + vaults
  // 3 + 2) are excluded: top-1 is the real 11.55% holder, top-10
  // is 11.55 + 8.22 = 19.77%.
  assert.equal(g.input.topHolderPctExclPoolBurn, 11.55);
  assert.equal(g.input.top10Pct, 19.77);
  assert.ok(g.evidence.some((e) => e.includes('excluded 4 pool/program account(s)')));
});

test('holder concentration: an unknown pool layout makes the top-holder signals unavailable, not dangerous', async () => {
  const rpc = new FakeRpc(
    new Map([[MINT_CLEAN, { mintAuthority: null, freezeAuthority: null }]]),
    new Map([[POOL_CLEAN, { owner: 'UnknownProg11111111111111111111111111111111', data: Buffer.alloc(100) }]]),
    new Map(),
  );
  const holders: TopHoldersData = {
    holders: [{ address: 'RealHolder11111111111111111111111111111111', percentage: 40 }],
    lastUpdatedAt: '2026-12-05T00:10:00Z',
  };
  const g = await gatherSafety({
    mint: MINT_CLEAN,
    primaryPoolAddress: POOL_CLEAN,
    primaryPoolDexId: null,
    holders,
    totalReserveUsd: 500_000,
    rpc,
  });
  // The 40% holder might be the pool vault — unclassifiable, so the
  // signals are null (confidence down) instead of a danger penalty.
  assert.equal(g.input.topHolderPctExclPoolBurn, null);
  assert.equal(g.input.top10Pct, null);
  assert.ok(g.evidence.some((e) => e.includes('pool layout unknown')));
});
