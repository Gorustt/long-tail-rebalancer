import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { BOOK_S_CONFIG_PATH, BOOK_S_PREV_CONFIG_PATH, chainSRows, loadBookSConfig, pickSize, planBookS, summarizeS, verifySLog, type SInputs, type SRow } from '../src/portfolio/scout-book';
import { PORTFOLIO_CONFIG_PATH, loadPortfolioConfig } from '../src/portfolio/paper';
import type { ScoutRow } from '../src/scout/scout';
import type { Track } from '../src/portfolio/strategy-books';
import { buildScoutReport } from '../scripts/book-s';
import { SCOUT_CONFIG_PATH, loadScoutConfig } from '../src/scout/scout';

const { cfg, sha256 } = loadBookSConfig(path.join(process.cwd(), BOOK_S_PREV_CONFIG_PATH));
const bk21 = loadBookSConfig(path.join(process.cwd(), BOOK_S_CONFIG_PATH)).cfg;
const RULES = { version: cfg.version, hash: sha256 };
const T0 = Date.parse('2026-12-07T12:00:00Z');
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

const sig = (mint: string, ms = T0, type: ScoutRow['type'] = 'retest'): ScoutRow => ({
  ts: iso(ms), kind: 'signal', type, mint, symbol: mint, pool: `pool${mint}`, priceUsd: 1, liquidityUsd: 50_000, reason: 'Looks good',
  rulesVersion: 'sc1', rulesHash: 'h', prevHash: '0', hash: `sig-${mint}-${ms}`,
});
const tests = (...xs: [number, number | null, boolean?][]) => xs.map(([usd, lossPct, route = true]) => ({ usd, route, lossPct }));

const inputs = (over: Partial<SInputs> = {}): SInputs => ({
  nowMs: T0,
  signals: [sig('a')],
  quotes: { a: { priceUsd: 1, poolUsd: 50_000 } },
  watchExits: {},
  sellTests: {},
  sizeTests: { a: tests([100, 2]) },
  ...over,
});

function run(rows: SRow[], track: Record<string, Track>, inp: SInputs) {
  const plan = planBookS(rows, track, inp, cfg);
  return { plan, all: [...rows, ...chainSRows(rows, plan.rows, RULES)] };
}

test('bk2 config: $1,000, $100 → $50 → $25 under 5% loss, exits identical to the main book pf3', () => {
  assert.equal(cfg.version, 'bk2');
  assert.equal(cfg.startUsd, 1000);
  assert.deepEqual(cfg.size.sellTestSizesUsd, [100, 50, 25]);
  assert.equal(cfg.size.maxLossPct, 5);
  const pf3 = loadPortfolioConfig(path.join(process.cwd(), PORTFOLIO_CONFIG_PATH)).cfg;
  assert.equal(pf3.version, 'pf3');
  for (const k of ['stopLossPct', 'takeHalfPct', 'halfShare', 'trailingPct', 'poolDropPct', 'maxHoldHours', 'maxStaleHours'] as const) {
    assert.equal(cfg.exit[k], (pf3.exit as Record<string, unknown>)[k], k);
  }
});

test('size: the largest of $100, $50, $25 that sells back with under 5% loss; never a size in between', () => {
  assert.deepEqual(pickSize(tests([100, 3]), cfg), { usd: 100, lossPct: 3 });
  assert.deepEqual(pickSize(tests([100, 6], [50, 4.9]), cfg), { usd: 50, lossPct: 4.9 });
  assert.deepEqual(pickSize(tests([100, 9], [50, 5], [25, 4]), cfg), { usd: 25, lossPct: 4 });
  const none = pickSize(tests([100, 9], [50, 7], [25, 5]), cfg);
  assert.equal(none.usd, null);
  assert.match((none as { why: string }).why, /\$25 loses 5\.0%/);
  assert.equal((pickSize(tests([100, 9]), cfg) as { next?: number }).next, 50, 'asks for the $50 test next');
  assert.equal((pickSize([], cfg) as { next?: number }).next, 100);
  assert.deepEqual(pickSize(tests([100, null, false], [50, 2]), cfg), { usd: 50, lossPct: 2 });
});

