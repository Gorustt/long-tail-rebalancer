import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  floorFails,
  aliveCheck,
  holderFacts,
  safetyCheck,
  holderGrowth,
  organicCheck,
  funnelScore,
  seededShuffle,
  runFunnel,
  readFunnelLatest,
  funnelLatestPath,
  FUNNEL_PARTS,
  farmHolderFacts,
  farmSafetyFails,
  buyerBurstFail,
  findTwins,
  lookalikeFail,
  parseSearchCoins,
  parseCoinLinks,
  readFarmMarks,
} from '../src/intelligence/funnel';
import { parseCandidateList, freshEntries, stageProofs, evaluateShadow, runDiscoveryShadow, readShadowRows, loadDiscoveryConfig, FUNNEL_BASKETS, type ShadowRow, type BasketStats, type BasketName } from '../src/intelligence/discovery-v2';
import { loadP4Config, p4LaneCandidates } from '../src/intelligence/radar-p4';
import { loadRealVolumeConfig } from '../src/intelligence/real-volume';
import type { TokenInfo } from '../src/intelligence/token-info';
import { wilson } from '../src/watch/replay';

const M = (c: string): string => c.repeat(43) + '1';
const NOW = Date.parse('2026-12-05T12:00:00Z');
const AT = new Date(NOW).toISOString();
// p4-v2 rules (anchored); the current config (p4-v3) is P4V3 below.
const { cfg: P4, sha256: P4SHA } = loadP4Config(path.join('config', 'radar-p4-v2.json'));
const { cfg: P4V3, sha256: P4V3SHA } = loadP4Config();
const F = P4.funnel;
// The anchored p4-v1 rules (holder-growth gate), kept byte-for-byte for its devnet memo.
const { cfg: P4V1, sha256: P4V1SHA } = loadP4Config(path.join('config', 'radar-p4-v1.json'));
const F1 = P4V1.funnel;
const RV = loadRealVolumeConfig().config;
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'funnel-'));

interface P {
  key: string;
  ageMin?: number;
  reserve?: number;
  tx5?: number;
  buyers?: number;
  sellers?: number;
  buys?: number;
  sells?: number;
  chg1h?: number;
  symbol?: string;
}
const pool = (p: P): string => M(p.key.toLowerCase());
const mint = (p: P): string => M(p.key.toUpperCase());
function item(p: P) {
  return {
    id: `solana_${pool(p)}`,
    type: 'pool',
    attributes: {
      address: pool(p),
      name: 'T / SOL',
      pool_created_at: new Date(NOW - (p.ageMin ?? 120) * 60_000).toISOString(),
      base_token_price_usd: '0.01',
      reserve_in_usd: String(p.reserve ?? 40000),
      price_change_percentage: { m5: '1', h1: String(p.chg1h ?? 25), h6: '40', h24: '80' },
      transactions: {
        m5: { buys: p.tx5 ?? 5, sells: p.tx5 ?? 5, buyers: 3, sellers: 3 },
        h1: { buys: p.buys ?? 200, sells: p.sells ?? 150, buyers: p.buyers ?? 120, sellers: p.sellers ?? 80 },
      },
      volume_usd: { h1: '20000', h24: '300000' },
    },
    relationships: { base_token: { data: { id: `solana_${mint(p)}`, type: 'token' } }, dex: { data: { id: 'raydium', type: 'dex' } } },
  };
}
const listBody = (ps: P[]) => ({
  data: ps.map(item),
  included: ps.map((p) => ({ id: `solana_${mint(p)}`, type: 'token', attributes: { symbol: p.symbol ?? 'S' + p.key, name: 'N' + p.key } })),
});
const cand = (p: P) => parseCandidateList(listBody([p]), 'fn-newest', AT)[0];

const info = (o: Partial<TokenInfo> = {}): TokenInfo => ({
  fetchedAt: AT,
  gtScore: 50,
  gtParts: null,
  gtVerified: null,
  holdersCount: 400,
  top10Pct: 40,
  devHoldingPct: 1,
  mintAuthority: false,
  freezeAuthority: false,
  honeypot: 'unknown',
  nsfw: false,
  hasSocials: false,
  categories: [],
  imageUrl: null,
  ...o,
});

test('p4-v1 config carries the funnel: weights sum to 1, revision logged before anchoring', () => {
  assert.equal(P4V1.version, 'p4-v1');
  assert.equal(P4V1SHA, '5653ccac1c91fdcee5bad9f7d2578e1a05a57b38656cc10b2eb7dfb9f8af0132', 'the anchored p4-v1 file must not change');
  assert.equal(Math.round(FUNNEL_PARTS.reduce((s, p) => s + F1.weights[p], 0) * 1e6) / 1e6, 1);
  assert.ok(P4V1.changelog.some((l) => l.startsWith('Revision before anchoring') && l.includes('new-pair funnel')));
  assert.equal(F1.organic.minHolderGrowthPct, 10);
});

