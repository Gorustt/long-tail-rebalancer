import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';

// Minara-style Ask answers (Dec 8): the Worker reads one token from CoinGecko and works out every number in code.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const load = new Function('u', 'return import(u)') as (u: string) => Promise<any>;
const R = () => load(pathToFileURL(path.join(process.cwd(), 'worker', 'research.mjs')).href);
const W = () => load(pathToFileURL(path.join(process.cwd(), 'worker', 'guardian-api.mjs')).href);

const REAL = 'J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump';
const COPY = '47hWbSCwAVc6KqznKJkZfmEzEAQ18xhn8B4NsJv91Rmj';
const POOL = '3KFCgJ5R3zshW8hTDbzjSrrKSRYmKvsMfhc4Vo4iddxD';
const ORIGIN = 'https://gorustt.github.io';
const ENV = { COINGECKO_API_KEY: 'cg-test', CHAT_API_KEY: 'ai-test', ALLOWED_ORIGINS: ORIGIN, SNAPSHOT_BASE: 'https://raw.example/snapshot/', COINGECKO_TIER: 'pro', CHAT_MODEL: 'test-model', CHAT_DAILY_LIMIT: '300' };

// Shapes copied from real CoinGecko answers read on 7 Dec (TripleT, a copycat with fake liquidity but no volume).
const search = {
  data: [
    { id: 'solana_' + POOL, attributes: { name: 'TripleT / SOL', volume_usd: { h24: '92040' } }, relationships: { base_token: { data: { id: 'solana_' + REAL } } } },
    { id: 'solana_CJbm', attributes: { name: 'TripleT / USDC', volume_usd: { h24: '27' } }, relationships: { base_token: { data: { id: 'solana_' + COPY } } } },
    { id: 'solana_X', attributes: { name: 'TTT / SOL', volume_usd: { h24: '999999' } }, relationships: { base_token: { data: { id: 'solana_3pZo' } } } },
  ],
  included: [
    { id: 'solana_' + REAL, type: 'token', attributes: { symbol: 'TripleT', name: 'Tung Tung Tung Sahur' } },
    { id: 'solana_' + COPY, type: 'token', attributes: { symbol: 'TripleT', name: 'Tung Tung Tung Sahur' } },
    { id: 'solana_3pZo', type: 'token', attributes: { symbol: 'TTT', name: 'TripleT Ecstasy' } },
  ],
};
const now = Date.now();
const token = {
  data: { attributes: { symbol: 'TripleT', name: 'Tung Tung Tung Sahur', decimals: 6, price_usd: '0.0017', market_cap_usd: '1700000', total_reserve_in_usd: '266000', image_url: 'https://img.example/t.png' } },
  included: [{ type: 'pool', attributes: { address: POOL, pool_created_at: new Date(now - 30 * 86400000).toISOString(), price_change_percentage: { h1: '-1.04', h6: '4', h24: '-2.95' }, transactions: { h1: { buys: 16, sells: 13, buyers: 12, sellers: 10 }, h24: { buys: 989, sells: 872, buyers: 425, sellers: 473 } }, volume_usd: { h1: '761', h24: '92040' } }, relationships: { dex: { data: { id: 'pumpswap' } } } }],
};
const info = { data: { attributes: { holders: { count: 25226, distribution_percentage: { top_10: '25.98' } }, mint_authority: 'no', freeze_authority: 'no' } } };
const holders = { data: { attributes: { holders: [
  { address: POOL, label: 'LP', percentage: '6.84' },
  { address: 'a', label: null, percentage: '3.28' }, { address: 'b', label: null, percentage: '2.70' },
  ...Array.from({ length: 10 }, (_, i) => ({ address: 'w' + i, label: null, percentage: '1.0' })),
] } } };
const chart = { data: { attributes: { token_holders_list: [[new Date(now - 7 * 86400000).toISOString(), 25000], [new Date(now - 25 * 3600000).toISOString(), 25100], [new Date(now).toISOString(), 25226]] } } };
const hour = (h: number) => Math.floor((now - h * 3600000) / 1000);
// Newest first, as CoinGecko sends it: peak 2.0 ten hours ago, now 1.5.
const ohlcv = { data: { attributes: { ohlcv_list: [[hour(0), 1.6, 1.6, 1.5, 1.5, 9], [hour(10), 1.8, 2.0, 1.7, 1.9, 9], [hour(30), 1.0, 1.1, 0.9, 1.0, 9]] } } };
const traders = { data: { attributes: { traders: [{ total_buy_usd: '506469.5', total_sell_usd: '1095858.9', realized_pnl_usd: '589389.3' }, { total_buy_usd: '1000', total_sell_usd: '0', realized_pnl_usd: null }] } } };
const pool = { data: { attributes: { ...token.included[0].attributes, locked_liquidity_percentage: '99.75' } } };

