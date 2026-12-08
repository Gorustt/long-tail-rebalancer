import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { pathToFileURL } from 'url';

// The Worker is a plain ES module with no dependencies (worker/guardian-api.mjs).
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const load = new Function('u', 'return import(u)') as (u: string) => Promise<any>;
const W = () => load(pathToFileURL(path.join(process.cwd(), 'worker', 'guardian-api.mjs')).href);

const MINT = '8TiMkgvsrat9tM2esko8zVTt99LZLpefUM4SnZaziXaQ';
const FAKE_CG = 'cg-test-value-not-a-key';
const FAKE_AI = 'ai-test-value-not-a-key';
const ORIGIN = 'https://gorustt.github.io';
const ENV = { COINGECKO_API_KEY: FAKE_CG, CHAT_API_KEY: FAKE_AI, ALLOWED_ORIGINS: ORIGIN, SNAPSHOT_BASE: 'https://raw.example/snapshot/', COINGECKO_TIER: 'pro', CHAT_MODEL: 'test-model', CHAT_DAILY_LIMIT: '300' };

const radar = {
  generatedAt: '2026-12-05T22:00:00Z',
  tokens: [
    { mint: MINT, symbol: 'QI', safety: 86, safetyConfidence: 90, opportunity: 49.5, opportunityConfidence: 100, trendingRank: 3, liquidityUsd: 84323, marketCapUsd: 593430, top10Pct: 26.57, holders: 10067, ageHours: 1385, market: { chg24h: -44.9, buysH1: 73, sellsH1: 141 }, info: { devHoldingPct: 0, mintAuthority: false, freezeAuthority: false }, dangers: [], presets: { safe: { verdict: 'fail', reason: 'Opportunity 49.5 (confidence 100) < 70' }, balanced: { verdict: 'fail', reason: 'Opportunity 49.5 (confidence 100) < 60' }, degen: { verdict: 'pass', reason: 'ok' } }, brief: { reds: [{ text: 'Price -44.9% in 24h' }], greens: [{ text: 'LP burned' }] } },
    { mint: 'BURNBURNBURNBURNBURNBURNBURNBURNBURN11111', symbol: 'BURN', dangers: ['t22:transferHook'], presets: { balanced: { verdict: 'fail' } }, trendingRank: 1 },
  ],
};

type Call = { url: string; init: any };
function mockFetch(handler: (url: string, init: any) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const prev = globalThis.fetch;
  (globalThis as any).fetch = async (url: string, init: any) => { calls.push({ url: String(url), init }); return handler(String(url), init); };
  return { calls, restore: () => { (globalThis as any).fetch = prev; } };
}
const keyAnswer = (pct: number) => new Response(JSON.stringify({ monthly_call_credit: 1000, current_total_monthly_calls: pct * 10 }), { status: 200 });

