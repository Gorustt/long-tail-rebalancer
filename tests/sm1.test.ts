import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SM_CONFIG_PATH,
  appendSmLog,
  brakeOn,
  exitDue,
  findClusters,
  gradeTrack,
  gradeWallet,
  lastLoggedByMint,
  loadSmConfig,
  mergeTrades,
  newTrack,
  nextTrack,
  openSignals,
  parseKeyUsage,
  parseTraders,
  parseWalletTrades,
  pickCandidates,
  pickWallets,
  readSmLog,
  shield,
  smMemoText,
  smTip,
  solanaMints,
  soldAfter,
  summarizeSm,
  traderPasses,
  verifySmLog,
  watchDue,
  watchEveryMinutes,
  type NewSmRow,
  type Trade,
} from '../src/smartmoney/sm1';

const { cfg, sha256 } = loadSmConfig(path.join(__dirname, '..', '..', SM_CONFIG_PATH));
const H = 3_600_000;
const T0 = Date.parse('2026-12-07T00:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MINT = 'Mint111111111111111111111111111111111111111';
const W1 = 'Wallet1111111111111111111111111111111111111';
const W2 = 'Wallet2222222222222222222222222222222222222';
const W3 = 'Wallet3333333333333333333333333333333333333';

test('sm1 config: signal only, the five data-backed changes, a changelog', () => {
  assert.equal(cfg.version, 'sm1');
  assert.match(sha256, /^[0-9a-f]{64}$/);
  assert.equal(cfg.candidates.min7dPct, 20);
  assert.equal(cfg.candidates.minVolume24hUsd, 100000);
  assert.equal(cfg.wallet.winSample, 100);
  assert.equal(cfg.wallet.maxTokens, 5000);
  assert.equal(cfg.wallet.minWinPct, 60);
  assert.equal(cfg.wallet.minRealizedUsd, 10000);
  assert.equal(cfg.signal.minWallets, 2);
  assert.equal(cfg.signal.windowHours, 2);
  assert.equal(cfg.signal.exitShare, 0.5);
  assert.equal(cfg.grade.afterHours, 6);
  assert.equal(cfg.grade.minGraded, 30);
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', SM_CONFIG_PATH), 'utf8'));
  assert.equal(raw.changelog.length, 2);
  assert.match(raw.changelog[1], /unrealized loss = loss/);
  assert.equal(cfg.wallet.maxTradesPerToken, 1000);
  assert.match(raw.comment, /used by no book/);
  assert.match(raw.comment, /too early to call/);
});

test('candidates: Solana mint from /coins/list, both floors, biggest 7d first, capped', () => {
  const mints = solanaMints([
    { id: 'a', platforms: { solana: 'A'.repeat(43) } },
    { id: 'b', platforms: { solana: 'B'.repeat(43) } },
    { id: 'c', platforms: { ethereum: '0xabc' } },
    { id: 'd', platforms: { solana: 'D'.repeat(43) } },
  ]);
  assert.deepEqual(Object.keys(mints).sort(), ['a', 'b', 'd']);
  const rows = [
    { id: 'a', symbol: 'aaa', price_change_percentage_7d_in_currency: 25, total_volume: 200000 },
    { id: 'b', symbol: 'bbb', price_change_percentage_7d_in_currency: 90, total_volume: 150000 },
    { id: 'c', symbol: 'ccc', price_change_percentage_7d_in_currency: 300, total_volume: 900000 },
    { id: 'd', symbol: 'ddd', price_change_percentage_7d_in_currency: 40, total_volume: 50000 },
    { id: 'a', symbol: 'aaa', price_change_percentage_7d_in_currency: 25, total_volume: 200000 },
  ];
  const c = pickCandidates(rows, mints, cfg);
  assert.deepEqual(c.map((x) => x.id), ['b', 'a']);
  assert.equal(c[0].mint, 'B'.repeat(43));
});

test('traders: buys at least 30% of sells and no exchange label', () => {
  const ts = parseTraders({
    data: {
      attributes: {
        traders: [
          { address: W1, total_buy_count: '3', total_sell_count: '10' },
          { address: W2, total_buy_count: 2, total_sell_count: 10 },
          { address: W3, label: 'Binance Hot Wallet', total_buy_count: 50, total_sell_count: 10 },
          { address: 'x', total_buy_count: 0, total_sell_count: 0 },
        ],
      },
    },
  });
  assert.deepEqual(ts.filter((t) => traderPasses(t, cfg)).map((t) => t.address), [W1]);
});

test('wallet rules: realized + unrealized over the 100 biggest buys (held at a loss = loss), both bot caps, PnL floor', () => {
  // wins: sold at a profit; losses: sold at a loss; heldLoss: still held, unrealized loss; dust: sold at a profit, dust left at a small loss.
  const stats = (wins: number, losses: number, heldLoss = 0, dust = 0, trades = 1) => [
    ...Array.from({ length: wins }, () => ({ realized_pnl_usd: '100', unrealized_pnl_usd: '0', total_buy_count: trades, total_sell_count: trades })),
    ...Array.from({ length: losses }, () => ({ realized_pnl_usd: '-50', unrealized_pnl_usd: '0', total_buy_count: trades, total_sell_count: trades })),
    ...Array.from({ length: heldLoss }, () => ({ realized_pnl_usd: '0', unrealized_pnl_usd: '-80', total_buy_count: trades, total_sell_count: 0 })),
    ...Array.from({ length: dust }, () => ({ realized_pnl_usd: '300', unrealized_pnl_usd: '-2', total_buy_count: trades, total_sell_count: trades })),
  ];
  const body = (tokens: number, pnl: number, s: unknown[]) => ({ data: { attributes: { total_tokens: tokens, total_realized_pnl_usd: String(pnl), token_stats: s } } });
  const good = gradeWallet(W1, body(120, 50000, stats(14, 6)), null, ['aaa'], cfg);
  assert.equal(good.pass, true);
  assert.equal(good.winPct, 70);
  assert.equal(good.measured, 20);
  // Sold-only would read 14 of 20 = 70%; counting 10 bags still held at a loss it is 14 of 30.
  const bagHolder = gradeWallet(W1, body(120, 50000, stats(14, 6, 10)), null, ['aaa'], cfg);
  assert.equal(bagHolder.pass, false);
  assert.equal(bagHolder.winPct, 46.7);
  assert.equal(bagHolder.heldAtLoss, 10);
  assert.match(bagHolder.reasons[0], /profitable.*10 still held at a loss/);
  // Profit taken with dust left at a small loss stays a win.
  const dusty = gradeWallet(W1, body(120, 50000, stats(4, 6, 0, 10)), null, ['aaa'], cfg);
  assert.equal(dusty.winPct, 70);
  assert.equal(dusty.heldAtLoss, 0);
  const bot = gradeWallet(W2, body(98118, 900000, stats(14, 6)), null, ['aaa'], cfg);
  assert.equal(bot.pass, false);
  assert.match(bot.reasons[0], /bot cap 5,000/);
  const churner = gradeWallet(W2, body(3038, 900000, stats(14, 6, 0, 0, 2200)), null, ['aaa'], cfg);
  assert.equal(churner.pass, false);
  assert.match(churner.reasons[0], /4,400 trades per token \(bot cap 1,000\)/);
  const loser = gradeWallet(W3, body(120, 50000, stats(5, 6)), null, ['aaa'], cfg);
  assert.equal(loser.pass, false);
  assert.match(loser.reasons[0], /profitable/);
  const small = gradeWallet(W3, body(120, 9000, stats(14, 6)), null, ['aaa'], cfg);
  assert.equal(small.pass, false);
  assert.match(small.reasons[0], /realized PnL/);
  const unread = gradeWallet(W3, {}, null, [], cfg);
  assert.equal(unread.pass, false);
  const ex = gradeWallet(W3, body(120, 50000, stats(14, 6)), 'OKX deposit', [], cfg);
  assert.equal(ex.pass, false);
  const picked = pickWallets([small, good, bot, { ...good, address: 'G2', realizedUsd: 90000 }], cfg);
  assert.deepEqual(picked.map((w) => w.address), ['G2', W1]);
});

test('watch every 30 min; quota brake slows it to 60 min at 90% of the month, last state kept when /key fails', () => {
  assert.equal(cfg.signal.watchMinutes, 30);
  assert.equal(cfg.quotaBrake.maxSharePct, 90);
  assert.equal(cfg.quotaBrake.slowWatchMinutes, 60);
  const u = parseKeyUsage({ plan: 'Analyst', monthly_call_credit: 500000, current_total_monthly_calls: 449999, current_remaining_monthly_calls: 50001 });
  assert.deepEqual(u, { used: 449999, credit: 500000 });
  assert.equal(brakeOn(u, false, cfg), false);
  assert.equal(brakeOn({ used: 450000, credit: 500000 }, false, cfg), true);
  assert.equal(brakeOn({ used: 400000, credit: 500000 }, true, cfg), false);
  assert.equal(brakeOn(parseKeyUsage({}), true, cfg), true);
  assert.equal(brakeOn(null, false, cfg), false);
  const last = iso(T0);
  assert.equal(watchDue(null, false, T0, cfg), true);
  assert.equal(watchDue(last, false, T0 + 15 * 60_000, cfg), false);
  assert.equal(watchDue(last, false, T0 + 26 * 60_000, cfg), true);
  assert.equal(watchDue(last, true, T0 + 30 * 60_000, cfg), false);
  assert.equal(watchDue(last, true, T0 + 56 * 60_000, cfg), true);
  assert.equal(watchEveryMinutes(true, cfg), 60);
});

test('trades: quote -> token is a buy, token -> quote is a sell, SOL -> USDC is neither', () => {
  const body = {
    data: [
      { id: 't1', attributes: { block_timestamp: iso(T0), from_token_address: SOL, to_token_address: MINT, volume_in_usd: '120.456' } },
      { id: 't2', attributes: { block_timestamp: iso(T0 + 1000), from_token_address: MINT, to_token_address: USDC, volume_in_usd: '80' } },
      { id: 't3', attributes: { block_timestamp: iso(T0 + 2000), from_token_address: SOL, to_token_address: USDC, volume_in_usd: '500' } },
      { id: 't4', attributes: { block_timestamp: iso(T0 + 3000), from_token_address: MINT, to_token_address: 'Other111', volume_in_usd: '5' } },
    ],
  };
  const t = parseWalletTrades(body, W1, cfg);
  assert.deepEqual(t.map((x) => [x.id, x.side, x.mint, x.usd]), [['t1', 'buy', MINT, 120.46], ['t2', 'sell', MINT, 80]]);
  const merged = mergeTrades(t, [...t, { ...t[0], id: 'old', ts: iso(T0 - 50 * H) }], T0 + H, 48);
  assert.deepEqual(merged.map((x) => x.id), ['t1', 't2']);
});

const buy = (id: string, wallet: string, ms: number, usd = 100, mint = MINT): Trade => ({ id, ts: iso(ms), wallet, mint, side: 'buy', usd });
const sell = (id: string, wallet: string, ms: number, mint = MINT): Trade => ({ id, ts: iso(ms), wallet, mint, side: 'sell', usd: 50 });

test('signal clusters: 2+ proven wallets in 2 hours; one wallet, old buys, unproven wallets and repeats do not count', () => {
  const now = T0 + 10 * H;
  const proven = new Set([W1, W2]);
  const trades = [buy('a', W1, now - 90 * 60_000, 300), buy('b', W1, now - 60 * 60_000), buy('c', W2, now - 30 * 60_000, 200), buy('d', W3, now - 10 * 60_000)];
  const c = findClusters(trades, proven, new Map(), now, cfg);
  assert.equal(c.length, 1);
  assert.deepEqual(c[0].wallets, [W1, W2]);
  assert.equal(c[0].buyUsd, 600);
  assert.deepEqual(c[0].byWallet.find((w) => w.wallet === W1), { wallet: W1, buyUsd: 400, buys: 2 });
  assert.deepEqual(c[0].byWallet.find((w) => w.wallet === W2), { wallet: W2, buyUsd: 200, buys: 1 });
  assert.equal(findClusters([buy('a', W1, now - 3 * H), buy('c', W2, now - 30 * 60_000)], proven, new Map(), now, cfg).length, 0);
  assert.equal(findClusters([buy('a', W1, now - H), buy('c', W3, now - H)], proven, new Map(), now, cfg).length, 0);
  assert.equal(findClusters(trades, proven, new Map([[MINT, now - 23 * H]]), now, cfg).length, 0);
  assert.equal(findClusters(trades, proven, new Map([[MINT, now - 25 * H]]), now, cfg).length, 1);
});

test('exit signal: half or more of the wallets behind it sold after the signal, within 48h', () => {
  const at = iso(T0);
  const trades = [sell('s0', W1, T0 - 1000), sell('s1', W1, T0 + H), sell('s2', W2, T0 + 49 * H), sell('s3', W3, T0 + 2 * H, 'OtherMint')];
  const sold = soldAfter(trades, MINT, [W1, W2], at, cfg);
  assert.deepEqual(sold, [W1]);
  assert.equal(exitDue(sold, [W1, W2], cfg), true);
  assert.equal(exitDue([W1], [W1, W2, W3], cfg), false);
  assert.equal(exitDue([], [], cfg), false);
});

test('Shield: every check must pass; missing data is not a pass', () => {
  const ok = { t22Traps: [], mintAuthority: 'no', freezeAuthority: 'no', top10Pct: 12.3, radarDangers: null };
  assert.equal(shield(ok, cfg).pass, true);
  assert.equal(shield({ ...ok, t22Traps: null }, cfg).checks[0], 'Not enough data: Token-2022 scan');
  assert.match(shield({ ...ok, t22Traps: ['Transfer fee 10%'] }, cfg).checks[0], /Token-2022 trap/);
  assert.match(shield({ ...ok, freezeAuthority: 'yes' }, cfg).checks[0], /Freeze: not revoked/);
  assert.match(shield({ ...ok, mintAuthority: null }, cfg).checks[0], /Not enough data/);
  assert.match(shield({ ...ok, top10Pct: 30 }, cfg).checks[0], /Top 10: 30.0%/);
  assert.equal(shield({ ...ok, top10Pct: null }, cfg).pass, false);
  assert.match(shield({ ...ok, radarDangers: ['Copycat of BONK'] }, cfg).checks[0], /radar danger/);
});

test('log: hash chain, memo, repeat rule and open signals', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm1-'));
  const rules = { version: cfg.version, hash: sha256 };
  const sig: NewSmRow = { ts: iso(T0), kind: 'signal', mint: MINT, symbol: 'MMM', priceUsd: 0.001, liquidityUsd: 50000, reason: 'r', wallets: [W1, W2] };
  const a = appendSmLog(dir, [], [{ ts: iso(T0 - H), kind: 'wallets', mint: null, symbol: null, priceUsd: null, liquidityUsd: null, reason: 'list', wallets: [W1, W2] }, sig], rules);
  const rows = readSmLog(dir);
  assert.equal(rows.length, 2);
  assert.equal(verifySmLog(rows), true);
  assert.equal(smTip(rows), a[1].hash);
  assert.equal(smMemoText('sm1', 'h', 'tip', 2), 'guardian-smart-money|rules=sm1:h|tip=tip|rows=2');
  assert.equal(lastLoggedByMint(rows).get(MINT), T0);
  assert.equal(openSignals(rows, T0 + H, cfg).length, 1);
  assert.equal(openSignals(rows, T0 + 49 * H, cfg).length, 0);
  const tampered = rows.map((r, i) => (i === 1 ? { ...r, priceUsd: 1 } : r));
  assert.equal(verifySmLog(tampered), false);
  const ex = appendSmLog(dir, rows, [{ ts: iso(T0 + H), kind: 'exit', mint: MINT, symbol: 'MMM', priceUsd: null, liquidityUsd: null, reason: 'x', signalHash: a[1].hash }], rules);
  assert.equal(openSignals([...rows, ...ex], T0 + 2 * H, cfg).length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('grade at 6h: up, crash, flat, no price after 8h; rug apart (price or pool)', () => {
  const sig = { ts: iso(T0), kind: 'signal' as const, mint: MINT, symbol: 'MMM', priceUsd: 1, liquidityUsd: 100000, reason: '', rulesVersion: 'sm1', rulesHash: 'h', prevHash: '0', hash: 'S' };
  const tr = newTrack(sig);
  assert.equal(gradeTrack('S', tr, 1.5, T0 + 5 * H, cfg), null);
  assert.equal(gradeTrack('S', tr, 1.25, T0 + 6 * H, cfg)?.grade, 'up');
  assert.equal(gradeTrack('S', tr, 0.6, T0 + 6 * H, cfg)?.grade, 'crash');
  assert.equal(gradeTrack('S', tr, 1.05, T0 + 6 * H, cfg)?.grade, 'flat');
  assert.equal(gradeTrack('S', tr, null, T0 + 7 * H, cfg), null);
  assert.equal(gradeTrack('S', tr, null, T0 + 8 * H, cfg)?.grade, 'no price');
  const dipped = nextTrack(tr, 0.15, 90000, T0 + 2 * H, cfg);
  assert.equal(gradeTrack('S', dipped, 1.1, T0 + 6 * H, cfg)?.rug, true);
  const drained = nextTrack(tr, 0.9, 20000, T0 + 2 * H, cfg);
  assert.equal(gradeTrack('S', drained, 0.9, T0 + 6 * H, cfg)?.rug, true);
  const late = nextTrack(tr, 0.1, 1000, T0 + 7 * H, cfg);
  assert.equal(gradeTrack('S', late, 1.1, T0 + 7 * H, cfg)?.rug, false);
});

test('summary: median + n, broken reads dropped and counted, too early under 30', () => {
  const rules = { version: 'sm1', hash: 'h' };
  const sigs: NewSmRow[] = [10, -40, 30, 200000].map((p, i) => ({ ts: iso(T0 + i * H), kind: 'signal', mint: `M${i}`, symbol: null, priceUsd: 1, liquidityUsd: 1, reason: '', wallets: [W1, W2] }));
  const chained = appendSmLog(fs.mkdtempSync(path.join(os.tmpdir(), 'sm1s-')), [], [{ ts: iso(T0 - H), kind: 'wallets', mint: null, symbol: null, priceUsd: null, liquidityUsd: null, reason: '', wallets: [W1, W2, W3] }, ...sigs], rules);
  const grades: NewSmRow[] = chained.slice(1).map((s, i) => ({
    ts: iso(T0 + (i + 6) * H), kind: 'grade', mint: s.mint, symbol: null, priceUsd: 1, liquidityUsd: null, reason: '', signalHash: s.hash,
    changePct: [10, -40, 30, 200000][i], grade: ([10, -40, 30, 200000][i] >= 20 ? 'up' : [10, -40, 30, 200000][i] <= -30 ? 'crash' : 'flat') as 'up' | 'crash' | 'flat', rug: i === 1,
  }));
  const all = [...chained, ...appendSmLog(fs.mkdtempSync(path.join(os.tmpdir(), 'sm1g-')), chained, grades, rules)];
  const s = summarizeSm(all, T0 - 2 * H, T0 + 24 * H, cfg);
  assert.equal(s.walletsPassed, 3);
  assert.equal(s.signals, 4);
  assert.equal(s.graded, 4);
  assert.equal(s.n, 3);
  assert.equal(s.outliersDropped, 1);
  assert.equal(s.median6hPct, 10);
  assert.equal(s.up, 2);
  assert.equal(s.crash, 1);
  assert.equal(s.rugs, 1);
  assert.equal(s.tooEarly, true);
});
