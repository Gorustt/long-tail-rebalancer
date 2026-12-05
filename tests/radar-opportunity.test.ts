import test from 'node:test';
import assert from 'node:assert/strict';
import { CoinGeckoClient, CoinGeckoTransport } from '../src/intelligence/coingecko';
import { runRadar } from '../src/intelligence/radar';
import { snapshotRowsForRun } from '../src/intelligence/snapshots';
import { SafetyRpc, MintAuthorityInfo, PoolAccountInfo, LpMintInfo } from '../src/intelligence/safety';
import { RAYDIUM_CPMM_PROGRAM } from '../src/intelligence/pool-state';

const NOW = Date.parse('2026-12-05T01:00:00.000Z');
const MINT = 'YoungMint111111111111111111111111111111111';
const POOL = 'YoungPool11111111111111111111111111111111';
const LP_MINT = 'LpMint11111111111111111111111111111111111';

class StubTransport implements CoinGeckoTransport {
  constructor(private readonly routes: Map<string, unknown>) {}
  async get(path: string, params: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
    const body = this.routes.get(path);
    if (body === undefined) throw new Error(`stub: no route for ${path}`);
    return { status: 200, body };
  }
}

function poolItem(poolAddress: string, mint: string, attrs: Record<string, unknown>): Record<string, unknown> {
  return {
    id: `solana_${poolAddress}`,
    type: 'pool',
    attributes: attrs,
    relationships: { base_token: { data: { id: `solana_${mint}`, type: 'token' } } },
  };
}

function stubRoutes(): Map<string, unknown> {
  const routes = new Map<string, unknown>();
  const createdAt = new Date(NOW - 300_000).toISOString(); // 5 min old (young: < 1h, window still fresh)
  const attrs = {
    address: POOL,
    name: 'YOUNG / SOL',
    pool_created_at: createdAt,
    reserve_in_usd: 80_000,
    market_cap_usd: 500_000,
    fdv_usd: 500_000,
    price_change_percentage: { h1: '10', h24: '40' },
    volume_usd: { h24: 200_000 },
    transactions: { h24: { buys: 800, sells: 200, unique_traders: 400 } },
  };
  routes.set('/onchain/networks/solana/trending_pools', {
    data: [poolItem(POOL, MINT, attrs)],
    included: [{ id: `solana_${MINT}`, type: 'token', attributes: { address: MINT, name: 'Young Token', symbol: 'YOUNG' } }],
  });
  routes.set('/onchain/networks/solana/new_pools', { data: [], included: [] });
  routes.set(`/onchain/networks/solana/tokens/${MINT}`, {
    data: {
      id: `solana_${MINT}`,
      type: 'token',
      attributes: {
        address: MINT, name: 'Young Token', symbol: 'YOUNG', price_usd: 0.001,
        fdv_usd: 500_000, market_cap_usd: 500_000, total_reserve_in_usd: 80_000,
        volume_usd: { h24: '200000' },
      },
    },
  });
  routes.set(`/onchain/networks/solana/tokens/${MINT}/pools`, {
    data: [poolItem(POOL, MINT, attrs)],
  });
  routes.set(`/onchain/networks/solana/tokens/${MINT}/top_holders`, {
    data: {
      id: 'x',
      type: 'top_holder',
      attributes: {
        last_updated_at: '2026-12-05T00:00:00Z',
        holders: [
          { rank: 1, address: 'HolderA11111111111111111111111111111111', percentage: '3', amount: '1', value: '1' },
          { rank: 2, address: 'HolderB11111111111111111111111111111111', percentage: '2', amount: '1', value: '1' },
        ],
      },
    },
  });
  routes.set(`/onchain/networks/solana/tokens/${MINT}/holders_chart`, {
    data: {
      id: 'x',
      type: 'token_holders_snapshot',
      attributes: { token_holders_list: [['2026-12-05T00:55:00Z', 100], ['2026-12-05T01:00:00Z', 120]] },
    },
  });
  routes.set(`/onchain/networks/solana/pools/${POOL}/ohlcv/day`, {
    data: { id: 'x', type: 'ohlcv_request_response', attributes: { ohlcv_list: [[1796169600, 0.0009, 0.0011, 0.0008, 0.001, 200_000]] } },
  });
  // Latest trades: 150 distinct buyers, 75% buys.
  const trades = [];
  for (let i = 0; i < 150; i++) {
    trades.push({
      id: `solana_t${i}`,
      type: 'trade',
      attributes: {
        block_number: 1000 + i,
        block_timestamp: '2026-12-05T00:50:00Z',
        tx_hash: `h${i}`,
        tx_from_address: `Buyer${i}111111111111111111111111111111`,
        kind: 'buy',
        from_token_address: 'So11111111111111111111111111111111111111112',
        to_token_address: MINT,
        from_token_amount: '1',
        to_token_amount: '100',
        price_from_in_usd: '64',
        price_to_in_usd: '0.001',
        volume_in_usd: '10',
      },
    });
  }
  for (let i = 0; i < 50; i++) {
    trades.push({
      id: `solana_s${i}`,
      type: 'trade',
      attributes: {
        block_number: 2000 + i,
        block_timestamp: '2026-12-05T00:55:00Z',
        tx_hash: `s${i}`,
        tx_from_address: `Seller${i}111111111111111111111111111111`,
        kind: 'sell',
        from_token_address: MINT,
        to_token_address: 'So11111111111111111111111111111111111111112',
        from_token_amount: '100',
        to_token_amount: '0.01',
        price_from_in_usd: '0.001',
        price_to_in_usd: '64',
        volume_in_usd: '10',
      },
    });
  }
  routes.set(`/onchain/networks/solana/pools/${POOL}/trades`, { data: trades });
  // First 5 minutes: 10 equal buyers (top-3 = 30%, no safety penalty).
  const early = [];
  for (let i = 0; i < 10; i++) {
    early.push({
      id: `solana_e${i}`,
      type: 'trade',
      attributes: {
        block_number: 3000 + i,
        block_timestamp: '2026-12-05T00:01:00Z',
        tx_hash: `e${i}`,
        tx_from_address: `Early${i}1111111111111111111111111111111`,
        kind: 'buy',
        from_token_address: 'So11111111111111111111111111111111111111112',
        to_token_address: MINT,
        from_token_amount: '1',
        to_token_amount: '100',
        price_from_in_usd: '64',
        price_to_in_usd: '0.001',
        volume_in_usd: '10',
      },
    });
  }
  routes.set(`/onchain/networks/solana/pools/${POOL}/trades/range`, { data: early });
  return routes;
}