test('cgRoute: allowlisted Solana onchain paths pass, others are refused', async () => {
  const { cgRoute } = await W();
  assert.equal(cgRoute('/onchain/search/pools', new URLSearchParams('network=solana&query=triple t')).query, 'network=solana&query=triple%20t');
  assert.equal(cgRoute('/onchain/search/pools', new URLSearchParams('network=eth&query=triplet')).error, 'BAD_QUERY');
  assert.equal(cgRoute('/onchain/search/pools', new URLSearchParams('query=triplet')).error, 'BAD_QUERY');
  assert.equal(cgRoute('/onchain/search/pools', new URLSearchParams('network=solana&query=a<b')).error, 'BAD_QUERY');
  assert.equal(cgRoute(`/onchain/networks/solana/tokens/${MINT}/info`, new URLSearchParams()).path, `/onchain/networks/solana/tokens/${MINT}/info`);
  assert.equal(cgRoute(`/onchain/networks/solana/pools/${MINT}/ohlcv/minute`, new URLSearchParams('aggregate=5&limit=100')).query, 'aggregate=5&limit=100');
  assert.equal(cgRoute(`/onchain/networks/solana/pools/${MINT}/ohlcv/minute`, new URLSearchParams()).heavy, true);
  assert.equal(cgRoute('/onchain/networks/eth/trending_pools', new URLSearchParams()).error, 'NOT_ALLOWED');
  assert.equal(cgRoute('/onchain/wallets/abc/pnl', new URLSearchParams()).error, 'NOT_ALLOWED');
  // My wallet: balances on Solana only, trades in one token, tokens multi for MC.
  assert.equal(cgRoute(`/onchain/wallets/${MINT}/balances`, new URLSearchParams('networks=solana&per_page=50&token_type=non_native&value_usd_min=1')).query, 'networks=solana&per_page=50&token_type=non_native&value_usd_min=1');
  assert.equal(cgRoute(`/onchain/wallets/${MINT}/balances`, new URLSearchParams('networks=eth')).error, 'BAD_QUERY');
  assert.equal(cgRoute(`/onchain/wallets/${MINT}/balances`, new URLSearchParams()).error, 'BAD_QUERY', 'networks=solana is required');
  assert.equal(cgRoute(`/onchain/wallets/${MINT}/pnl`, new URLSearchParams('networks=solana')).error, 'NOT_ALLOWED');
  assert.equal(cgRoute(`/onchain/networks/solana/wallets/${MINT}/trades`, new URLSearchParams(`token=${MINT}&per_page=300`)).heavy, true);
  assert.equal(cgRoute(`/onchain/networks/eth/wallets/${MINT}/trades`, new URLSearchParams()).error, 'NOT_ALLOWED');
  assert.equal(cgRoute(`/onchain/networks/solana/tokens/multi/${MINT},${MINT}`, new URLSearchParams()).heavy, false);
  assert.equal(cgRoute('/coins/bitcoin', new URLSearchParams()).error, 'NOT_ALLOWED');
  assert.equal(cgRoute('/onchain/networks/solana/tokens/notamint/info', new URLSearchParams()).error, 'NOT_ALLOWED');
  assert.equal(cgRoute('/onchain/networks/solana/trending_pools', new URLSearchParams('x_cg_pro_api_key=abc')).error, 'BAD_QUERY');
  assert.equal(cgRoute('/onchain/networks/solana/trending_pools', new URLSearchParams('page=1%26x=2')).error, 'BAD_QUERY');
  // The cache key is per address and per sorted query.
  assert.equal(cgRoute('/onchain/networks/solana/trending_pools', new URLSearchParams('page=2&duration=1h')).query, 'duration=1h&page=2');
});

test('brakeLevel: 70% used is brake 1, 80% is brake 2, unknown is no brake', async () => {
  const { brakeLevel } = await W();
  assert.deepEqual(brakeLevel({ monthly_call_credit: 1000, current_total_monthly_calls: 699 }), { level: 0, usedPct: 69.9 });
  assert.equal(brakeLevel({ monthly_call_credit: 1000, current_total_monthly_calls: 700 }).level, 1);
  assert.equal(brakeLevel({ monthly_call_credit: 1000, current_total_monthly_calls: 800 }).level, 2);
  assert.equal(brakeLevel(null).level, 0);
});

test('memLimit: a per-IP minute window', async () => {
  const { memLimit } = await W();
  const m = new Map();
  for (let i = 0; i < 3; i++) assert.equal(memLimit(m, 'ip', 3, 1000 + i), true);
  assert.equal(memLimit(m, 'ip', 3, 1500), false);
  assert.equal(memLimit(m, 'other', 3, 1500), true);
  assert.equal(memLimit(m, 'ip', 3, 62000), true);
});