test('p4-v2 config: no holder-growth gate or weight, chart calls moved to trades, the rest is p4-v1', () => {
  assert.equal(P4.version, 'p4-v2');
  assert.notEqual(P4SHA, P4V1SHA);
  assert.ok(P4.changelog[P4.changelog.length - 1].startsWith('p4-v2 (2026-12-05)'));
  assert.deepEqual(P4.changelog.slice(0, P4V1.changelog.length), P4V1.changelog, 'the p4-v1 changelog is kept as it was');
  assert.equal(F.organic.minHolderGrowthPct, null);
  assert.equal(F.weights.holderGrowth, 0);
  assert.equal(Math.round(FUNNEL_PARTS.reduce((s, p) => s + F.weights[p], 0) * 1e6) / 1e6, 1);
  // The other weights are p4-v1's scaled by 1/0.85, within rounding.
  for (const p of FUNNEL_PARTS.filter((x) => x !== 'holderGrowth')) assert.ok(Math.abs(F.weights[p] - F1.weights[p] / 0.85) < 0.001, p);
  assert.deepEqual([F.organic.maxChartCalls, F.organic.maxTradeCalls], [0, 7]);
  assert.equal(F.organic.maxTradeCalls + F.organic.maxChartCalls, F1.organic.maxTradeCalls + F1.organic.maxChartCalls);
  assert.equal(F.maxCallsPerCycle, F1.maxCallsPerCycle);
  // Everything outside the organic stage and the weights is byte-for-byte p4-v1.
  const strip = (c: typeof P4) => JSON.stringify({ ...c, version: 0, note: 0, changelog: 0, funnel: { ...c.funnel, organic: 0, weights: 0 } });
  assert.equal(strip(P4), strip(P4V1));
  const { maxTradeCalls: _a, maxChartCalls: _b, minHolderGrowthPct: _c, ...o2 } = F.organic;
  const { maxTradeCalls: _d, maxChartCalls: _e, minHolderGrowthPct: _f, ...o1 } = F1.organic;
  assert.deepEqual(o2, o1);
  assert.ok(P4.changelog.some((l) => l.includes('Regression on record')));
  assert.equal(P4.universe.funnelTop + P4.universe.guardianListTop, 8);
});

test('Stage 0 floor and Stage 1 alive: age, reserve, trades, 5 min activity, traders, overextension', () => {
  assert.deepEqual(floorFails(cand({ key: 'a' }), F.universe, NOW), []);
  assert.match(floorFails(cand({ key: 'a', ageMin: 26 * 60 }), F.universe, NOW).join(), /older than 24h/);
  assert.match(floorFails(cand({ key: 'a', reserve: 5000 }), F.universe, NOW).join(), /reserve under/);
  assert.match(floorFails(cand({ key: 'a', buys: 30, sells: 20 }), F.universe, NOW).join(), /fewer than 100 trades/);
  assert.deepEqual(aliveCheck(cand({ key: 'a' }), F.alive, NOW), { fails: [], missing: [] });
  assert.match(aliveCheck(cand({ key: 'a', ageMin: 10 }), F.alive, NOW).fails.join(), /younger than 30 min/);
  assert.match(aliveCheck(cand({ key: 'a', tx5: 0 }), F.alive, NOW).fails.join(), /no trade in the last 5 min/);
  assert.match(aliveCheck(cand({ key: 'a', buyers: 10, sellers: 5 }), F.alive, NOW).fails.join(), /fewer than 30 traders/);
  assert.match(aliveCheck(cand({ key: 'a', chg1h: 500 }), F.alive, NOW).fails.join(), /up 400%\+/);
});

test('holderFacts leaves out the pool, LP-labelled accounts, pool programs and burn', () => {
  const P = M('p');
  const h = holderFacts(
    {
      fetchedAt: AT,
      lastUpdatedAt: null,
      holders: [
        { address: P, label: null, pct: 30 },
        { address: M('l'), label: 'LP', pct: 20 },
        { address: '11111111111111111111111111111111', label: null, pct: 10 },
        { address: M('w'), label: null, pct: 8 },
        { address: M('x'), label: 'Wallet 3', pct: 5 },
      ],
    },
    P,
    AT,
  );
  assert.deepEqual(h, { at: AT, top10ExclPool: 13, largestExclPool: 8, excluded: 3 });
});

test('Stage 2 safe: authorities, honeypot, developer, holders, top 10, copycat; missing data is not checked', () => {
  const hf = { at: AT, top10ExclPool: 20, largestExclPool: 5, excluded: 1 };
  assert.deepEqual(safetyCheck(info(), hf, undefined, F.safety), { fails: [], missing: [] });
  assert.match(safetyCheck(info({ mintAuthority: true }), hf, undefined, F.safety).fails.join(), /mint authority not revoked/);
  assert.match(safetyCheck(info({ freezeAuthority: true }), hf, undefined, F.safety).fails.join(), /freeze authority/);
  assert.match(safetyCheck(info({ honeypot: 'yes' }), hf, undefined, F.safety).fails.join(), /honeypot/);
  assert.match(safetyCheck(info({ devHoldingPct: 12 }), hf, undefined, F.safety).fails.join(), /developer holds 12%/);
  assert.match(safetyCheck(info({ holdersCount: 40 }), hf, undefined, F.safety).fails.join(), /40 holders/);
  assert.match(safetyCheck(info(), { ...hf, top10ExclPool: 55 }, undefined, F.safety).fails.join(), /top 10 hold 55%/);
  assert.match(safetyCheck(info(), hf, 'BONK', F.safety).fails.join(), /symbol BONK/);
  const miss = safetyCheck(null, null, undefined, F.safety);
  assert.deepEqual(miss.fails, []);
  assert.deepEqual(miss.missing, ['token info', 'top 10 holders']);
  assert.deepEqual(safetyCheck(info({ devHoldingPct: null, mintAuthority: null }), hf, undefined, F.safety).missing, ['mint authority', 'developer holding']);
});

