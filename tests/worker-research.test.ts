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
const SOL = 'So11111111111111111111111111111111111111112';
const pair = { base_token: { data: { id: 'solana_' + REAL } }, quote_token: { data: { id: 'solana_' + SOL } } };
function observedSwap(i: number, side: 'buy' | 'sell', size: number, overrides: Record<string, unknown> = {}) {
  return { id: 'fixture-' + i, type: 'trade', attributes: { tx_hash: '2'.repeat(85) + (i + 11).toString(36),
    block_timestamp: new Date(Date.now() - 60_000 * (i + 1)).toISOString(),
    kind: side === 'buy' ? 'sell' : 'buy', // deliberately wrong perspective
    from_token_address: side === 'sell' ? REAL : SOL, to_token_address: side === 'sell' ? SOL : REAL,
    volume_in_usd: String(size), tx_from_address: COPY, ...overrides } };
}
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
  included: [{ id: 'solana_' + POOL, type: 'pool', attributes: { address: POOL, reserve_in_usd: '240000', pool_created_at: new Date(now - 30 * 86400000).toISOString(), price_change_percentage: { h1: '-1.04', h6: '4', h24: '-2.95' }, transactions: { h1: { buys: 16, sells: 13, buyers: 12, sellers: 10 }, h24: { buys: 989, sells: 872, buyers: 425, sellers: 473 } }, volume_usd: { h1: '761', h24: '92040' } }, relationships: { ...pair, dex: { data: { id: 'pumpswap' } } } }],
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
const pool = { data: { ...token.included[0], attributes: { ...token.included[0].attributes, locked_liquidity_percentage: '99.75' } } };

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
  let searchData: unknown = search;
  const m = (() => {
    const prev = globalThis.fetch;
    (globalThis as any).fetch = async (u: string, init: any) => {
      const url = String(u);
      if (url.endsWith('radar.json')) return new Response(JSON.stringify({ generatedAt: new Date().toISOString(), tokens: radarTokens }), { status: 200 });
      if (url.endsWith('.json')) return new Response('{}', { status: 200 });
      if (url.includes('/search/pools')) return new Response(JSON.stringify(searchData), { status: 200 });
      if (url.includes('/top_holders')) return new Response(JSON.stringify(holders), { status: 200 });
      if (url.includes('/holders_chart')) return new Response(JSON.stringify(chart), { status: 200 });
      if (url.includes('/top_traders')) return new Response(JSON.stringify(traders), { status: 200 });
      if (url.includes('/info')) return new Response(JSON.stringify(info), { status: 200 });
      if (url.includes('/trending_pools')) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (url.includes('/trades')) return new Response(JSON.stringify({ data: Array.from({ length: 40 }, (_, i) => observedSwap(i, i % 3 ? 'buy' : 'sell', 100 + i)) }), { status: 200 });
      if (url.includes('/ohlcv/')) return new Response(JSON.stringify(ohlcv), { status: 200 });
      if (url.includes('/pools/')) return new Response(JSON.stringify(pool), { status: 200 });
      if (url.includes('/tokens/')) return new Response(JSON.stringify(token), { status: 200 });
      if (url.includes('jup.ag')) return new Response(JSON.stringify({ outAmount: '99000000' }), { status: 200 });
      if (url.endsWith('/chat/completions')) {
        sent = JSON.parse(init.body);
        return ai ? new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ evidenceIds: ['trade_count', 'invented_reason', 'trade_count'] }) } }] }), { status: 200 }) : new Response('{}', { status: 500 });
      }
      return new Response('{}', { status: 404 });
    };
    return { restore: () => { (globalThis as any).fetch = prev; } };
  })();
  try {
    const post = (b: unknown) => mod.default.fetch(new Request('https://w.example/api/chat', { method: 'POST', body: JSON.stringify(b), headers: { origin: ORIGIN } }), ENV, {});
    const ambiguous = await (await post({ question: 'is TripleT safe to buy now or is it a rug?' })).json();
    assert.equal(ambiguous.mint, null);
    assert.equal(ambiguous.resolution.code, 'ambiguous');
    assert.deepEqual(ambiguous.resolution.options.map((x: any) => x.mint), [REAL, COPY]);
    assert.equal(Boolean(sent), false, 'the model never chooses between duplicate mints');
    searchData = { ...search, data: search.data.slice(0, 1) };
    mod._resetForTests();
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
    assert.equal(b.research.others, 0);
    assert.ok(b.research.calls.length >= 7);
    assert.equal(b.ai, null);
    assert.deepEqual(b.research.selectedEvidence, [{ id: 'trade_count', source: 'pool', text: '989 buys vs 872 sells in 24h in the checked pool.' }]);
    assert.match(sent.messages[0].content, /Use only IDs in EVIDENCE/);
    assert.match(sent.messages[1].content, /Guardian's check now \(the radar's locked rules p3-v1, run just now on live CoinGecko data, read only, not logged\)/);
    assert.match(sent.messages[1].content, /Verdict Balanced: Wait \(reason: Upside/);
    assert.doesNotMatch(sent.messages[1].content, /dr1/);
    assert.equal(b.research.deep.on, false);
    assert.match(sent.messages[1].content, /Reported pool counts last hour: 16 buys vs 13 sells/);
    // No AI: the card still comes back, with Guardian's own words for the lead.
    ai = false;
    const b2 = await (await post({ question: `check ${REAL}` })).json();
    assert.equal(b2.ai, null);
    assert.deepEqual(b2.research.selectedEvidence, [], 'model downtime does not discard the market card');
    // A bare check is an overview: live numbers, no entry call, no Guardian check on the card.
    assert.match(b2.answer, /^TripleT: live CoinGecko numbers below\. Guardian gives an entry call only when you ask/);
    assert.equal(b2.verdict, null);
    assert.equal(b2.overview, true);
    assert.equal(b2.research.check, null);
    assert.equal(b2.research.by, 'ca');
    // Asked for an entry with the model down: an unscored token leads with Guardian's research read, never with "Not enough data" alone.
    const b2e = await (await post({ question: `Is ${REAL} a good entry right now?` })).json();
    assert.match(b2e.answer, /^Guardian checked TripleT just now: Wait under Balanced\. Safety \d+, Upside \d+, needs Upside 60\./);
    assert.equal(b2e.verdict, 'Wait');
    assert.equal(b2e.overview, undefined);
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

test('Ask acceptance: scoped conversations never silently substitute a held token', async () => {
  const mod = await W();
  const unique = { ...search, data: search.data.slice(0, 1) };
  const oldMint = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  const schedule = [
    { q: 'Should I hold TripleT?', mint: REAL },
    { q: 'Should I sell TripleT today?', mint: REAL, focus: 'exit' },
    { q: 'Do you hold TripleT?', mint: REAL, own: true },
    { q: 'TripleT masih layak dipegang?', mint: REAL },
    { q: 'TripleT rugi atau aman?', mint: REAL },
    { q: 'Bagaimana harga TripleT?', mint: REAL },
    { q: 'What is the current price of triplet?', mint: REAL, focus: 'price' },
    { q: 'How is triplet doing?', mint: REAL },
    { q: 'Check $TRIPLET', mint: REAL, hint: oldMint },
    { q: `Is ${REAL} worth holding?`, mint: REAL, hint: oldMint },
    { q: `Check ${COPY}`, mint: COPY, hint: REAL },
    { q: 'What about its risk?', mint: REAL, hint: REAL },
    { q: 'Risikonya gimana?', mint: REAL, hint: REAL },
    { q: 'What wasn’t checked?', mint: REAL, hint: REAL, focus: 'unverified' },
    { q: 'Apa yang belum dicek?', mint: REAL, hint: REAL, focus: 'unverified' },
    { q: 'What changed since I last checked?', mint: REAL, hint: REAL, focus: 'compare' },
    { q: 'What changed?', mint: REAL, hint: REAL, focus: 'compare' },
    { q: 'Apa yang berubah?', mint: REAL, hint: REAL, focus: 'compare' },
    { q: 'Apa yang berubah sejak terakhir cek?', mint: REAL, hint: REAL, focus: 'compare' },
    { q: 'What did you buy today?', mint: null, own: true },
    { q: 'What do you hold?', mint: null, own: true },
    { q: 'Why does low liquidity matter?', mint: null, hint: REAL },
    { q: 'Should I sell now?', mint: null, code: 'need-token' },
    { q: 'Check UnknownPeach', mint: null, hint: REAL, code: 'not-found' },
    { q: 'Should I hold $TRIPLET?', mint: null, hint: oldMint, code: 'ambiguous', duplicate: true },
    { q: 'Compare $TRIPLET vs $BONK vs $WIF', mint: null, code: 'compare-unsupported' },
    { q: `Check ${REAL}`, mint: REAL, modelDown: true },
    { q: 'Should I sell $TRIPLET?', mint: null, hint: oldMint, lookupDown: true, code: 'lookup-unavailable' },
  ];
  const original = globalThis.fetch;
  const reply = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
  try {
    for (const scenario of schedule) {
      mod._resetForTests();
      let modelRequest = '';
      let portfolioCount = 0;
      const mintsRead = new Set<string>();
      (globalThis as any).fetch = async (u: string, init: any) => {
        const url = String(u);
        if (url.endsWith('radar.json')) return reply({ generatedAt: new Date().toISOString(), tokens: [] });
        if (url.endsWith('portfolio.json')) {
          portfolioCount++;
          return reply({ books: { guardian: { open: [{ mint: oldMint, symbol: 'FixtureHeldOnly', valueUsd: 102, pnlPct: 2 }], closed: [] } } });
        }
        if (url.endsWith('.json')) return reply({});
        if (url.includes('/search/pools')) {
          if (scenario.lookupDown) return reply({}, 503);
          const query = new URL(url).searchParams.get('query')?.toLowerCase();
          if (query === 'triplet') return reply(scenario.duplicate ? search : unique);
          return reply({ data: [] });
        }
        if (url.endsWith('/chat/completions')) {
          modelRequest = JSON.parse(init.body).messages[1].content;
          return scenario.modelDown ? reply({}, 502) : reply({ choices: [{ message: { content: 'Fixture answer.' } }] });
        }
        if (url.includes('jup.ag')) return reply({}, 403);
        const tokenMint = url.match(/\/tokens\/([1-9A-HJ-NP-Za-km-z]{32,44})/)?.[1];
        if (tokenMint) mintsRead.add(tokenMint);
        if (url.includes('/top_holders')) return reply(holders);
        if (url.includes('/holders_chart')) return reply(chart);
        if (url.includes('/top_traders')) return reply(traders);
        if (url.includes('/info')) return reply(info);
        if (url.includes('/ohlcv/')) return reply(ohlcv);
        if (url.includes('/pools/')) return reply(pool);
        if (tokenMint) return reply(token);
        return reply({ data: [] });
      };
      const req = new Request('https://w.example/api/chat', { method: 'POST', headers: { origin: ORIGIN }, body: JSON.stringify({ question: scenario.q, mint: scenario.hint }) });
      const res = await mod.default.fetch(req, ENV, {});
      const body = await res.json();
      assert.equal(res.status, 200, scenario.q);
      assert.equal(body.mint, scenario.mint, scenario.q + ': target');
      assert.equal(body.resolution?.code, scenario.code, scenario.q + ': outcome');
      assert.equal(portfolioCount, scenario.own ? 1 : 0, scenario.q + ': portfolio scope');
      if (scenario.code || scenario.focus) assert.equal(modelRequest, '', scenario.q + ': deterministic path');
      if (scenario.focus === 'compare') assert.equal(body.focusMode, 'compare', scenario.q);
      if (scenario.focus === 'unverified') assert.match(body.focus, /not verified.*sellability/i, scenario.q);
      if (scenario.focus === 'price') assert.match(body.focus, /CoinGecko reported \$0\.001700 per token/i, scenario.q);
      if (scenario.mint) {
        assert.deepEqual([...mintsRead], [scenario.mint], scenario.q + ': market read matches exact address');
        if (scenario.focus === 'exit') assert.equal(body.source, 'coingecko-exit-evidence');
        else {
          assert.equal(body.research.mint, scenario.mint);
          assert.equal(body.research.checks.find((x: any) => x.k === 'Honeypot check').s, 'na', 'chat does not substitute an external quote for CoinGecko evidence');
        }
        assert.doesNotMatch(modelRequest, /FixtureHeldOnly/, 'targeted queries never see another holding');
      }
      if (scenario.modelDown) assert.equal(body.ai, null);
      if (scenario.own && scenario.mint) assert.match(body.research.practicePosition, /not in Guardian’s open practice positions/);
      if (scenario.own && !scenario.mint) assert.match(modelRequest, /FixtureHeldOnly/, 'explicit own-wallet question still works');
    }
  } finally {
    globalThis.fetch = original;
    mod._resetForTests();
  }
});

test('proof focus: price and liquidity are different measures and absent evidence never becomes a cause', async () => {
  const { evidenceFocus } = await W();
  const input = { price: .0017, liq: 12345, chg: { h24: -15 } };
  const claim = evidenceFocus('Did TripleT fall because liquidity was pulled?', input);
  assert.match(claim, /24h price change was -15\.0%/);
  assert.match(claim, /did not verify a liquidity withdrawal/);
  assert.doesNotMatch(claim, /\$12,345|rug confirmed|price rose/i);
  assert.match(evidenceFocus('What is the current price of TripleT?', input), /\$0\.001700 per token/);
  assert.match(evidenceFocus('What is the current price of TripleT?', {}), /did not return a price/);
  assert.equal(evidenceFocus('Why did the price change over 24h?', input), null);
});

test('evidence selector rejects prose, invalid IDs, swapped numbers and extra fields', async () => {
  const { collectAskEvidence, chooseAskEvidence } = await W();
  const facts = collectAskEvidence({ price: .0017, priceBasis: 'token-usd', chg: { h24: -15 }, liq: 40000, liquidityBasis: 'token-total',
    checks: [{ k: 'Honeypot check', s: 'na' }] });
  for (const text of ['Price rose 15% because of a rug.', '{"evidenceIds":["price_24h"],"answer":"up 15%"}', '{"evidenceIds":[15,"unknown"]}']) {
    assert.deepEqual(chooseAskEvidence(text, facts), [], text);
  }
  const selected = chooseAskEvidence('{"evidenceIds":["price_24h","price_24h","sell_unverified","liquidity","price"]}', facts);
  assert.deepEqual(selected.map((x: any) => x.id), ['price_24h','sell_unverified','liquidity']);
  assert.match(selected[0].text, /-15\.0%/);
  assert.match(selected[2].text, /token liquidity was \$40\.0K/);
});

test('Ask missing-check follow-up groups duplicate fields into plain English', async () => {
  const { evidenceFocus } = await W();
  const reply = evidenceFocus('What wasn’t checked?', {
    check: { notChecked: ['top holder share', 'top-10 holder share', 'honeypot flag', 'liquidityTrend', 'buySellRatio', 'age'] },
    checks: [{ k: 'Honeypot check', s: 'na' }, { k: 'Top holder', s: 'na' }, { k: 'Mint', s: 'pass' }],
  });
  assert.equal(reply, 'Not verified: sellability, who holds the supply, liquidity changes. See Evidence and details for the rest.');
  assert.doesNotMatch(reply, /honeypot|Trend|Mint|top holder/);
});

test('Ask compare accepts two selectors without accepting three or partial addresses', async () => {
  const { compareSelectors } = await W();
  assert.deepEqual(compareSelectors('Compare $TRIPLET vs $BONK'), ['$TRIPLET', '$BONK']);
  assert.deepEqual(compareSelectors('Bandingkan Tung Tung Tung Sahur dan BONK?'), ['Tung Tung Tung Sahur', 'BONK']);
  assert.deepEqual(compareSelectors(REAL + ' vs ' + COPY), [REAL, COPY]);
  assert.equal(compareSelectors('Compare $TRIPLET vs $BONK vs $WIF'), null);
  assert.equal(compareSelectors('Compare ' + REAL + ' vs ' + COPY.slice(0, 35)), null);
  assert.equal(compareSelectors('What is liquidity?'), null);
});

test('Ask compare requires exact token provenance, keeps zero and does not substitute FDV or pool volume', async () => {
  const { compareMarketRow } = await W();
  const make = (attrs: object, id = REAL, address = REAL) => ({ data: { id: 'solana_' + id, type: 'token', attributes: { address, ...attrs } } });
  const raw = make({ symbol: 'TripleT', total_reserve_in_usd: '0', volume_usd: { h24: '15.30' }, fdv_usd: '4000' });
  assert.deepEqual(compareMarketRow(REAL, raw), { mint: REAL, symbol: 'TripleT', liquidity: 0, volume24h: 15.3, marketCap: null });
  assert.equal(compareMarketRow(REAL, make({ market_cap_usd: 100 }, COPY)), null);
  assert.equal(compareMarketRow(REAL, make({ market_cap_usd: 100 }, REAL, COPY)), null);
  assert.equal(compareMarketRow(REAL, make({ total_reserve_in_usd: '  ', volume_usd: { h24: -1 }, market_cap_usd: true })).marketCap, null);
});

test('Ask comparison route disambiguates, uses bounded token reads, and does not claim a winner from partial data', async () => {
  const mod = await W();
  const orig = globalThis.fetch;
  const reply = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
  const fetches: string[] = [], upstreamPaths: string[] = [];
  let corrupt = false, unavailable = false;
  try {
    (globalThis as any).fetch = async (u: string) => {
      const url = new URL(String(u));
      fetches.push(url.pathname);
      if (url.pathname.endsWith('/key')) return reply({});
      upstreamPaths.push(url.pathname);
      if (url.pathname.endsWith('/coins/list')) return Response.json({}, {status:503});
      if (url.pathname.endsWith('/search/pools')) {
        if (url.searchParams.get('query')?.toLowerCase() === 'triplet') return reply(search);
        return reply({ data: [] });
      }
      const requested = url.pathname.split('/').at(-1);
      if (requested === COPY && unavailable) return reply({}, 503);
      const address = requested === COPY && corrupt ? REAL : requested;
      const a = address === REAL;
      return reply({ data: { id: 'solana_' + address, type: 'token', attributes: { address, symbol: a ? 'TripleT' : 'Twin', total_reserve_in_usd: a ? '250000' : '100000',
        volume_usd: { h24: a ? '5000' : '9000' }, market_cap_usd: a ? 1700000 : null, fdv_usd: 99999999 } } });
    };
    const ask = async (q: string) => {
      mod._resetForTests();
      fetches.length = upstreamPaths.length = 0;
      const req = new Request('https://w.example/api/chat', { method: 'POST', headers: { origin: ORIGIN }, body: JSON.stringify({ question: q, mint: REAL }) });
      const res = await mod.default.fetch(req, ENV, {});
      assert.equal(res.status, 200);
      return res.json();
    };
    const full = await ask('Compare ' + REAL + ' vs ' + COPY);
    assert.equal(full.mint, null);
    assert.deepEqual(full.comparison.rows.map((r: any) => r.mint), [REAL, COPY]);
    assert.match(full.comparison.lead, /TripleT has higher reported liquidity.*Twin has higher reported 24h volume/);
    assert.equal(full.comparison.rows[1].marketCap, null);
    assert.deepEqual(new Set(upstreamPaths.map(s => s.split('/').at(-1))), new Set([REAL,COPY]));
    assert.equal(upstreamPaths.length, 2);

    const amb = await ask('Compare $TRIPLET vs ' + COPY);
    assert.equal(amb.resolution.code, 'ambiguous');
    assert.equal(amb.resolution.options[0].question, 'Compare ' + REAL + ' vs ' + COPY);
    assert.deepEqual(upstreamPaths.map(p=>p.replace('/api/v3','')), ['/coins/list','/onchain/search/pools']);
    const twice = await ask('Compare ' + REAL + ' vs ' + REAL);
    assert.equal(twice.resolution.code, 'same-token');
    assert.equal(fetches.length, 0);
    for (const broken of ['wrong identity', 'unavailable']) {
      corrupt = broken === 'wrong identity';
      unavailable = !corrupt;
      const partial = await ask('Compare ' + REAL + ' vs ' + COPY);
      assert.equal(partial.comparison.rows[0].status, 'ok');
      assert.deepEqual(partial.comparison.rows[1], { mint: COPY, status: 'unavailable' });
      assert.doesNotMatch(partial.comparison.lead, /higher|Twin/);
      assert.equal(upstreamPaths.length, 2);
    }
  } finally {
    globalThis.fetch = orig;
    mod._resetForTests();
  }
});

const WSOL_MOVE = 'So11111111111111111111111111111111111111112';
const USDC_MOVE = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MOVE_POOL_2 = '5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9';
const MOVE_POOL_3 = 'SysvarRent111111111111111111111111111111111';
const moveAt = Date.parse('2026-12-08T09:00:00Z');
function movePool(address: string, chg: string | null, liq: number, opts: { base?: string, quote?: string, age?: number, vol?: string } = {}) {
  return { id: 'solana_' + address, type: 'pool',
    attributes: { address, reserve_in_usd: liq, pool_created_at: new Date(moveAt - (opts.age ?? 72) * 3600000).toISOString(),
      price_change_percentage: { h1: chg, h24: chg }, volume_usd: { h1: opts.vol ?? '1000', h24: opts.vol ?? '7000' } },
    relationships: { base_token: { data: { id: 'solana_' + (opts.base ?? REAL) } },
      quote_token: { data: { id: 'solana_' + (opts.quote ?? WSOL_MOVE) } }, dex: { data: { id: 'pumpswap' } } } };
}

test('Price move: resolves the question and rejects unsupported windows rather than mislabeling them', async () => {
  const { movementIntent } = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'movement.mjs')).href);
  assert.deepEqual(movementIntent('Why is $TRIPLET down?'), { window: '1h', subject: '$TRIPLET', implicitWindow: true });
  assert.deepEqual(movementIntent('Kenapa TripleT anjlok dalam 24 jam?'), { window: '24h', subject: 'TripleT', implicitWindow: false });
  assert.deepEqual(movementIntent('Why is it pumping?'), { window: '1h', subject: 'it', implicitWindow: true });
  assert.equal(movementIntent('Why did TripleT drop yesterday?'), null);
  assert.equal(movementIntent('Why is low liquidity dangerous?'), null);
  assert.equal(movementIntent('Compare $BONK vs $WIF'), null);
});

