import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const W = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'wallet.js')) as {
  render: (w: unknown) => string;
  handoffLink: (bot: unknown, mint: unknown, usd?: unknown) => string | null;
  esc: (s: unknown) => string;
  planToasts: (w: unknown, lastSeen: string | null, demoShown: boolean, nowMs: number) => { key: string; level: string; symbol: string; why: string; quote: string | null; label: string }[];
  toastHtml: (t: unknown) => string;
};

const MINT = 'So11111111111111111111111111111111111111112';

test('wallet: hand-over link carries mint and size, rejects bad input', () => {
  assert.equal(W.handoffLink('guardian_bot', MINT, '250'), `https://t.me/guardian_bot?start=watch_${MINT}_250`);
  assert.equal(W.handoffLink('guardian_bot', MINT, ''), `https://t.me/guardian_bot?start=watch_${MINT}`);
  assert.equal(W.handoffLink('guardian_bot', 'not-a-mint', '1'), null);
  assert.equal(W.handoffLink('bad bot', MINT), null);
  assert.equal(W.handoffLink(null, MINT), null);
});

test('wallet: token names are escaped', () => {
  const html = W.render({
    rulesVersion: 'w1',
    chainOk: true,
    targets: [{ mint: MINT, symbol: '<img src=x onerror=alert(1)>', level: 'EXIT', signals: [{ code: 'X', detail: '<b>x</b>' }], notChecked: [] }],
    alerts: [],
    anchors: [],
  });
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img'));
  assert.ok(!html.includes('<b>x</b>'));
});

test('wallet: replay shows N, CI and too early to call', () => {
  const rate = (k: number, n: number) => ({ k, n, pct: Math.round((k / n) * 1000) / 10, lo: 1, hi: 60 });
  const s = (cad: number) => ({
    cadenceMin: cad,
    status: 'too early to call',
    caught: rate(3, 9),
    falseAlarm: rate(12, 28),
    judged: 37,
    priceRugs: 9,
    rugTiming: { within5: 7, within15: 1, within60: 0, later: 1 },
    returns: { watch: { n: 37, totalUsd: 2771 }, hold: { n: 37, totalUsd: 2473 }, stopLoss: { n: 37, totalUsd: 2708 } },
  });
  const html = W.render({ rulesVersion: 'w1', chainOk: true, targets: [], alerts: [], anchors: [], replay: { rulesVersion: 'w1', rulesHash: 'a'.repeat(64), cadences: { '15': s(15), '1': s(1) } } });
  assert.ok(html.includes('too early to call'));
  assert.ok(html.includes('3 of 9'));
  assert.ok(html.includes('real rate likely'));
  assert.ok(html.includes('$2.8k'));
});

test('wallet: no data renders a plain notice; no bot shows setup text, not a form', () => {
  assert.ok(W.render(null).includes('No watch data yet'));
  const html = W.render({ rulesVersion: 'w1', chainOk: true, targets: [], alerts: [], anchors: [] });
  assert.ok(!html.includes('data-gw="handoff"'));
  assert.ok(html.includes('/watch'));
});

const alertRow = (ts: string, level: string, sym = 'RUGME') => ({
  ts,
  mint: MINT,
  symbol: sym,
  level,
  signals: [{ code: 'LIQUIDITY_PULLED', level: level === 'EXIT' ? 'exit' : 'warn', detail: 'Liquidity 0.62x of its 6 h peak' }],
  exitQuote: { amountUsd: 100, receiveUsd: 61.2, priceImpactPct: 3.4, router: 'jupiter', quotedAt: ts },
});

test('pop-up: new alerts since the last seen one, live label when recent', () => {
  const now = Date.parse('2026-12-05T10:30:00Z');
  const w = { alerts: [alertRow('2026-12-05T10:20:00Z', 'EXIT'), alertRow('2026-12-05T09:00:00Z', 'WARN')] };
  const p = W.planToasts(w, '2026-12-05T09:30:00Z', true, now);
  assert.equal(p.length, 1);
  assert.equal(p[0].level, 'EXIT');
  assert.ok(p[0].label.startsWith('Live alert'));
  assert.ok(p[0].quote && p[0].quote.includes('nothing is traded'));
  assert.equal(W.planToasts(w, '2026-12-05T10:20:00Z', true, now).length, 0);
});

