/**
 * CoinGecko Demo tier — tests (owner 2026-12-05, judge fix A + C).
 * No live network: the transport is stubbed (global fetch) and the
 * radar runs on a fake transport that 401s the Analyst-only
 * endpoints, the way the Demo plan does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import {
  CoinGeckoClient,
  CoinGeckoError,
  DEMO_BASE_URL,
  EnvKeyTransport,
  PRO_BASE_URL,
  type CoinGeckoTier,
  type CoinGeckoTransport,
} from '../src/intelligence/coingecko';
import { buildClient, coinGeckoTierSetting, resolveClient } from '../src/intelligence/cli';
import { runRadar } from '../src/intelligence/radar';
import { envInt, envOr, envString, valueOr } from '../src/util/env';
import { RAYDIUM_CPMM_PROGRAM } from '../src/intelligence/pool-state';
import type { SafetyRpc } from '../src/intelligence/safety';

// Fake keys for the header tests — named constants, never inline
// key-like literals (the pre-push key check flags CG-... strings
// and quoted values assigned to COINGECKO_API_KEY).
const DEMO_FAKE_KEY = 'demo-test-key-not-real';
const PRO_FAKE_KEY = 'pro-test-key-not-real';

// ---------------------------------------------------------------- env helper
test('env helper: unset, empty, and whitespace-only all mean missing', () => {
  const name = 'LT_TEST_ENV_HELPER_X';
  delete process.env[name];
  assert.equal(envString(name), undefined);
  assert.equal(envOr(name, 'fallback'), 'fallback');
  assert.equal(envInt(name, 42), 42);
  process.env[name] = '';
  assert.equal(envString(name), undefined);
  assert.equal(envOr(name, 'fallback'), 'fallback');
  assert.equal(envInt(name, 42), 42);
  process.env[name] = '   ';
  assert.equal(envString(name), undefined);
  assert.equal(envOr(name, 'fallback'), 'fallback');
  assert.equal(envInt(name, 42), 42);
  process.env[name] = '  hello  ';
  assert.equal(envString(name), 'hello');
  assert.equal(envOr(name, 'fallback'), 'hello');
  process.env[name] = '7';
  assert.equal(envInt(name, 42), 7);
  process.env[name] = 'not-a-number';
  assert.equal(envInt(name, 42), 42);
  delete process.env[name];
  assert.equal(valueOr(undefined, 'd'), 'd');
  assert.equal(valueOr('', 'd'), 'd');
  assert.equal(valueOr('  ', 'd'), 'd');
  assert.equal(valueOr('x', 'd'), 'x');
});

// ------------------------------------------------------------ tier selection
test('coinGeckoTierSetting: pro/demo/auto, invalid rejected, empty = auto', () => {
  const saved = process.env.COINGECKO_API_TIER;
  try {
    delete process.env.COINGECKO_API_TIER;
    assert.equal(coinGeckoTierSetting(), 'auto');
    process.env.COINGECKO_API_TIER = '';
    assert.equal(coinGeckoTierSetting(), 'auto');
    process.env.COINGECKO_API_TIER = 'demo';
    assert.equal(coinGeckoTierSetting(), 'demo');
    process.env.COINGECKO_API_TIER = 'pro';
    assert.equal(coinGeckoTierSetting(), 'pro');
    process.env.COINGECKO_API_TIER = 'DEMO';
    assert.equal(coinGeckoTierSetting(), 'demo');
    process.env.COINGECKO_API_TIER = 'bogus';
    assert.throws(() => coinGeckoTierSetting(), /COINGECKO_API_TIER="bogus" is invalid/);
  } finally {
    if (saved === undefined) delete process.env.COINGECKO_API_TIER;
    else process.env.COINGECKO_API_TIER = saved;
  }
});

test('buildClient: COINGECKO_API_TIER=demo builds a Demo client, pro builds Pro', () => {
  const savedKey = process.env.COINGECKO_API_KEY;
  const savedTier = process.env.COINGECKO_API_TIER;
  const savedHelper = process.env.COINGECKO_HELPER;
  try {
    process.env.COINGECKO_API_KEY = DEMO_FAKE_KEY;
    delete process.env.COINGECKO_HELPER;
    process.env.COINGECKO_API_TIER = 'demo';
    assert.equal(buildClient().tier, 'demo');
    process.env.COINGECKO_API_TIER = 'pro';
    assert.equal(buildClient().tier, 'pro');
    delete process.env.COINGECKO_API_TIER;
    assert.equal(buildClient().tier, 'pro');
    // Keyless Demo stand-in: no key + explicit demo tier -> a Demo
    // client with no key header (the public base answers /ping,
    // trending_pools and new_pools without a key).
    delete process.env.COINGECKO_API_KEY;
    process.env.COINGECKO_API_TIER = 'demo';
    assert.equal(buildClient().tier, 'demo');
    // No key, no tier, no helper -> still "no credentials".
    delete process.env.COINGECKO_API_TIER;
    assert.throws(() => buildClient(), /No CoinGecko credentials/);
  } finally {
    if (savedKey === undefined) delete process.env.COINGECKO_API_KEY;
    else process.env.COINGECKO_API_KEY = savedKey;
    if (savedTier === undefined) delete process.env.COINGECKO_API_TIER;
    else process.env.COINGECKO_API_TIER = savedTier;
    if (savedHelper === undefined) delete process.env.COINGECKO_HELPER;
    else process.env.COINGECKO_HELPER = savedHelper;
  }
});

test('Demo pacing: concurrent calls are serialized at >=6s apart (no burst)', async () => {
  const starts: number[] = [];
  const f = stubFetch(() => {
    starts.push(Date.now());
    return { status: 200, body: { gecko_says: 'ok' } };
  });
  try {
    const client = new CoinGeckoClient(new EnvKeyTransport(DEMO_FAKE_KEY, 'demo'));
    // Three concurrent calls: the pace queue must serialize them,
    // so the fetch starts land ~6s apart (not all at once).
    await Promise.all([client.ping(), client.ping(), client.ping()]);
    assert.equal(starts.length, 3);
    const gaps = [starts[1] - starts[0], starts[2] - starts[1]];
    for (const gap of gaps) {
      assert.ok(gap >= 5000, `concurrent Demo calls must be >=5s apart, got ${gap}ms`);
    }
  } finally {
    f.restore();
  }
});

test('EnvKeyTransport: keyless Demo sends no key header at all', async () => {
  const f = stubFetch(() => ({ status: 200, body: { gecko_says: 'ok' } }));
  try {
    const client = new CoinGeckoClient(new EnvKeyTransport(undefined, 'demo'));
    assert.equal(client.tier, 'demo');
    assert.equal(client.hasKey, false);
    await client.ping();
    assert.equal(f.captured.length, 1);
    assert.ok(f.captured[0].url.startsWith(`${DEMO_BASE_URL}/ping`));
    assert.equal(f.captured[0].headers['x-cg-demo-api-key'], undefined);
    assert.equal(f.captured[0].headers['x-cg-pro-api-key'], undefined);
  } finally {
    f.restore();
  }
  // A Pro transport without a key still throws (no keyless Pro).
  assert.throws(() => new EnvKeyTransport(undefined, 'pro'), /COINGECKO_API_KEY is missing/);
});

// ------------------------------------------------------- transport base/header
type CapturedFetch = { url: string; headers: Record<string, string> };
function stubFetch(handler: (url: string) => { status: number; body: unknown }): { captured: CapturedFetch[]; restore: () => void } {
  const captured: CapturedFetch[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: { headers?: Record<string, string> }) => {
    captured.push({ url, headers: { ...(init?.headers ?? {}) } });
    const r = handler(url);
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: { get: () => null },
      json: async () => r.body,
    } as unknown as Response;
  }) as typeof fetch;
  return { captured, restore: () => { globalThis.fetch = original; } };
}

test('EnvKeyTransport: Demo uses the Demo base + x-cg-demo-api-key header; Pro uses the Pro base + x-cg-pro-api-key; the key is never in the URL', async () => {
  const { EnvKeyTransport } = await import('../src/intelligence/coingecko');
  const demo = stubFetch(() => ({ status: 200, body: { gecko_says: 'ok' } }));
  try {
    const client = new CoinGeckoClient(new EnvKeyTransport(DEMO_FAKE_KEY, 'demo'));
    assert.equal(client.tier, 'demo');
    await client.ping();
    assert.equal(demo.captured.length, 1);
    assert.ok(demo.captured[0].url.startsWith(`${DEMO_BASE_URL}/ping`), demo.captured[0].url);
    assert.equal(demo.captured[0].headers['x-cg-demo-api-key'], DEMO_FAKE_KEY);
    assert.equal(demo.captured[0].headers['x-cg-pro-api-key'], undefined);
    assert.ok(!demo.captured[0].url.includes(DEMO_FAKE_KEY), 'key must not be in the URL');
  } finally {
    demo.restore();
  }
  const pro = stubFetch(() => ({ status: 200, body: { gecko_says: 'ok' } }));
  try {
    const client = new CoinGeckoClient(new EnvKeyTransport(PRO_FAKE_KEY, 'pro'));
    assert.equal(client.tier, 'pro');
    await client.ping();
    assert.ok(pro.captured[0].url.startsWith(`${PRO_BASE_URL}/ping`), pro.captured[0].url);
    assert.equal(pro.captured[0].headers['x-cg-pro-api-key'], PRO_FAKE_KEY);
    assert.equal(pro.captured[0].headers['x-cg-demo-api-key'], undefined);
    assert.ok(!pro.captured[0].url.includes(PRO_FAKE_KEY), 'key must not be in the URL');
  } finally {
    pro.restore();
  }
});

// ------------------------------------------------------------- auto-detection
test('resolveClient auto-detect: Pro /ping 401 -> Demo /ping 200 returns a Demo client', async () => {
  const savedKey = process.env.COINGECKO_API_KEY;
  const savedTier = process.env.COINGECKO_API_TIER;
  const savedHelper = process.env.COINGECKO_HELPER;
  try {
    process.env.COINGECKO_API_KEY = DEMO_FAKE_KEY;
    delete process.env.COINGECKO_API_TIER;
    delete process.env.COINGECKO_HELPER;
    const seen: string[] = [];
    const f = stubFetch((url) => {
      seen.push(url);
      if (url.startsWith(PRO_BASE_URL)) return { status: 401, body: { status: { error_code: 401, error_message: 'invalid key' } } };
      return { status: 200, body: { gecko_says: 'ok' } };
    });
    try {
      const resolved = await resolveClient(buildClient());
      assert.equal(resolved.tier, 'demo');
      assert.ok(seen.some((u) => u.startsWith(PRO_BASE_URL)), 'Pro /ping was tried first');
      assert.ok(seen.some((u) => u.startsWith(DEMO_BASE_URL)), 'Demo /ping was retried');
    } finally {
      f.restore();
    }
  } finally {
    if (savedKey === undefined) delete process.env.COINGECKO_API_KEY;
    else process.env.COINGECKO_API_KEY = savedKey;
    if (savedTier === undefined) delete process.env.COINGECKO_API_TIER;
    else process.env.COINGECKO_API_TIER = savedTier;
    if (savedHelper === undefined) delete process.env.COINGECKO_HELPER;
    else process.env.COINGECKO_HELPER = savedHelper;
  }
});

test('resolveClient auto-detect: Pro /ping 200 stays Pro; /ping failing on both bases throws', async () => {
  const savedKey = process.env.COINGECKO_API_KEY;
  const savedTier = process.env.COINGECKO_API_TIER;
  const savedHelper = process.env.COINGECKO_HELPER;
  try {
    process.env.COINGECKO_API_KEY = DEMO_FAKE_KEY;
    delete process.env.COINGECKO_API_TIER;
    delete process.env.COINGECKO_HELPER;
    const ok = stubFetch(() => ({ status: 200, body: { gecko_says: 'ok' } }));
    try {
      assert.equal((await resolveClient(buildClient())).tier, 'pro');
    } finally {
      ok.restore();
    }
    const bad = stubFetch(() => ({ status: 401, body: { status: { error_code: 401, error_message: 'invalid key' } } }));
    try {
      await assert.rejects(() => resolveClient(buildClient()), /rejected for \/ping/);
    } finally {
      bad.restore();
    }
  } finally {
    if (savedKey === undefined) delete process.env.COINGECKO_API_KEY;
    else process.env.COINGECKO_API_KEY = savedKey;
    if (savedTier === undefined) delete process.env.COINGECKO_API_TIER;
    else process.env.COINGECKO_API_TIER = savedTier;
    if (savedHelper === undefined) delete process.env.COINGECKO_HELPER;
    else process.env.COINGECKO_HELPER = savedHelper;
  }
});

// ------------------------------------------------------- Demo radar behaviour
const NOW = Date.parse('2026-12-02T10:30:00Z');
const MINT = 'DemoMint1111111111111111111111111111111111';
const POOL = 'PoolDemo1';

function discoveryBody(): Record<string, unknown> {
  return {
    data: [
      {
        id: 'solana_PoolDemo1',
        type: 'pool',
        attributes: {
          address: POOL,
          name: 'DEMO / SOL',
          pool_created_at: '2026-11-01T00:00:00Z',
          base_token_price_usd: '0.001',
          reserve_in_usd: '600000',
          market_cap_usd: '1000000',
          fdv_usd: '1400000',
          price_change_percentage: { h1: '2', h24: '10' },
          volume_usd: { h24: '100000' },
          transactions: { h24: { buys: 5000, sells: 4000, unique_traders: 5000 } },
        },
        relationships: { base_token: { data: { id: `solana_${MINT}`, type: 'token' } } },
      },
    ],
    included: [{ id: `solana_${MINT}`, type: 'token', attributes: { address: MINT, name: 'Demo Token', symbol: 'DEMO' } }],
  };
}

function tokenBody(): Record<string, unknown> {
  return {
    data: {
      id: `solana_${MINT}`,
      type: 'token',
      attributes: {
        address: MINT,
        name: 'Demo Token',
        symbol: 'DEMO',
        price_usd: '0.001',
        market_cap_usd: '1000000',
        fdv_usd: '1400000',
        total_reserve_in_usd: '600000',
        volume_usd: { h24: '100000' },
      },
    },
  };
}

function poolsBody(): Record<string, unknown> {
  return {
    data: [
      {
        id: 'solana_pool0',
        type: 'pool',
        attributes: {
          address: POOL,
          name: 'DEMO / SOL',
          pool_created_at: '2026-11-01T00:00:00Z',
          base_token_price_usd: '0.001',
          reserve_in_usd: '600000',
          market_cap_usd: '1000000',
          fdv_usd: '1400000',
          price_change_percentage: { h1: '2', h24: '10' },
          volume_usd: { h24: '100000' },
          transactions: { h24: { buys: 5000, sells: 4000, unique_traders: 5000 } },
        },
        relationships: { dex: { data: { id: 'raydium', type: 'dex' } } },
      },
    ],
  };
}

function holdersBody(): Record<string, unknown> {
  return {
    data: {
      id: 'x',
      type: 'top_holder',
      attributes: {
        last_updated_at: '2026-12-02T10:10:00Z',
        // Top-10 sum 61.5% (like BB84's real data: top1 11.5%, top-10
        // 61.5% > 50% -> -20) — NOT a single 61.5% holder, which
        // would be a top-1 danger (-40) on top of the top-10 penalty.
        holders: [11.5, 10, 9, 8, 7, 6, 5, 3, 1.5, 0.5].map((p, i) => ({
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

function chartBody(): Record<string, unknown> {
  return {
    data: {
      id: 'x',
      type: 'token_holders_snapshot',
      attributes: { token_holders_list: [['2026-11-25T00:00:00Z', 100000], ['2026-12-02T00:00:00Z', 112000]] },
    },
  };
}

function ohlcvBody(): Record<string, unknown> {
  return {
    data: {
      id: 'x',
      type: 'ohlcv_request_response',
      attributes: { ohlcv_list: [[1796169600, 0.0009, 0.0011, 0.0008, 0.001, 1000000]] },
    },
  };
}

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
      to_token_address: MINT,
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

/** Transport that 401s the Analyst-only endpoints, the way the Demo plan does. */
class DemoStubTransport implements CoinGeckoTransport {
  readonly tier: CoinGeckoTier;
  constructor(private readonly analystOnly: Set<string>) {
    // The stub simulates the Demo tier: the Analyst-only paths 401,
    // the rest serve fixtures. The control run (empty set) is the
    // Analyst tier; the Demo run passes ANALYST_ONLY.
    this.tier = analystOnly.size > 0 ? 'demo' : 'pro';
  }
  async get(path: string): Promise<{ status: number; body: unknown }> {
    if (this.analystOnly.has(path)) {
      throw new CoinGeckoError(`CoinGecko request rejected for ${path}`, 401);
    }
    const routes: Record<string, unknown> = {
      '/onchain/networks/solana/trending_pools': discoveryBody(),
      '/onchain/networks/solana/new_pools': { data: [], included: [] },
      [`/onchain/networks/solana/tokens/${MINT}`]: tokenBody(),
      [`/onchain/networks/solana/tokens/${MINT}/pools`]: poolsBody(),
      [`/onchain/networks/solana/tokens/${MINT}/top_holders`]: holdersBody(),
      [`/onchain/networks/solana/tokens/${MINT}/holders_chart`]: chartBody(),
      [`/onchain/networks/solana/pools/${POOL}/ohlcv/day`]: ohlcvBody(),
      [`/onchain/networks/solana/pools/${POOL}/trades`]: tradesBody(),
      [`/onchain/networks/solana/pools/${POOL}/trades/range`]: tradesBody(),
    };
    const body = routes[path];
    if (body === undefined) throw new Error(`stub: no route for ${path}`);
    return { status: 200, body };
  }
}