test('research: a name in a long question, a $TICKER or a CA; why/how questions only take a capitalised name', async () => {
  const r = await R();
  assert.deepEqual(r.nameCandidates('is TripleT safe to buy now?'), ['triplet']);
  assert.deepEqual(r.nameCandidates('analyze $BONK chart and holders please'), ['BONK']);
  assert.deepEqual(r.nameCandidates('tung tung tung sahur'), ['tung tung tung sahur', 'sahur']);
  assert.deepEqual(r.nameCandidates(`check ${REAL}`), []);
  assert.deepEqual(r.nameCandidates('why does low liquidity matter?'), []);
  assert.deepEqual(r.nameCandidates('How does Guardian decide?'), []);
  assert.deepEqual(r.nameCandidates("what's trending today"), []);
  assert.deepEqual(r.nameCandidates('why is TripleT pumping?'), ['triplet']);
});

test('research: the name search picks the token with real volume, not the copycat with fake liquidity', async () => {
  const r = await R();
  const p = r.pickFromSearch(search, 'triplet');
  assert.equal(p.mint, REAL);
  assert.equal(p.others, 1);
  assert.equal(r.pickFromSearch(search, 'nothing'), null);
});

test('research: every number comes from the API answers; missing data is null, never safe', async () => {
  const r = await R();
  const x = r.buildResearch(REAL, { token, info, topHolders: holders, holdersChart: chart, topTraders: traders, pool, ohlcv }, { by: 'search', others: 1, copyTop: true, sell: { usd: 100, noRoute: false, impactPct: 1.2 } });
  assert.equal(x.sym, 'TripleT');
  assert.equal(x.price, 0.0017);
  assert.equal(x.liq, 266000);
  assert.deepEqual(x.flow.h1, { buys: 16, sells: 13, buyers: 12, sellers: 10 });
  assert.equal(x.holders.top10, 14); // LP account left out: 3.28 + 2.70 + 8 x 1.0
  assert.equal(x.holders.top, 3.3);
  assert.equal(x.holders.chg24, 0.5);
  assert.equal(x.holders.chg7d, 0.9);
  assert.equal(x.chart.fromPeakPct, -25);
  assert.equal(x.chart.peakAgoH, 10);
  assert.deepEqual(x.chart.closes, [1.0, 1.9, 1.5]);
  assert.equal(x.traders.sellUsd, 1095859);
  const c = Object.fromEntries(x.checks.map((k: any) => [k.k, k.s]));
  assert.deepEqual(c, { Mint: 'pass', Freeze: 'pass', 'LP locked or burned': 'pass', Copycat: 'pass', 'Honeypot check': 'pass', 'Top holder': 'pass' });
  // Same name alone is no copy: the busiest of the same-name tokens passes, a quieter one fails.
  const cc = (e: any) => r.buildResearch(REAL, { token, info }, e).checks.find((k: any) => k.k === 'Copycat');
  assert.deepEqual(cc({ others: 1, copyTop: true }), { k: 'Copycat', s: 'pass', v: 'busiest of 2 tokens with this name' });
  assert.deepEqual(cc({ others: 3, copyTop: false }), { k: 'Copycat', s: 'fail', v: 'a busier token uses this name' });
  assert.equal(cc({ others: 2 }).s, 'na');
  assert.equal(cc({ others: 0 }).s, 'pass');
  assert.equal(x.rules.stopLossPct, -40);
  // Nothing read: every number null and every check "Not checked".
  const empty = r.buildResearch(REAL, { token: null, info: null }, {});
  assert.equal(empty.price, null);
  assert.equal(empty.holders.top10, null);
  assert.ok(empty.checks.every((k: any) => k.s === 'na'));
  // Still on the pump.fun bonding curve: Top 10 can't be told apart from the curve account.
  const bond = { ...token, included: [{ ...token.included[0], relationships: { dex: { data: { id: 'pump-fun' } } } }] };
  assert.equal(r.buildResearch(REAL, { token: bond, info, topHolders: holders }, {}).holders.top10, null);
});