test('holder growth: the point closest to 1h earlier inside the lookback, else not measured', () => {
  const pt = (minAgo: number, count: number) => ({ timestamp: new Date(NOW - minAgo * 60_000).toISOString(), count });
  assert.equal(holderGrowth({ points: [pt(180, 50), pt(65, 100), pt(30, 105), pt(0, 125)] }, [40, 120], AT).growthPct, 25);
  assert.equal(holderGrowth({ points: [pt(200, 50), pt(0, 125)] }, [40, 120], AT).growthPct, null);
  assert.equal(holderGrowth({ points: [pt(0, 125)] }, [40, 120], AT).why, 'fewer than 2 chart points');
});

test('Stage 3 organic (p4-v1): wash volume dropped, too few trades not checked, bot buying and flat holders dropped', () => {
  const c = cand({ key: 'a' });
  const rv = { at: AT, verdict: 'low' as const, label: 'Mostly real', washSharePct: 8 };
  const g = { at: AT, growthPct: 20, why: '' };
  assert.deepEqual(organicCheck(c, rv, g, F1.organic).fails, []);
  assert.match(organicCheck(c, { ...rv, verdict: 'high', label: 'Mostly fake', washSharePct: 70 }, g, F1.organic).fails.join(), /Mostly fake \(70% wash\)/);
  assert.match(organicCheck(c, { ...rv, verdict: 'none', label: 'Not enough trades' }, g, F1.organic).missing.join(), /Not enough trades/);
  assert.deepEqual(organicCheck(c, null, g, F1.organic).missing, ['Real Volume']);
  assert.match(organicCheck(cand({ key: 'a', buyers: 190, sellers: 10 }), rv, g, F1.organic).fails.join(), /95% of 1h traders only bought/);
  assert.match(organicCheck(c, rv, { at: AT, growthPct: 3, why: '' }, F1.organic).fails.join(), /holders \+3% in 1h/);
  // Unmeasured growth does not block; it is listed and left out of the score.
  const un = organicCheck(c, rv, { at: AT, growthPct: null, why: 'no point' }, F1.organic);
  assert.deepEqual(un.fails, []);
  assert.match(un.notCheckedParts.join(), /holder growth/);
  const s = funnelScore(c, rv, null, F1, NOW);
  assert.equal(s.parts.holderGrowth, null);
  assert.equal(s.completeness, 85);
  assert.ok(s.score !== null && s.score > 0 && s.score <= 100);
});

test('Stage 3 organic under p4-v2: holder growth is neither a gate nor "not checked", and scores 0 weight', () => {
  const c = cand({ key: 'a' });
  const rv = { at: AT, verdict: 'low' as const, label: 'Mostly real', washSharePct: 8 };
  for (const g of [null, { at: AT, growthPct: null, why: 'fewer than 2 chart points' }, { at: AT, growthPct: 3, why: '' }, { at: AT, growthPct: -40, why: '' }]) {
    assert.deepEqual(organicCheck(c, rv, g, F.organic), { fails: [], missing: [], notCheckedParts: [] });
  }
  // The other organic checks are unchanged.
  assert.match(organicCheck(c, { ...rv, verdict: 'high', label: 'Mostly fake', washSharePct: 70 }, null, F.organic).fails.join(), /Mostly fake/);
  assert.match(organicCheck(cand({ key: 'a', buyers: 190, sellers: 10 }), rv, null, F.organic).fails.join(), /95% of 1h traders only bought/);
  assert.deepEqual(organicCheck(c, null, null, F.organic).missing, ['Real Volume']);
  // Same score with or without growth; with growth missing it matches p4-v1 up to rounding.
  const without = funnelScore(c, rv, null, F, NOW);
  const withG = funnelScore(c, rv, { at: AT, growthPct: 50, why: '' }, F, NOW);
  assert.equal(without.score, withG.score);
  assert.equal(without.completeness, 100);
  const v1 = funnelScore(c, rv, null, F1, NOW);
  assert.ok(Math.abs(without.score! - v1.score!) <= 0.2, `${without.score} vs ${v1.score}`);
});

test('seededShuffle is deterministic per seed and keeps every item', () => {
  const xs = [1, 2, 3, 4, 5, 6, 7, 8];
  assert.deepEqual(seededShuffle(xs, 'a'), seededShuffle(xs, 'a'));
  assert.deepEqual([...seededShuffle(xs, 'b')].sort(), xs);
});