/** Authorities revoked; the pool is a Raydium CPMM pool with its LP burned (classifiable, so the holder signals are used). */
class FakeRpc implements SafetyRpc {
  private readonly lpMint = bs58.encode(Buffer.alloc(32, 23));
  private readonly buf: Buffer;
  constructor() {
    const buf = Buffer.alloc(637);
    const putMint = (offset: number, mint: string): void => {
      Buffer.from(bs58.decode(mint)).copy(buf, offset);
    };
    putMint(72, bs58.encode(Buffer.alloc(32, 25)));
    putMint(104, bs58.encode(Buffer.alloc(32, 26)));
    putMint(136, this.lpMint);
    putMint(168, MINT);
    putMint(200, 'So11111111111111111111111111111111111111112');
    putMint(40, bs58.encode(Buffer.alloc(32, 24)));
    buf.writeBigUInt64LE(1000n, 333);
    buf.writeUInt8(0, 329);
    this.buf = buf;
  }
  async getMintAuthorities(): Promise<{ mintAuthority: null; freezeAuthority: null }> {
    return { mintAuthority: null, freezeAuthority: null };
  }
  async getPoolAccount(address: string): Promise<{ owner: string; data: Buffer } | null> {
    return address === POOL ? { owner: RAYDIUM_CPMM_PROGRAM, data: this.buf } : null;
  }
  async getLpMintInfo(mint: string): Promise<{ supply: bigint; mintAuthority: null } | null> {
    return mint === this.lpMint ? { supply: 0n, mintAuthority: null } : null;
  }
}

