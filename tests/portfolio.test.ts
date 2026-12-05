import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as P from '../src/portfolio/paper';
import {
  appendTradeLog,
  chainRows,
  loadPortfolioConfig,
  planRun,
  readTradeLog,
  replayBooks,
  verifyTradeLog,
  viewBooks,
  type RadarLike,
  type RunInputs,
  type TradeRow,
} from '../src/portfolio/paper';

const { cfg, sha256 } = loadPortfolioConfig(path.join(process.cwd(), 'config', 'portfolio.json'));
const RULES = { version: cfg.version, hash: sha256 };
const T0 = Date.parse('2026-12-05T20:00:00Z');

const tok = (mint: string, over: Partial<RadarLike> = {}): RadarLike => ({
  mint, symbol: mint, priceUsd: 1, liquidityUsd: 50_000, trendingRank: null, safetyConfidence: 80, opportunityConfidence: 80,
  presets: { balanced: { verdict: 'fail' } }, ...over,
});
const inputs = (radar: RadarLike[], over: Partial<RunInputs> = {}): RunInputs => ({
  nowMs: T0, radar, quotes: {}, watchExits: {}, exitStatus: {}, lastPriceAt: {}, ...over,
});
const run = (rows: TradeRow[], inp: RunInputs) => [...rows, ...chainRows(rows, planRun(rows, inp, cfg), RULES)];

test('portfolio: config is pf1 with $1,000, $100 stakes and a hash', () => {
  assert.equal(cfg.version, 'pf1');
  assert.equal(cfg.startUsd, 1000);
  assert.equal(cfg.stakeUsd, 100);
  assert.match(sha256, /^[0-9a-f]{64}$/);
});

test('portfolio: Guardian buys only a Balanced pass with enough data and a sell route; trending buys trending', () => {
  const radar = [
    tok('pass', { presets: { balanced: { verdict: 'pass' } } }),
    tok('lowconf', { presets: { balanced: { verdict: 'pass' } }, safetyConfidence: 40 }),
    tok('honeypot', { presets: { balanced: { verdict: 'pass' } } }),
    tok('trend', { trendingRank: 1 }),
  ];
  const rows = run([], inputs(radar, { exitStatus: { honeypot: 'NO_ROUTE' } }));
  const buys = (b: string) => rows.filter((r) => r.book === b && r.kind === 'buy').map((r) => r.mint);
  assert.deepEqual(buys('guardian'), ['pass']);
  assert.deepEqual(buys('trending'), ['trend']);
  const g = replayBooks(rows, cfg).guardian;
  assert.equal(g.cash, 900);
  assert.ok(Math.abs(g.open[0].qty - 98.5) < 1e-9); // $100 less 1.5% cost at $1
});

test('portfolio: one buy per token per book, at most maxOpen, never below the stake in cash', () => {
  const radar = Array.from({ length: 12 }, (_, i) => tok('t' + i, { trendingRank: i + 1 }));
  let rows = run([], inputs(radar));
  assert.equal(rows.filter((r) => r.book === 'trending').length, cfg.maxOpen);
  rows = run(rows, inputs(radar, { nowMs: T0 + 15 * 60_000 }));
  assert.equal(rows.filter((r) => r.book === 'trending').length, cfg.maxOpen);
});

test('portfolio: exits — stop loss, take profit, pool drop, Watch alert, time limit', () => {
  const radar = ['a', 'b', 'c', 'd', 'e'].map((m, i) => tok(m, { trendingRank: i + 1 }));
  let rows = run([], inputs(radar));
  const later = T0 + 60 * 60_000;
  rows = run(rows, inputs([], {
    nowMs: later,
    quotes: {
      a: { mint: 'a', symbol: 'a', priceUsd: 0.5, poolUsd: 50_000 },
      b: { mint: 'b', symbol: 'b', priceUsd: 2.5, poolUsd: 50_000 },
      c: { mint: 'c', symbol: 'c', priceUsd: 1.1, poolUsd: 10_000 },
      d: { mint: 'd', symbol: 'd', priceUsd: 1.0, poolUsd: 50_000 },
      e: { mint: 'e', symbol: 'e', priceUsd: 1.0, poolUsd: 50_000 },
    },
    watchExits: { d: [new Date(T0 + 30 * 60_000).toISOString()] },
  }));
  const sells = Object.fromEntries(rows.filter((r) => r.kind === 'sell').map((r) => [r.mint, r.reason]));
  assert.match(sells.a, /Stop loss/);
  assert.match(sells.b, /Take profit/);
  assert.match(sells.c, /Liquidity fell/);
  assert.match(sells.d, /Guardian Watch/);
  assert.equal(sells.e, undefined);
  rows = run(rows, inputs([], { nowMs: T0 + 25 * 3_600_000, quotes: { e: { mint: 'e', symbol: 'e', priceUsd: 1.0, poolUsd: 50_000 } } }));
  assert.match(rows[rows.length - 1].reason, /Time limit/);
  const b = rows.find((r) => r.mint === 'b' && r.kind === 'sell');
  assert.ok(b && Math.abs((b.pnlUsd ?? 0) - (98.5 * 2.5 * 0.985 - 100)) < 1e-9);
});

test('portfolio: no price for too long sells at the last known price, marked stale', () => {
  let rows = run([], inputs([tok('x', { trendingRank: 1 })]));
  rows = run(rows, inputs([], { nowMs: T0 + 3 * 3_600_000 }));
  const s = rows.find((r) => r.kind === 'sell');
  assert.ok(s && s.stale && /No price/.test(s.reason));
});