// ------------------------------------------------------------ one cycle

const trades = (wash: boolean) => ({
  data: Array.from({ length: 40 }, (_, i) => ({
    attributes: {
      block_number: 1000 + i,
      block_timestamp: new Date(NOW - (40 - i) * 30_000).toISOString(),
      tx_hash: wash ? `tx${i >> 1}` : `tx${i}`,
      tx_from_address: wash ? M('z') : 'w'.repeat(42) + String.fromCharCode(65 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26)),
      kind: i % 2 ? 'sell' : 'buy',
      volume_in_usd: '50',
    },
  })),
});
const chart = (growth: number) => ({
  data: { attributes: { token_holders_list: [[new Date(NOW - 60 * 60_000).toISOString(), 200], [AT, Math.round(200 * (1 + growth / 100))]] } },
});
const holdersBody = (top: number) => ({
  data: { attributes: { holders: Array.from({ length: 10 }, (_, i) => ({ address: 'h'.repeat(43) + 'ABCDEFGHJK'[i], percentage: String(top / 10) })) } },
});

// A: passes everything. B: too young. C: dev 20%. D: wash volume. E: flat holders. G: old (floor).
const POOLS: Record<string, P> = {
  a: { key: 'a', reserve: 90000 },
  b: { key: 'b', ageMin: 10 },
  c: { key: 'c' },
  d: { key: 'd' },
  e: { key: 'e' },
  g: { key: 'g', ageMin: 30 * 60 },
};
function fakeClient(tier: 'pro' | 'demo' = 'pro') {
  const calls: string[] = [];
  const client = {
    tier,
    get: async (p: string, q?: Record<string, string>): Promise<unknown> => {
      calls.push(p + (q?.page ? `?page=${q.page}` : ''));
      if (p.endsWith('/trending_pools')) return listBody([POOLS.g]);
      if (p === '/onchain/pools/megafilter') return q?.sort === 'pool_created_at_desc' ? listBody(Object.values(POOLS)) : listBody([]);
      if (p.endsWith('/new_pools')) return listBody(Object.values(POOLS));
      const m = /tokens\/(\w+)\/(info|top_holders|holders_chart)$/.exec(p);
      if (m) {
        const key = m[1][0].toLowerCase();
        if (m[2] === 'info') return { data: { attributes: { holders: { count: '500', distribution_percentage: { top_10: '35' } }, developer_holding_percentage: key === 'c' ? '20' : '1', mint_authority: 'no', freeze_authority: 'no', is_honeypot: 'unknown' } } };
        if (m[2] === 'top_holders') return holdersBody(18);
        // Live, holders_chart rejects days=1 (5 Dec); it takes 7, 30 or max.
        if (q?.days !== '7') throw new Error('CoinGecko request rejected');
        return chart(key === 'e' ? 2 : 30);
      }
      const t = /pools\/(\w+)\/trades$/.exec(p);
      if (t) return trades(t[1][0] === 'd');
      if (p.includes('/pools/multi/')) return { data: [] };
      throw new Error(`unexpected ${p}`);
    },
  };
  return { client, calls };
}

test('runFunnel (p4-v1): stages, counts, short list with its path, baskets, latest file, cache cuts calls', async () => {
  const dir = tmp();
  const { client, calls } = fakeClient();
  const bodies = new Map<string, unknown>([['5m', listBody([POOLS.g])], ['1h', listBody([POOLS.g])], ['6h', listBody([POOLS.g])]]);
  const r = await runFunnel({ client, stateDir: dir, nowMs: NOW, cfg: F1, rv: RV, version: P4V1.version, sha256: P4V1SHA, bodies });
  assert.equal(r.mode, 'full');
  assert.deepEqual(
    { listed: r.counts.listed, universe: r.counts.universe, alive: r.counts.alive, safe: r.counts.safe, organic: r.counts.organic, short: r.counts.short },
    { listed: 6, universe: 5, alive: 4, safe: 3, organic: 1, short: 1 },
  );
  assert.deepEqual(r.counts.dropped, { alive: 1, safe: 1, organic: 2 });
  assert.equal(r.shortList[0].mint, mint(POOLS.a));
  assert.match(r.shortList[0].path, /dev 1%, top 10 18%, 100% real volume, holders \+30% in 1h/);
  assert.ok(bodies.has('24h'), 'the 24h trending body is kept for the discovery shadow');
  assert.deepEqual(r.baskets.f2.map((e) => e.mint), [mint(POOLS.a)]);
  assert.equal(r.baskets.rnd.length, 5);
  assert.deepEqual(r.baskets.aliveDrop.map((e) => e.mint), [mint(POOLS.b)]);
  assert.deepEqual(r.baskets.safeDrop.map((e) => e.mint), [mint(POOLS.c)]);
  assert.deepEqual(r.baskets.organicDrop.map((e) => e.mint).sort(), [mint(POOLS.d), mint(POOLS.e)].sort());
  assert.equal(r.baskets.safeKeep.length, 3);
  assert.ok(r.calls <= F.maxCallsPerCycle);
  assert.equal(r.calls, calls.length);
  const latest = readFunnelLatest(dir, NOW + 60_000, 45 * 60_000);
  assert.ok(latest && latest.shortList.length === 1);
  assert.equal(readFunnelLatest(dir, NOW + 2 * 3_600_000, 45 * 60_000), null);
  assert.ok(fs.readdirSync(path.join(dir, 'discovery', 'p4', 'funnel')).some((n) => n.endsWith('.jsonl')));
  // Second cycle 10 minutes later: info, holders, trades and chart come from the cache.
  const again = fakeClient();
  const r2 = await runFunnel({ client: again.client, stateDir: dir, nowMs: NOW + 10 * 60_000, cfg: F1, rv: RV, version: P4V1.version, sha256: P4V1SHA, bodies: new Map(bodies) });
  assert.equal(r2.counts.short, 1);
  assert.ok(again.calls.every((c) => !/info|top_holders|holders_chart|\/trades/.test(c)), again.calls.join());
});