test('Price move: opposite signs are visible, same quote only, no unverified cause', async () => {
  const { buildMovement } = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'movement.mjs')).href);
  const a = movePool(POOL, '-5.2', 120000);
  const b = movePool(MOVE_POOL_2, '2.7', 25000);
  const c = movePool(MOVE_POOL_3, '180', 95000, { quote: USDC_MOVE });
  const wrong = movePool(COPY, '500', 999999, { base: COPY });
  const m = buildMovement({ data: [b, c, wrong, a] }, REAL, '1h', { now: moveAt });
  assert.match(m.lead, /pools disagree/);
  assert.deepEqual(m.rows.map((x: any) => [x.address,x.change]), [[POOL,-5.2],[MOVE_POOL_2,2.7]]);
  assert.equal(m.otherQuote, 1);
  assert.match(m.gap, /do not establish why.*or whether liquidity was withdrawn/);
  const tooYoung = movePool(MOVE_POOL_2, '500', 25000, { age: 2 });
  const short = buildMovement({ data: [a, tooYoung] }, REAL, '24h', { now: moveAt });
  assert.equal(short.rows[1].status, 'short-history');
  assert.equal(short.rows[1].change, null);
  assert.match(short.lead, /Not enough comparable/);
  assert.match(buildMovement(null, REAL, '24h', { now: moveAt }).lead, /unavailable/);
  const noActivity = movePool(MOVE_POOL_2, '0', 25000, { vol: '0' });
  assert.equal(buildMovement({ data: [a, noActivity] }, REAL, '1h', { now: moveAt }).rows[1].status, 'no-activity-data');
  const dupe = buildMovement({ data: [a, { ...a }, b] }, REAL, '1h', { now: moveAt });
  assert.equal(dupe.rows.length, 1);
  assert.match(buildMovement({ data: [a, b] }, REAL, '1h', { now: moveAt, cached: true }).lead, /^Cached data/);
});

test('Price move: normal chat adds up to two chart reads only on disagreement after resolving the token, never Radar, holdings, or AI', async () => {
  const mod = await W();
  const original = globalThis.fetch;
  const seen: string[] = [];
  let secondDirection = '2.2';
  try {
    (globalThis as any).fetch = async (u: string) => {
      const path = new URL(String(u)).pathname;
      if (path.endsWith('/key')) return Response.json({});
      seen.push(path);
      if (path.endsWith('/coins/list')) return Response.json({}, {status:503});
      if (path.endsWith('/search/pools')) return Response.json(search);
      if (path.endsWith('/tokens/' + REAL + '/pools')) return Response.json({ data: [movePool(POOL, '-8.1', 90000), movePool(MOVE_POOL_2, secondDirection, 9500)] });
      if (path.includes('/ohlcv/')) {
        const u2 = new URL(String(u));
        const step = path.endsWith('/minute') ? 300 : 3600;
        const span = step === 300 ? 3600 : 86400;
        const cutoff = Number(u2.searchParams.get('before_timestamp')) + 1;
        assert.equal(u2.searchParams.get('currency'), 'usd');
        assert.equal(u2.searchParams.get('token'), 'base');
        assert.equal(cutoff % step, 0);
        const close = path.includes(POOL) ? 90 : 110;
        return Response.json({ meta: { base: { address: REAL },quote: { address: WSOL_MOVE } },
          data: { type: 'ohlcv_request_response', attributes: { ohlcv_list: [[cutoff - step,100,110,90,close,3], [cutoff - span,100,100,100,100,3]] } } });
      }
      return Response.json({}, { status: 503 });
    };
    const ask = async (question: string, mint?: string) => {
      mod._resetForTests();
      seen.length = 0;
      const req = new Request('https://w.example/api/chat', { method: 'POST', headers: { origin: ORIGIN }, body: JSON.stringify({ question, mint }) });
      const res = await mod.default.fetch(req, ENV, {});
      assert.equal(res.status, 200);
      return res.json();
    };
    const amb = await ask('Why is TripleT down in the last 24h?', COPY);
    assert.equal(amb.resolution.code, 'ambiguous');
    assert.equal(amb.resolution.options[0].question, 'Check 24h price move for ' + REAL);
    assert.deepEqual(seen, ['/api/v3/coins/list','/api/v3/onchain/search/pools']);
    const exact = await ask(amb.resolution.options[0].question, COPY);
    assert.equal(exact.mint, REAL);
    assert.equal(exact.movement.window, '24h');
    assert.match(exact.answer, /pools disagree/);
    assert.match(exact.movement.crossCheck.lead, /opposite directions.*same closed window/);
    assert.deepEqual(exact.movement.crossCheck.rows.map((r: any) => r.change).sort((a: number,b: number) => a-b), [-10,10]);
    assert.equal(seen[0], '/api/v3/onchain/networks/solana/tokens/' + REAL + '/pools');
    assert.equal(seen.length, 3);
    assert.ok(seen.slice(1).every(x => x.endsWith('/ohlcv/hour')));
    secondDirection = '-2.2';
    const follow = await ask('Why is it down?', REAL);
    assert.equal(follow.movement.mint, REAL);
    assert.equal(seen.length, 1);
    const absent = await ask('Why is it down?');
    assert.equal(absent.resolution.code, 'need-token');
    assert.equal(seen.length, 0);
  } finally {
    globalThis.fetch = original;
    mod._resetForTests();
  }
});

test('Adaptive price check pins the same finished window and refuses wrong-side, stale, empty or duplicate candles', async () => {
  const { planCandleCheck, candleMove, summarizeCandleCheck } = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'movement.mjs')).href);
  const movement = { window: '1h', rows: [{ address: POOL, status: 'ok', change: 1 }, { address: MOVE_POOL_2, status: 'ok', change: -2 }] };
  const now = moveAt + 240000;
  const plan = planCandleCheck(movement, now);
  assert.equal(plan.end, moveAt / 1000);
  assert.equal(plan.start, moveAt / 1000 - 3600);
  assert.equal(plan.step, 300);
  assert.equal(planCandleCheck({ ...movement, cached: true }, now), null);
  const candle = (ts: number, o: number, c: number, v = 10) => [ts, o, Math.max(o,c), Math.min(o,c), c, v];
  const payload = (ohlcv_list: number[][], base = REAL, quote = WSOL_MOVE) => ({
    data: { type: 'ohlcv_request_response', attributes: { ohlcv_list } }, meta: { base: { address: base }, quote: { address: quote } },
  });
  const first = candle(plan.start, 100, 100);
  const last = candle(plan.end - plan.step, 100, 90);
  const openCandle = candle(plan.end, 100, 500);
  assert.equal(candleMove(payload([first, last, openCandle]), REAL, WSOL_MOVE, plan), -10);
  for (const bad of [payload([first, openCandle]), payload([first,last,last]), payload([first,candle(plan.end-plan.step,100,90,0)]),
    payload([first,last], COPY), payload([first,last], REAL, USDC_MOVE)]) {
    assert.equal(candleMove(bad, REAL, WSOL_MOVE, plan), null);
  }
  assert.match(summarizeCandleCheck(plan,[{change:-10},{change:null}]).lead, /Could not verify both/);
  assert.match(summarizeCandleCheck(plan,[{change:-10},{change:-1}]).lead, /different cutoff/);
});

test('Global market: exact listings, duplicate tickers, freshness, and missing values', async () => {
  const { globalMarketIntent, findListedAssets, listedQuote } = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'global-market.mjs')).href);
  assert.deepEqual(globalMarketIntent('Harga BTC?'), { term: 'BTC' });
  assert.deepEqual(globalMarketIntent("What's the price of Ethereum?"), { term: 'Ethereum' });
  assert.deepEqual(globalMarketIntent('Market cg:ethereum'), { id: 'ethereum' });
  assert.equal(globalMarketIntent('Market 0x1234567890123456789012345678901234567890'), null);
  const options = [{ id:'bitcoin', name:'Bitcoin',symbol:'BTC' }, { id:'bitcoincopy', name:'Other asset',symbol:'BTC' }, { id:'btc-like', name:'BTC family',symbol:'ABTC' }];
  assert.deepEqual(findListedAssets({ coins: options }, 'BTC'), { total: 2, options: options.slice(0, 2) });
  assert.deepEqual(findListedAssets({ coins: options }, 'Bitcoin'), { total: 1, options: [options[0]] });
  assert.deepEqual(findListedAssets({ coins: options }, 'eth'), { total: 0, options: [] });
  const now = Date.parse('2026-12-08T10:30:00Z');
  const q = listedQuote('bitcoin', options[0], { bitcoin: { usd: 99, usd_24h_change: 0, usd_24h_vol: null, usd_market_cap: 0, last_updated_at: now / 1000 - 960 } }, now);
  assert.equal(q.old, true);
  assert.equal(q.updatedAt, '2026-12-08T10:14:00.000Z');
  assert.equal(q.change, 0);
  assert.equal(q.cap, 0);
  assert.equal(q.vol, null);
  assert.equal(listedQuote('bitcoin', null, { ethereum: { usd: 5 } }, now), null);
  assert.equal(listedQuote('bitcoin', null, { bitcoin: { usd: 5, last_updated_at: now / 1000 + 30 } }, now).updatedAt, null);
});