test('pop-up: logged alerts and replay rugs never pop up by themselves (Show an alert previews them)', () => {
  const now = Date.parse('2026-12-06T10:00:00Z');
  const w = { alerts: [alertRow('2026-12-05T10:20:00Z', 'EXIT')] };
  assert.equal(W.planToasts(w, '2026-12-05T10:00:00Z', false, now).length, 0);
  const rows = [{ mint: MINT, symbol: 'QEPE', flagTs: 'x', priceRug: true, exitBeforeRug: true, exitAtMin: 124, rugAtMin: 138 }];
  assert.equal(W.planToasts({ alerts: [], replay: { cadences: { '15': { cadenceMin: 15, rows: [] }, '1': { cadenceMin: 1, rows } } } }, null, false, now).length, 0);
  assert.equal(W.planToasts({ alerts: [] }, null, false, now).length, 0);
});

test('pop-up: toast text is escaped', () => {
  const html = W.toastHtml({ key: 'k', level: 'EXIT', symbol: '<script>x</script>', why: '<i>y</i>', more: '', quote: null, label: 'l' });
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<i>y'));
});

type Ev = { level: string; signals: { code: string; level: string; detail: string }[]; notChecked: string[] };
const W2 = W as unknown as {
  evalMine: (h: (number | null)[][], rules?: unknown, win?: unknown) => Ev;
  watchToken: (mint: string, meta?: unknown) => { ok: boolean; reason?: string; count?: number };
  unwatchToken: (mint: string) => number;
  isWatched: (mint: string) => boolean;
  updateMine: (radar: unknown, rules?: unknown, pages?: unknown) => { level: string; why: string; label: string }[];
  _reset: () => void;
};
const T0 = Date.parse('2026-12-05T10:00:00Z');
const M = (min: number) => T0 + min * 60000;

test('your list: w1 price and liquidity rules on radar history', () => {
  assert.equal(W2.evalMine([]).level, 'NO_DATA');
  assert.equal(W2.evalMine([[M(0), 1, 1000], [M(15), 0.95, 975]]).level, 'HOLD');
  const warn = W2.evalMine([[M(0), 1, 1000], [M(15), 0.8, 900]]);
  assert.equal(warn.level, 'WARN');
  assert.equal(warn.signals[0].code, 'PRICE_CRASH');
  const crash = W2.evalMine([[M(0), 1, null], [M(30), 0.8, null], [M(60), 0.5, null]]);
  assert.equal(crash.level, 'EXIT');
  assert.ok(crash.notChecked.includes('liquidity'));
  // Liquidity halves while the price is flat: pulled.
  const pulled = W2.evalMine([[M(0), 1, 10000], [M(15), 1, 5000]]);
  assert.equal(pulled.level, 'EXIT');
  assert.equal(pulled.signals[0].code, 'LIQUIDITY_PULLED');
  // Price halves, liquidity falls only as much as the price explains (sqrt): not pulled.
  const dip = W2.evalMine([[M(0), 1, 10000], [M(90), 0.5, 7072]]);
  assert.ok(!dip.signals.some((s) => s.code === 'LIQUIDITY_PULLED'));
  assert.ok(warn.notChecked.includes('5-min crash'));
});

test('your list: add from Radar, alert once when the level rises, remove', () => {
  W2._reset();
  assert.equal(W2.watchToken('bad').ok, false);
  const r = W2.watchToken(MINT, { symbol: 'WIF', priceUsd: 1, liquidityUsd: 10000 });
  assert.equal(r.ok, true);
  assert.ok(W2.isWatched(MINT));
  const radar = (min: number, p: number, l: number) => ({ generatedAt: new Date(M(min)).toISOString(), tokens: [{ mint: MINT, symbol: 'WIF', priceUsd: p, liquidityUsd: l }] });
  W2.watchToken(MINT); // second add is a no-op
  assert.equal(W2.updateMine(radar(0, 1, 10000)).length, 0);
  const t = W2.updateMine(radar(15, 1, 5000));
  assert.equal(t.length, 1);
  assert.equal(t[0].level, 'EXIT');
  assert.ok(t[0].label.startsWith('Your list'));
  assert.equal(W2.updateMine(radar(30, 1, 5000)).length, 0);
  assert.equal(W2.unwatchToken(MINT), 0);
  assert.ok(!W2.isWatched(MINT));
});

