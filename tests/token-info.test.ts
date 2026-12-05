/**
 * CoinGecko token info + 5-minute trending + pool pulse: parsing from
 * the shapes the Analyst key returned live on 2026-12-05 (probe run),
 * the per-cycle call cap, the one-hour cache, and the radar API join.
 * Display only: none of this reaches a score.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CoinGeckoClient, type CoinGeckoTransport } from '../src/intelligence/coingecko';
import { marketPulse, parsePoolAttributes } from '../src/intelligence/fetch';
import { devLaunchCounts, parseHot5m, parseTokenInfo, readTokenInfo, refreshTokenInfo, TTL_MS } from '../src/intelligence/token-info';
import { readRadar } from '../src/server/dashboard';

const M = (c: string) => c.repeat(43) + '1';
const TRENDING_INFO = {
  data: { attributes: {
    image_url: 'https://coin-images.coingecko.com/coins/images/1/large/x.png?1',
    gt_score: 84.935, gt_score_details: { pool: 65.714, transaction: 100, creation: 100, info: 100, holders: 93.75 },
    gt_verified: false, categories: ['Inu', '<b>x</b>'], twitter_handle: 'abc', websites: [],
    holders: { count: 10260, distribution_percentage: { top_10: '26.8024', '11_20': '9.9', '21_40': '11.6', rest: '51.5' } },
    mint_authority: 'no', freeze_authority: 'yes', is_honeypot: 'unknown', is_nsfw: false, developer_holding_percentage: '3.5',
  } },
};
const NEW_PAIR_INFO = {
  data: { attributes: {
    gt_score: null, gt_score_details: { pool: 0, transaction: 0, creation: 0, info: 0, holders: 0 },
    holders: { count: null, distribution_percentage: null }, mint_authority: 'no', freeze_authority: 'no', is_honeypot: 'unknown',
    image_url: 'missing.png',
  } },
};

test('parseTokenInfo: trending token and a brand-new pair', () => {
  const a = parseTokenInfo(TRENDING_INFO, '2026-12-05T10:00:00.000Z');
  assert.equal(Math.round(a.gtScore as number), 85);
  assert.deepEqual(a.gtParts, { pool: 65.714, transaction: 100, creation: 100, info: 100, holders: 93.75 });
  assert.equal(a.holdersCount, 10260);
  assert.equal(a.top10Pct, 26.8024);
  assert.equal(a.devHoldingPct, 3.5);
  assert.equal(a.mintAuthority, false);
  assert.equal(a.freezeAuthority, true);
  assert.equal(a.honeypot, 'unknown');
  assert.equal(a.hasSocials, true);
  assert.deepEqual(a.categories, ['Inu', 'bxb']);
  assert.ok(a.imageUrl?.startsWith('https://coin-images.coingecko.com/'));
  const b = parseTokenInfo(NEW_PAIR_INFO, '2026-12-05T10:00:00.000Z');
  assert.equal(b.gtScore, null);
  assert.equal(b.gtParts, null, 'all-zero parts with no score mean "not rated yet"');
  assert.equal(b.holdersCount, null);
  assert.equal(b.hasSocials, false);
  assert.equal(b.imageUrl, null);
  assert.equal(parseTokenInfo(null, 'x').gtScore, null);
});

class Stub implements CoinGeckoTransport {
  calls: string[] = [];
  async get(p: string): Promise<{ status: number; body: unknown }> {
    this.calls.push(p);
    if (p.includes(M('B'))) throw new Error('boom');
    return { status: 200, body: TRENDING_INFO };
  }
}

test('refreshTokenInfo: call cap, one-hour cache, bad mints skipped, failures keep older entries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tinfo-'));
  const stub = new Stub();
  const client = new CoinGeckoClient(stub);
  const now = Date.parse('2026-12-05T10:00:00.000Z');
  const r1 = await refreshTokenInfo(client, dir, [M('A'), 'not-a-mint', M('A'), M('B'), M('C'), M('D')], now, 3);
  assert.equal(r1.calls, 3);
  assert.equal(r1.updated, 2);
  assert.deepEqual(Object.keys(readTokenInfo(dir)).sort(), [M('A'), M('C')].sort());
  const r2 = await refreshTokenInfo(client, dir, [M('A'), M('C'), M('D')], now + TTL_MS - 1000, 3);
  assert.equal(r2.calls, 1, 'fresh entries are not fetched again');
  const r3 = await refreshTokenInfo(client, dir, [M('A')], now + TTL_MS + 1000, 3);
  assert.equal(r3.calls, 1, 'stale entries are refreshed');
  const r4 = await refreshTokenInfo(client, dir, [], now + 50 * 3600_000, 3);
  assert.equal(r4.calls, 0);
  assert.deepEqual(readTokenInfo(dir), {}, 'entries older than 48h are pruned');
});

test('parseHot5m: mints in order, deduplicated, junk dropped', () => {
  const body = { data: [
    { relationships: { base_token: { data: { id: 'solana_' + M('A') } } } },
    { relationships: { base_token: { data: { id: 'solana_' + M('A') } } } },
    { relationships: { base_token: { data: { id: 'solana_bad mint' } } } },
    { relationships: { base_token: { data: { id: 'solana_' + M('B') } } } },
    {},
  ] };
  assert.deepEqual(parseHot5m(body, 't').mints, [M('A'), M('B')]);
});

test('marketPulse: short-window fields from the pool object, undefined when empty', () => {
  const pool = parsePoolAttributes({
    address: 'P1',
    price_change_percentage: { m5: '1.156', h1: '8.408', h24: '-56.026' },
    transactions: { m5: { buys: 4, sells: 9 }, h1: { buys: 73, sells: 145, buyers: 36, sellers: 108 } },
  });
  assert.deepEqual(marketPulse(pool), { pool: 'P1', chg5m: 1.156, chg1h: 8.408, chg24h: -56.026, buysM5: 4, sellsM5: 9, buysH1: 73, sellsH1: 145, buyersH1: 36, sellersH1: 108 });
  assert.equal(marketPulse(parsePoolAttributes({ address: 'P2' })), undefined);
  assert.equal(marketPulse(null), undefined);
});

test('readRadar joins token info, market pulse and the 5m trending rank', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-info-'));
  const row = (mint: string, extra: Record<string, unknown> = {}) => ({
    ts: '2026-12-05T11:00:00.000Z', runId: 'r', mint, symbol: 'AAA', pool: 'P', phase: 'migrated', graduationPct: null, priceUsd: 1,
    volumeH24Usd: 1, liquidityUsd: 1, holders: 1, safety: 80, safetyConfidence: 70, opportunity: 60, opportunityConfidence: 70,
    confidence: 70, tradeVolumeUsd: null, tradeCount: null, trendingRank: 1, ...extra,
  });
  fs.mkdirSync(path.join(dir, 'snapshots'), { recursive: true });
  const pulse = { pool: 'P', chg5m: 1, chg1h: 2, chg24h: 3, buysH1: 4, sellsH1: 5, buyersH1: 6, sellersH1: 7 };
  fs.writeFileSync(path.join(dir, 'snapshots', '2026-12-05.jsonl'), [row(M('A'), { market: pulse }), row(M('B'))].map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'token-info.json'), JSON.stringify({ tokens: { [M('A')]: parseTokenInfo(TRENDING_INFO, '2026-12-05T11:01:00.000Z') } }));
  fs.writeFileSync(path.join(dir, 'trending-5m.json'), JSON.stringify({ fetchedAt: '2026-12-05T11:02:00.000Z', mints: [M('B'), M('A')] }));
  const r = readRadar(dir, Date.parse('2026-12-05T12:00:00.000Z'));
  const by = new Map(r.tokens.map((t) => [t.mint, t]));
  const a = by.get(M('A'));
  const b = by.get(M('B'));
  assert.deepEqual(a?.market, pulse);
  assert.equal(a?.info?.holdersCount, 10260);
  assert.ok(a?.imageUrl?.includes('coingecko'), 'logo falls back to token info');
  assert.equal(a?.hot5mRank, 2);
  assert.equal(b?.hot5mRank, 1);
  assert.equal(b?.info, null);
  assert.equal(b?.market, null);
  // Scores are untouched by the joined data.
  assert.equal(a?.safety, 80);
  assert.equal(a?.opportunity, 60);
});

test('parseTokenInfo: developer wallet kept only as a Solana address; launches counted per wallet', () => {
  const dev = M('D');
  const a = parseTokenInfo({ data: { attributes: { ...TRENDING_INFO.data.attributes, developer_address: dev } } }, 't');
  assert.equal(a.devAddress, dev);
  const bad = parseTokenInfo({ data: { attributes: { ...TRENDING_INFO.data.attributes, developer_address: '<script>' } } }, 't');
  assert.equal(bad.devAddress, null);
  assert.equal(parseTokenInfo(NEW_PAIR_INFO, 't').devAddress, null);
  const counts = devLaunchCounts({ m1: a, m2: { ...a }, m3: bad, m4: { ...a, devAddress: M('E') } });
  assert.equal(counts.get(dev), 2);
  assert.equal(counts.get(M('E')), 1);
  assert.equal(counts.size, 2);
});

test('refreshTrendingWindows: reads the 5m, 1h, 6h and 24h lists once each and hands every body on for reuse', async () => {
  const { refreshTrendingWindows, readTrendingWindows } = await import('../src/intelligence/token-info');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twin-'));
  const seen: string[] = [];
  const body = (n: number) => ({
    data: Array.from({ length: n }, (_, i) => ({
      attributes: { address: 'P'.repeat(43) + 'ABCDEFGHJKLMNPQRSTUVWXYZ'[i], base_token_price_usd: '0.01', price_change_percentage: { h1: '1', h24: '2' } },
      relationships: { base_token: { data: { id: 'solana_' + 'M'.repeat(43) + 'ABCDEFGHJKLMNPQRSTUVWXYZ'[i] } } },
    })),
  });
  const client = new CoinGeckoClient({
    async get(p: string, q?: Record<string, string>) {
      seen.push(`${p}?${q?.duration}`);
      return { status: 200, body: body(q?.duration === '24h' ? 20 : 5) };
    },
  } as CoinGeckoTransport);
  const bodies = new Map<string, unknown>();
  const r = await refreshTrendingWindows(client, dir, Date.parse('2026-12-05T16:00:00.000Z'), (d, b) => bodies.set(d, b));
  assert.deepEqual([r.calls, r.lists], [4, 4]);
  assert.deepEqual(seen.map((s) => s.split('?')[1]), ['5m', '1h', '6h', '24h']);
  assert.deepEqual([...bodies.keys()], ['5m', '1h', '6h', '24h'], 'the funnel and discovery reuse all four bodies, so the 24h list costs no extra call');
  const lists = readTrendingWindows(dir);
  assert.equal(lists.h24?.items.length, 20);
  assert.deepEqual(lists.h24?.items.slice(0, 2).map((i) => i.rank), [1, 2]);
  assert.equal(lists.m5?.items.length, 5);
});