test('Global market Chat reads CoinGecko, never model or Solana holdings, and keeps the internal endpoints private', async () => {
  const mod = await W();
  assert.equal(mod.cgRoute('/search', new URLSearchParams({ query: 'Ethereum' })).error, 'NOT_ALLOWED');
  assert.equal(mod.cgRoute('/simple/price', new URLSearchParams({ ids: 'ethereum' })).error, 'NOT_ALLOWED');
  assert.equal(mod.cgRoute('/simple/price', new URLSearchParams({ ids: 'ethereum,bitcoin' }), { internal: true }).error, 'BAD_QUERY');
  const orig = globalThis.fetch;
  try {
    const calls: string[] = [];
    (globalThis as any).fetch = async (u: string, init: any) => {
      const url = new URL(String(u));
      if (url.pathname.endsWith('/key')) return Response.json({});
      calls.push(url.pathname.split('/api/v3').at(-1)!);
      if (url.pathname.endsWith('/coins/list')) return Response.json({}, {status:503});
      assert.equal(init.headers['x-cg-pro-api-key'], ENV.COINGECKO_API_KEY);
      if (url.pathname.endsWith('/search')) {
        if (url.searchParams.get('query') === 'Unavailable') return Response.json({}, {status:503});
        const coins = [{ id:'bitcoin', name:'Bitcoin',symbol:'BTC' }, { id:'ethereum',name:'Ethereum',symbol:'ETH' }, { id:'shadow-eth',name:'Other ETH',symbol:'ETH' }];
        return Response.json({ coins });
      }
      if (url.pathname.endsWith('/simple/price')) {
        assert.equal(url.searchParams.get('vs_currencies'), 'usd');
        assert.equal(url.searchParams.get('include_last_updated_at'), 'true');
        return Response.json({ ethereum: { usd: 3200.42, usd_24h_change: -6, last_updated_at: Math.floor(Date.now()/1000)-5 },
          bitcoin: { usd: 60001.5, usd_24h_vol: 62000 } });
      }
      throw new Error('Unexpected provider, portfolio, or model request');
    };
    const ask = async (question: string, mint = REAL) => {
      mod._resetForTests(); calls.length = 0;
      const r = await mod.default.fetch(new Request('https://w.example/api/chat', { method:'POST', headers:{origin:ORIGIN}, body:JSON.stringify({question,mint}) }), ENV, {});
      assert.equal(r.status, 200);
      return r.json();
    };
    const btc = await ask('Harga BTC?');
    assert.equal(btc.mint, null); assert.equal(btc.market.id, 'bitcoin'); assert.equal(btc.market.price, 60001.5);
    assert.equal(btc.market.updatedAt, null);
    assert.deepEqual(calls, ['/coins/list','/search','/simple/price']);
    const pick = await ask('Market ETH');
    assert.equal(pick.resolution.code, 'market-ambiguous');
    assert.deepEqual(pick.resolution.marketOptions.map((x: any) => x.id), ['ethereum','shadow-eth']);
    assert.deepEqual(calls, ['/coins/list','/search']);
    const eth = await ask('Market cg:ethereum');
    assert.equal(eth.market.id, 'ethereum');
    assert.equal(eth.market.change, -6);
    assert.ok(eth.market.updatedAt);
    assert.deepEqual(calls, ['/simple/price']);
    const no = await ask('Market Nobody');
    assert.equal(no.resolution.code, 'market-not-found');
    assert.deepEqual(calls, ['/coins/list','/search']);
    assert.equal((await ask('Market Unavailable')).resolution.code, 'market-unavailable');
    assert.equal((await ask('Check 0x1234567890123456789012345678901234567890')).resolution.code, 'unsupported-chain-address');
    assert.deepEqual(calls, []);
  } finally { globalThis.fetch = orig; mod._resetForTests(); }
});

test('Listed asset ATH and history are scoped to an exact listing and reject invalid data', async () => {
  const { historyIntent, listedAth, listedHistory } = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'global-market.mjs')).href);
  const now = Date.parse('2026-12-08T09:20:00Z'), d = 86400000;
  assert.deepEqual(historyIntent('What was the ATH of XPL?'),{mode:'ath',term:'XPL',days:null});
  assert.deepEqual(historyIntent('Riwayat harga Bitcoin 7 hari'),{mode:'history',term:'Bitcoin',days:7});
  assert.deepEqual(historyIntent('History cg:ethereum 30d'),{mode:'history',id:'ethereum',days:30});
  assert.equal(historyIntent('History Bitcoin 90d'), null);
  const ath = {id:'bitcoin', name:'Bitcoin', market_data:{ath:{usd:90},ath_date:{usd:'2026-11-01T00:00:00Z'}}};
  assert.equal(listedAth('bitcoin',null,ath,now).highAt,'2026-11-01T00:00:00.000Z');
  assert.equal(listedAth('ethereum',null,ath,now),null);
  const future = {...ath,market_data:{...ath.market_data,ath_date:{usd:'2099-10-01T00:00:00Z'}}};
  assert.equal(listedAth('bitcoin',null,future,now).highAt,null);
  const raw ={prices:[[now,80],[now+1,900],[now-8*d,300],[now-3*d,100],[now-d,90],[now-d,91],[now-2*d,null]]};
  const hist=listedHistory('bitcoin',null,raw,7,now);
  assert.deepEqual(hist.points,[[now-3*d,100],[now,80]]);
  assert.ok(Math.abs(hist.change - (-20)) < .001);
  assert.equal(listedHistory('bitcoin',null,{prices:[[now,10]]},7,now),null);
  const dense=listedHistory('bitcoin',null,{prices:Array.from({length:600},(_v,i)=>[now-i*60000,5+i])},7,now);
  assert.ok(dense.points.length<=57);
  assert.deepEqual(dense.points.at(-1),[now,5]);
});

test('ATH and price-history chat retains the requested mode after a ticker collision', async () => {
  const mod=await W(), orig=globalThis.fetch, calls:string[]=[];
  const now=Date.now();
  try {
    (globalThis as any).fetch=async (u:string)=>{
      const url=new URL(String(u));
      const p=url.pathname;
      if (p.endsWith('/key')) return Response.json({});
      calls.push(p);
      if (p.endsWith('/coins/list')) return Response.json({}, {status:503});
      if (p.endsWith('/search')) return Response.json({coins:[{id:'ethereum',symbol:'ETH',name:'Ethereum'},{id:'another-eth',symbol:'ETH',name:'Another ETH'}]});
      if (p.endsWith('/coins/ethereum')) return Response.json({id:'ethereum',name:'Ethereum',market_data:{ath:{usd:99},ath_date:{usd:'2026-01-01T00:00:00Z'}}});
      if (p.endsWith('/coins/ethereum/market_chart')) {
        assert.equal(url.searchParams.get('vs_currency'),'usd');
        assert.equal(url.searchParams.get('days'),'7');
        return Response.json({prices:[[now-3600000,90],[now-600000,88]]});
      }
      throw new Error('Unexpected upstream');
    };
    async function ask(question:string) {
      mod._resetForTests();calls.length=0;
      const r=await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',headers:{origin:ORIGIN},body:JSON.stringify({question,mint:REAL})}),ENV,{});
      assert.equal(r.status,200);
      return r.json();
    }
    const pick=await ask('Price history of ETH 7 days');
    assert.equal(pick.resolution.marketOptions[0].question,'History cg:ethereum 7d');
    assert.deepEqual(calls,['/api/v3/coins/list','/api/v3/search']);
    const history=await ask(pick.resolution.marketOptions[0].question);
    assert.equal(history.marketHistory.mode,'history');
    assert.equal(history.mint,null);
    assert.deepEqual(calls,['/api/v3/coins/ethereum/market_chart']);
    const ath=await ask('ATH cg:ethereum');
    assert.equal(ath.marketHistory.high,99);
    assert.deepEqual(calls,['/api/v3/coins/ethereum']);
    assert.equal(mod.cgRoute('/coins/ethereum/market_chart',new URLSearchParams({days:'7'})).error,'NOT_ALLOWED');
    assert.equal(mod.cgRoute('/coins/ethereum/market_chart',new URLSearchParams({days:'365'}),{internal:true}).error,'BAD_QUERY');
  } finally {globalThis.fetch=orig; mod._resetForTests();}
});

test('Contract price intent and parser only accept the exact mint and clearly separate last trade', async () => {
  const { contractPriceIntent, parseContractPrice } = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'contract-price.mjs')).href);
  assert.equal(contractPriceIntent('Harga kontrak ' + REAL).mint, REAL);
  assert.equal(contractPriceIntent('What is the current price of ' + REAL + '?').mint, REAL);
  assert.equal(contractPriceIntent('Why is ' + REAL + ' down?'), null);
  assert.equal(contractPriceIntent('Compare ' + REAL + ' vs ' + COPY), null);
  assert.equal(contractPriceIntent('Harga Ethereum'), null);
  assert.equal(contractPriceIntent('Contract price ' + REAL.slice(0,30)).mint, null);
  const data = (price: object, change: unknown = '-4.50', time: unknown = '1796716800') => ({ data: { type:'simple_token_price',
    attributes:{token_prices:price,h24_price_change_percentage:{[REAL]:change},last_trade_timestamp:{[REAL]:time}} } });
  const now=Date.parse('2026-12-08T10:00Z');
  const quote=parseContractPrice(data({[REAL]:'0.00042',[COPY]:'77'}),REAL,now);
  assert.deepEqual(quote,{mint:REAL,price:0.00042,change:-4.5,lastTradeAt:'2026-12-08T08:00:00.000Z'});
  assert.equal(parseContractPrice(data({[COPY]:12}),REAL,now),null);
  assert.equal(parseContractPrice(data({[REAL]:'0'}),REAL,now),null);
  assert.equal(parseContractPrice(data({[REAL]:'0x20'}),REAL,now),null);
  assert.deepEqual(parseContractPrice(data({[REAL]:'3'},null,Math.floor(now/1000)+60),REAL,now),{mint:REAL,price:3,change:null,lastTradeAt:null});
});

test('Contract quote takes one exact token lookup, with no listing, holdings or LLM fallback', async () => {
  const mod=await W(), original=globalThis.fetch;
  const path='/onchain/simple/networks/solana/token_price/'+REAL, params=new URLSearchParams({include_24hr_price_change:'true'});
  assert.equal(mod.cgRoute(path,params).error,'BAD_QUERY');
  assert.equal(mod.cgRoute(path,params,{internal:true}).query,'include_24hr_price_change=true');
  assert.equal(mod.cgRoute(path,new URLSearchParams({include_24hr_price_change:'true',include:'anything'}),{internal:true}).error,'BAD_QUERY');
  let status=200, payload:any, calls:string[]=[];
  try {
    (globalThis as any).fetch=async(u:string)=>{
      const url=new URL(String(u));
      if(url.pathname.endsWith('/key')) return Response.json({});
      calls.push(url.pathname);
      assert.equal(url.searchParams.get('include_24hr_price_change'),'true');
      return Response.json(payload,{status});
    };
    async function ask(q:string){
      mod._resetForTests();calls=[];
      const res=await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',headers:{origin:ORIGIN},
        body:JSON.stringify({question:q,mint:COPY})}),ENV,{});
      return res.json();
    }
    payload={data:{type:'simple_token_price',attributes:{token_prices:{[REAL]:'5.2'},h24_price_change_percentage:{[REAL]:'0'}}}};
    const ok=await ask('Contract price '+REAL);
    assert.equal(ok.source,'coingecko-solana-contract-price');
    assert.equal(ok.contractPrice.mint,REAL);
    assert.equal(ok.contractPrice.change,0);
    assert.deepEqual(calls,['/api/v3'+path]);
    payload={data:{type:'simple_token_price',attributes:{token_prices:{[COPY]:'77'}}}};
    assert.equal((await ask('Price of '+REAL)).resolution.code,'contract-price-no-data');
    assert.equal(calls.length,1);
    status=429;
    assert.equal((await ask('Price of '+REAL)).resolution.code,'contract-price-unavailable');
    assert.equal(calls.length,1);
    assert.equal((await ask('Contract price '+REAL.slice(0,30))).resolution.code,'invalid-address');
    assert.equal(calls.length,0);
    // Wrapped ETH uses the same address on multiple OP-stack chains. Never infer a network.
    const evm=await ask('Harga kontrak 0x4200000000000000000000000000000000000006');
    assert.equal(evm.resolution.code,'unsupported-chain-address');
    assert.match(evm.answer,/Solana only/);
    assert.equal(evm.mint,null);
    assert.equal(evm.market,undefined);
    assert.equal(evm.contractPrice,undefined);
    assert.equal(evm.research,undefined);
    assert.deepEqual(calls,[]);

  } finally {globalThis.fetch=original;mod._resetForTests();}
});

test('Global pulse keeps Bitcoin share within bounds and preserves missing values and search order', async () => {
  const { marketPulseIntent, globalMarketStats, trendingAssets } = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'market-pulse.mjs')).href);
  assert.equal(marketPulseIntent('Kondisi pasar kripto hari ini?'),'both');
  assert.equal(marketPulseIntent("What's trending on CoinGecko?"),'attention');
  assert.equal(marketPulseIntent('Market Bitcoin'),null);
  assert.equal(marketPulseIntent('Trending Solana'),null);
  const ts=Date.parse('2026-12-08T10:00Z');
  const stats=globalMarketStats({data:{total_market_cap:{usd:8e11},total_volume:{usd:-1},market_cap_percentage:{btc:50,eth:101},
    market_cap_change_percentage_24h_usd:0,updated_at:ts/1000-60}},ts);
  assert.deepEqual(stats,{cap:8e11,vol:null,change:0,btcShare:50,ethShare:null,updatedAt:'2026-12-08T09:59:00.000Z'});
  assert.equal(globalMarketStats({data:{}}),null);
  const app = (id:string)=>({item:{id,name:id,symbol:id.toUpperCase(),data:{price_change_percentage_24h:{usd:7}}}});
  const rows=trendingAssets({coins:[app('zeta'),app('alpha'),app('zeta'),app('https://not-a-listing'),app('beta'),app('gamma'),app('delta'),app('omega')]});
  assert.deepEqual(rows.map((x:any)=>x.id),['zeta','alpha','beta','gamma','delta']);
  assert.equal(rows[0].price_change_percentage_24h,undefined);
  assert.deepEqual(trendingAssets({coins:[]}),[]);
  assert.equal(trendingAssets({error:'down'}),null);
});

test('Global pulse preserves partial results and stays separate from Solana Radar or generic AI', async()=>{
  const mod=await W(), orig=globalThis.fetch;
  const seen:string[]=[]; let fail='';
  try{
    (globalThis as any).fetch=async(u:string)=>{
      const p=new URL(String(u)).pathname;
      if(p.endsWith('/key'))return Response.json({});
      seen.push(p);
      if(fail && p.endsWith(fail))return Response.json({}, {status:502});
      if(p.endsWith('/global'))return Response.json({data:{total_market_cap:{usd:2e12},market_cap_percentage:{btc:54}}});
      if(p.endsWith('/search/trending'))return Response.json({coins:[{item:{id:'bitcoin',name:'Bitcoin',symbol:'BTC'}}]});
      throw new Error('Unexpected request');
    };
    async function ask(question:string){
      seen.length=0;mod._resetForTests();
      const res=await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',headers:{origin:ORIGIN},body:JSON.stringify({question,mint:REAL})}),ENV,{});
      assert.equal(res.status,200);return res.json();
    }
    const both=await ask('Market pulse');
    assert.equal(both.mint,null);
    assert.equal(both.pulse.stats.btcShare,54);
    assert.equal(both.pulse.attention[0].id,'bitcoin');
    assert.deepEqual(new Set(seen),new Set(['/api/v3/global','/api/v3/search/trending']));
    fail='/global';
    const partial=await ask('Market pulse');
    assert.equal(partial.pulse.stats,null);
    assert.equal(partial.pulse.attention.length,1);
    assert.equal((await ask('Crypto market stats')).resolution.code,'pulse-unavailable');
    assert.deepEqual(seen,['/api/v3/global']);
    assert.equal((await ask('Trending on CoinGecko')).pulse.mode,'attention');
    assert.deepEqual(seen,['/api/v3/search/trending']);
    assert.equal(mod.cgRoute('/global',new URLSearchParams()).error,'NOT_ALLOWED');
    assert.equal(mod.cgRoute('/search/trending',new URLSearchParams({query:'spam'}),{internal:true}).error,'BAD_QUERY');
  }finally{globalThis.fetch=orig;mod._resetForTests();}
});