function cpmmBuffer(lpSupply: bigint): Buffer {
  const b = Buffer.alloc(637);
  b.writeBigUInt64LE(lpSupply, 333);
  return b;
}

class FakeRpc implements SafetyRpc {
  async getMintAuthorities(): Promise<MintAuthorityInfo | null> {
    return { mintAuthority: null, freezeAuthority: null };
  }
  async getPoolAccount(): Promise<PoolAccountInfo | null> {
    return { owner: RAYDIUM_CPMM_PROGRAM, data: cpmmBuffer(1000n) };
  }
  async getLpMintInfo(): Promise<LpMintInfo | null> {
    return { supply: 0n, mintAuthority: null };
  }
}

test('P2-4 wiring: a young runner gets an Opportunity score, two flags and a Safe block (p3-v1 young-pool cap)', async () => {
  const client = new CoinGeckoClient(new StubTransport(stubRoutes()));
  const run = await runRadar(client, { nowMs: NOW, rpc: new FakeRpc(), configHash: 'testcfg' });
  assert.equal(run.snapshot.tokens.length, 1);
  const t = run.snapshot.tokens[0];
  assert.equal(t.symbol, 'YOUNG');
  // Opportunity: young (1h), holders +20%, 150 buyers, 75% buys, trending.
  assert.ok(t.opportunity, 'opportunity attaches');
  assert.ok((t.opportunity?.score ?? 0) >= 70, `opportunity high: ${t.opportunity?.score}`);
  assert.equal(t.opportunity?.fading, false);
  // p2 checks are all clean (100); p3-v1 caps a pool under 24h at 80.
  assert.equal(t.safety?.raw?.score, 100);
  assert.equal(t.safety?.score, 80);
  assert.ok(t.safety?.caps?.some((c) => c.includes('under 24h')));
  // The universe log carries the discovered pool.
  assert.equal(run.universePools.length, 1);
  assert.equal(run.universePools[0].mint, MINT);
  // Rows: opportunity >= 70 and safety 80 -> Balanced and Degen flags;
  // Safe (min 85) is a block until the pool has lived 24h (p3-v1).
  assert.equal(run.flagRows.length, 3);
  assert.deepEqual(run.flagRows.map((r) => [r.preset, r.kind]), [['safe', 'block'], ['balanced', 'flag'], ['degen', 'flag']]);
  assert.equal(run.flagRows[0].safetyVersion, 'safety-v1+screen-v1');
  assert.equal(run.flagRows[0].configHash, 'testcfg');
  assert.equal(run.flagRows[0].opportunityVersion, 'opportunity-v1');
  // Snapshot rows carry the opportunity (no longer null).
  const rows = snapshotRowsForRun(run, 'run-1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].opportunity, t.opportunity?.score ?? null);
  assert.equal(rows[0].opportunityConfidence, t.opportunity?.confidence ?? null);
  assert.equal(rows[0].tradeCount, 200);
});