test('your list: shared Radar key, add/remove, radar 5-min window', () => {
  W2._reset();
  const G = W as unknown as {
    add: (i: unknown) => { ok: boolean; count?: number };
    remove: (m: string) => number;
    myTokens: () => { mint: string; entryPrice: number | null }[];
  };
  assert.equal(G.add({ mint: MINT, pool: 'P', symbol: 'BONK', preset: 'balanced', entryPrice: 2, sizeUsd: null, addedAt: '2026-12-05T10:00:00Z' }).ok, true);
  assert.equal(G.add({ mint: MINT }).count, 1);
  assert.equal(G.myTokens()[0].entryPrice, 2);
  const radar = (min: number, p: number, m5: number | null) => ({
    generatedAt: new Date(M(min)).toISOString(),
    tokens: [{ mint: MINT, priceUsd: p, liquidityUsd: null, priceChange: { m5, h1: -10 } }],
  });
  assert.equal(W2.updateMine(radar(0, 2, -3)).length, 0);
  const t = W2.updateMine(radar(15, 1.4, -30));
  assert.equal(t.length, 1);
  assert.equal(t[0].level, 'EXIT');
  assert.ok(t[0].why.includes('in 5 min'));
  const ev = W2.evalMine([[M(0), 1, null]], undefined, { m5: -1, h1: -2 } as unknown as undefined);
  assert.ok(!ev.notChecked.includes('5-min crash'));
  assert.equal(G.remove(MINT), 0);
});

test('your list: reads token-page pool first, then radar market windows, then trending', () => {
  W2._reset();
  (W as unknown as { add: (i: unknown) => unknown }).add({ mint: MINT, symbol: 'POPCAT' });
  const at = (min: number) => new Date(M(min)).toISOString();
  const pages = (min: number, p: number, liq: number, m5: number | null) => ({
    pages: { [MINT]: { pool: { fetchedAt: at(min), priceUsd: p, reserveUsd: liq, windows: { m5: { priceChangePct: m5 }, h1: { priceChangePct: -5 } } } } },
  });
  const radar = { generatedAt: at(0), tokens: [{ mint: MINT, priceUsd: 9, liquidityUsd: 1, market: { chg5m: -90, chg1h: -90 } }] };
  // The page pool wins over the (stale, alarming) radar row.
  assert.equal(W2.updateMine(radar, undefined, pages(5, 1, 20000, -2) as unknown as undefined).length, 0);
  const t = W2.updateMine(radar, undefined, pages(15, 0.7, 14000, -28) as unknown as undefined);
  assert.equal(t.length, 1);
  assert.ok(t[0].why.includes('in 5 min'));
  W2._reset();
  (W as unknown as { add: (i: unknown) => unknown }).add({ mint: MINT });
  const r2 = { generatedAt: at(0), tokens: [{ mint: MINT, priceUsd: 1, liquidityUsd: null, market: { chg5m: -30, chg1h: -31 } }] };
  assert.equal(W2.updateMine(r2)[0].level, 'EXIT');
  W2._reset();
  (W as unknown as { add: (i: unknown) => unknown }).add({ mint: MINT });
  const r3 = { generatedAt: at(0), tokens: [], trending: { h1: { fetchedAt: at(0), items: [{ mint: MINT, priceUsd: 1, reserveUsd: 5000, chg1h: -50 }] } } };
  assert.equal(W2.updateMine(r3)[0].level, 'EXIT');
});

test('pop-up: a first visit never opens on a stack of old alerts', () => {
  const now = Date.parse('2026-12-05T14:00:00Z');
  const w = { alerts: [alertRow('2026-12-05T12:00:00Z', 'WARN', 'A'), alertRow('2026-12-05T10:44:00Z', 'WARN', 'B'), alertRow('2026-12-05T10:44:00Z', 'EXIT', 'C')] };
  assert.equal(W.planToasts(w, null, false, now).length, 0);
  // Live alerts: at most one, the newest.
  const live = { alerts: [alertRow('2026-12-05T13:55:00Z', 'EXIT', 'NEW'), alertRow('2026-12-05T13:50:00Z', 'WARN', 'OLDER')] };
  const p = W.planToasts(live, null, false, now);
  assert.equal(p.length, 1);
  assert.equal(p[0].symbol, 'NEW');
  assert.ok(p[0].label.startsWith('Live alert'));
  const W3 = W as unknown as { recentAlertCount: (w: unknown, nowMs: number) => number };
  assert.equal(W3.recentAlertCount(w, now), 3);
  assert.equal(W3.recentAlertCount(w, now + 2 * 24 * 3600000), 0);
});