test('exit evidence: accept only exact pair and direction; duplicates, stale, bad sizes and round-trips cannot become examples', async () => {
  const x = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'exit-evidence.mjs')).href);
  const qualified = x.selectExitPool({ data: [pool.data] }, REAL);
  assert.equal(qualified.address, POOL);
  assert.equal(x.selectExitPool({ data: [pool.data] }, COPY), null);
  assert.equal(x.selectExitPool({ data: [pool.data, pool.data] }, REAL), null);
  assert.equal(x.verifyPool(pool.data, SOL).other, REAL, 'subject may be the quote asset');
  const match = observedSwap(0, 'sell', 493);
  const route = observedSwap(5, 'sell', 530);
  const swapSample = x.verifiedTradeSample({ data: [
    match, observedSwap(1, 'buy', 501), observedSwap(2, 'sell', 900),
    observedSwap(3, 'sell', 500, { to_token_address: COPY }),
    observedSwap(4, 'sell', 499, { block_timestamp: '2001-01-01T00:00:00Z' }),
    route, observedSwap(6, 'buy', 530, { tx_hash: route.attributes.tx_hash }),
    observedSwap(7, 'sell', 510, { is_anomalous: true }),
    observedSwap(8, 'sell', 510, { volume_in_usd: null }),
    observedSwap(9, 'sell', 510), observedSwap(9, 'sell', 510),
  ] }, qualified);
  assert.equal(swapSample.observed, 11);
  assert.equal(swapSample.rows.find((r: any) => r.id === match.id).side, 'sell');
  const evidence = x.buildExitEvidence({ size: 500 }, qualified, swapSample);
  assert.deepEqual(evidence.examples.map((v: any) => v.usd), [493]);
  assert.match(x.buildExitEvidence({ size: 10000 }, qualified, swapSample).lead, /No comparable sale/);
  assert.match(x.buildExitEvidence({ size: 500 }, qualified, null).lead, /unavailable/);
  const deep = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'deep.mjs')).href);
  assert.equal(deep.tradesRead({ data: [match] }, qualified).sells, 1);
  assert.equal(deep.tradesRead({ data: [match] }, null), null);
});

test('worker /api/chat Exit Check: named token, context, ambiguous choice and unavailable history stay CoinGecko-only', async () => {
  const mod = await W();
  const saved = globalThis.fetch;
  const calls: URL[] = [];
  let fails = false, duplicate = false;
  try {
    (globalThis as any).fetch = async (url: string) => {
      const u = new URL(url);
      calls.push(u);
      assert.equal(u.host, 'pro-api.coingecko.com', 'no Gemini, Jupiter, or snapshot requests for Exit Check');
      if (u.pathname.endsWith('/key')) return new Response(JSON.stringify({ monthly_call_credit: 1000, current_total_monthly_calls: 0 }));
      if (u.pathname.endsWith('/search/pools')) return new Response(JSON.stringify(duplicate ? search : { ...search, data: search.data.slice(0, 1) }));
      if (u.pathname.endsWith('/tokens/' + REAL + '/pools')) return new Response(JSON.stringify({ data: [pool.data] }));
      if (u.pathname.endsWith('/pools/' + POOL + '/trades')) return fails ? new Response('{}', { status: 503 }) :
        new Response(JSON.stringify({ data: [observedSwap(0, 'sell', 493), observedSwap(1, 'buy', 501)] }));
      throw new Error('unexpected request ' + url);
    };
    const post = async (question: string, mint?: string) => {
      mod._resetForTests();
      return (await mod.default.fetch(new Request('https://w.example/api/chat', {
        method: 'POST', body: JSON.stringify({ question, mint }), headers: { origin: ORIGIN },
      }), ENV, {})).json();
    };
    const found = await post('Can I sell $500 of $TRIPLET?');
    assert.equal(found.source, 'coingecko-exit-evidence');
    assert.equal(found.mint, REAL);
    assert.equal(found.exitCheck.size, 500);
    assert.deepEqual(found.exitCheck.examples.map((v: any) => v.usd), [493]);
    assert.match(found.answer, /do not show what your order would receive/);
    assert.equal(calls.filter(u => u.pathname.endsWith('/trades')).length, 1);
    const contextual = await post('This token is up. What could make it hard to sell?', REAL);
    assert.equal(contextual.mint, REAL);
    assert.equal(contextual.exitCheck.size, null);
    assert.equal((await post('Bisa jual $500?')).resolution.code, 'need-token');
    duplicate = true;
    const choose = await post('Gimana kalau jual TripleT senilai $500?', COPY);
    assert.equal(choose.resolution.code, 'ambiguous');
    assert.ok(choose.resolution.options[0].question.endsWith(' $500'));
    fails = true;
    const unavailable = await post(choose.resolution.options[0].question);
    assert.match(unavailable.answer, /recent swap data is unavailable/);
    assert.equal(unavailable.exitCheck.observed, null);
  } finally {
    globalThis.fetch = saved;
    mod._resetForTests();
  }
});

test('research suppresses provider pool buy/sell totals when the pool base is not the requested token', async () => {
  const r = await R();
  const result = r.buildResearch(SOL, { token, pool }, {});
  assert.equal(result.flow.h1, null);
  assert.equal(result.chg.h24, null);
});

test('Exit Check adaptively reads one same-pair pool only; partial data and cross-pool signatures stay distinct', async () => {
  const mod = await W();
  const alternate = '5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9';
  const same = { ...pool.data, id: 'solana_' + alternate, attributes: { ...pool.data.attributes, address: alternate, reserve_in_usd: '180000' } };
  const other = { ...pool.data, id: 'solana_' + COPY, attributes: { ...pool.data.attributes, address: COPY, reserve_in_usd: '220000' },
    relationships: { ...pool.data.relationships, quote_token: { data: { id: 'solana_' + alternate } } } };
  // A reversed pair on the second pool must still match the same subject and receive asset.
  const reversed = { ...same, relationships: { ...same.relationships, base_token: pair.quote_token, quote_token: pair.base_token } };
  const prior = globalThis.fetch;
  const calls: string[] = [];
  let mode = 'second';
  const read = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
  (globalThis as any).fetch = async (url: string) => {
    const u = new URL(url);
    assert.equal(u.host, 'pro-api.coingecko.com');
    if (u.pathname.endsWith('/key')) return read({ monthly_call_credit: 1000, current_total_monthly_calls: 0 });
    if (u.pathname.endsWith('/tokens/' + REAL + '/pools')) return read({ data: mode === 'other-pair' ? [other, pool.data] : [reversed, other, pool.data] });
    if (u.pathname.endsWith('/pools/' + POOL + '/trades')) {
      calls.push(POOL);
      if (mode === 'primary-failure') return read({}, 429);
      return read({ data: [observedSwap(0, 'sell', mode === 'first' ? 495 : 100)] });
    }
    if (u.pathname.endsWith('/pools/' + alternate + '/trades')) {
      calls.push(alternate);
      if (mode === 'backup-failure') return read({}, 503);
      // First signature already appears in the first pool and is not a standalone sale example.
      return read({ data: [observedSwap(0, 'sell', 499), observedSwap(2, 'sell', 510)] });
    }
    assert.fail('unexpected request ' + u.pathname);
  };
  try {
    const ask = async (next: string) => {
      mode = next;
      calls.length = 0;
      mod._resetForTests();
      const req = new Request('https://w.example/api/chat', { method: 'POST', headers: { origin: ORIGIN },
        body: JSON.stringify({ question: 'Exit check for ' + REAL + ' $500' }) });
      const res = await mod.default.fetch(req, ENV, {});
      assert.equal(res.status, 200);
      return (await res.json()).exitCheck;
    };
    const second = await ask('second');
    assert.deepEqual(calls, [POOL, alternate]);
    assert.deepEqual(second.examples, []);
    assert.match(second.lead, /in the second pool/);
    assert.equal(second.liquidity, 240000);
    assert.equal(second.comparison.liquidity, 180000);
    assert.equal(second.comparison.quoteMint, SOL);
    assert.deepEqual(second.comparison.examples.map((x: any) => x.usd), [510]);
    assert.deepEqual((await ask('first')).examples.map((x: any) => x.usd), [495]);
    assert.deepEqual(calls, [POOL]);
    assert.equal((await ask('other-pair')).comparison, undefined);
    assert.deepEqual(calls, [POOL]);
    assert.equal((await ask('primary-failure')).comparison, undefined);
    assert.deepEqual(calls, [POOL], 'no extra read on upstream/rate failure');
    const partial = await ask('backup-failure');
    assert.deepEqual(calls, [POOL, alternate]);
    assert.equal(partial.observed, 1);
    assert.equal(partial.comparison.observed, null);
    assert.match(partial.lead, /second pool.s trades were unavailable/);
  } finally {
    globalThis.fetch = prior;
    mod._resetForTests();
  }
});

test('Exit Check leads with the most recent comparable swap and exposes only the verified sample time span', async () => {
  const x = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'exit-evidence.mjs')).href);
  const at = Date.parse('2026-12-08T12:00:00Z');
  const p = x.selectExitPool({ data: [pool.data] }, REAL);
  const trades = { data: [
    observedSwap(1, 'sell', 501, { block_timestamp: '2026-12-08T01:00:00Z' }),
    observedSwap(2, 'sell', 605, { block_timestamp: '2026-12-08T10:00:00Z' }),
    observedSwap(3, 'buy', 100, { block_timestamp: '2026-12-08T11:00:00Z' }),
    observedSwap(4, 'sell', 500, { block_timestamp: '2026-12-08T13:00:00Z' }),
  ] };
  const result = x.buildExitEvidence({ size: 500 }, p, x.verifiedTradeSample(trades, p, at), { now: at });
  assert.deepEqual(result.examples.map((row: any) => row.usd), [605, 501], 'recency beats exact size within the disclosed band');
  assert.deepEqual(result.sampleWindow, { firstAt: '2026-12-08T01:00:00.000Z', lastAt: '2026-12-08T11:00:00.000Z' });
  const empty = x.buildExitEvidence({ size: 500 }, p, x.verifiedTradeSample({ data: [] }, p, at), { now: at });
  assert.equal(empty.sampleWindow, null);
  assert.equal(empty.observed, 0);
});

test('Sampled trade activity distinguishes direction, window, empty data, gaps, and observed evidence', async () => {
  const x = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'movement.mjs')).href);
  const now = Date.parse('2026-12-08T12:00:00Z');
  const m = { mint: REAL, quoteMint: WSOL_MOVE, rows: [{ address: POOL }], window: '1h' };
  assert.deepEqual(x.movementIntent('Was it sell pressure?'), { window: '1h', subject: '', activity: true, implicitWindow: true });
  assert.deepEqual(x.movementIntent('Check 24h trade activity for $TRIPLET'), { window: '24h', subject: '$TRIPLET', activity: true });
  const buy = observedSwap(0, 'buy', 700, { block_timestamp: '2026-12-08T11:50:00Z' });
  const sell = observedSwap(1, 'sell', 900, { block_timestamp: '2026-12-08T11:45:00Z' });
  const older = observedSwap(2, 'sell', 1000000, { block_timestamp: '2026-12-08T10:45:00Z' });
  const other = observedSwap(3, 'sell', 10000, { to_token_address: USDC_MOVE, block_timestamp: '2026-12-08T11:45:00Z' });
  const result = x.sampledTradeActivity({ data: [buy, sell, older, other] }, m, POOL, { now });
  assert.equal(result.count, 2);
  assert.equal(result.buyUsd, 700);
  assert.equal(result.sellUsd, 900);
  assert.equal(result.end, now);
  assert.equal(result.firstAt, Date.parse('2026-12-08T11:45:00Z'));
  assert.match(result.lead, /observed on the sell side in this sample/);
  assert.match(result.scope, /does not establish why/);
  assert.equal(x.sampledTradeActivity(null, m, POOL, { now }).status, 'unavailable');
  const empty=x.sampledTradeActivity({data:[older]},m,POOL,{now});
  assert.equal(empty.status,'empty');
  assert.equal(empty.buyUsd,null);
  assert.equal(x.sampledTradeActivity({data:[buy,sell]},m,MOVE_POOL_2,{now}).address,null);
});

test('Worker trade-activity follow-up needs exact context and does one extra CoinGecko read, never a model or wallet call', async () => {
  const mod = await W();
  const prev=globalThis.fetch;
  const paths:string[]=[];
  let failed=false;
  (globalThis as any).fetch=async (url:string)=>{
    const u=new URL(url);
    assert.equal(u.hostname,'pro-api.coingecko.com');
    paths.push(u.pathname);
    if(u.pathname.endsWith('/key')) return Response.json({ monthly_call_credit: 1000, current_total_monthly_calls: 0 });
    if(u.pathname.endsWith('/tokens/'+REAL+'/pools')) return Response.json({ data:[movePool(POOL,'-8.1',90000),movePool(MOVE_POOL_2,'1.3',12000)] });
    if(u.pathname.endsWith('/pools/'+POOL+'/trades')) return failed ? Response.json({}, { status:503 }) : Response.json({data:[observedSwap(0,'buy',1000),observedSwap(2,'sell',300)]});
    assert.fail('unexpected path '+u.pathname);
  };
  try {
    const ask=async (mint?:string, movementContext?:unknown, question='Was it sell pressure?')=>{
      mod._resetForTests();
      const req=new Request('https://w.example/api/chat',{method:'POST',body:JSON.stringify({question,mint,movementContext})});
      return (await mod.default.fetch(req,ENV,{})).json();
    };
    assert.equal((await ask()).resolution.code,'need-token');
    assert.equal(paths.length,0);
    const b=await ask(REAL);
    assert.equal(b.mint,REAL);
    assert.equal(b.movement.activity.buyUsd,1000);
    assert.match(b.answer,/buy side in this sample.*does not establish why/);
    assert.equal(paths.filter(x=>x.endsWith('/trades')).length,1);
    assert.ok(!paths.some(x=>x.includes('ohlcv')));
    const context = { mint: REAL, window: '24h' };
    const carry = await ask(REAL, context);
    assert.equal(carry.movement.window, '24h');
    assert.equal(carry.movement.windowFromContext, true);
    assert.equal(carry.movement.activity.end - carry.movement.activity.start, 86400000);
    const explicit = await ask(REAL, context, 'Was it sell pressure over 1 hour?');
    assert.equal(explicit.movement.window, '1h');
    assert.equal(explicit.movement.windowFromContext, false);
    const wrong = await ask(REAL, { mint: COPY, window: '24h' });
    assert.equal(wrong.movement.window, '1h');
    assert.equal(wrong.movement.windowFromContext, false);
    const invalid = await ask(REAL, { mint: REAL, window: '7d' });
    assert.equal(invalid.movement.window, '1h');
    assert.equal((await ask(undefined, context)).resolution.code, 'need-token');
    failed=true;
    const partial=await ask(REAL);
    assert.match(partial.answer,/pools disagree.*trades for this pool were unavailable/);
    assert.equal(partial.movement.activity.sellUsd,null);
  } finally {
    globalThis.fetch=prev;
    mod._resetForTests();
  }
});

