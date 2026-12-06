import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { FILL_RULE_PATH, cantFillWhy, loadFillRule } from '../src/portfolio/fill-rule';
import { splitBadPrices } from '../src/report/data-check';
import { BOOKS_CONFIG_PATH, loadBooksConfig, summarizeBooks, type BookRow } from '../src/portfolio/strategy-books';

const fl = loadFillRule(path.join(process.cwd(), FILL_RULE_PATH)).cfg;
const bk = loadBooksConfig(path.join(process.cwd(), BOOKS_CONFIG_PATH)).cfg;

test('fl1 config: 20x the buy, changelog with the 6 Dec effect', () => {
  assert.equal(fl.version, 'fl1');
  assert.equal(fl.minPoolVsBuy, 20);
  const raw = require(path.join(process.cwd(), FILL_RULE_PATH)) as { changelog: string[] };
  assert.match(raw.changelog[0], /177 can't fill.*41 to 11/);
});

test("can't fill: pool under 20x the buy or unknown; exactly 20x fills; no rule passes all", () => {
  assert.equal(cantFillWhy(100, 2_000, fl), null);
  assert.equal(cantFillWhy(50, 1_000, fl), null);
  assert.match(cantFillWhy(100, 1_999, fl) ?? '', /can't fill: pool \$1,999, a \$100 buy needs \$2,000 \(20x\)/);
  assert.match(cantFillWhy(100, null, fl) ?? '', /pool liquidity unknown/);
  assert.match(cantFillWhy(25, 0.02, fl) ?? '', /pool \$0\.020/);
  assert.equal(cantFillWhy(100, null, null), null);
});

const base = { pool: 'p', reason: 'r', rulesVersion: 'bk1', rulesHash: 'h', prevHash: '0', hash: 'x' };
const buy = (mint: string, ts: string, poolUsd: number | null): BookRow =>
  ({ ...base, ts, book: 'all', kind: 'buy', mint, symbol: mint, priceUsd: 1, qty: 100, usd: 100, poolUsd }) as BookRow;
const close = (mint: string, entryAt: string, returnPct: number): BookRow =>
  ({ ...base, ts: '2026-12-06T13:00:00.000Z', book: 'all', kind: 'sell', part: 'close', mint, symbol: mint, priceUsd: 1 + returnPct / 100, qty: 1, usd: 100 + returnPct, poolUsd: 1, entryAt, returnPct, pnlUsd: returnPct }) as BookRow;

test("report: earlier trades that can't fill are left out and counted; median shows n", () => {
  const t = '2026-12-06T12:00:00.000Z';
  const rows = [buy('thin', t, 1_500), close('thin', t, -90), buy('nopool', t, null), close('nopool', t, -80), buy('ok', t, 50_000), close('ok', t, -20)];
  const to = Date.parse('2026-12-07T00:00:00Z');
  const before = summarizeBooks(rows, bk, 0, to).find((b) => b.book === 'all');
  assert.equal(before?.closed, 3);
  assert.equal(before?.median, '-80% (n=3)');
  assert.equal(before?.cantFillCount, undefined);
  const after = summarizeBooks(rows, bk, 0, to, {}, null, fl).find((b) => b.book === 'all');
  assert.equal(after?.closed, 1);
  assert.equal(after?.median, '-20% (n=1)');
  assert.equal(after?.cantFillCount, 2);
  assert.deepEqual(after?.excluded?.map((e) => e.symbol), ['thin', 'nopool']);
  assert.deepEqual(splitBadPrices([], () => undefined, null, null), { kept: [], excluded: [] });
});

test('main book: with fl1 locked, a trending token in a pool under 20x the $100 stake is not bought', async () => {
  const P = await import('../src/portfolio/paper');
  const pf = P.loadPortfolioConfig(path.join(process.cwd(), 'config', 'portfolio-pf3.json')).cfg;
  const tok = (mint: string, liquidityUsd: number | null, trendingRank: number): import('../src/portfolio/paper').RadarLike => ({
    mint, symbol: mint, priceUsd: 1, liquidityUsd, trendingRank, safetyConfidence: 80, opportunityConfidence: 80, presets: { balanced: { verdict: 'fail' } },
  });
  const inp = { nowMs: Date.parse('2026-12-06T14:00:00Z'), radar: [tok('deep', 2_000, 1), tok('thin', 1_999, 2), tok('none', null, 3)], quotes: {}, watchExits: {}, exitStatus: {}, lastPriceAt: {} };
  assert.deepEqual(P.planRun([], inp, pf).map((r) => r.mint), ['deep', 'thin', 'none'], 'fl1 not locked: all bought');
  assert.deepEqual(P.planRun([], { ...inp, fill: fl }, pf).map((r) => r.mint), ['deep']);
});