test('research: exit rules shown under "If Guardian held it" match the locked pf3 config', async () => {
  const r = await R();
  const pf3 = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config', 'portfolio-pf3.json'), 'utf8'));
  assert.equal(r.EXIT_RULES.stopLossPct, pf3.exit.stopLossPct);
  assert.equal(r.EXIT_RULES.takeHalfPct, pf3.exit.takeHalfPct);
  assert.equal(r.EXIT_RULES.halfShare, pf3.exit.halfShare);
  assert.equal(r.EXIT_RULES.trailingPct, pf3.exit.trailingPct);
  assert.equal(r.EXIT_RULES.maxHoldHours, pf3.exit.maxHoldHours);
});

test('research: obscene names are masked and lose their logo; the AI text splits into a lead and reasons', async () => {
  const r = await R();
  assert.equal(r.safeName('PENIS'), 'P****');
  assert.equal(r.safeName('P=NIS'), 'P****');
  assert.equal(r.safeName('BONK'), 'BONK');
  const t2 = { ...token, data: { attributes: { ...token.data.attributes, symbol: 'PENIS' } } };
  const x = r.buildResearch(REAL, { token: t2, info }, {});
  assert.equal(x.sym, 'P****');
  assert.equal(x.img, null);
  const s = r.splitAnswer('Not enough data: Guardian hasn\'t scored TripleT.\n- Liquidity $266K.\n- 989 buys vs 872 sells.\nSimulation only · not financial advice · Data by CoinGecko API');
  assert.equal(s.lead, 'Not enough data: Guardian hasn\'t scored TripleT.');
  assert.deepEqual(s.why, ['Liquidity $266K.', '989 buys vs 872 sells.']);
});