test('Observed sell comparison keeps adjacent hours separate and withholds a trend on a short or sparse sample', async () => {
  const x = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'movement.mjs')).href);
  const now = Date.parse('2026-12-08T12:00:00Z');
  const m = { mint: REAL, quoteMint: WSOL_MOVE, rows: [{ address: POOL }], window: '1h' };
  const at=(i:number,side:'buy'|'sell',size:number,hour:string)=>observedSwap(i,side,size,{block_timestamp:'2026-12-08T'+hour+':00Z'});
  const marker=at(0,'buy',9999,'09:59');
  const rows=[marker,at(1,'buy',40,'10:00'),at(2,'sell',60,'10:59'),at(3,'sell',40,'10:45'),
    at(4,'buy',1000,'11:00'),at(5,'sell',200,'11:15'),at(6,'buy',1000,'11:59'),at(7,'sell',1000000,'12:00')];
  const result=x.sampledTradeActivity({data:rows},m,POOL,{now});
  assert.equal(result.trend.prior.count,3);
  assert.equal(result.trend.recent.count,3);
  assert.equal(result.trend.recent.start,result.trend.prior.end);
  assert.equal(result.trend.prior.sellUsd,100);
  assert.equal(result.trend.recent.sellUsd,200);
  assert.equal(result.trend.prior.sellShare,71.4);
  assert.equal(result.trend.recent.sellShare,9.1);
  assert.match(result.trend.lead,/sell value rose.*sell side fell/);
  const truncated=x.sampledTradeActivity({data: rows.slice(2)},m,POOL,{now});
  assert.match(truncated.trend.lead,/doesn’t reach/);
  assert.equal(truncated.trend.prior,undefined);
  const sparse=x.sampledTradeActivity({data:[marker,rows[2],...rows.slice(4)]},m,POOL,{now});
  assert.match(sparse.trend.lead,/At least three/);
  assert.equal(x.sampledTradeActivity({data:rows},{...m,window:'24h'},POOL,{now}).trend,null);
  assert.deepEqual(x.movementIntent('Did sell pressure increase?'),{window:'1h',subject:'',activity:true,implicitWindow:true});
  assert.deepEqual(x.movementIntent('Compare trade activity over the last two hours for '+REAL),{window:'1h',subject:REAL,activity:true});
});

test('Buy Risk Check never promotes missing, mismatched or negative provider flags into safety', async () => {
  const B=await load(pathToFileURL(path.join(process.cwd(),'worker','buy-risk.mjs')).href);
  assert.deepEqual(B.buyRiskIntent('apakah token ini aman untuk di beli,'),{subject:''});
  assert.deepEqual(B.buyRiskIntent('Apakah token ini aman untuk di beli?'),{subject:''});
  assert.deepEqual(B.buyRiskIntent('Is $TRIPLET safe to buy now?'),{subject:'$TRIPLET'});
  const tokenInfo=(v:Record<string,unknown>)=>({data:{id:'solana_'+REAL,type:'token',attributes:{address:REAL,mint_authority:'no',freeze_authority:'no',is_honeypot:false,...v}}});
  const found=B.buildBuyRisk(REAL,tokenInfo({mint_authority:'yes',is_honeypot:'unknown'}),{data:[pool.data]});
  assert.match(found.lead,/more tokens can still be created/);
  assert.match(found.meaning,/token supply is not fixed/);
  assert.match(found.limit,/couldn’t verify whether selling is restricted/);
  assert.deepEqual(found.checks.map((row:any)=>row.state),['flag','reported','unknown']);
  assert.equal(found.pool.address,POOL);
  assert.match(found.poolNote,/not the amount you could sell/);
  const noFlags=B.buildBuyRisk(REAL,tokenInfo({}),{data:[pool.data]});
  assert.match(noFlags.lead,/permissions to create more tokens and freeze token accounts are disabled/);
  assert.match(noFlags.meaning,/not whether you could sell/);
  assert.match(noFlags.limit,/didn’t test a sell order/);
  const wrong=B.buildBuyRisk(REAL,tokenInfo({address:COPY,mint_authority:'yes'}),null);
  assert.match(wrong.lead,/could not verify the token’s controls/);
  assert.deepEqual(wrong.checks.map((row:any)=>row.state),['unknown','unknown','unknown']);
  assert.equal(wrong.pool,null);
});

test('Buy Risk routes newbie questions before generic AI, maintains an exact contract, and survives a partial provider failure', async () => {
  const mod=await W(), original=globalThis.fetch;
  let duplicate=true, unavailable=false;
  const calls:string[]=[];
  (globalThis as any).fetch=async (url:string)=>{
    const u=new URL(url);
    assert.equal(u.host,'pro-api.coingecko.com');
    calls.push(u.pathname);
    if(u.pathname.endsWith('/key'))return Response.json({monthly_call_credit:1000,current_total_monthly_calls:0});
    if(u.pathname.endsWith('/search/pools'))return Response.json(duplicate?search:{...search,data:search.data.slice(0,1)});
    if(u.pathname.endsWith('/tokens/'+REAL+'/info'))return unavailable?Response.json({}, {status:503}):
      Response.json({data:{id:'solana_'+REAL,type:'token',attributes:{address:REAL,symbol:'TripleT',freeze_authority:'yes',mint_authority:'no',is_honeypot:'unknown'}}});
    if(u.pathname.endsWith('/tokens/'+REAL+'/pools'))return Response.json({data:[pool.data]});
    assert.fail(u.pathname);
  };
  try {
    const post=async (question:string,mint?:string)=>{
      mod._resetForTests();
      calls.length=0;
      const r=await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',body:JSON.stringify({question,mint})}),ENV,{});
      assert.equal(r.status,200);
      return r.json();
    };
    assert.equal((await post('Is this token safe to buy?')).resolution.code,'need-token');
    assert.equal(calls.length,0);
    const choices=await post('Is TripleT safe to buy?',COPY);
    assert.equal(choices.resolution.code,'ambiguous');
    assert.equal(choices.resolution.options[0].question,'Buy risk check for '+REAL);
    const report=await post(choices.resolution.options[0].question,COPY);
    assert.equal(report.mint,REAL);
    assert.equal(report.source,'coingecko-buy-risk');
    assert.equal(report.buyRisk.pool.address,POOL);
    assert.match(report.answer,/token accounts can still be frozen.*may be unable to transfer or sell/);
    assert.doesNotMatch(report.answer,/buy now|guaranteed/i);
    assert.equal(calls.filter(x=>!x.endsWith('/key')).length,2);
    duplicate=false; unavailable=true;
    const partial=await post('Apakah token ini aman dibeli?',REAL);
    assert.match(partial.answer,/found a pool.*could not verify who can mint/);
    assert.equal(partial.buyRisk.pool.address,POOL);
    assert.ok(partial.buyRisk.checks.every((c:any)=>c.state==='unknown'));
    assert.equal((await post('Is 0x4200000000000000000000000000000000000006 safe to buy?')).resolution.code,'unsupported-chain-address');
    assert.equal(calls.length,0);
  } finally {globalThis.fetch=original;mod._resetForTests();}
});

test('CoinGecko Token Info example: project verification and a score do not resolve unknown trading restrictions', async () => {
  const B=await load(pathToFileURL(path.join(process.cwd(),'worker','buy-risk.mjs')).href);
  // Compact subset of CoinGecko's documented example; not a current token assessment.
  // https://docs.coingecko.com/reference/token-info-contract-address
  const mint='8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump';
  const attrs={address:mint,symbol:'WOJAK',gt_score:72.74778837438193,gt_verified:true,
    mint_authority:'no',freeze_authority:'no',is_honeypot:'unknown'};
  const make=(attributes:unknown)=>({data:{id:'solana_'+mint,type:'token',attributes}});
  const candidatePool=movePool(POOL,'-1.2',30000,{base:mint});
  const x=B.buildBuyRisk(mint,make(attrs),{data:[candidatePool]});
  assert.equal(x.symbol,'WOJAK');
  assert.equal(x.pool.address,POOL);
  assert.match(x.lead,/permissions to create more tokens and freeze token accounts are disabled/);
  assert.match(x.limit,/couldn’t verify whether selling is restricted/);
  assert.doesNotMatch(x.lead,/safe to buy|verified project/i);
  assert.deepEqual(x.checks.map((r:any)=>[r.key,r.state]),[['supply','reported'],['freeze','reported'],['sell-restriction','unknown']]);
  assert.doesNotMatch(x.checks.map((r:any)=>r.text).join(' '),/verified safe|sell route confirmed|72\.74/i);
  for(const missing of [null,undefined,'unknown']){
    const y=B.buildBuyRisk(mint,make({...attrs,mint_authority:missing,freeze_authority:missing}),{data:[candidatePool]});
    assert.ok(y.checks.every((r:any)=>r.state==='unknown'));
  }
});

test('Holder concentration reports only the exact token and source time, never owners or live freshness from fetch time', async () => {
  const B=await load(pathToFileURL(path.join(process.cwd(),'worker','buy-risk.mjs')).href);
  const now=Date.parse('2026-12-08T12:00:00Z');
  const payload=(top10:unknown, sourceAt:unknown)=>({data:{id:'solana_'+REAL,type:'token',attributes:{
    address:REAL,holders:{distribution_percentage:{top_10:top10},last_updated:sourceAt},
  }}});
  assert.deepEqual(B.buyRiskIntent('How concentrated is it?'),{subject:'',holders:true});
  assert.deepEqual(B.buyRiskIntent('How concentrated is the supply?'),{subject:'',holders:true});
  assert.deepEqual(B.buyRiskIntent('Cek konsentrasi holder $TRIPLET'),{subject:'$TRIPLET',holders:true});
  const out=B.buildHolderConcentration(REAL,payload('32.9547','2026-12-06T11:00:00Z'),{now,cached:true});
  assert.equal(out.top10Pct,32.9547);
  assert.equal(out.older,true);
  assert.equal(out.sourceAt,'2026-12-06T11:00:00.000Z');
  assert.match(out.lead,/32\.95%.*ten largest holder addresses/);
  assert.match(out.meaning,/doesn’t identify the people/);
  assert.match(out.limit,/may appear.*does not prove common ownership or that anyone is selling/);
  const noTime=B.buildHolderConcentration(REAL,payload('20','2026-12-09T15:00:00Z'),{now});
  assert.equal(noTime.sourceAt,null);
  assert.match(noTime.lead,/without a source timestamp/);
  assert.doesNotMatch(noTime.dataNote,/2026-12-08/);
  for(const invalid of ['',null,true,-1,101,'32%']){
    assert.equal(B.buildHolderConcentration(REAL,payload(invalid,'2026-12-06T11:00:00Z'),{now}).top10Pct,null);
  }
  assert.equal(B.buildHolderConcentration(COPY,payload('20',null),{now}).top10Pct,null);
});