test('buys only on a fresh Looks good, once per token, at the tested size', () => {
  let r = run([], {}, inputs({ signals: [sig('a'), sig('b'), sig('c', T0 - 30 * 60_000)], quotes: { a: { priceUsd: 1, poolUsd: 5e4 }, b: { priceUsd: 2, poolUsd: 5e4 }, c: { priceUsd: 1, poolUsd: 5e4 } }, sizeTests: { a: tests([100, 2]), b: tests([100, 8], [50, 3]), c: tests([100, 1]) } }));
  const buys = r.plan.rows.filter((x) => x.kind === 'buy');
  assert.deepEqual(buys.map((x) => [x.mint, x.usd]), [['a', 100], ['b', 50]], 'c: signal older than 20 minutes');
  assert.match(buys[0].reason, /Scout Retest Looks good; \$100 sells back with 2\.0% loss/);
  assert.equal(buys[0].signalHash, 'sig-a-' + T0);
  r = run(r.all, r.plan.track, inputs({ nowMs: T0 + 10 * 60_000, signals: [sig('a', T0 + 10 * 60_000, 'realTraders')] }));
  assert.equal(r.plan.rows.filter((x) => x.kind === 'buy').length, 0, 'one buy per token');
  const skip = run([], {}, inputs({ sizeTests: { a: tests([100, 9], [50, 8], [25, 6]) } }));
  assert.equal(skip.plan.rows.length, 0);
  assert.match(skip.plan.passed[0].why, /sell test/);
});

test('pf3 exits: half at +50%, the rest on a 25% trailing stop; return counts both sells', () => {
  let r = run([], {}, inputs());
  const at = (ms: number, price: number) => inputs({ nowMs: ms, signals: [], quotes: { a: { priceUsd: price, poolUsd: 50_000 } } });
  r = run(r.all, r.plan.track, at(T0 + H, 1.6));
  assert.equal(r.plan.rows[0].part, 'half');
  r = run(r.all, r.plan.track, at(T0 + 2 * H, 2.0));
  assert.equal(r.plan.rows.length, 0);
  r = run(r.all, r.plan.track, at(T0 + 3 * H, 1.45));
  const close = r.plan.rows[0];
  assert.equal(close.part, 'close');
  assert.match(close.reason, /Trailing stop/);
  assert.ok(Math.abs((close.returnPct ?? 0) - 47.97) < 0.1, String(close.returnPct));
  assert.equal(verifySLog(r.all), true);
  const s = summarizeS(r.all, cfg, 0, T0 + 4 * H);
  assert.equal(s.closed, 1);
  assert.equal(s.tooEarly, true);
});

test('daily report: Scout per type, deployer hold-backs, book S beside A, B, C only', () => {
  const sc = loadScoutConfig(path.join(process.cwd(), SCOUT_CONFIG_PATH));
  const rep = buildScoutReport(
    [sig('a')],
    [],
    { '2026-12-07': ['x', 'y'], '2026-12-06': ['x'] },
    { today: { books: [{ book: 'A' }, { book: 'trending' }] }, sinceStart: [{ book: 'B' }, { book: 'all' }, { book: 'C' }] },
    { cfg: sc.cfg, sha256: sc.sha256, lockAt: null },
    { cfg, sha256, lockAt: null },
    {},
    T0,
  );
  assert.equal(rep.scout.today.find((x) => x.type === 'retest')?.signals, 1);
  assert.deepEqual([rep.heldOnlyByDeployer.today, rep.heldOnlyByDeployer.sinceStart], [2, 2]);
  assert.deepEqual(rep.booksABC?.today.map((b) => b.book), ['A']);
  assert.deepEqual(rep.booksABC?.sinceStart.map((b) => b.book), ['B', 'C']);
  assert.equal(rep.bookS.sinceStart.book, 'S');
});