test('runFunnel (p4-v2): flat holders no longer dropped, no holders-chart call, latest names p4-v2', async () => {
  const dir = tmp();
  const { client, calls } = fakeClient();
  const r = await runFunnel({ client, stateDir: dir, nowMs: NOW, cfg: F, rv: RV, version: P4.version, sha256: P4SHA });
  assert.deepEqual(
    { universe: r.counts.universe, alive: r.counts.alive, safe: r.counts.safe, organic: r.counts.organic, short: r.counts.short },
    { universe: 5, alive: 4, safe: 3, organic: 2, short: 2 },
  );
  assert.deepEqual(r.baskets.organicDrop.map((e) => e.mint), [mint(POOLS.d)]);
  assert.deepEqual(r.shortList.map((t) => t.mint).sort(), [mint(POOLS.a), mint(POOLS.e)].sort());
  assert.equal(r.shortList[0].mint, mint(POOLS.a), 'deeper pool ranks first');
  assert.ok(r.shortList.every((t) => t.notChecked.length === 0 && !/holder/.test(t.path)), JSON.stringify(r.shortList.map((t) => [t.path, t.notChecked])));
  assert.match(r.shortList[0].path, /dev 1%, top 10 18%, 100% real volume$/);
  assert.equal(calls.filter((c) => c.endsWith('/holders_chart')).length, 0);
  assert.ok(r.calls <= F.maxCallsPerCycle);
  assert.equal(readFunnelLatest(dir, NOW + 60_000, 45 * 60_000)!.config, 'p4-v2');
});

test('runFunnel: the per-cycle call cap holds, and Demo runs in limited mode on new pools', async () => {
  const capped = fakeClient();
  const r = await runFunnel({ client: capped.client, stateDir: tmp(), nowMs: NOW, cfg: { ...F, maxCallsPerCycle: 5 }, rv: RV, version: P4.version, sha256: P4SHA });
  assert.ok(r.calls <= 5 && capped.calls.length <= 5);
  assert.equal(r.counts.short, 0);
  assert.ok(r.counts.notChecked.safe > 0, 'tokens without data are not checked, never passed');
  const demo = fakeClient('demo');
  const d = await runFunnel({ client: demo.client, stateDir: tmp(), nowMs: NOW, cfg: F, rv: RV, version: P4.version, sha256: P4SHA });
  assert.equal(d.mode, 'limited');
  assert.ok(demo.calls.every((c) => !c.includes('megafilter')));
  assert.equal(d.counts.short, 2); // p4-v2: A and E (flat holders are no longer dropped)
});

test('runFunnel: a refused floor is retried without it once', async () => {
  const { client, calls } = fakeClient();
  let first = true;
  const strict = {
    tier: client.tier,
    get: async (p: string, q?: Record<string, string>) => {
      if (p === '/onchain/pools/megafilter' && q?.holder_count_min && first) {
        first = false;
        throw new Error('400 bad param');
      }
      return client.get(p, q);
    },
  };
  const r = await runFunnel({ client: strict, stateDir: tmp(), nowMs: NOW, cfg: F, rv: RV, version: P4.version, sha256: P4SHA });
  assert.ok(r.notes.some((n) => n.includes('retried without holder_count_min')));
  assert.equal(r.counts.universe, 5);
  assert.ok(calls.length > 0);
});

// ------------------------------------------------------------ shadow log and the stage test

test('freshEntries: a token already in the basket in the last 24h is not logged again', () => {
  const e = (k: string) => ({ mint: M(k), pool: M(k.toLowerCase()), symbol: null, priceUsd: 1, reserveUsd: 1e5, score: null });
  const row = (h: number, mints: string[]): ShadowRow => ({ v: 1, cycleAt: new Date(NOW - h * 3_600_000).toISOString(), config: 'dsc-v1', configSha256: 'x', universe: 0, passed: 0, lists: [], baskets: { d2: [], gtH1: [], live: [], safeDrop: mints.map(e) } });
  const out = freshEntries([row(2, ['A']), row(30, ['B'])], 'safeDrop', [e('A'), e('B'), e('C'), e('C'), e('D')], 2, NOW);
  assert.deepEqual(out.map((x) => x.mint), [M('B'), M('C')]);
});