test('Holder follow-up asks for context and needs exactly one market-data call when the mint is known', async () => {
  const mod=await W(),prev=globalThis.fetch;const calls:string[]=[];
  try {
    (globalThis as any).fetch=async (url:string)=>{
      const u=new URL(url);assert.equal(u.host,'pro-api.coingecko.com');calls.push(u.pathname);
      if (u.pathname.endsWith('/coins/list')) return Response.json({}, {status:503});
      if(u.pathname.endsWith('/key'))return Response.json({monthly_call_credit:1000,current_total_monthly_calls:0});
      if(u.pathname.endsWith('/search/pools'))return Response.json(search);
      if(u.pathname.endsWith('/tokens/'+REAL+'/info'))return Response.json({data:{id:'solana_'+REAL,type:'token',attributes:{
        address:REAL,symbol:'TripleT',holders:{distribution_percentage:{top_10:'28.44'},last_updated:'2026-12-06T10:00:00Z'}
      }}});
      assert.fail('unexpected '+u.pathname);
    };
    const post=async(question:string,mint?:string)=>{
      mod._resetForTests();calls.length=0;
      return (await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',body:JSON.stringify({question,mint})}),ENV,{})).json();
    };
    assert.equal((await post('How concentrated is it?')).resolution.code,'need-token');
    assert.equal(calls.length,0);
    const b=await post('How concentrated is it?',REAL);
    assert.equal(b.source,'coingecko-holder-concentration');
    assert.equal(b.mint,REAL);
    assert.match(b.answer,/28\.44%.*2026-12-06T10:00:00.*not prove common ownership/);
    assert.equal(calls.filter(x=>!x.endsWith('/key')).length,1);
    const choose=await post('Check holder concentration for TripleT',COPY);
    assert.equal(choose.resolution.code,'ambiguous');
    assert.equal(choose.resolution.options[0].question,'Check holder concentration for '+REAL);
    assert.deepEqual(calls.filter(x=>!x.endsWith('/key')), ['/api/v3/coins/list','/api/v3/onchain/search/pools']);
  } finally {globalThis.fetch=prev;mod._resetForTests();}
});

test('Holder count history only compares matching address observations near a day apart without imputing a trend', async () => {
  const B=await load(pathToFileURL(path.join(process.cwd(),'worker','buy-risk.mjs')).href);
  const now=Date.parse('2026-12-08T12:00:00Z');
  const make=(list:unknown[])=>({meta:{token:{address:REAL,symbol:'TripleT'}},data:{type:'token_holders_snapshot',attributes:{token_holders_list:list}}});
  const sample=[
    ['2026-12-08T11:00:00Z',94],['2026-12-07T10:30:00Z',100],
    ['2026-12-08T13:00:00Z',200],['2026-12-07T11:00:00Z',50],['2026-12-07T11:00:00Z',55],
    ['2026-12-07T18:00:00Z',150],['2026-12-08T11:01:00Z','80'],
  ];
  const b=B.buildHolderHistory(REAL,make(sample),{now});
  assert.equal(b.latest.count,94);
  assert.equal(b.earlier.count,100);
  assert.equal(b.hours,24.5);
  assert.equal(b.change,-6);
  assert.match(b.lead,/6 fewer holder addresses across 24\.5h/);
  assert.match(b.limit,/does not establish ownership concentration or show who bought or sold/);
  const insufficient=B.buildHolderHistory(REAL,make([sample[0],sample[5]]),{now});
  assert.equal(insufficient.change,null);
  assert.equal(insufficient.earlier,null);
  assert.match(insufficient.lead,/No comparable observation/);
  const stale=B.buildHolderHistory(REAL,make([['2026-12-06T11:00:00Z',120],['2026-12-05T11:00:00Z',100]]),{now});
  assert.equal(stale.older,true);
  assert.equal(stale.change,20);
  assert.equal(B.buildHolderHistory(COPY,make(sample),{now}).latest,null);
  assert.match(B.buildHolderHistory(REAL,null,{now}).lead,/unavailable/);
});

test('Holder count follow-up uses one exact CoinGecko history call, not ranking or account attribution', async () => {
  const mod=await W(),prev=globalThis.fetch;const calls:string[]=[];
  try {
    (globalThis as any).fetch=async (url:string)=>{
      const u=new URL(url);assert.equal(u.host,'pro-api.coingecko.com');calls.push(u.pathname);
      if(u.pathname.endsWith('/key'))return Response.json({monthly_call_credit:1000,current_total_monthly_calls:0});
      assert.ok(u.pathname.endsWith('/tokens/'+REAL+'/holders_chart'));
      assert.equal(u.searchParams.get('days'),'7');
      return Response.json({meta:{token:{address:REAL}},data:{type:'token_holders_snapshot',attributes:{token_holders_list:[
        [new Date(Date.now()-60000).toISOString(),94],[new Date(Date.now()-86460000).toISOString(),100]
      ]}}});
    };
    const post=async(question:string,mint?:string)=>{
      mod._resetForTests();calls.length=0;
      return (await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',body:JSON.stringify({question,mint})}),ENV,{})).json();
    };
    assert.equal((await post('Apa holdernya berkurang?')).resolution.code,'need-token');
    assert.equal(calls.length,0);
    const b=await post('Apa holdernya berkurang?',REAL);
    assert.equal(b.source,'coingecko-holder-history');
    assert.equal(b.mint,REAL);
    assert.equal(b.holderHistory.change,-6);
    assert.match(b.answer,/6 fewer holder addresses.*Latest observation:.*Earlier observation:.*does not establish ownership concentration/);
    assert.equal(calls.filter(x=>!x.endsWith('/key')).length,1);
  } finally {globalThis.fetch=prev;mod._resetForTests();}
});

test('Selling hypothesis needs same-pool price and both comparable trade measures, and never claims a cause', async () => {
  const x=await load(pathToFileURL(path.join(process.cwd(),'worker','movement.mjs')).href);
  const m={window:'1h',rows:[{address:POOL,status:'ok',change:-1}]};
  const data=(usd:number,share:number)=>({address:POOL,trend:{prior:{sellUsd:200,sellShare:30},recent:{sellUsd:usd,sellShare:share}}});
  assert.equal(x.sellingHypothesis(m,data(100,15)).state,'does-not-support');
  assert.equal(x.sellingHypothesis(m,data(250,40)).state,'consistent');
  assert.equal(x.sellingHypothesis(m,data(250,15)).state,'mixed');
  assert.equal(x.sellingHypothesis(m,{address:POOL}).state,'not-enough-trades');
  assert.equal(x.sellingHypothesis(m,{...data(100,15),address:MOVE_POOL_2}).state,'unverified-price');
  assert.equal(x.sellingHypothesis(m,{...data(100,15),cached:true}).state,'cached');
  assert.equal(x.sellingHypothesis({...m,rows:[{address:POOL,status:'ok',change:2}]},data(100,15)).state,'no-drop');
  assert.equal(x.sellingHypothesis({...m,window:'24h'},data(100,15)),null);
  assert.match(x.sellingHypothesis(m,data(250,40)).text,/not proof of cause/);
});

test('Listed chat follow-ups pin the previous CoinGecko ID but never override a named asset', async () => {
  const mod=await W(), original=globalThis.fetch, calls:string[]=[];
  const now=Date.now();
  let latest=80, observed=now-120000;
  try {
    (globalThis as any).fetch=async (u:string)=>{
      const url=new URL(String(u)), p=url.pathname;
      if (p.endsWith('/key')) return Response.json({});
      calls.push(p);
      if (p.endsWith('/coins/list')) return Response.json({}, {status:503});
      if(p.endsWith('/search')) return Response.json({coins:[{id:'bitcoin',symbol:'BTC',name:'Bitcoin'},{id:'ethereum',symbol:'ETH',name:'Ethereum'}]});
      if(p.endsWith('/market_chart')) {
        assert.equal(url.searchParams.get('days'),'30');
        return Response.json({prices:[[now-86400000,90],[now-60000,88]]});
      }
      if(p.endsWith('/coins/bitcoin') || p.endsWith('/coins/ethereum')) {
        const id=p.split('/').at(-1);
        return Response.json({id,market_data:{ath:{usd:100},ath_date:{usd:'2026-01-01T00:00:00Z'},
          current_price:{usd:latest},last_updated:new Date(observed).toISOString()}});
      }
      if(p.endsWith('/simple/price')) {
        assert.equal(url.searchParams.get('ids'),'bitcoin');
        return Response.json({bitcoin:{usd:80}});
      }
      throw new Error('Unexpected upstream '+p);
    };
    async function ask(question:string, marketContext?:unknown, marketDays?:unknown) {
      mod._resetForTests();calls.length=0;
      const r=await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',headers:{origin:ORIGIN},
        body:JSON.stringify({question,marketContext,marketDays})}),ENV,{});
      assert.equal(r.status,200);
      return r.json();
    }
    let r=await ask('What is Bitcoin’s price?');
    assert.equal(r.market.id,'bitcoin');
    assert.deepEqual(calls,['/api/v3/coins/list','/api/v3/search','/api/v3/simple/price']);
    r=await ask('How far below its all-time high?','bitcoin');
    assert.equal(r.marketHistory.id,'bitcoin');
    assert.equal(r.marketHistory.mode,'ath-gap');
    assert.ok(Math.abs(r.marketHistory.belowAthPct-20)<.001);
    assert.deepEqual(calls,['/api/v3/coins/bitcoin']);
    r=await ask('Now show the last 30 days.','bitcoin');
    assert.equal(r.marketHistory.id,'bitcoin');
    assert.equal(r.marketHistory.days,30);
    assert.deepEqual(calls,['/api/v3/coins/bitcoin/market_chart']);
    r=await ask('Same for Ethereum.','bitcoin',30);
    assert.equal(r.marketHistory.id,'ethereum');
    assert.equal(r.marketHistory.days,30);
    assert.deepEqual(calls,['/api/v3/coins/list','/api/v3/search','/api/v3/coins/ethereum/market_chart']);
    r=await ask('Same for Ethereum.','bitcoin',365);
    assert.equal(r.resolution.code,'need-market-window');
    assert.deepEqual(calls,[]);
    r=await ask('Harganya sekarang?','bitcoin');
    assert.equal(r.market.id,'bitcoin');
    assert.deepEqual(calls,['/api/v3/simple/price']);
    r=await ask('ATH cg:ethereum','bitcoin');
    assert.equal(r.marketHistory.id,'ethereum');
    assert.deepEqual(calls,['/api/v3/coins/ethereum']);
    r=await ask('How far is it from its ATH?','../bitcoin');
    assert.equal(r.resolution.code,'need-market-context');
    assert.deepEqual(calls,[]);
    r=await ask('Berapa ATHnya?');
    assert.equal(r.resolution.code,'need-market-context');
    assert.deepEqual(calls,[]);
    observed=now-16*60000;
    r=await ask('How far is it from its ATH?','bitcoin');
    assert.equal(r.marketHistory.old,true);
    assert.equal(r.marketHistory.belowAthPct,null);
    observed=now-120000;latest=110;
    r=await ask('How far is it from its ATH?','bitcoin');
    assert.equal(r.marketHistory.belowAthPct,null);
  } finally {globalThis.fetch=original;mod._resetForTests();}
});

test('Verbatim Indonesian novice chat disambiguates the token and reuses the confirmed mint for $500 history', async () => {
  const mod=await W(), original=globalThis.fetch, calls:string[]=[];
  const pool={...token.included[0],relationships:pair};
  try {
    (globalThis as any).fetch=async (u:string)=>{
      const url=new URL(String(u)), p=url.pathname;
      if(p.endsWith('/key')) return Response.json({});
      calls.push(p);
      if(p.endsWith('/search/pools')) {
        assert.equal(url.searchParams.get('query'),'TripleT');
        return Response.json(search);
      }
      if(p.endsWith('/tokens/'+REAL+'/info')) return Response.json({data:{type:'token',id:'solana_'+REAL,attributes:{address:REAL,symbol:'TripleT'}}});
      if(p.endsWith('/tokens/'+REAL+'/pools')) return Response.json({data:[pool]});
      if(p.endsWith('/pools/'+POOL+'/trades')) return Response.json({data:[observedSwap(1,'sell',500)]});
      throw new Error('Unexpected upstream '+p);
    };
    async function ask(question:string,mint?:string) {
      mod._resetForTests();calls.length=0;
      const r=await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',headers:{origin:ORIGIN},body:JSON.stringify({question,mint})}),ENV,{});
      assert.equal(r.status,200);
      return r.json();
    }
    let r=await ask('Apakah token TripleT aman dibeli?');
    assert.equal(r.resolution.code,'ambiguous');
    assert.equal(r.resolution.options[0].mint,REAL);
    r=await ask(r.resolution.options[0].question);
    assert.equal(r.buyRisk.mint,REAL);
    r=await ask('Kalau jual $500, ada contoh transaksi yang sebanding?',r.mint);
    assert.equal(r.mint,REAL);
    assert.equal(r.exitCheck.size,500);
    assert.equal(r.exitCheck.examples.length,1);
    assert.match(r.exitCheck.gap,/not|doesn’t|does not/i);
    assert.deepEqual(calls,[`/api/v3/onchain/networks/solana/tokens/${REAL}/pools`,`/api/v3/onchain/networks/solana/pools/${POOL}/trades`]);
    r=await ask('Kalau jual $500, ada contoh transaksi yang sebanding?');
    assert.equal(r.resolution.code,'need-token');
    assert.deepEqual(calls,[]);
  } finally {globalThis.fetch=original;mod._resetForTests();}
});

test('Literal closed-hour question reads only the exact pool and excludes the unfinished hour', async () => {
  const mod=await W(), original=globalThis.fetch, calls:string[]=[];
  const end=Math.floor(Date.now()/3600000)*3600000;
  const trade=(i:number, mins:number, side:'buy'|'sell',size:number)=>observedSwap(i,side,size,{block_timestamp:new Date(end-mins*60000).toISOString()});
  const trades=[trade(1,-1,'sell',99999),trade(2,5,'buy',400),trade(3,15,'sell',80),trade(4,40,'buy',80),
    trade(5,65,'sell',200),trade(6,75,'buy',30),trade(7,105,'sell',100),trade(8,120,'buy',10)];
  let correct=true, sparse=false;
  try {
    (globalThis as any).fetch=async (u:string)=>{
      const p=new URL(String(u)).pathname;
      if(p.endsWith('/key')) return Response.json({});
      calls.push(p);
      if(p.endsWith('/pools/'+POOL)) return Response.json({data:{...token.included[0], id:'solana_'+(correct?POOL:COPY),relationships:pair}});
      if(p.endsWith('/pools/'+POOL+'/trades')) return Response.json({data:sparse?trades.slice(0,4):trades});
      throw new Error('Unexpected upstream '+p);
    };
    async function ask() {
      mod._resetForTests();calls.length=0;
      const question=`Did sell pressure increase? Compare the latest completed hour to the preceding hour in this exact pool ${POOL}. Does that prove why price moved?`;
      const r=await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',headers:{origin:ORIGIN},body:JSON.stringify({question,mint:COPY})}),ENV,{});
      assert.equal(r.status,200);
      return r.json();
    }
    let r=await ask();
    assert.equal(r.mint,null);
    assert.equal(r.poolHours.address,POOL);
    assert.equal(r.poolHours.mint,REAL);
    assert.equal(r.poolHours.end,end);
    assert.equal(r.poolHours.trend.prior.sellUsd,300);
    assert.equal(r.poolHours.trend.recent.sellUsd,80);
    assert.match(r.poolHours.limit,/do not.*establish why/);
    assert.deepEqual(calls,[`/api/v3/onchain/networks/solana/pools/${POOL}`,`/api/v3/onchain/networks/solana/pools/${POOL}/trades`]);
    sparse=true;
    r=await ask();
    assert.match(r.poolHours.trend.lead,/doesn’t reach/);
    assert.equal(r.poolHours.trend.prior,undefined);
    correct=false;
    r=await ask();
    assert.equal(r.resolution.code,'pool-not-verified');
    assert.equal(calls.length,1);
  } finally {globalThis.fetch=original;mod._resetForTests();}
});

test('Listed comparison keeps the metric and both identities through a choice and uses one bounded USD read', async()=>{
  const mod=await W(), original=globalThis.fetch, calls:string[]=[];
  const now=Math.floor(Date.now()/1000);
  let secondAt=now-15, omitCap=false, missingAsset=false;
  const price={bitcoin:{usd:60900,usd_market_cap:1200000000000,usd_24h_change:1,last_updated_at:now-8},
    ethereum:{usd:3005,usd_market_cap:360000000000,usd_24h_change:5,last_updated_at:now-16}};
  try {
    (globalThis as any).fetch=async(u:string)=>{
      const url=new URL(String(u)), p=url.pathname;
      if (p.endsWith('/key')) return Response.json({});
      calls.push(p);
      if (p.endsWith('/coins/list')) return Response.json({}, {status:503});
      if (p.endsWith('/search')) return Response.json({coins:[
        {id:'bitcoin',name:'Bitcoin',symbol:'BTC'},{id:'ethereum',name:'Ethereum',symbol:'ETH'},
        {id:'eth-twin',name:'Another listing',symbol:'ETH'}]});
      if (p.endsWith('/simple/price')) {
        assert.equal(url.searchParams.get('ids'),'bitcoin,ethereum');
        assert.equal(url.searchParams.get('vs_currencies'),'usd');
        return Response.json({bitcoin:price.bitcoin,...(missingAsset?{}:{ethereum:{...price.ethereum,last_updated_at:secondAt,usd_market_cap:omitCap?null:price.ethereum.usd_market_cap}})});
      }
      throw new Error('Unexpected API: '+p);
    };
    async function ask(question:string, marketPairContext?:unknown, mint:string|null=REAL) {
      mod._resetForTests();calls.length=0;
      const r=await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',headers:{origin:ORIGIN},body:JSON.stringify({question,mint,marketPairContext})}),ENV,{});
      assert.equal(r.status,200);
      return r.json();
    }
    let x=await ask('Compare Bitcoin and Ethereum by market cap');
    assert.equal(x.mint,null);
    assert.deepEqual(x.marketPair.assets.map((a:any)=>a.id),['bitcoin','ethereum']);
    assert.equal(x.marketPair.metric,'cap');
    assert.equal(x.marketPair.order,0);
    assert.deepEqual(calls,['/api/v3/coins/list','/api/v3/search','/api/v3/search','/api/v3/simple/price']);
    x=await ask('Bandingkan Bitcoin dan ETH berdasarkan perubahan 24 jam');
    assert.equal(x.resolution.code,'market-ambiguous');
    assert.equal(x.resolution.marketOptions[0].question,'Compare listed cg:bitcoin vs cg:ethereum by 24h change');
    assert.deepEqual(calls,['/api/v3/coins/list','/api/v3/search','/api/v3/search']);
    x=await ask(x.resolution.marketOptions[0].question);
    assert.equal(x.marketPair.order,1);
    assert.deepEqual(calls,['/api/v3/simple/price']);
    x=await ask('Compare listed cg:bitcoin vs cg:bitcoin by market cap');
    assert.equal(x.resolution.code,'listed-pair-same');
    assert.deepEqual(calls,[]);
    x=await ask('Kalau volumenya?', ['bitcoin','ethereum'], null);
    assert.equal(x.marketPair.fromContext,true);
    assert.equal(x.marketPair.metric,'vol');
    assert.deepEqual(calls,['/api/v3/simple/price']);
    x=await ask('What about price?', ['bitcoin','ethereum'], null);
    assert.equal(x.marketPair.order,0);
    assert.equal(x.marketPair.metric,'price');
    assert.deepEqual(calls,['/api/v3/simple/price']);
    for (const context of [undefined,['bitcoin','bitcoin'],['bitcoin','../ethereum'],['bitcoin','ethereum','solana']]) {
      x=await ask('Kalau volumenya?', context, null);
      assert.equal(x.resolution.code,'need-listed-pair');
      assert.deepEqual(calls,[]);
    }
    x=await ask('Compare listed cg:bitcoin vs cg:ethereum by market cap', ['other','not-ethereum'], null);
    assert.deepEqual(x.marketPair.assets.map((a:any)=>a.id),['bitcoin','ethereum']);
    assert.equal(x.marketPair.fromContext,false);
    secondAt=now-400;
    x=await ask('Compare listed cg:bitcoin vs cg:ethereum by 24h change');
    assert.equal(x.marketPair.reason,'misaligned');
    assert.equal(x.marketPair.order,null);
    secondAt=now-960;
    x=await ask('Compare listed cg:bitcoin vs cg:ethereum by 24h change');
    assert.equal(x.marketPair.reason,'stale');
    secondAt=now-6;omitCap=true;
    x=await ask('Compare listed cg:bitcoin vs cg:ethereum by market cap');
    assert.equal(x.marketPair.reason,'missing');
    assert.equal(x.marketPair.assets[1].cap,null);
    missingAsset=true;
    x=await ask('Compare listed cg:bitcoin vs cg:ethereum by price');
    assert.equal(x.marketPair.reason,'missing');
    assert.equal(x.marketPair.assets[1].id,'ethereum');
    const f=(v:string)=>mod.cgRoute('/simple/price',new URLSearchParams({ids:v}),{internal:true,listedPair:true});
    assert.equal(f('bitcoin,ethereum,solana').error,'BAD_QUERY');
    assert.equal(f('bitcoin,bitcoin').error,'BAD_QUERY');
    assert.equal(f('bitcoin,../ethereum').error,'BAD_QUERY');
  } finally {globalThis.fetch=original;mod._resetForTests();}
});