test('portfolio: the log is hash-chained, verifies, and refuses to append to a broken chain', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-'));
  const plan = planRun([], inputs([tok('t', { trendingRank: 1 })]), cfg);
  appendTradeLog(dir, [], plan, RULES);
  const rows = readTradeLog(dir);
  assert.equal(rows.length, 1);
  assert.ok(verifyTradeLog(rows));
  const bad = [{ ...rows[0], usd: 1 }];
  assert.equal(verifyTradeLog(bad), false);
  assert.throws(() => appendTradeLog(dir, bad, plan, RULES), /broken/);
});

test('portfolio: the view values open positions after the selling cost', () => {
  const rows = run([], inputs([tok('t', { trendingRank: 1 })]));
  const v = viewBooks(rows, cfg, () => 2);
  assert.ok(Math.abs(v.trending.equityUsd - (900 + 98.5 * 2 * 0.985)) < 1e-9);
  assert.equal(v.guardian.equityUsd, 1000);
  assert.equal(v.trending.closedCount, 0);
});

test('portfolio: after an exit, a later 80% price drop counts as a rug Guardian got out before', () => {
  const sell = { ts: '2026-12-05T10:00:00.000Z', book: 'guardian', kind: 'sell', mint: 'M1', symbol: 'AAA', priceUsd: 1, qty: 1, usd: 97, poolUsd: 50000, reason: 'Guardian Watch said get out', rulesVersion: 'pf1', rulesHash: 'h', prevHash: 'p', hash: 'x' } as const;
  const old = { ...sell, ts: '2026-12-04T10:00:00.000Z', mint: 'M0' };
  const t0 = Date.parse(sell.ts);
  let st = P.updateAfterExit({}, [old, sell], {}, t0 + 15 * 60_000);
  assert.equal(Object.keys(st).length, 1, 'a sell first seen after its window is left out');
  st = P.updateAfterExit(st, [sell], { M1: { mint: 'M1', symbol: 'AAA', priceUsd: 0.5, poolUsd: 40000 } }, t0 + 60 * 60_000);
  assert.equal(P.afterExitSummary(st).rugged, 0);
  st = P.updateAfterExit(st, [sell], { M1: { mint: 'M1', symbol: 'AAA', priceUsd: 0.15, poolUsd: 30000 } }, t0 + 2 * 3_600_000);
  st = P.updateAfterExit(st, [sell], {}, t0 + 7 * 3_600_000);
  const sum = P.afterExitSummary(st);
  assert.deepEqual([sum.rugged, sum.finished, sum.watching], [1, 1, 0]);
  assert.deepEqual(P.afterExitMints([sell], t0 + 3_600_000), ['M1']);
  const msg = P.exitAlertText([{ ...sell, pnlUsd: -3 }], (x) => String(x));
  assert.match(String(msg), /Guardian exited <b>AAA<\/b> \(-\$3\): Guardian Watch said get out/);
  assert.equal(P.exitAlertText([{ ...sell, book: 'trending' }], String), null);
});

const pf2 = loadPortfolioConfig(path.join(process.cwd(), P.PORTFOLIO_CONFIG_PATH));

test('portfolio pf2: new version, same money rules, guard hours set, pf1 file untouched', () => {
  assert.equal(pf2.cfg.version, 'pf2');
  assert.notEqual(pf2.sha256, sha256);
  assert.equal(pf2.cfg.stakeUsd, cfg.stakeUsd);
  assert.deepEqual(pf2.cfg.exit, cfg.exit);
  assert.equal(pf2.cfg.entry.guardian.skipWatchExitHours, 24);
  assert.equal(pf2.cfg.entry.guardian.skipAfterExitHours, 6);
  assert.ok((pf2.cfg as unknown as { changelog: string[] }).changelog.some((l) => l.startsWith('pf2')));
  assert.equal(cfg.entry.guardian.skipWatchExitHours, undefined);
});

test('portfolio pf2: no Guardian entry after a Watch get-out; the trending book still buys; pf1 unchanged', () => {
  const t = tok('QAU', { trendingRank: 3, presets: { balanced: { verdict: 'pass' } } });
  const inp = inputs([t], { watchExits: { QAU: [new Date(T0 - 60_000).toISOString()] } });
  const rows2 = planRun([], inp, pf2.cfg);
  assert.deepEqual(rows2.map((r) => r.book), ['trending']);
  assert.deepEqual(P.planSkips([], inp, pf2.cfg), [{ mint: 'QAU', symbol: 'QAU', reason: 'Watch says get out' }]);
  assert.deepEqual(planRun([], inp, cfg).map((r) => r.book).sort(), ['guardian', 'trending']);
  assert.deepEqual(P.planSkips([], inp, cfg), []);
});

test('portfolio pf2: an old or future Watch alert does not block; a fresh Guardian exit does', () => {
  const t = tok('OLD', { presets: { balanced: { verdict: 'pass' } } });
  const old = inputs([t], { watchExits: { OLD: [new Date(T0 - 25 * 3_600_000).toISOString(), new Date(T0 + 60_000).toISOString()] } });
  assert.equal(P.entryBlock(t, [], old, pf2.cfg), null);
  const sold = [{ ts: new Date(T0 - 2 * 3_600_000).toISOString(), book: 'guardian', kind: 'sell', mint: 'OLD' } as TradeRow];
  assert.equal(P.entryBlock(t, sold, inputs([t]), pf2.cfg), 'Guardian exited it in the last 6 hours');
  const longAgo = [{ ...sold[0], ts: new Date(T0 - 7 * 3_600_000).toISOString() }];
  assert.equal(P.entryBlock(t, longAgo, inputs([t]), pf2.cfg), null);
});