test('stageProofs: too early under 30, earns its place only with the intervals apart', () => {
  const stats = (k: number, n: number): BasketStats => ({ entries: n, horizons: { '24h': { n, missing: 0, medianNetPct: 0, win: wilson(0, n), rug: wilson(k, n), run: wilson(0, n), tooEarly: n < 30 } } });
  const test = {} as Record<BasketName, BasketStats>;
  test.aliveDrop = stats(5, 10);
  test.aliveKeep = stats(1, 10);
  test.safeDrop = stats(30, 40);
  test.safeKeep = stats(4, 40);
  test.organicDrop = stats(12, 40);
  test.organicKeep = stats(10, 40);
  const p = stageProofs(test);
  assert.deepEqual(p.map((x) => x.verdict), ['too early to call', 'earns its place', 'not shown to earn its place']);
});

test('runDiscoveryShadow logs the funnel baskets (deduped, capped) and the report carries the stage test', async () => {
  const dir = tmp();
  const { cfg } = loadDiscoveryConfig();
  const { client } = fakeClient();
  const r = await runFunnel({ client, stateDir: dir, nowMs: NOW, cfg: F, rv: RV, version: P4.version, sha256: P4SHA });
  await runDiscoveryShadow(client, dir, NOW, { cfg, configSha256: 'x', live: [], funnel: { baskets: r.baskets, caps: { ...r.caps, rnd: 3 } } });
  const rows = readShadowRows(dir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].baskets.rnd?.length, 3);
  assert.deepEqual(rows[0].baskets.f2?.map((e) => e.mint), [mint(POOLS.a), mint(POOLS.e)]);
  for (const b of FUNNEL_BASKETS) assert.ok(Array.isArray(rows[0].baskets[b]), b);
  // Next cycle 15 min later: the same tokens are not logged again in the same baskets.
  await runDiscoveryShadow(client, dir, NOW + 15 * 60_000, { cfg, configSha256: 'x', live: [], funnel: { baskets: r.baskets, caps: r.caps } });
  const rows2 = readShadowRows(dir);
  assert.equal(rows2[1].baskets.f2?.length, 0);
  const rep = evaluateShadow(rows2, [], NOW + 15 * 60_000);
  assert.equal(rep.stageProof.length, 3);
  assert.ok(rep.stageProof.every((x) => x.verdict === 'too early to call'));
  assert.ok(rep.method.some((m) => m.includes('earns its place')));
});

test('p4 lane: the funnel top 4 first, then the Guardian list top 4, one per token, sources kept', async () => {
  const dir = tmp();
  const { client } = fakeClient();
  await runFunnel({ client, stateDir: dir, nowMs: NOW, cfg: F, rv: RV, version: P4.version, sha256: P4SHA });
  const sh = path.join(dir, 'discovery', 'shadow');
  fs.mkdirSync(sh, { recursive: true });
  const tok = (k: string, score: number) => ({ mint: M(k), pool: M(k.toLowerCase()), pass: true, score, sources: [{ tag: 'trend-1h', rank: 1 }] });
  fs.writeFileSync(path.join(sh, 'latest.json'), JSON.stringify({ fetchedAt: AT, tokens: [tok('A', 90), tok('X', 80), tok('Y', 70), tok('V', 60), tok('W', 50), tok('U', 40)] }));
  const l = p4LaneCandidates(dir, P4, NOW + 5 * 60_000);
  // p4-v2 funnel short list = A and E; the Guardian list's top 4 (A, X, Y, V) follows, A once.
  assert.deepEqual(l.candidates.map((c) => c.mint), [M('A'), M('E'), M('X'), M('Y'), M('V')]);
  assert.equal(l.sources.get(M('A')), 'funnel');
  assert.equal(l.sources.get(M('X')), 'guardian');
  assert.match(l.note, /2 from the new-pair funnel; 4 from the Guardian list/);
  fs.rmSync(funnelLatestPath(dir));
  assert.equal(p4LaneCandidates(dir, P4, NOW).sources.get(M('A')), 'guardian');
});

// ------------------------------------------------------------ p4-v3 bot-farm checks

const FA = P4V3.funnel.safety.farm!;
const addr = (c: string, i: number): string => c.repeat(41) + 'ABCDEFGHJKLMNPQRSTUVWXYZ'[i % 24] + 'abcdefghijk'[Math.floor(i / 24)];
// 5 Dec 15:00 UTC, USFF / QRL: the pool (LP, 0.19%) then 39 wallets at exactly 0.0499%.
const farmList = (poolAddr: string, n = 39) => ({
  fetchedAt: AT,
  lastUpdatedAt: null,
  holders: [{ address: poolAddr, label: 'LP', pct: 0.19 }, ...Array.from({ length: n }, (_, i) => ({ address: addr('f', i), label: null, pct: 0.0499 }))],
});
// An ordinary young token: a falling tail of balances.
const normalList = (poolAddr: string) => ({
  fetchedAt: AT,
  lastUpdatedAt: null,
  holders: [{ address: poolAddr, label: 'LP', pct: 12 }, ...Array.from({ length: 39 }, (_, i) => ({ address: addr('n', i), label: null, pct: Math.round(4000 / (i + 2)) / 1000 }))],
});