function fakeRpc(): SafetyRpc {
  return new FakeRpc();
}

const ANALYST_ONLY = new Set([
  `/onchain/networks/solana/tokens/${MINT}/top_holders`,
  `/onchain/networks/solana/tokens/${MINT}/holders_chart`,
  `/onchain/networks/solana/pools/${POOL}/trades/range`,
]);

test('Demo radar: Analyst-only endpoints 401 -> token still scored, light, Safety never lowered, confidence lower', async () => {
  // Control run (Analyst): every endpoint works.
  const control = await runRadar(new CoinGeckoClient(new DemoStubTransport(new Set())), { nowMs: NOW, rpc: fakeRpc() });
  assert.equal(control.snapshot.tokens.length, 1);
  assert.equal(control.snapshot.source, 'coingecko-pro');
  const controlToken = control.snapshot.tokens[0];
  assert.equal(controlToken.scoring, 'full');
  // Top-10 61.5% (> 50%) costs -20 on the Analyst run (p2 checks).
  assert.equal(controlToken.safety?.raw?.score, 80);
  // Demo run: the holder endpoints 401 (Analyst-only). The cycle
  // still scores the token — it never exits on one rejected endpoint.
  const demo = await runRadar(new CoinGeckoClient(new DemoStubTransport(ANALYST_ONLY)), { nowMs: NOW, rpc: fakeRpc() });
  assert.equal(demo.snapshot.tokens.length, 1);
  // The snapshot records which tier produced it.
  assert.equal(demo.snapshot.source, 'coingecko-demo');
  const demoToken = demo.snapshot.tokens[0];
  assert.equal(demoToken.scoring, 'light');
  // p2-v2 rule, still true for the p2 checks: missing data lowers
  // CONFIDENCE, never the p2 Safety. The Demo run cannot see the
  // holder concentration, so its p2 Safety is HIGHER (no penalty)
  // while its confidence is lower.
  assert.ok((demoToken.safety?.raw?.score ?? 0) >= (controlToken.safety?.raw?.score ?? 0), `Demo p2 Safety ${demoToken.safety?.raw?.score} must not be below Analyst ${controlToken.safety?.raw?.score}`);
  // p3-v1 (owner 2026-12-05): a score can only be as strong as the
  // checks behind it — the Demo score is capped at 50 + 0.4 x confidence.
  assert.ok((demoToken.safety?.score ?? 100) <= 50 + 0.4 * (demoToken.safety?.confidence ?? 0) + 1e-9);
  assert.ok(
    (demoToken.safety?.confidence ?? 100) < (controlToken.safety?.confidence ?? 0),
    `Demo Safety confidence ${demoToken.safety?.confidence} must be below Analyst ${controlToken.safety?.confidence}`,
  );
  assert.ok(demoToken.missing.some((m) => m.includes('top_holders')), 'missing[] records the rejected endpoint');
});