test('Pool follow-up pins both hours, verifies pair before trades, and handles pagination, denial and coverage without guesses', async () => {
  const mod=await W(), original=globalThis.fetch;
  const MET='3WY9N19nTtPSqrbWTeaFn2HfJ9MfdyLRSrRvy97GnDgY';
  const now=Math.floor(Date.now()/1000)*1000, end=now-1000, start=end-7200000;
  const data={...pool.data,id:'solana_'+MET,attributes:{...pool.data.attributes,address:MET},
    relationships:{...pair,dex:{data:{id:'meteora-dlmm'}}}};
  const t=(i:number,minutes:number,side:'buy'|'sell',value:number,o:Record<string,unknown>={})=>
    observedSwap(i,side,value,{is_anomalous:false,block_timestamp:new Date(start+minutes*60000).toISOString(),...o});
  const prior=[t(0,0,'sell',500),t(1,20,'buy',200)];
  const second=[t(2,60,'sell',300,{tx_hash:prior[0].attributes.tx_hash}),t(3,61,'buy',600),t(4,120,'sell',9999)];
  const calls:URL[]=[];
  let mode='complete';
  try {
    (globalThis as any).fetch=async(u:string)=>{
      const url=new URL(String(u));
      if(url.pathname.endsWith('/key'))return Response.json({});
      calls.push(url);
      if(url.pathname.endsWith('/tokens/'+REAL+'/pools'))return Response.json({data:[data]});
      if(url.pathname.endsWith('/pools/'+MET))return Response.json({data:mode==='wrong' ?
        {...data,relationships:{...data.relationships,quote_token:{data:{id:'solana_'+COPY}}}} : data});
      if(url.pathname.endsWith('/trades/range')){
        if(mode==='deny')return Response.json({}, {status:403});
        if(url.searchParams.has('cursor') && mode==='partial')return Response.json({}, {status:503});
        if(!url.searchParams.has('cursor'))return Response.json({data:prior,meta:{next_cursor:'page-2'}});
        return Response.json({data:[...second,prior[0]],meta:{next_cursor:mode==='loop'?'page-2':null}});
      }
      assert.fail('unexpected upstream: '+url.pathname);
    };
    const context={address:POOL,mint:REAL,other:SOL,start,end};
    const ask=async(question:string, poolContext?:object)=>{
      mod._resetForTests();calls.length=0;
      const r=await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',headers:{origin:ORIGIN},
        body:JSON.stringify({question,poolContext})}),ENV,{});
      assert.equal(r.status,200);return r.json();
    };
    const complete=await ask('Kalau di Meteora?',context);
    assert.equal(complete.poolRange.address,MET);
    assert.deepEqual(complete.poolRange.windows.map((w:any)=>[w.count,w.sellUsd]),[[2,500],[2,300]]);
    assert.equal(complete.poolRange.complete,true);
    assert.match(complete.poolRange.lead,/Both sell value and sell share fell/);
    assert.equal(calls.length,4);
    assert.deepEqual(calls.slice(2).map(u=>[u.searchParams.get('from'),u.searchParams.get('to'),u.searchParams.get('cursor')]),
      [[String(start/1000),String(end/1000),null],[String(start/1000),String(end/1000),'page-2']]);
    for(const kind of ['partial','deny','loop']){
      mode=kind; const r=await ask('Compare the same hours in pool '+MET,context);
      assert.equal(r.poolRange.complete,false);
      assert.match(r.poolRange.lead,/won’t compare pool-wide/);
      assert.ok(r.poolRange.reason);
      assert.ok(calls.length<=3);
    }
    mode='wrong';
    assert.equal((await ask('Kalau di Meteora?',context)).resolution.code,'comparison-pool-mismatch');
    assert.equal(calls.length,2);
    assert.equal((await ask('Kalau di Meteora?')).resolution.code,'need-pool-hours');
    assert.equal(calls.length,0);
    const path='/onchain/networks/solana/pools/'+MET+'/trades/range';
    const params=new URLSearchParams({from:String(start/1000),to:String(end/1000),per_page:'100'});
    assert.equal(mod.cgRoute(path,params).error,'NOT_ALLOWED');
    params.append('from',String(start/1000));
    assert.equal(mod.cgRoute(path,params,{internal:true}).error,'BAD_QUERY');
  } finally {globalThis.fetch=original;mod._resetForTests();}
});

test('Exit size follow-up rechecks only the original pool and does not treat evidence as a quote', async () => {
  const mod=await W(), original=globalThis.fetch, calls:string[]=[];
  let changed=false;
  try {
    (globalThis as any).fetch=async(u:string)=>{
      const p=new URL(String(u)).pathname;
      if(p.endsWith('/key'))return Response.json({});
      calls.push(p);
      if(p.endsWith('/pools/'+POOL))return Response.json({data:changed ? {...pool.data,id:'solana_'+COPY} : pool.data});
      if(p.endsWith('/pools/'+POOL+'/trades'))return Response.json({data:[observedSwap(0,'sell',500),observedSwap(1,'sell',1005)]});
      assert.fail('unexpected upstream: '+p);
    };
    const ask=async(question:string,exitContext?:object)=>{
      mod._resetForTests();calls.length=0;
      return (await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',headers:{origin:ORIGIN},
        body:JSON.stringify({question,mint:REAL,exitContext})}),ENV,{})).json();
    };
    const context={mint:REAL,address:POOL,other:SOL};
    const r=await ask('Kalau $1.000?',context);
    assert.equal(r.exitCheck.address,POOL);assert.equal(r.exitCheck.size,1000);assert.equal(r.exitCheck.samePool,true);
    assert.deepEqual(r.exitCheck.examples.map((x:any)=>x.usd),[1005]);
    assert.match(r.exitCheck.gap,/do not show what your order would receive now/);
    assert.equal(calls.length,2);
    assert.equal((await ask('What about $1,000?')).resolution.code,'need-exit-context');
    assert.deepEqual(calls,[]);
    changed=true;
    assert.equal((await ask('What about $1,000?',context)).resolution.code,'exit-pool-not-verified');
    assert.equal(calls.length,1);
  } finally {globalThis.fetch=original;mod._resetForTests();}
});

test('Malformed contract, absent exact address, conflicting response and an unavailable provider are different outcomes', async () => {
  const mod=await W(), original=globalThis.fetch; let mode='not-found';
  const calls:string[]=[];
  const ask=async (question:string)=>{
    mod._resetForTests();calls.length=0;
    const r=await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',headers:{origin:ORIGIN},
      body:JSON.stringify({question,mint:REAL})}),ENV,{});
    assert.equal(r.status,200);return r.json();
  };
  try{
    (globalThis as any).fetch=async(u:string)=>{
      const p=new URL(String(u)).pathname;
      calls.push(p);
      if(p.endsWith('/key')||p.endsWith('/radar.json'))return Response.json({});
      if(p.endsWith('/search/pools'))return Response.json({data:[]});
      if(p.endsWith('/tokens/'+COPY)||p.endsWith('/tokens/'+COPY+'/info')){
        if(mode==='mismatch')return Response.json({data:{id:'solana_'+REAL,attributes:{symbol:'Wrong token'}}});
        return Response.json({}, {status:mode==='not-found'?404:503});
      }
      if(p.includes('/tokens/'+COPY)||p.endsWith('/trending_pools'))return Response.json({data:[]});
      assert.fail('Unexpected provider call '+p);
    };
    for(const q of ['cek WIF, CA: 4CxjZyMNoF1p','cek 4CxjZyMNoF1p…pump','what is the price of Bitcoin, CA: 123','alamat kontrak: 00000','Check WIF CA:']){
      const r=await ask(q);assert.equal(r.resolution.code,'invalid-address',q);
      assert.equal(r.mint,null);assert.deepEqual(calls,[]);
    }
    const miss=await ask('cek token Bonnk');
    assert.equal(miss.resolution.code,'not-found');
    assert.match(miss.answer,/exact Solana match for “Bonnk”.*Check the spelling.*didn’t pick a similar name/);
    assert.ok(calls.every(p=>!p.includes('/tokens/')&&!p.endsWith('/chat/completions')));
    let r=await ask('cek alamat kontrak: '+COPY);
    assert.equal(r.resolution.code,'address-not-indexed');assert.equal(r.mint,null);
    assert.match(r.answer,/format of a Solana address.*unindexed/);
    mode='mismatch';r=await ask('Check CA: '+COPY);
    assert.equal(r.resolution.code,'address-mismatch');assert.equal(r.mint,null);
    assert.doesNotMatch(r.answer,/Wrong token/);
    mode='unavailable';r=await ask('Check CA: '+COPY);
    assert.equal(r.resolution.code,'no-data');
    assert.match(r.answer,/couldn’t verify this exact token right now.*No other token was substituted/);
  }finally{globalThis.fetch=original;mod._resetForTests();}
});

test('Simple ticker checks use a verified listing or an established standout, but leave new pools and risk asks ambiguous', async () => {
  const mod=await W(), original=globalThis.fetch, hits:string[]=[];
  const SECOND='3WY9N19nTtPSqrbWTeaFn2HfJ9MfdyLRSrRvy97GnDgY';
  const RIVAL='5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9';
  let mode='listed';
  const row=(address:string,mint:string,dex:string,days:number,liq:number,vol:number,activity:number)=>({
    id:'solana_'+address,type:'pool',
    attributes:{address,name:'MIHAO / SOL',pool_created_at:new Date(Date.now()-days*86400000).toISOString(),
      reserve_in_usd:String(liq),volume_usd:{h24:String(vol)},price_change_percentage:{h24:'-3.2'},base_token_price_usd:'0.0034',
      transactions:{h24:{buyers:activity,sellers:activity}}},
    relationships:{base_token:{data:{id:'solana_'+mint}},quote_token:pair.quote_token,dex:{data:{id:dex}}},
  });
  const primary=()=>row(POOL,REAL,'pumpswap',mode==='new'?1:42,213000,620000,1250);
  const search=()=>({data:[primary(),row(SECOND,REAL,'meteora',30,195000,215000,305),
    row(RIVAL,COPY,'pumpswap',2,mode==='tight'?200000:55000,260000,240)],included:[
      {id:'solana_'+REAL,type:'token',attributes:{symbol:'mihao',name:'ni hao cat',coingecko_coin_id:mode==='listed'||mode==='conflict'?'ni-hao-cat-2':null}},
      {id:'solana_'+COPY,type:'token',attributes:{symbol:'MIHAO',name:'another Mihao'}},
  ]});
  try{
    (globalThis as any).fetch=async(u:string)=>{
      const p=new URL(String(u)).pathname;
      if(p.endsWith('/key')||p.endsWith('/radar.json'))return Response.json({});
      hits.push(p);
      if (p.endsWith('/coins/list')) return Response.json({}, {status:503});
      if(p.endsWith('/search/pools'))return Response.json(search());
      if(p.endsWith('/coins/ni-hao-cat-2'))return Response.json({id:'ni-hao-cat-2',platforms:{solana:mode==='conflict'?COPY:REAL}});
      if(p.endsWith('/pools/'+POOL))return Response.json({data:primary()});
      assert.fail('unexpected call '+p);
    };
    async function ask(q:string,m:string){
      mod._resetForTests();hits.length=0;mode=m;
      const r=await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',headers:{origin:ORIGIN},
        body:JSON.stringify({question:q,mint:COPY})}),ENV,{});
      assert.equal(r.status,200);return r.json();
    }
    const match=await ask('cek token mihao','listed');
    assert.equal(match.mint,REAL);assert.equal(match.establishedMarket.listing,'ni-hao-cat-2');
    assert.equal(match.establishedMarket.price,0.0034);assert.equal(match.establishedMarket.change24h,-3.2);
    assert.deepEqual(hits.map(p=>p.replace('/api/v3','')), ['/coins/list','/onchain/search/pools','/coins/ni-hao-cat-2','/onchain/networks/solana/pools/'+POOL]);
    const dominant=await ask('cek token mihao','dominant');
    assert.equal(dominant.mint,REAL);assert.equal(dominant.establishedMarket.listing,undefined);
    assert.match(dominant.answer,/does not prove originality or safety/);assert.equal(hits.length,3);
    for (const m of ['new','tight','conflict']) {
      const r=await ask('cek token mihao',m);assert.equal(r.resolution.code,'ambiguous',m);assert.equal(r.mint,null);
      assert.equal(hits.some(p=>p.endsWith('/pools/'+POOL)),false);
    }
    const risk=await ask('Is mihao safe to buy?','dominant');
    assert.equal(risk.resolution.code,'ambiguous');assert.equal(risk.mint,null);assert.deepEqual(hits,['/api/v3/coins/list','/api/v3/onchain/search/pools']);
  } finally {globalThis.fetch=original;mod._resetForTests();}
});

test('Catalog indexes full names, leaves ticker collisions open, and coalesces refreshes with backoff', async () => {
  const {buildAssetCatalog,lookupAsset,createCatalogReader,quickAssetSubject} = await load(pathToFileURL(path.join(process.cwd(),'worker','asset-catalog.mjs')).href);
  const one = {id:'space-cat',name:'Space Cat',symbol:'CAT',platforms:{solana:REAL}};
  const two = {id:'cat',name:'City Cat',symbol:'CAT',platforms:{solana:COPY}};
  const global = {id:'cat-eth',name:'Other Cat',symbol:'CAT',platforms:{ethereum:'0x123'}};
  const index=buildAssetCatalog([one,two,global]);
  assert.equal(lookupAsset(index,'SPACE   CAT').options[0].mint,REAL);
  assert.equal(lookupAsset(index,'CAT').total,3);
  assert.equal(lookupAsset(index,'CAT',{solana:true}).total,2);
  assert.equal(lookupAsset(index,'SPACE CATT').total,0);
  assert.equal(buildAssetCatalog([one,{...one,platforms:{solana:COPY}}]),null);
  assert.equal(buildAssetCatalog([{...one,platforms:undefined}]),null);
  assert.equal(quickAssetSubject('Cek token Space Cat di Solana?'),'Space Cat');
  assert.equal(quickAssetSubject('Check CAT on Ethereum'),null);
  let t=100, reads=0, fail=false;
  const get=createCatalogReader(async()=>{reads++;if(fail) throw Error('unavailable');return [one,two];},
    {now:()=>t,ttl:1000,cooldown:100});
  const [a,b]=await Promise.all([get(),get()]);
  assert.equal(a,b);
  assert.equal(reads,1);
  t=1099; assert.equal(await get(),a);
  t=1100; fail=true; assert.equal(await get(),null);
  t=1150; assert.equal(await get(),null); assert.equal(reads,2);
  t=1200; fail=false; assert.notEqual(await get(),a); assert.equal(reads,3);
});