test('p4-v3 config: farm checks added, every other rule is p4-v2, the anchored p4-v2 file is unchanged', () => {
  assert.equal(P4V3.version, 'p4-v3');
  assert.equal(P4SHA, '7670c5ece3ebc2cc61b9042619302688b34d6acbc9d171cabd52c5d065ae188c', 'the anchored p4-v2 file must not change');
  assert.notEqual(P4V3SHA, P4SHA);
  assert.deepEqual(P4V3.changelog.slice(0, P4.changelog.length), P4.changelog);
  assert.ok(P4V3.changelog[P4V3.changelog.length - 1].startsWith('p4-v3 (2026-12-05)'));
  assert.deepEqual([FA.holdersFetched, FA.maxEqualHolders, FA.maxFdvToReserve, FA.thinPoolSharePct, FA.burstMinAgeHours], [40, 30, 50, 1, 6]);
  const strip = (c: typeof P4) => {
    const { farm: _f, ...safety } = c.funnel.safety;
    return JSON.stringify({ ...c, version: 0, note: 0, changelog: 0, funnel: { ...c.funnel, safety, maxCallsPerCycle: 0 } });
  };
  assert.equal(strip(P4V3), strip(P4));
  assert.equal(P4.funnel.safety.farm, undefined);
});

test('farmHolderFacts: the USFF pattern is 39 equal balances; an ordinary tail is not', () => {
  const P = M('p');
  assert.deepEqual(farmHolderFacts(farmList(P), P, FA.equalTolerancePct), { equalHolders: 39, holdersRead: 39, poolSharePct: 0.19 });
  const n = farmHolderFacts(normalList(P), P, FA.equalTolerancePct);
  assert.ok(n.equalHolders < 5, String(n.equalHolders));
  assert.equal(n.poolSharePct, 12);
  // holderFacts keeps the locked gate on the first 10 and adds the farm facts only when asked.
  const h = holderFacts(farmList(P), P, AT, FA);
  assert.equal(h.top10ExclPool, 0.4);
  assert.equal(h.equalHolders, 39);
  assert.equal(holderFacts(farmList(P), P, AT).equalHolders, undefined);
});

test('farmSafetyFails: equal balances and a pool too thin for its FDV', () => {
  const c = cand({ key: 'a' });
  const P = c.pool.address;
  c.pool.fdvUsd = 280_000_000;
  c.pool.reserveUsd = 1_041_000;
  const fails = farmSafetyFails(c, holderFacts(farmList(P), P, AT, FA), FA);
  assert.match(fails[0], /holders look farmed: 39 of the top 39 hold the same balance/);
  assert.match(fails[1], /FDV is 269x the pool, which holds 0.19% of supply/);
  assert.deepEqual(farmSafetyFails(c, holderFacts(normalList(P), P, AT, FA), FA), []);
  assert.deepEqual(farmSafetyFails(c, null, FA), []);
  c.pool.fdvUsd = 2_000_000;
  assert.equal(farmSafetyFails(c, holderFacts(farmList(P), P, AT, FA), FA).length, 1);
});

test('buyerBurstFail: every 6h buyer arrived in the last hour on a pool 12h old', () => {
  const c = cand({ key: 'a', ageMin: 12 * 60, buyers: 1600 });
  c.pool.windows.h6.buyers = 1610;
  assert.match(buyerBurstFail(c, FA, NOW)!, /1600 of 1610 buyers in 6h came in the last hour, on a pool 12h old/);
  c.pool.windows.h6.buyers = 4000;
  assert.equal(buyerBurstFail(c, FA, NOW), null);
  const young = cand({ key: 'a', ageMin: 3 * 60, buyers: 1600 });
  young.pool.windows.h6.buyers = 1600;
  assert.equal(buyerBurstFail(young, FA, NOW), null, 'a 3h pool can have all its buyers in the last hour');
  const fresh = cand({ key: 'a', ageMin: 12 * 60 });
  assert.equal(buyerBurstFail(fresh, FA, NOW), null, 'no 6h buyers read = no verdict');
});

test('findTwins: USFF and QRL match each other, an ordinary pool matches neither', () => {
  const t = findTwins(
    [
      { mint: 'U', symbol: 'USFF', holders: 2020, b24: 1704, b1: 1702 },
      { mint: 'Q', symbol: 'QRL', holders: 2026, b24: 1781, b1: 1777 },
      { mint: 'X', symbol: 'X', holders: 2000, b24: 9000, b1: 1700 },
      { mint: 'S', symbol: 'S', holders: 120, b24: 100, b1: 99 },
    ],
    FA.twin,
  );
  assert.deepEqual([...t.entries()].sort(), [['Q', 'USFF'], ['U', 'QRL']]);
});