test('findToken, verdictWord and tokenFacts use Guardian words, never recompute', async () => {
  const { findToken, verdictWord, tokenFacts, withFooter, FOOTER } = await W();
  assert.equal(findToken('Is QI safe?', radar.tokens).symbol, 'QI');
  assert.equal(findToken(`check ${MINT}`, radar.tokens).symbol, 'QI');
  assert.equal(findToken('is it safe now', radar.tokens), null);
  assert.equal(verdictWord(radar.tokens[0], 'balanced'), 'Wait');
  assert.equal(verdictWord(radar.tokens[0], 'degen'), 'Entry OK');
  assert.equal(verdictWord(radar.tokens[1], 'degen'), 'Avoid');
  assert.equal(verdictWord({ ...radar.tokens[0], lowConfidence: true }, 'degen'), 'Not enough data');
  const f = tokenFacts(radar.tokens[0]);
  assert.match(f, /Verdict Balanced: Wait \(reason: Upside 49\.5/);
  assert.match(f, /Safety: 86 \(confidence 90%\)/);
  assert.match(f, /Mint: revoked · Freeze: revoked/);
  assert.match(f, /Top 10: 26\.6%/);
  assert.doesNotMatch(f, /Opportunity/);
  const tr = (await W()).trendingFacts({ generatedAt: 'x', tokens: radar.tokens.map((t: any, i: number) => ({ ...t, trendingRank: i + 1 })) });
  assert.match(tr, /Safety 86 \(confidence 90%\)/);
  assert.match((await W()).SYSTEM_PROMPT, /names no token/);
  assert.equal(withFooter('Hi'), `Hi\n\n${FOOTER}`);
  assert.equal(withFooter(`Hi\n${FOOTER}`), `Hi\n${FOOTER}`);
});

test('worker: a foreign origin is refused, the allowed one gets CORS', async () => {
  const w = (await W()).default;
  (await W())._resetForTests();
  const m = mockFetch(() => keyAnswer(10));
  try {
    const bad = await w.fetch(new Request('https://w.example/api/health', { headers: { origin: 'https://evil.example' } }), ENV, {});
    assert.equal(bad.status, 403);
    const ok = await w.fetch(new Request('https://w.example/api/health', { headers: { origin: ORIGIN } }), ENV, {});
    assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN);
    const body = await ok.text();
    assert.equal(JSON.parse(body).chat, true);
    assert.ok(!body.includes(FAKE_CG) && !body.includes(FAKE_AI), 'health never shows a key');
  } finally { m.restore(); }
});

test('worker /api/cg: key goes only to CoinGecko, brakes stop reads at 70% (heavy) and 80% (all)', async () => {
  const mod = await W();
  const w = mod.default;
  let pct = 50;
  const m = mockFetch((url) => (url.endsWith('/key') ? keyAnswer(pct) : new Response(JSON.stringify({ data: { id: 'x' } }), { status: 200 })));
  try {
    mod._resetForTests();
    const r = await w.fetch(new Request(`https://w.example/api/cg/onchain/networks/solana/tokens/${MINT}/info`), ENV, {});
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-data-source'), 'CoinGecko API');
    const up = m.calls.find((c) => c.url.includes('/info'))!;
    assert.ok(up.url.startsWith('https://pro-api.coingecko.com/api/v3/onchain/networks/solana/tokens/'));
    assert.equal(up.init.headers['x-cg-pro-api-key'], FAKE_CG);
    assert.ok(!(await r.text()).includes(FAKE_CG));
    assert.equal((await w.fetch(new Request('https://w.example/api/cg/coins/bitcoin'), ENV, {})).status, 404);

    mod._resetForTests(); pct = 75; m.calls.length = 0;
    const heavy = await w.fetch(new Request(`https://w.example/api/cg/onchain/networks/solana/pools/${MINT}/trades`), ENV, {});
    assert.equal(heavy.status, 503);
    assert.equal((await heavy.json()).error, 'QUOTA_BRAKE');
    const light = await w.fetch(new Request(`https://w.example/api/cg/onchain/networks/solana/tokens/${MINT}`), ENV, {});
    assert.equal(light.status, 200);
    assert.match(light.headers.get('cache-control') || '', /max-age=300/);

    mod._resetForTests(); pct = 85; m.calls.length = 0;
    const stop = await w.fetch(new Request(`https://w.example/api/cg/onchain/networks/solana/tokens/${MINT}`), ENV, {});
    assert.equal(stop.status, 503);
    assert.equal(m.calls.filter((c) => !c.url.endsWith('/key')).length, 0, 'no CoinGecko read past 80%');
  } finally { m.restore(); }
});

test('worker /api/cg: per-IP limit', async () => {
  const mod = await W();
  mod._resetForTests();
  const m = mockFetch((url) => (url.endsWith('/key') ? keyAnswer(10) : new Response('{}', { status: 200 })));
  try {
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await mod.default.fetch(new Request(`https://w.example/api/cg/onchain/networks/solana/tokens/${MINT}`, { headers: { 'cf-connecting-ip': '1.2.3.4' } }), ENV, {})).status;
    assert.equal(last, 429);
  } finally { m.restore(); }
});