// The first book S run of 6 Dec: 8 signals, sizes and sell-test losses as logged.
const FIRST_RUN: [string, ScoutRow['type'], number, number][] = [
  ['FEPE', 'realTraders', 100, 1.08], ['RIC', 'newPair', 50, 4.56], ['PIG-1', 'newPair', 100, 4.53], ['mihao', 'realTraders', 100, 1.14],
  ['Pumpmas', 'newPair', 25, 4.58], ['CALLGUY', 'newPair', 100, 1.01], ['QAURA', 'realTraders', 100, 3.32], ['SI', 'newPair', 100, 1.87],
];
const firstRun = (): SInputs => {
  const loss = (usd: number, l: number): [number, number | null][] => (usd === 100 ? [[100, l]] : usd === 50 ? [[100, 6], [50, l]] : [[100, 7], [50, 6], [25, l]]);
  return inputs({
    signals: FIRST_RUN.map(([m, t]) => sig(m, T0, t)),
    quotes: Object.fromEntries(FIRST_RUN.map(([m]) => [m, { priceUsd: 1, poolUsd: 50_000 }])),
    sizeTests: Object.fromEntries(FIRST_RUN.map(([m, , usd, l]) => [m, tests(...loss(usd, l))])),
  });
};

test('bk2.1 config: 2 new buys a run, 6 open, $200 cash left; everything else as bk2', () => {
  assert.equal(bk21.version, 'bk2.1');
  assert.equal(bk21.maxOpen, 6);
  assert.equal(bk21.entry.maxNewPerRun, 2);
  assert.equal(bk21.entry.minCashAfterBuyUsd, 200);
  assert.deepEqual(bk21.size, cfg.size);
  assert.deepEqual(bk21.exit, cfg.exit);
  assert.deepEqual(bk21.entry.signalTypes, cfg.entry.signalTypes);
});

test('first run of 6 Dec: bk2 buys all 8 ($675); bk2.1 buys the two $100 buys with the lowest loss', () => {
  const old = planBookS([], {}, firstRun(), cfg).rows;
  assert.equal(old.length, 8);
  assert.equal(old.reduce((s, r) => s + r.usd, 0), 675);
  const plan = planBookS([], {}, firstRun(), bk21);
  assert.deepEqual(plan.rows.map((r) => [r.symbol, r.usd]), [['CALLGUY', 100], ['FEPE', 100]]);
  assert.equal(plan.passed.filter((p) => /2 new buys this run/.test(p.why)).length, 6);
});

test('bk2.1 keeps the 8 bk2 positions (no sale), buys nothing while 6 or more are open, and keeps $200 cash', () => {
  const rows = chainSRows([], planBookS([], {}, firstRun(), cfg).rows, RULES);
  const later = { ...firstRun(), nowMs: T0 + 15 * 60_000, signals: [sig('new1', T0 + 15 * 60_000, 'retest')], sizeTests: { new1: tests([100, 1]) }, quotes: { ...firstRun().quotes, new1: { priceUsd: 1, poolUsd: 50_000 } } };
  const plan = planBookS(rows, {}, later, bk21);
  assert.equal(plan.rows.length, 0, 'no sell and no buy');
  assert.match(plan.passed[0].why, /6 positions are open/);
  // 4 open, $325 cash: a $100 buy would leave $225, a second one $125, under $200.
  const four = chainSRows([], planBookS([], {}, { ...firstRun(), signals: firstRun().signals.slice(0, 4) }, cfg).rows, RULES);
  const cashLeft = 1000 - four.reduce((s, r) => s + r.usd, 0);
  assert.equal(cashLeft, 650);
  const two = ['x1', 'x2'];
  const inp = { ...later, signals: two.map((m) => sig(m, T0 + 15 * 60_000)), sizeTests: Object.fromEntries(two.map((m) => [m, tests([100, 1])])), quotes: { ...later.quotes, x1: { priceUsd: 1, poolUsd: 50_000 }, x2: { priceUsd: 1, poolUsd: 50_000 } } };
  assert.equal(planBookS(four, {}, inp, bk21).rows.length, 2, '$650 - $200 leaves room for both');
  const low = { ...bk21, entry: { ...bk21.entry, minCashAfterBuyUsd: 500 } };
  const p2 = planBookS(four, {}, inp, low);
  assert.equal(p2.rows.length, 1, '$650: one $100 buy leaves $550, a second would leave $450');
  assert.match(p2.passed[0].why, /less than \$500 cash would be left/);
});