test('worker /api/chat: a long question finds the token by search and returns the research card; works without the AI', async () => {
  const mod = await W();
  mod._resetForTests();
  let sent: any = null;
  let ai = true;
  let radarTokens: any[] = [];
  const m = (() => {
    const prev = globalThis.fetch;
    (globalThis as any).fetch = async (u: string, init: any) => {
      const url = String(u);
      if (url.endsWith('radar.json')) return new Response(JSON.stringify({ generatedAt: new Date().toISOString(), tokens: radarTokens }), { status: 200 });
      if (url.endsWith('.json')) return new Response('{}', { status: 200 });
      if (url.includes('/search/pools')) return new Response(JSON.stringify(search), { status: 200 });
      if (url.includes('/top_holders')) return new Response(JSON.stringify(holders), { status: 200 });
      if (url.includes('/holders_chart')) return new Response(JSON.stringify(chart), { status: 200 });
      if (url.includes('/top_traders')) return new Response(JSON.stringify(traders), { status: 200 });
      if (url.includes('/info')) return new Response(JSON.stringify(info), { status: 200 });
      if (url.includes('/trending_pools')) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (url.includes('/trades')) return new Response(JSON.stringify({ data: Array.from({ length: 40 }, (_, i) => ({ attributes: { kind: i % 3 ? 'buy' : 'sell', tx_from_address: 'w' + (i % 25) } })) }), { status: 200 });
      if (url.includes('/ohlcv/')) return new Response(JSON.stringify(ohlcv), { status: 200 });
      if (url.includes('/pools/')) return new Response(JSON.stringify(pool), { status: 200 });
      if (url.includes('/tokens/')) return new Response(JSON.stringify(token), { status: 200 });
      if (url.includes('jup.ag')) return new Response(JSON.stringify({ outAmount: '99000000' }), { status: 200 });
      if (url.endsWith('/chat/completions')) {
        sent = JSON.parse(init.body);
        return ai ? new Response(JSON.stringify({ choices: [{ message: { content: 'Not enough data: Guardian hasn\'t scored TripleT yet.\n- 989 buys vs 872 sells in 24h.\n- Top 10 hold 37%.' } }] }), { status: 200 }) : new Response('{}', { status: 500 });
      }
      return new Response('{}', { status: 404 });
    };
    return { restore: () => { (globalThis as any).fetch = prev; } };
  })();
  try {
    const post = (b: unknown) => mod.default.fetch(new Request('https://w.example/api/chat', { method: 'POST', body: JSON.stringify(b), headers: { origin: ORIGIN } }), ENV, {});
    const r = await post({ question: 'is TripleT safe to buy now or is it a rug?' });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.mint, REAL);
    // Not on the radar: Guardian runs its own locked checks on the live reads (read only), so the verdict is a real one.
    assert.equal(b.verdict, 'Wait');
    assert.equal(b.source, 'live-check');
    assert.equal(b.research.check.version, 'p3-v1');
    assert.equal(b.research.check.lowConfidence, false);
    assert.equal(b.research.by, 'search');
    assert.equal(b.research.others, 1);
    assert.ok(b.research.calls.length >= 7);
    // Number guard: "Top 10 hold 37%" is not in the facts (14%), so that reason is dropped.
    assert.deepEqual(b.ai.why, ['989 buys vs 872 sells in 24h.']);
    assert.equal(b.ai.dropped, 1);
    assert.match(sent.messages[0].content, /Under 70 words/);
    assert.match(sent.messages[1].content, /Guardian's check now \(the radar's locked rules p3-v1, run just now on live CoinGecko data, read only, not logged\)/);
    assert.match(sent.messages[1].content, /Verdict Balanced: Wait \(reason: Upside/);
    assert.doesNotMatch(sent.messages[1].content, /dr1/);
    assert.equal(b.research.deep.on, false);
    assert.match(sent.messages[1].content, /Flow last hour: 16 buys vs 13 sells/);
    // No AI: the card still comes back, with Guardian's own words for the lead.
    ai = false;
    const b2 = await (await post({ question: `check ${REAL}` })).json();
    assert.equal(b2.ai, null);
    // An unscored token leads with Guardian's research read, never with "Not enough data" alone.
    assert.match(b2.answer, /^Guardian checked TripleT just now: Wait under Balanced\. Safety \d+, Upside \d+, needs Upside 60\./);
    assert.equal(b2.research.by, 'ca');
    // On Guardian's radar: its locked Top 10 replaces the quick live read, on the card and for the AI.
    ai = true;
    radarTokens = [{ mint: REAL, symbol: 'TripleT', top10Pct: 23.64 }];
    mod._resetForTests();
    const b3 = await (await post({ question: `check ${REAL}` })).json();
    assert.equal(b3.research.holders.top10, 23.6);
    assert.match(sent.messages[1].content, /Top 10 without pools: 23.6%/);
  } finally { m.restore(); }
});

test('research: a radar verdict tells the AI its age and that the live MC moved', async () => {
  const api = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'guardian-api.mjs')).href);
  const at = new Date(Date.now() - 60 * 60000).toISOString();
  const note = api.staleNote(at, { marketCapUsd: 316100 }, { mc: 229700 });
  assert.match(note, /60 min ago/);
  assert.match(note, /MC moved -27.3% since that check/);
  // A small move only gets the age and the rule to quote live numbers.
  assert.doesNotMatch(api.staleNote(at, { marketCapUsd: 100 }, { mc: 105 }), /moved/);
  assert.match(api.staleNote(null, {}, {}), /only from the Live research lines/);
});