test('worker /api/chat: answers from Guardian facts with the footer; checks input and keys', async () => {
  const mod = await W();
  mod._resetForTests();
  let sent: any = null;
  const m = mockFetch((url, init) => {
    if (url.endsWith('radar.json')) return new Response(JSON.stringify(radar), { status: 200 });
    if (url.endsWith('/chat/completions')) { sent = { url, init }; return new Response(JSON.stringify({ choices: [{ message: { content: 'QI is a Wait for Balanced.' } }] }), { status: 200 }); }
    return new Response('{}', { status: 404 });
  });
  try {
    const post = (b: unknown, env = ENV) => mod.default.fetch(new Request('https://w.example/api/chat', { method: 'POST', body: JSON.stringify(b), headers: { origin: ORIGIN } }), env, {});
    const r = await post({ question: `Is ${MINT} a good entry?` });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.match(b.answer, /Simulation only · not financial advice · Data by CoinGecko API$/);
    assert.equal(b.mint, MINT);
    assert.equal(b.resolution.code, 'snapshot-only');
    assert.equal(Boolean(sent), false, 'missing live evidence never generates an improvised token answer');
    await post({ question: 'Why does low liquidity matter?' });
    const gen = JSON.parse(sent.init.body).messages[1].content;
    assert.equal(sent.init.headers.authorization, `Bearer ${FAKE_AI}`);
    assert.ok(!gen.includes(FAKE_CG) && !gen.includes(FAKE_AI));
    assert.match(gen, /No token is named/);
    assert.doesNotMatch(gen, /QI/);
    await post({ question: "What's trending today?" });
    assert.match(JSON.parse(sent.init.body).messages[1].content, /Trending tokens/);
    assert.equal((await post({ question: 'x'.repeat(301) })).status, 400);
    assert.equal((await post({ question: 'hi' }, { ...ENV, CHAT_API_KEY: '' })).status, 503);
    assert.equal((await post({ question: 'hi' }, { ...ENV, CHAT_DAILY_LIMIT: '1' })).status, 429);
  } finally { m.restore(); }
});

test('worker: the AI is given what Guardian did, held and sold, and always answers in English', async () => {
  const w = await W();
  const pf = { startUsd: 1000, stakeUsd: 100, books: { guardian: { equityUsd: 933.75, changePct: -6.6, closedCount: 2, open: [{ mint: 'A', symbol: 'QI', valueUsd: 96, pnlPct: -4, entryAt: '2026-12-05T20:00:00Z' }], closed: [{ mint: MINT, symbol: 'POIS', at: '2026-12-05T21:00:00Z', reason: 'Guardian Watch said get out', pnlUsd: -11.5 }] }, trending: { equityUsd: 900, changePct: -10 } } };
  const a = w.agentFacts(pf, { reports: {} }, { pools: 3000, tokens: 38, blocked: 9, alerts: 4, anchors: 24 });
  assert.match(a, /Practice money: \$933\.75 now/);
  assert.match(a, /Holding now: QI/);
  assert.match(a, /Sold: POIS .* reason: Guardian Watch said get out/);
  assert.match(a, /too early to call/);
  // Every open position reaches the AI, not only the first five (FEPE was the sixth and went missing).
  const six = { ...pf, books: { ...pf.books, guardian: { ...pf.books.guardian, open: ['A', 'B', 'C', 'D', 'E', 'FEPE'].map((s) => ({ mint: s, symbol: s, valueUsd: 90, pnlPct: -10, entryAt: '2026-12-06T05:42:00Z' })) } } };
  assert.match(w.agentFacts(six, null, null), /Holding now: FEPE/);
  const p = w.positionFacts(MINT, pf, { targets: [{ mint: MINT, level: 'EXIT', signals: [{ detail: 'Price -27% in 5 min' }] }] }, { tokens: { [MINT]: { sizes: [{ usd: 100, route: 'x', lossPct: 1.2 }, { usd: 10000, route: null }] } } });
  assert.match(p, /already sold it .* no longer holds it/);
  assert.match(p, /Saved Watch status: exit alert recorded/);
  assert.doesNotMatch(p, /Jupiter|no route/);
  assert.match(w.SYSTEM_PROMPT, /always answer in English/);
  assert.doesNotMatch(w.SYSTEM_PROMPT, /Indonesian/);
  // Guardian is an agent that paper-trades; the AI must never deny it.
  assert.match(w.SYSTEM_PROMPT, /paper-trades them with \$1,000 of practice money/);
  assert.doesNotMatch(w.SYSTEM_PROMPT, /read-only assistant/);
  assert.match(w.SYSTEM_PROMPT, /Never say Guardian does not trade/);
  assert.match(w.SYSTEM_PROMPT, /words crypto traders already use: .*take profit, stop loss, rug/);
});

