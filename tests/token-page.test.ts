import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parsePoolStats, parseTopHolders, parseCandles, refreshTokenPages, readTokenPages } from '../src/intelligence/token-page';
import { parseTokenInfo } from '../src/intelligence/token-info';
import { readPages } from '../src/server/dashboard';

const M = (c: string): string => c.repeat(43) + '1';
const POOL = (addr: string) => ({
  id: `solana_${addr}`,
  type: 'pool',
  attributes: {
    address: addr,
    name: 'QI / SOL',
    pool_created_at: '2026-12-04T03:00:00Z',
    base_token_price_usd: '0.00329',
    base_token_price_native_currency: '0.0000241',
    reserve_in_usd: '123200.5',
    locked_liquidity_percentage: '100',
    fdv_usd: '3290000',
    market_cap_usd: null,
    price_change_percentage: { m5: '0.4', m15: '1', m30: '2', h1: '-3.2', h6: '12', h24: '41.5' },
    transactions: {
      m5: { buys: 10, sells: 8, buyers: 9, sellers: 7 },
      h1: { buys: 120, sells: 90, buyers: 80, sellers: 61 },
      h6: { buys: 700, sells: 650, buyers: 400, sellers: 380 },
      h24: { buys: 3000, sells: 2800, buyers: 1500, sellers: 1400 },
    },
    volume_usd: { m5: '1500', h1: '40000', h6: '300000', h24: '1210000' },
  },
  relationships: { dex: { data: { id: 'pumpswap', type: 'dex' } } },
});

test('parsePoolStats: every window from one pool object, numbers from strings, dex id kept', () => {
  const p = parsePoolStats(POOL(M('P')), '2026-12-05T10:00:00.000Z');
  assert.ok(p);
  assert.equal(p!.reserveUsd, 123200.5);
  assert.equal(p!.lockedLiquidityPct, 100);
  assert.equal(p!.marketCapUsd, null);
  assert.equal(p!.dexId, 'pumpswap');
  assert.deepEqual(p!.windows.h1, { priceChangePct: -3.2, buys: 120, sells: 90, buyers: 80, sellers: 61, volumeUsd: 40000 });
  assert.equal(p!.windows.h24.priceChangePct, 41.5);
  assert.equal(parsePoolStats({ attributes: { address: 'not-a-pool' } }, 'x'), null);
});

test('parseTopHolders: sorted, labels cleaned, bad addresses dropped; parseCandles oldest first', () => {
  const h = parseTopHolders(
    { data: { attributes: { last_updated_at: '2026-12-05T09:00:00Z', holders: [
      { address: M('A'), label: 'Raydium <script>', percentage: '3.1' },
      { address: M('B'), label: null, percentage: '12.4' },
      { address: 'bad', percentage: '50' },
    ] } } },
    '2026-12-05T10:00:00.000Z',
  );
  assert.deepEqual(h.holders.map((x) => x.pct), [12.4, 3.1]);
  assert.equal(h.holders[1].label, 'Raydium script');
  const c = parseCandles({ data: { attributes: { ohlcv_list: [[200, 1, 2, 0.5, 1.5, 10], [100, 1, 1, 1, 1, 5], [300, 'x', 1, 1, 1, 1]] } } });
  assert.deepEqual(c.map((x) => x[0]), [100, 200]);
});

test('token info: CoinGecko holder split (top 10, 11-20, 21-40, rest) and https-only links', () => {
  const i = parseTokenInfo({ data: { attributes: {
    holders: { count: 10, distribution_percentage: { top_10: '26.8', '11_20': '9.9', '21_40': '11.6', rest: '51.5' } },
    websites: ['https://qi.example', 'javascript:alert(1)', 'http://plain.example'], twitter_handle: '@qi_token', telegram_handle: 'bad handle!', discord_url: 'https://discord.gg/x',
  } } }, '2026-12-05T10:00:00.000Z');
  assert.deepEqual(i.holdersDist, { top10: 26.8, p11to20: 9.9, p21to40: 11.6, rest: 51.5 });
  assert.deepEqual(i.links, { websites: ['https://qi.example/'], twitter: 'qi_token', telegram: null, discord: 'https://discord.gg/x' });
});

test('refreshTokenPages: one pools/multi call per 30 pools, capped holder and chart calls, cached by TTL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-'));
  const calls: string[] = [];
  const client = {
    get: async (p: string): Promise<unknown> => {
      calls.push(p);
      if (p.includes('/pools/multi/')) return { data: p.split('/multi/')[1].split(',').map(POOL) };
      if (p.endsWith('/top_holders')) return { data: { attributes: { holders: [{ address: M('H'), percentage: '5' }] } } };
      return { data: { attributes: { ohlcv_list: [[100, 1, 2, 0.5, 1.5, 10]] } } };
    },
  };
  const mints = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijk'.split('').map((c) => ({ mint: M(c), pool: M(c === 'A' ? 'z' : c.toLowerCase() === c ? c.toUpperCase() : c.toLowerCase()) }));
  const now = Date.parse('2026-12-05T10:00:00Z');
  const r = await refreshTokenPages(client, dir, mints, now, { maxHolders: 2, maxCharts: 3 });
  assert.equal(calls.filter((c) => c.includes('/pools/multi/')).length, 2); // 35 pools -> 2 calls
  assert.equal(r.holders, 2);
  assert.equal(r.charts, 3);
  const pages = readTokenPages(dir);
  assert.equal(pages[M('B')].pool?.reserveUsd, 123200.5);
  calls.length = 0;
  await refreshTokenPages(client, dir, mints.slice(0, 3), now + 5 * 60_000, { maxHolders: 2, maxCharts: 3 });
  assert.equal(calls.filter((c) => c.includes('/pools/multi/')).length, 0, 'pool stats are fresh for 10 min');
  assert.deepEqual(Object.keys(readPages(dir, now + 25 * 3_600_000).pages), [], 'pages older than 24h are not served');
});

import { parseTrendList } from '../src/intelligence/token-info';

test('parseTrendList: GeckoTerminal order kept, base token from included, bad ids dropped, names cleaned on read', () => {
  const body = {
    data: [
      { attributes: { address: M('p'), base_token_price_usd: '0.5', reserve_in_usd: '90000', volume_usd: { h24: '1000' }, price_change_percentage: { h1: '5', h24: '-2' }, pool_created_at: '2026-12-05T01:00:00Z' }, relationships: { base_token: { data: { id: `solana_${M('A')}` } } } },
      { attributes: { address: 'bad' }, relationships: { base_token: { data: { id: `solana_${M('B')}` } } } },
      { attributes: { address: M('q') }, relationships: { base_token: { data: { id: `solana_${M('C')}` } } } },
    ],
    included: [{ id: `solana_${M('A')}`, attributes: { symbol: 'QI', name: 'Qi', image_url: 'https://coin-images.coingecko.com/x.png' } }],
  };
  const l = parseTrendList(body, '2026-12-05T10:00:00.000Z');
  assert.deepEqual(l.items.map((i) => [i.rank, i.mint]), [[1, M('A')], [2, M('C')]]);
  assert.equal(l.items[0].symbol, 'QI');
  assert.equal(l.items[0].reserveUsd, 90000);
  assert.equal(l.items[0].chg1h, 5);
});