test('demo bag: a token 80%+ down since its flag reads Rugged, never Hold', () => {
  const W4 = W as unknown as { bagState: (t: unknown) => { level: string; note: string } };
  const t = { level: 'HOLD', changeSinceFlagPct: -99.99, addedAt: '2026-12-05T10:44:05Z', flag: { ts: '2026-12-05T07:10:00Z' } };
  const st = W4.bagState(t);
  assert.equal(st.level, 'RUGGED');
  assert.ok(st.note.includes('100% down'));
  assert.ok(st.note.includes('after most of the fall'));
  assert.equal(W4.bagState({ level: 'HOLD', changeSinceFlagPct: -18 }).level, 'HOLD');
  const html = W.render({ rulesVersion: 'w1', chainOk: true, targets: [{ mint: MINT, symbol: 'KIN', ...t, signals: [], notChecked: [] }], alerts: [], anchors: [] });
  assert.ok(html.includes('Rugged'));
});

test('pop-up: one small line, no buttons, no sell quote box', () => {
  const html = W.toastHtml({ key: 'k', level: 'EXIT', symbol: 'QEPE', why: 'Price -40% in 5 min', more: '+2 more', quote: 'Selling $100…', label: 'Live alert' });
  assert.ok(html.includes('Get out') && html.includes('QEPE') && html.includes('Price -40% in 5 min'));
  assert.ok(!html.includes('<button') && !html.includes('Selling'));
});

test('wallet: My wallet rows are plain (no in/out advice) and escape names', () => {
  const H = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'wallet.js')) as { holdingsListHtml: (d: unknown, sample: boolean) => string; render: (w: unknown, part?: string) => string };
  const html = H.holdingsListHtml({
    at: '2026-12-05T18:00:00.000Z', address: MINT, leftOut: { beyondMax: 0 }, lockTx: 'abc',
    holdings: [{ mint: MINT, symbol: '<b>X</b>', valueUsd: 120, result: { status: 'TAKE_PROFIT', verdict: 'Take profit: you are well up and the run is losing steam.', reasons: [{ text: 'You are up 150% on your average buy price', call: 'GET /onchain/wallets/{address}/pnl' }], notChecked: [] } }],
  }, true);
  assert.match(html, /\$120/);
  assert.match(html, /data-gwp="0"/);
  assert.ok(!/Take profit|Get out|Careful|data-gw-why|Sell on Jupiter/.test(html), 'no verdict, Why? or sell link on a wallet row');
  assert.ok(!html.includes('<b>X</b>'));
  // My wallet holds only the wallet card; the Alerts page holds every Watch call.
  const w = { rulesVersion: 'w1', chainOk: true, targets: [], alerts: [], anchors: [] };
  const mine = H.render(w, 'wallet');
  assert.match(mine, /data-gw="holdings"/);
  assert.ok(!mine.includes('Guardian Watch'));
  const al = H.render(w, 'alerts');
  assert.match(al, /Guardian Watch/);
  assert.ok(!al.includes('data-gw="holdings"'));
});

