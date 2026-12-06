import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  appendBookLog,
  chainBookRows,
  entryCheck,
  loadBooksConfig,
  planBooks,
  readBookLog,
  replayBookLog,
  summarizeBooks,
  verifyBookLog,
  type BookInputs,
  type BookRadarRow,
  type BookRow,
  type Track,
} from '../src/portfolio/strategy-books';

const { cfg, sha256 } = loadBooksConfig(path.join(process.cwd(), 'config', 'books-bk1.json'));
const RULES = { version: cfg.version, hash: sha256 };
const T0 = Date.parse('2026-12-07T00:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const H = 3_600_000;

const tok = (mint: string, over: Partial<BookRadarRow> = {}): BookRadarRow => ({
  mint, symbol: mint, pool: `pool${mint}`, ts: iso(T0), priceUsd: 1, liquidityUsd: 50_000, trendingRank: null,
  safety: 90, safetyConfidence: 80, opportunityConfidence: 80, dangers: [], ageHours: 48, market: { buysH1: 100 }, ...over,
});

const inputs = (radar: BookRadarRow[], over: Partial<BookInputs> = {}): BookInputs => ({
  nowMs: T0,
  radar,
  quotes: {},
  watchExits: {},
  sellTests: Object.fromEntries(radar.map((t) => [t.mint, { status: 'OK', at: iso(T0 - 5 * 60_000), sizes: [{ usd: 1000, route: true, lossPct: 2 }] }])),
  realVolume: Object.fromEntries(radar.map((t) => [t.mint, { ts: iso(T0 - 5 * 60_000), label: 'Mostly real' }])),
  prevBuysH1: Object.fromEntries(radar.map((t) => [t.mint, { ts: iso(T0 - 15 * 60_000), buysH1: 50 }])),
  strategyBuys: [],
  ...over,
});

const run = (rows: BookRow[], track: Record<string, Track>, inp: BookInputs) => {
  const plan = planBooks(rows, track, inp, cfg);
  return { ...plan, all: [...rows, ...chainBookRows(rows, plan.rows, RULES)] };
};

test('bk1 config: B and C stakes, shared exits, 30-trade floor', () => {
  assert.equal(cfg.version, 'bk1');
  assert.equal(cfg.books.C.stakeUsd, 50);
  assert.equal(cfg.books.B.stakeUsd, 100);
  assert.equal(cfg.exit.stopLossPct, -40);
  assert.equal(cfg.exit.takeHalfPct, 50);
  assert.equal(cfg.exit.trailingPct, 25);
  assert.equal(cfg.report.minClosed, 30);
});

test('A buys an old Mostly-real token with a cheap $1k sell, and passes on the rest', () => {
  const inp = inputs([tok('old'), tok('young', { ageHours: 3 })]);
  assert.equal(entryCheck('A', inp.radar[0], inp, cfg).buy, true);
  assert.match(entryCheck('A', inp.radar[1], inp, cfg).why, /age 3\.0h/);
  const lossy = inputs([tok('old')], { sellTests: { old: { status: 'OK', at: iso(T0), sizes: [{ usd: 1000, route: true, lossPct: 7 }] } } });
  assert.match(entryCheck('A', lossy.radar[0], lossy, cfg).why, /loses 7\.0%/);
  const stale = inputs([tok('old')], { sellTests: { old: { status: 'OK', at: iso(T0 - 2 * H), sizes: [{ usd: 1000, route: true, lossPct: 1 }] } } });
  assert.match(entryCheck('A', stale.radar[0], stale, cfg).why, /no \$1000 sell test/);
});

test('common rules: danger, low confidence, fake volume and a missing danger record all block', () => {
  const t = tok('x', { ageHours: 48 });
  assert.match(entryCheck('A', { ...t, dangers: ['mintAuthorityActive'] }, inputs([t]), cfg).why, /danger: mintAuthorityActive/);
  assert.equal(entryCheck('A', { ...t, safetyConfidence: 40 }, inputs([t]), cfg).why, 'Not enough data');
  assert.equal(entryCheck('A', { ...t, dangers: null }, inputs([t]), cfg).why, 'dangers not recorded');
  assert.match(entryCheck('A', { ...t, safety: 45 }, inputs([t]), cfg).why, /Safety 45/);
  const fake = inputs([t], { realVolume: { x: { ts: iso(T0), label: 'Mostly fake' } } });
  assert.equal(entryCheck('A', t, fake, cfg).why, 'volume: Mostly fake');
  const mixed = inputs([t], { realVolume: { x: { ts: iso(T0), label: 'Mixed' } }, strategyBuys: [{ mint: 'x', checkAt: iso(T0 - 10 * 60_000), validUntil: iso(T0 + H) }] });
  assert.equal(entryCheck('A', t, mixed, cfg).buy, false, 'A wants Mostly real');
  assert.equal(entryCheck('B', t, mixed, cfg).buy, true, 'B takes Mixed');
});

test('B buys only on a still-valid BUY NOW; C needs young, Mostly real and rising buys', () => {
  const t = tok('m', { ageHours: 5 });
  assert.equal(entryCheck('B', t, inputs([t]), cfg).buy, false);
  const expired = inputs([t], { strategyBuys: [{ mint: 'm', checkAt: iso(T0 - 3 * H), validUntil: iso(T0 - H) }] });
  assert.equal(entryCheck('B', t, expired, cfg).buy, false);
  assert.equal(entryCheck('C', t, inputs([t]), cfg).buy, true);
  const flat = inputs([t], { prevBuysH1: { m: { ts: iso(T0 - 15 * 60_000), buysH1: 100 } } });
  assert.match(entryCheck('C', t, flat, cfg).why, /not above 100/);
  const old = inputs([t], { prevBuysH1: { m: { ts: iso(T0 - 2 * H), buysH1: 10 } } });
  assert.equal(entryCheck('C', t, old, cfg).why, 'no earlier buys read to compare');
});

test('one run: each book buys once per token; C stakes $50; controls buy too; one check row per token', () => {
  const young = tok('y', { ageHours: 5, trendingRank: 2 });
  const r = run([], {}, inputs([tok('o'), young]));
  const buys = r.rows.filter((x) => x.kind === 'buy');
  assert.deepEqual(buys.filter((x) => x.book === 'A').map((x) => x.mint), ['o']);
  assert.deepEqual(buys.filter((x) => x.book === 'C').map((x) => [x.mint, x.usd]), [['y', 50]]);
  assert.equal(buys.filter((x) => x.book === 'B').length, 0);
  assert.equal(buys.filter((x) => x.book === 'all').length, 2);
  assert.deepEqual(buys.filter((x) => x.book === 'trending').map((x) => x.mint), ['y']);
  assert.equal(r.checks.length, 2);
  assert.equal(r.checks.find((c) => c.mint === 'o')?.A, 'BUY');
  const again = run(r.all, r.track, inputs([tok('o'), young], { nowMs: T0 + 15 * 60_000 }));
  assert.equal(again.rows.filter((x) => x.kind === 'buy').length, 0);
});

test('exits: half at +50%, trailing 25% from the high, stop loss -40%; return counts both sells', () => {
  let r = run([], {}, inputs([tok('o')]));
  const at = (ms: number, price: number, pool = 50_000) => inputs([], { nowMs: ms, quotes: { o: { mint: 'o', priceUsd: price, poolUsd: pool } } });
  r = run(r.all, r.track, at(T0 + H, 1.6));
  const half = r.rows.filter((x) => x.book === 'A');
  assert.equal(half.length, 1);
  assert.equal(half[0].part, 'half');
  r = run(r.all, r.track, at(T0 + 2 * H, 2.0));
  assert.equal(r.rows.filter((x) => x.book === 'A').length, 0, 'new high, keep the rest');
  r = run(r.all, r.track, at(T0 + 3 * H, 1.45));
  const close = r.rows.find((x) => x.book === 'A');
  assert.equal(close?.part, 'close');
  assert.match(close?.reason ?? '', /Trailing stop/);
  assert.equal(close?.peakUsd, 2.0);
  // 0.5 * 0.985 * 1.6 * 0.985 + 0.5 * 0.985 * 1.45 * 0.985 = 1.4796… of a 1.0 stake
  assert.ok(Math.abs((close?.returnPct ?? 0) - 47.97) < 0.1, String(close?.returnPct));

  let s = run([], {}, inputs([tok('o')]));
  s = run(s.all, s.track, at(T0 + H, 0.55));
  const sl = s.rows.find((x) => x.book === 'A');
  assert.match(sl?.reason ?? '', /Stop loss/);
});

test('rug: a sold position keeps being read until 6 hours after the buy', () => {
  const at = (ms: number, price: number, pool = 50_000) => inputs([], { nowMs: ms, quotes: { o: { mint: 'o', priceUsd: price, poolUsd: pool } } });
  let r = run([], {}, inputs([tok('o')]));
  r = run(r.all, r.track, at(T0 + H, 0.5));
  const close = r.rows.find((x) => x.book === 'A');
  assert.equal(close?.rug, null, 'not decided at the sale');
  r = run(r.all, r.track, at(T0 + 2 * H, 0.1));
  assert.equal(r.closedRugs[`A|o|${iso(T0)}`], true);
  const s = summarizeBooks(r.all, cfg, 0, T0 + 10 * H, r.closedRugs).find((x) => x.book === 'A');
  assert.equal(s?.rugs, 1);
  assert.equal(s?.tooEarly, true);

  let q = run([], {}, inputs([tok('o')]));
  q = run(q.all, q.track, at(T0 + H, 0.5));
  q = run(q.all, q.track, at(T0 + 7 * H, 0.45));
  assert.equal(q.closedRugs[`A|o|${iso(T0)}`], false);
});

test('Watch says get out closes a position; stale price closes after 2 hours', () => {
  let r = run([], {}, inputs([tok('o')]));
  const w = run(r.all, r.track, inputs([], { nowMs: T0 + H, quotes: { o: { mint: 'o', priceUsd: 1.1, poolUsd: 50_000 } }, watchExits: { o: [iso(T0 + 30 * 60_000)] } }));
  assert.equal(w.rows.find((x) => x.book === 'A')?.reason, 'Watch says get out');
  r = run(r.all, r.track, inputs([], { nowMs: T0 + 3 * H }));
  const st = r.rows.find((x) => x.book === 'A');
  assert.equal(st?.stale, true);
});

test('log: chained, verified, replayed; a tampered row breaks the chain', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'books-'));
  const plan = planBooks([], {}, inputs([tok('o')]), cfg);
  appendBookLog(dir, [], plan.rows, RULES);
  const rows = readBookLog(dir);
  assert.equal(verifyBookLog(rows), true);
  assert.equal(replayBookLog(rows, cfg).A.cash, 900);
  const bad = rows.map((x, i) => (i === 0 ? { ...x, usd: 1 } : x));
  assert.equal(verifyBookLog(bad), false);
});
