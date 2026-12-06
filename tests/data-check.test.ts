import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { REPORT_RULES_PATH, badPriceWhy, loadReportRules, splitBadPrices } from '../src/report/data-check';
import { BOOKS_CONFIG_PATH, loadBooksConfig, summarizeBooks, type BookRow } from '../src/portfolio/strategy-books';

const rp = loadReportRules(path.join(process.cwd(), REPORT_RULES_PATH)).cfg;
const bk = loadBooksConfig(path.join(process.cwd(), BOOKS_CONFIG_PATH)).cfg;

test('rp1 config: three checks, round numbers, a changelog naming the trade that caused it', () => {
  assert.equal(rp.version, 'rp1');
  assert.deepEqual(rp.exclude, { minPoolVsStake: 1, maxSellBuyMultiple: 1000 });
  const raw = require(path.join(process.cwd(), REPORT_RULES_PATH)) as { changelog: string[] };
  assert.match(raw.changelog[0], /FRIDGE.*\$0\.02.*1,347,233%.*38 closed/);
});

test('bad price checks: missing or zero price, pool under the stake, sell over 1,000x the buy', () => {
  const ok = { priceUsd: 1, usd: 100, poolUsd: 5_000 };
  assert.equal(badPriceWhy(ok, { priceUsd: 3 }, rp), null);
  assert.equal(badPriceWhy(ok, { priceUsd: 1000 }, rp), null, 'exactly 1,000x still passes');
  assert.match(badPriceWhy(ok, { priceUsd: 1000.1 }, rp) ?? '', /1,000x the buy price/);
  assert.match(badPriceWhy({ ...ok, priceUsd: 0 }, { priceUsd: 1 }, rp) ?? '', /buy price missing/);
  assert.match(badPriceWhy(ok, { priceUsd: null }, rp) ?? '', /sell price missing/);
  assert.match(badPriceWhy({ ...ok, poolUsd: 0.0217 }, { priceUsd: 0.5 }, rp) ?? '', /pool held \$0\.022 at the buy, under the \$100 stake/);
  assert.equal(badPriceWhy({ ...ok, poolUsd: 100 }, { priceUsd: 0.5 }, rp), null, 'a pool of exactly the stake passes');
  assert.equal(badPriceWhy({ ...ok, poolUsd: null }, { priceUsd: 0.5 }, rp), null, 'unknown pool money is not a bad price');
  assert.match(badPriceWhy(undefined, { priceUsd: 1 }, rp) ?? '', /no buy row/);
  const s = splitBadPrices([{ symbol: 'X', mint: 'm', priceUsd: 2 }], () => ok, null);
  assert.deepEqual(s.excluded, [], 'no checks before rp1 is locked');
});

const base = { pool: 'p', reason: 'r', rulesVersion: 'bk1', rulesHash: 'h', prevHash: '0', hash: 'x' };
const buy = (mint: string, ts: string, priceUsd: number, poolUsd: number): BookRow =>
  ({ ...base, ts, book: 'all', kind: 'buy', mint, symbol: mint, priceUsd, qty: 100 / priceUsd, usd: 100, poolUsd }) as BookRow;
const close = (mint: string, entryAt: string, priceUsd: number, returnPct: number): BookRow =>
  ({ ...base, ts: '2026-12-06T13:00:00.000Z', book: 'all', kind: 'sell', part: 'close', mint, symbol: mint, priceUsd, qty: 1, usd: 100 + returnPct, poolUsd: 1, entryAt, returnPct, pnlUsd: returnPct }) as BookRow;

test('the FRIDGE trade from the 6 Dec log is left out of Buy all, and listed with its reason', () => {
  const rows = [
    buy('FRIDGE', '2026-12-06T12:01:02.399Z', 2.71938719e-11, 0.0217917276816856),
    close('FRIDGE', '2026-12-06T12:01:02.399Z', 0.00001472755416, 52544978.12433286),
    buy('ok', '2026-12-06T12:02:00.000Z', 0.01, 20_000),
    close('ok', '2026-12-06T12:02:00.000Z', 0.005, -51.5),
  ];
  const old = summarizeBooks(rows, bk, 0, Date.parse('2026-12-07T00:00:00Z')).find((b) => b.book === 'all');
  assert.equal(old?.closed, 2);
  assert.equal(old?.excluded, undefined);
  const now = summarizeBooks(rows, bk, 0, Date.parse('2026-12-07T00:00:00Z'), {}, rp).find((b) => b.book === 'all');
  assert.equal(now?.closed, 1);
  assert.equal(now?.meanPct, -51.5);
  assert.equal(now?.best?.symbol, 'ok');
  assert.deepEqual(now?.excluded?.map((e) => [e.symbol, e.why]), [['FRIDGE', 'pool held $0.022 at the buy, under the $100 stake']]);
});