test('look-alike: listing the real project website or X account of a ranked coin with the same symbol', () => {
  const found = parseSearchCoins(
    { coins: [{ id: 'quantum-resistant-ledger', name: 'Quantum Resistant Ledger', symbol: 'QRL', market_cap_rank: 900 }, { id: 'qrl-meme', name: 'qrl meme', symbol: 'QRL', market_cap_rank: null }, { id: 'other', name: 'Other', symbol: 'QRLX', market_cap_rank: 5 }] },
    'qrl',
    FA.lookalike.maxRank,
  );
  assert.deepEqual(found.map((f) => f.id), ['quantum-resistant-ledger']);
  const links = parseCoinLinks({ links: { homepage: ['https://www.theqrl.org/', ''], twitter_screen_name: 'QRLedger' } });
  assert.deepEqual(links, { hosts: ['theqrl.org'], twitter: 'QRLedger' });
  const coins = [{ ...found[0], ...links }];
  const fake = info({ links: { websites: ['https://theqrl.org'], twitter: 'QRLedger', telegram: null, discord: null }, coingeckoCoinId: null });
  assert.match(lookalikeFail(fake, coins)!, /look-alike: uses the website theqrl.org of Quantum Resistant Ledger \(CoinGecko #900\)/);
  assert.match(lookalikeFail(info({ links: { websites: [], twitter: 'qrledger', telegram: null, discord: null } }), coins)!, /X account @QRLedger/);
  assert.equal(lookalikeFail(info({ ...fake, coingeckoCoinId: 'quantum-resistant-ledger' }), coins), null, 'the real coin is not its own look-alike');
  assert.equal(lookalikeFail(info({ links: { websites: ['https://qrlmeme.fun'], twitter: 'qrlmeme', telegram: null, discord: null } }), coins), null);
});

test('runFunnel (p4-v3): a farm pool is dropped at safe, marked for the p4 lane, the rest ranks as under p4-v2', async () => {
  const dir = tmp();
  const pools: Record<string, P> = { ...POOLS, f: { key: 'f', reserve: 1_000_000 } };
  const calls: { p: string; q?: Record<string, string> }[] = [];
  const client = {
    tier: 'pro' as const,
    get: async (p: string, q?: Record<string, string>): Promise<unknown> => {
      calls.push({ p, q });
      if (p.endsWith('/trending_pools')) return listBody([pools.g]);
      if (p === '/onchain/pools/megafilter') return q?.sort === 'pool_created_at_desc' ? listBody(Object.values(pools)) : listBody([]);
      const m = /tokens\/(\w+)\/(info|top_holders)$/.exec(p);
      if (m) {
        const key = m[1][0].toLowerCase();
        if (m[2] === 'info') return { data: { attributes: { holders: { count: '500', distribution_percentage: { top_10: '35' } }, developer_holding_percentage: key === 'c' ? '20' : '1', mint_authority: 'no', freeze_authority: 'no', is_honeypot: 'unknown', ...(key === 'a' ? { websites: ['https://sa.fun'] } : {}) } } };
        if (key === 'f') return { data: { attributes: { holders: farmList(M('f')).holders.map((h) => ({ address: h.address, label: h.label, percentage: String(h.pct) })) } } };
        return holdersBody(18);
      }
      if (p === '/search') return { coins: [] };
      const t = /pools\/(\w+)\/trades$/.exec(p);
      if (t) return trades(t[1][0] === 'd');
      throw new Error(`unexpected ${p}`);
    },
  };
  const r = await runFunnel({ client, stateDir: dir, nowMs: NOW, cfg: P4V3.funnel, rv: RV, version: P4V3.version, sha256: P4V3SHA });
  assert.deepEqual(r.shortList.map((t) => t.mint).sort(), [mint(POOLS.a), mint(POOLS.e)].sort(), 'the same short list as p4-v2');
  const latest = readFunnelLatest(dir, NOW + 60_000, 45 * 60_000)!;
  assert.equal(latest.config, 'p4-v3');
  const left = (latest.leftOut as { mint: string; reasons: string[] }[]).find((t) => t.mint === mint(pools.f));
  assert.ok(left, 'the farm pool is shown as left out');
  assert.match(left!.reasons.join(), /holders look farmed: 39 of the top 39/);
  assert.ok(calls.filter((c) => c.p.endsWith('/top_holders')).every((c) => c.q?.holders === '40'));
  assert.deepEqual(calls.filter((c) => c.p === '/search').map((c) => c.q?.query), ['SA'], 'only a token with links is looked up');
  const marks = readFarmMarks(dir, NOW + 60_000, FA.markTtlHours * 3_600_000);
  assert.deepEqual([...marks.keys()], [mint(pools.f)]);
  assert.equal(readFarmMarks(dir, NOW + 49 * 3_600_000, FA.markTtlHours * 3_600_000).size, 0);
  assert.ok(r.calls <= P4V3.funnel.maxCallsPerCycle);
});