test('Chat routes one catalog identity to pricing, holders and pool movement, with no token-specific rules', async () => {
  const mod=await W(), original=globalThis.fetch;
  const asset='Space Cat', mint=REAL, hits:string[]=[];
  const sol=`/onchain/networks/solana/tokens/${mint}`;
  const price=`/onchain/simple/networks/solana/token_price/${mint}`;
  const rows=[
    {id:'space-cat',name:asset,symbol:'SCAT',platforms:{solana:mint}},
    {id:'green-swan',name:'Green Swan',symbol:'SWN',platforms:{ethereum:'0x123'}},
    {id:'garden-swan',name:'Garden Swan',symbol:'DUO',platforms:{solana:COPY}},
    {id:'duo-other',name:'Other Swan',symbol:'DUO',platforms:{solana:SOL}},
  ];
  try {
    globalThis.fetch=async (input)=>{
      const u=new URL(String(input)), p=u.pathname.replace('/api/v3','');
      if (p==='/key' || p==='/snapshot/radar.json') return Response.json({});
      hits.push(p);
      if (p==='/coins/list') { assert.equal(u.searchParams.get('include_platform'),'true'); return Response.json(rows); }
      if (p===price) {
        assert.equal(u.searchParams.get('include_24hr_vol'),'true');
        assert.equal(u.searchParams.get('include_total_reserve_in_usd'),'true');
        return Response.json({data:{type:'simple_token_price',attributes:{token_prices:{[mint]:'0.004',[COPY]:'99'},
          h24_volume_usd:{[mint]:'8900'},total_reserve_in_usd:{[COPY]:'100000'}}}});
      }
      if (p===sol+'/info') return Response.json({data:{id:'solana_'+mint,type:'token',attributes:{address:mint,
        holders:{distribution_percentage:{top_10:'31.5'}}}}});
      if (p===sol+'/pools') return Response.json({data:[]});
      if (p==='/simple/price') return Response.json({'green-swan':{usd:30}});
      if (p==='/onchain/search/pools') return Response.json({data:[]});
      return Response.json({}, {status:503});
    };
    let requestNo=0;
    async function ask(question:string) {
      hits.length=0;
      return (await mod.default.fetch(new Request('https://w.example/api/chat',{method:'POST',
        headers:{origin:ORIGIN,'cf-connecting-ip':'192.0.2.'+(++requestNo)},body:JSON.stringify({question,mint:COPY})}),{...ENV},{})).json();
    }
    let b=await ask('Cek token Space Cat di Solana?');
    assert.deepEqual(hits,['/coins/list',price]);
    assert.equal(b.contractPrice.label,'Space Cat (SCAT)');
    assert.equal(b.mint,mint);
    assert.equal(b.contractPrice.price,0.004);
    assert.equal(b.contractPrice.volume24h,8900);
    assert.equal(b.contractPrice.liquidity,null);
    b=await ask('Check holder concentration for Space Cat');
    assert.deepEqual(hits,[sol+'/info']);
    assert.equal(b.mint,mint);
    assert.equal(b.holderCheck.top10Pct,31.5);
    b=await ask('Why is Space Cat down in the last 24h?');
    assert.deepEqual(hits,[sol+'/pools']);
    assert.equal(b.movement.mint,mint);
    b=await ask('Harga Green Swan?');
    assert.deepEqual(hits,['/simple/price']);
    assert.equal(b.market.id,'green-swan');
    assert.equal(b.mint,null);
    b=await ask('Check holder concentration for DUO');
    assert.deepEqual(hits,[]);
    assert.equal(b.resolution.code,'ambiguous');
    assert.deepEqual(b.resolution.options.map((o:any)=>o.question),[COPY,SOL].map(m=>'Check holder concentration for '+m));
    b=await ask('Check holder concentration for Green Swan');
    assert.deepEqual(hits,[]);
    assert.equal(b.resolution.code,'no-listed-solana-contract');
    b=await ask('cek token Space Catt');
    assert.ok(hits.length>=1 && hits.every(p=>p==='/onchain/search/pools'));
    assert.equal(b.resolution.code,'not-found');
    const params=new URLSearchParams({include_platform:'true'});
    assert.equal(mod.cgRoute('/coins/list',params).error,'NOT_ALLOWED');
    assert.equal(mod.cgRoute('/coins/list',new URLSearchParams({include_platform:'true',status:'inactive'}),{internal:true}).error,'BAD_QUERY');
  } finally { globalThis.fetch=original;mod._resetForTests(); }
});

// Minara review, stage 1 (9 Dec): Guardian gives an entry call only when the visitor asks for one.
// The same questions run with the question reader up and down, in Indonesian and English.
test('Ask verdict gate: an entry call only for an entry question, with the reader up or down', async () => {
  const mod = await W();
  const unique = { ...search, data: search.data.slice(0, 1) };
  const VERDICTS = ['Entry OK', 'Wait', 'Avoid', 'Not enough data'];
  // plan = what the reader would answer for this question (used only when the reader is up).
  const cases: { q: string; kind: 'overview' | 'entry' | 'risk' | 'move'; plan?: any }[] = [
    // The six live question shapes, then their English twins.
    { q: 'Tolong cek koin TripleT', kind: 'overview', plan: { intent: 'overview', token: 'TripleT' } },
    { q: 'TripleT naik karena banyak yang beli?', kind: 'move', plan: { intent: 'activity', token: 'TripleT', window: '1h' } },
    { q: 'Kenapa harga TripleT turun hari ini?', kind: 'move', plan: { intent: 'movement', token: 'TripleT', window: '24h' } },
    { q: '$TRIPLET masih aman?', kind: 'risk' },
    { q: `cek ${REAL}`, kind: 'overview' },
    { q: 'TripleT', kind: 'overview' },
    { q: 'Please check TripleT', kind: 'overview' },
    { q: 'Is TripleT pumping because people are buying?', kind: 'move' },
    { q: 'Why did TripleT drop today?', kind: 'move' },
    { q: 'Is $TRIPLET still safe?', kind: 'risk' },
    { q: `check ${REAL}`, kind: 'overview' },
    { q: REAL, kind: 'overview' },
    // Already bought vs asking to enter.
    { q: 'aku sudah beli TripleT, kenapa turun?', kind: 'move', plan: { intent: 'movement', token: 'TripleT' } },
    { q: 'I already bought TripleT, why is it down?', kind: 'move' },
    { q: 'TripleT layak dibeli sekarang?', kind: 'entry', plan: { intent: 'entry', token: 'TripleT' } },
    { q: 'Is TripleT a good entry right now?', kind: 'entry' },
    { q: 'TripleT aman gak?', kind: 'risk', plan: { intent: 'risk', token: 'TripleT' } },
  ];
  const original = globalThis.fetch;
  const reply = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
  const failures: string[] = [];
  try {
    for (const readerUp of [true, false]) for (const c of cases) {
      mod._resetForTests();
      const mintsRead = new Set<string>();
      (globalThis as any).fetch = async (u: string, init: any) => {
        const url = String(u);
        if (url.endsWith('radar.json')) return reply({ generatedAt: new Date().toISOString(), tokens: [] });
        if (url.endsWith('.json')) return reply({});
        if (url.includes('/search/pools')) return reply(new URL(url).searchParams.get('query')?.toLowerCase() === 'triplet' ? unique : { data: [] });
        if (url.endsWith('/chat/completions')) {
          const body = JSON.parse(init.body);
          if (/read one question about Solana tokens/.test(body.messages[0].content)) return readerUp && c.plan ? reply({ choices: [{ message: { content: JSON.stringify(c.plan) } }] }) : reply({}, 500);
          return readerUp ? reply({ choices: [{ message: { content: '{"evidenceIds":["trade_count"]}' } }] }) : reply({}, 500);
        }
        if (url.includes('jup.ag')) return reply({}, 403);
        const tokenMint = url.match(/\/tokens\/([1-9A-HJ-NP-Za-km-z]{32,44})/)?.[1];
        if (tokenMint) mintsRead.add(tokenMint);
        if (url.includes('/top_holders')) return reply(holders);
        if (url.includes('/holders_chart')) return reply(chart);
        if (url.includes('/top_traders')) return reply(traders);
        if (url.includes('/info')) return reply(info);
        if (url.includes('/trades')) return reply({ data: Array.from({ length: 40 }, (_, i) => observedSwap(i, i % 3 ? 'buy' : 'sell', 100 + i)) });
        if (url.includes('/ohlcv/')) return reply(ohlcv);
        if (url.includes('/pools/')) return reply(pool);
        if (tokenMint) return reply(token);
        return reply({ data: [] });
      };
      const label = `${c.q} (reader ${readerUp ? 'up' : 'down'})`;
      const res = await mod.default.fetch(new Request('https://w.example/api/chat', { method: 'POST', headers: { origin: ORIGIN }, body: JSON.stringify({ question: c.q }) }), ENV, {});
      const b = await res.json();
      try {
      assert.equal(res.status, 200, label);
      assert.equal(b.mint, REAL, label + ': token');
      assert.ok([...mintsRead].every((m) => m === REAL), label + ': only the exact token was read');
      if (c.kind === 'entry') {
        assert.ok(VERDICTS.includes(b.verdict), label + ': entry call');
        assert.match(b.answer, /^Guardian checked TripleT just now: (?:Entry OK|Wait|Avoid|Not enough data) under Balanced/, label);
        assert.equal(b.overview, undefined, label);
      } else {
        assert.ok(!VERDICTS.includes(b.verdict), label + ': no entry call, got ' + b.verdict);
        assert.doesNotMatch(String(b.answer), /\b(?:Entry OK|Wait under|Avoid under|Not enough data under)\b/, label);
        assert.ok(!b.research || b.research.check === null, label + ': no Guardian check on the card');
        if (c.kind === 'overview') assert.equal(b.overview, true, label);
        if (c.kind === 'risk') assert.ok(b.buyRisk, label + ': risk checks');
      }
      } catch (e: any) { failures.push(e.message.split('\n')[0] + ` [code ${b.resolution?.code} source ${b.source}]`); }
    }
  } finally { (globalThis as any).fetch = original; }
  assert.deepEqual(failures, []);
});

test('Ask: CoinGecko 429 says it is rate-limited; 5xx and timeouts say unavailable; never "not found"', async () => {
  const mod = await W();
  const original = globalThis.fetch;
  try {
    for (const mode of ['429', '503', 'throw']) {
      mod._resetForTests();
      (globalThis as any).fetch = async (u: string) => {
        const url = String(u);
        if (url.endsWith('radar.json')) return new Response(JSON.stringify({ generatedAt: new Date().toISOString(), tokens: [] }), { status: 200 });
        if (url.endsWith('.json')) return new Response('{}', { status: 200 });
        if (url.includes('/search/pools')) {
          if (mode === 'throw') throw new Error('timeout');
          return new Response('{}', { status: Number(mode) });
        }
        if (url.endsWith('/chat/completions')) return new Response('{}', { status: 500 });
        return new Response('{}', { status: 404 });
      };
      for (const question of ['Is TripleT a good entry right now?', 'Tolong cek koin TripleT', 'Why did TripleT drop today?']) {
        const b = await (await mod.default.fetch(new Request('https://w.example/api/chat', { method: 'POST', headers: { origin: ORIGIN }, body: JSON.stringify({ question }) }), ENV, {})).json();
        const label = `${question} (${mode})`;
        assert.equal(b.mint, null, label);
        assert.equal(b.resolution?.code, 'lookup-unavailable', label);
        assert.doesNotMatch(b.answer, /exact Solana match/, label + ': not a not-found');
        if (mode === '429') { assert.equal(b.resolution.rateLimited, true, label); assert.match(b.answer, /CoinGecko is limiting requests right now/, label); }
        else assert.match(b.answer, /CoinGecko search could not verify the token just now/, label);
      }
    }
  } finally { (globalThis as any).fetch = original; }
});

// Minara review, stage 2 (9 Dec): follow-ups lean on what is on screen.
test('Ask follow-ups: "yang kedua" picks from the list on screen; "dibanding X" compares the token in focus', async () => {
  const mod = await W();
  const unique = { ...search, data: search.data.slice(0, 1) };
  const original = globalThis.fetch;
  const reply = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
  const searched: string[] = [];
  const readerCalls: string[] = [];
  (globalThis as any).fetch = async (u: string, init: any) => {
    const url = String(u);
    if (url.endsWith('radar.json')) return reply({ generatedAt: new Date().toISOString(), tokens: [] });
    if (url.endsWith('.json')) return reply({});
    if (url.includes('/search/pools')) { const q = new URL(url).searchParams.get('query') || ''; searched.push(q); return reply(q.toLowerCase() === 'triplet' ? unique : { data: [] }); }
    if (url.endsWith('/chat/completions')) {
      const body = JSON.parse(init.body);
      if (/read one question about Solana tokens/.test(body.messages[0].content)) readerCalls.push(body.messages[1].content);
      return reply({}, 500);
    }
    if (url.includes('jup.ag')) return reply({}, 403);
    if (url.includes('/top_holders')) return reply(holders);
    if (url.includes('/holders_chart')) return reply(chart);
    if (url.includes('/top_traders')) return reply(traders);
    if (url.includes('/info')) return reply(info);
    if (url.includes('/ohlcv/')) return reply(ohlcv);
    if (url.includes('/pools/')) return reply(pool);
    if (url.includes('/tokens/')) return reply(token);
    return reply({ data: [] });
  };
  const post = async (b: unknown) => { mod._resetForTests(); return (await mod.default.fetch(new Request('https://w.example/api/chat', { method: 'POST', headers: { origin: ORIGIN }, body: JSON.stringify(b) }), ENV, {})).json(); };
  try {
    for (const question of ['yang kedua gimana?', 'the second one', 'nomor 2']) {
      const b = await post({ question, candidates: [COPY, REAL] });
      assert.equal(b.mint, REAL, question);
      assert.equal(b.overview, true, question + ': an overview, no entry call');
    }
    assert.deepEqual(readerCalls, [], 'a pick from the list needs no model call');
    const entry = await post({ question: 'yang kedua layak dibeli?', candidates: [COPY, REAL] });
    assert.notEqual(entry.mint, COPY, 'a sentence with more in it is not a bare pick');
    // A listing list sends each button's own question; a pick sends that question.
    const listing = await post({ question: 'the second one', candidates: ['Market cg:troll', 'Check ' + REAL] });
    assert.equal(listing.mint, REAL);
    // A list shown for an entry question keeps the entry call when the visitor picks from it.
    const entryPick = await post({ question: 'yang kedua gimana?', candidates: [`Is ${COPY} a good entry right now?`, `Is ${REAL} a good entry right now?`] });
    assert.equal(entryPick.mint, REAL);
    assert.notEqual(entryPick.overview, true, 'a pick from an entry list gets the entry call');
    assert.ok(entryPick.verdict, 'the entry call is shown');
    const stale = await post({ question: 'yang kedua gimana?' });
    assert.equal(stale.resolution.code, 'need-token');
    assert.match(stale.answer, /no longer on screen/);
    const outside = await post({ question: 'yang ketiga', candidates: [COPY, REAL] });
    assert.match(outside.answer, /The last list had 2 tokens/);
    assert.equal((await post({ question: 'the second one', candidates: [123, REAL] })).resolution.code, 'need-token', 'a broken list is not used');
    // "dibanding X" compares the token in focus with X; with nothing in focus it asks which token.
    searched.length = 0;
    const cmp = await post({ question: 'dibanding TripleT?', mint: COPY });
    assert.ok(searched.every((s) => s.toLowerCase() === 'triplet'), JSON.stringify(searched));
    assert.notEqual(cmp.resolution?.code, 'need-token');
    assert.equal(cmp.mint ?? null, null, 'a comparison is not a single-token answer');
    assert.ok(cmp.comparison, 'the compare route answered');
    const none = await post({ question: 'compared to TripleT' });
    assert.equal(none.resolution.code, 'need-token');
    assert.match(none.answer, /Compare TripleT with which token\?/);
  } finally { (globalThis as any).fetch = original; }
});