test('wallet: My wallet from the bridge keeps tokens over $1, drops SOL and stablecoins, adds MC, and rows tap open', () => {
  const H = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'wallet.js')) as { walletFromBridge: (a: string, b: unknown, m: unknown, now: string) => any; holdingsListHtml: (d: unknown, sample: boolean, tap?: boolean) => string };
  const A = '4xbeoxDPTUeiaAvt5afxNtLHPYqUW7Xb3X4sK8sMvCqQ';
  const T1 = '67fexaAq6t4eLbSQQKPpz5RTJ6stwX2vhM2B7pTopump';
  const T2 = '2668KYZnQVN8aPjCscNPc95xmbxBvZNmD7K9iXKfxshk';
  const bal = { data: { attributes: { networks: [{ last_updated_at: '2026-12-06T07:21:30Z' }], balances: [
    { address: '11111111111111111111111111111111', token_type: 'native', symbol: 'SOL', balance: '84', value_usd: '4906' },
    { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', token_type: 'spl', symbol: 'USDC', balance: '500.25', value_usd: '500' },
    { address: T2, token_type: 'spl', symbol: 'PQSB', name: 'Practical Quantum Safe Bitcoin', decimals: 6, balance: '36350131.065314', balance_raw: '36350131065314', price_usd: '0.0000312', value_usd: '1135.07' },
    { address: T1, token_type: 'spl', symbol: 'MSTR', name: 'Musk Strategy', decimals: 6, balance: '59125561.845208', balance_raw: '59125561845208', price_usd: '0.0000306', value_usd: '1811.40' },
    { address: 'DustDustDustDustDustDustDustDustDust1111111', token_type: 'spl', symbol: 'DUST', value_usd: '0.4' },
  ] } } };
  const multi = { data: [{ attributes: { address: T1, market_cap_usd: null, fdv_usd: '25904.9', image_url: 'https://assets.geckoterminal.com/x' } }, { attributes: { address: T2, market_cap_usd: '31000', fdv_usd: '40000', image_url: 'https://evil.example/x.png' } }] };
  const d = H.walletFromBridge(A, bal, multi, '2026-12-06T07:30:00Z');
  assert.deepEqual(d.holdings.map((h: any) => h.symbol), ['MSTR', 'PQSB'], 'biggest first; SOL, USDC and dust left out');
  assert.deepEqual(d.leftOut, { dust: 1, stable: 1, beyondMax: 0 });
  assert.equal(d.holdings[0].mc, 25904.9, 'FDV when CoinGecko has no MC');
  assert.equal(d.holdings[1].mc, 31000);
  assert.equal(d.holdings[0].balanceRaw, '59125561845208');
  assert.equal(d.holdings[0].decimals, 6);
  const html = H.holdingsListHtml(d, false, true);
  assert.match(html, /<button type="button" class="gw-row gw-plain" data-gwp="0">/);
  assert.match(html, /MC \$25\.9k/);
  assert.match(html, /Tap a token to see the position/);
  assert.ok(!html.includes('evil.example'), 'only CoinGecko logos');
  assert.ok(!/<button/.test(H.holdingsListHtml(d, false)), 'rows are plain text when nothing can open them');
  assert.equal(H.walletFromBridge(A, { data: {} }, null, 'x'), null);
  // SOL and USDC come along as cash for the Guardian wallet transfers, with SOL's price.
  assert.deepEqual(d.cash, { SOL: 84, USDC: 500.25, solPrice: 58.4048 });
});

test('wallet: My wallet has Connect wallet, no paste-address box; connected shows address, cash and Send to Guardian', () => {
  const H = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'wallet.js')) as { render: (w: unknown, part?: string) => string; connectHtml: (V: any, url?: string) => string };
  const V = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'vault.js')) as any;
  const shell = H.render(null, 'wallet');
  assert.ok(!/wallet-read|Solana wallet address|<input/.test(shell), 'the paste-address box is gone');
  // No wallet in this browser (a phone): links that open Guardian inside the wallet app.
  const none = H.connectHtml(V, 'https://gorustt.github.io/long-tail-rebalancer/#watch');
  assert.match(none, /Never your seed phrase or private key/);
  assert.match(none, /href="https:\/\/phantom\.app\/ul\/browse\/https%3A%2F%2Fgorustt\.github\.io%2Flong-tail-rebalancer%2F%23watch\?ref=https%3A%2F%2Fgorustt\.github\.io%2Flong-tail-rebalancer%2F"/);
  assert.match(none, /Open in Solflare/);
  // An extension found: Connect buttons.
  const fake = { ...V, wallets: () => ['Phantom'] };
  assert.match(H.connectHtml(fake), /data-mw="connect" data-w="Phantom">Connect Phantom/);
  // Connected, with a withdrawal of 2 USDC already made to it.
  const A = '4xbeoxDPTUeiaAvt5afxNtLHPYqUW7Xb3X4sK8sMvCqQ';
  const acct = V.applyTransfer(V.newAccount('2026-12-06T08:00:00Z', () => new Uint8Array(32).fill(7)), 'withdraw', 'USDC', 2, { at: '2026-12-06T08:01:00Z', my: A }).acct;
  const on = H.connectHtml({ ...V, load: () => acct, my: { address: A, wallet: 'Phantom', live: true, real: { SOL: 1.5, USDC: 10 } } });
  assert.match(on, /4xbe…MvCqQ|4xbe…vCqQ/);
  assert.match(on, /Connected/);
  assert.match(on, /<small>USDC<\/small><b class="mono">12<\/b>/, 'real 10 + 2 withdrawn on paper');
  assert.match(on, /data-vt="deposit">Send to Guardian/);
  assert.match(on, /data-mw="disconnect"/);
  const saved = H.connectHtml({ ...V, load: () => acct, my: { address: A, wallet: 'Solflare', live: false, real: null } });
  assert.match(saved, /Saved/);
  assert.match(saved, /data-w="Solflare">Reconnect/);
});