test('worker /api/quote: practice buy and sell quotes from Jupiter, quote only, with price impact vs CoinGecko', async () => {
  const w = await W();
  w._resetForTests();
  const { quoteRoute, quoteFill, USDC_MINT } = w;
  const sp = (s: string) => new URLSearchParams(s);
  assert.deepEqual(quoteRoute(sp(`side=buy&mint=${MINT}&usd=100`)), { side: 'buy', mint: MINT, inputMint: USDC_MINT, outputMint: MINT, amount: '100000000' });
  assert.equal(quoteRoute(sp(`side=sell&mint=${MINT}&raw=492500000000`)).amount, '492500000000');
  assert.equal(quoteRoute(sp(`side=buy&mint=${MINT}&usd=5000`)).error, 'BAD_AMOUNT');
  assert.equal(quoteRoute(sp(`side=sell&mint=${MINT}&raw=1.5`)).error, 'BAD_AMOUNT');
  assert.equal(quoteRoute(sp(`side=buy&mint=${USDC_MINT}&usd=10`)).error, 'BAD_MINT');
  assert.equal(quoteRoute(sp(`side=swap&mint=${MINT}&usd=10`)).error, 'BAD_SIDE');
  const buy = quoteFill(quoteRoute(sp(`side=buy&mint=${MINT}&usd=100`)), { outAmount: '995000000000', router: 'metis' }, { decimals: 6, priceUsd: 0.0001 });
  assert.equal(buy.tokens, 995000);
  assert.equal(buy.impactPct, 0.5);
  const sell = quoteFill(quoteRoute(sp(`side=sell&mint=${MINT}&raw=1000000000000`)), { outAmount: '97000000' }, { decimals: 6, priceUsd: 0.0001 });
  assert.equal(sell.usd, 97);
  assert.equal(sell.impactPct, 3);
  assert.equal(quoteFill(quoteRoute(sp(`side=buy&mint=${MINT}&usd=100`)), { outAmount: '0', errorCode: 1 }, null).error, 'NO_ROUTE');
  const noPrice = quoteFill(quoteRoute(sp(`side=buy&mint=${MINT}&usd=100`)), { outAmount: '5' }, null);
  assert.equal(noPrice.impactPct, null);
  assert.equal(noPrice.decimals, null);

  // End to end: no key goes to Jupiter, the CoinGecko key only to CoinGecko, nothing is signed.
  const m = mockFetch((url) => {
    if (url.startsWith('https://api.jup.ag/swap/v2/order?')) return new Response(JSON.stringify({ outAmount: '995000000000', router: 'metis', transaction: null }), { status: 200 });
    if (url.includes('/onchain/networks/solana/tokens/')) return new Response(JSON.stringify({ data: { attributes: { decimals: 6, price_usd: '0.0001' } } }), { status: 200 });
    if (url.endsWith('/key')) return keyAnswer(10);
    return new Response('{}', { status: 404 });
  });
  try {
    const res = await w.default.fetch(new Request(`https://w.example/api/quote?side=buy&mint=${MINT}&usd=100`, { headers: { origin: ORIGIN } }), ENV, {});
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.outRaw, '995000000000');
    assert.equal(j.impactPct, 0.5);
    assert.match(j.source, /quote only, nothing signed/);
    const jup = m.calls.find((c) => c.url.startsWith('https://api.jup.ag/'))!;
    assert.ok(!jup.url.includes('taker='), 'no taker: no transaction can be built');
    assert.ok(!JSON.stringify(jup.init || {}).includes(FAKE_CG), 'the CoinGecko key never goes to Jupiter');
    const bad = await w.default.fetch(new Request(`https://w.example/api/quote?side=buy&mint=${MINT}&usd=0`, { headers: { origin: ORIGIN } }), ENV, {});
    assert.equal(bad.status, 400);
  } finally {
    m.restore();
  }
});
