import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const P = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'practice.js')) as any;

const M = '8TiMkgvsrat9tM2esko8zVTt99LZLpefUM4SnZaziXaQ';
const M2 = 'So11111111111111111111111111111111111111112';
const NOW = '2026-12-06T07:00:00.000Z';

// $100 buys 1,000,000 tokens (6 decimals) at $0.0001 each, 0.5% under spot.
const buyQ = { side: 'buy', mint: M, inRaw: '100000000', outRaw: '1000000000000', decimals: 6, priceUsd: 0.0001005, usd: 100, impactPct: 0.5 };

test('practice: a new book is $1,000 of cash; a broken save starts over', () => {
  const b = P.newBook(NOW);
  assert.equal(b.cashUsd, 1000);
  assert.deepEqual(b.pos, {});
  assert.equal(P.parse('not json', NOW).cashUsd, 1000);
  assert.equal(P.parse(JSON.stringify({ v: 1, cashUsd: -5, pos: {}, log: [] }), NOW).cashUsd, 1000);
  const odd = P.parse(JSON.stringify({ v: 1, cashUsd: 900, pos: { [M]: { raw: '12x', dec: 6, costUsd: 100 }, bad: { raw: '1', dec: 6, costUsd: 1 } }, log: [] }), NOW);
  assert.equal(odd.cashUsd, 900);
  assert.deepEqual(odd.pos, {}, 'odd positions are dropped');
});

test('practice: a buy fills at the quote less the 1.5% cost and never touches the old book', () => {
  const b = P.newBook(NOW);
  const r = P.applyBuy(b, buyQ, 'QI', NOW);
  assert.equal(r.ok, true);
  assert.equal(b.cashUsd, 1000, 'pure: the given book is unchanged');
  assert.equal(r.book.cashUsd, 900);
  assert.equal(r.book.pos[M].raw, '985000000000', '1.5% off the tokens received');
  assert.equal(r.book.pos[M].costUsd, 100);
  assert.equal(r.trade.feeUsd, 1.5);
  assert.match(P.tradeText(r.trade), /^Bought \$100\.00 of QI \(price impact 0\.5%, fees \$1\.50\)\. Practice money\.$/);
  // Adding to the same token sums raw units and cost.
  const r2 = P.applyBuy(r.book, buyQ, 'QI', NOW);
  assert.equal(r2.book.pos[M].raw, '1970000000000');
  assert.equal(r2.book.pos[M].costUsd, 200);
  // Not enough cash, no decimals, a bad quote.
  assert.equal(P.applyBuy({ ...b, cashUsd: 50 }, buyQ, 'QI', NOW).ok, false);
  assert.equal(P.applyBuy(b, { ...buyQ, decimals: null }, 'QI', NOW).ok, false);
  assert.equal(P.applyBuy(b, { ...buyQ, outRaw: '0' }, 'QI', NOW).ok, false);
});

test('practice: sell 25/50/100% in raw units, P/L against the share of cost sold', () => {
  const b = P.applyBuy(P.newBook(NOW), buyQ, 'QI', NOW).book;
  const raw = b.pos[M].raw;
  assert.equal(P.sellRaw(raw, 25), '246250000000');
  assert.equal(P.sellRaw(raw, 50), '492500000000');
  assert.equal(P.sellRaw(raw, 100), raw);
  assert.equal(P.sellRaw(raw, 33), null, 'only 25, 50 or 100');
  assert.equal(P.sellRaw('1', 25), null, 'nothing left to sell after rounding');
  // Sell half for $60 of USDC: $0.90 fees, $59.10 cash, cost $50, P/L +$9.10.
  const half = P.applySell(b, { side: 'sell', mint: M, inRaw: P.sellRaw(raw, 50), outRaw: '60000000', usd: 60, priceUsd: 0.000122, impactPct: 0.3 }, NOW);
  assert.equal(half.ok, true);
  assert.equal(half.book.cashUsd, 959.1);
  assert.equal(half.book.pos[M].raw, '492500000000');
  assert.equal(half.book.pos[M].costUsd, 50);
  assert.equal(half.trade.pnlUsd, 9.1);
  assert.equal(half.trade.pct, 50);
  assert.match(P.tradeText(half.trade), /^Sold 50% of QI for \$59\.10, \+\$9\.10 \(price impact 0\.3%, fees \$0\.90\)/);
  // Sell the rest at a loss; the position closes.
  const all = P.applySell(half.book, { side: 'sell', mint: M, inRaw: half.book.pos[M].raw, outRaw: '20000000', usd: 20, impactPct: 2 }, NOW);
  assert.equal(all.book.pos[M], undefined);
  assert.equal(all.trade.pnlUsd, -30.3);
  assert.equal(all.book.log.length, 3);
  // More than held is refused.
  assert.equal(P.applySell(b, { side: 'sell', mint: M, inRaw: '9' + raw, usd: 1 }, NOW).ok, false);
  assert.equal(P.applySell(b, { side: 'sell', mint: M2, inRaw: '1', usd: 1 }, NOW).ok, false);
});

test('practice: value at the radar price, else the last price seen; total and change from $1,000', () => {
  const b = P.applyBuy(P.newBook(NOW), buyQ, 'QI', NOW).book;
  const live = P.valueOf(b, { [M]: 0.0002 });
  assert.equal(live.rows[0].valueUsd, 197);
  assert.equal(live.rows[0].pnlUsd, 97);
  assert.equal(live.totalUsd, 1097);
  assert.equal(live.changePct, 9.7);
  const stale = P.valueOf(b, {});
  assert.equal(stale.rows[0].priceLive, false);
  assert.equal(stale.rows[0].valueUsd, 98.99, 'last price from the buy quote');
});

test('practice: Try a $100 buy picks the top trending Entry OK, else Wait, never Avoid', () => {
  const list = [
    { mint: M2, sym: 'AAA', label: 'Avoid', rank: 1 },
    { mint: M, sym: 'QI', label: 'Wait', rank: 2 },
    { mint: 'BURNBURNBURNBURNBURNBURNBURNBURNBURN11111', sym: 'OK', label: 'Entry OK', rank: 5 },
    { mint: 'J7Nu5SMCzGKG1FaqswKpxQ1DNzjWqQCXnhyXpq8YMuBG', sym: 'NR', label: 'Entry OK', rank: null },
  ];
  assert.equal(P.pickTry(list).sym, 'OK');
  assert.equal(P.pickTry(list.filter((t) => t.label !== 'Entry OK')).sym, 'QI');
  assert.equal(P.pickTry([list[0]]), null);
});

test('practice: the card escapes names and shows the try button, positions and sell buttons', () => {
  let b = P.newBook(NOW);
  const empty = P.html(b, P.valueOf(b, {}), { mint: M, sym: '<b>QI</b>', label: 'Entry OK' }, null);
  assert.match(empty, /Try a \$100 buy of &lt;b&gt;QI&lt;\/b&gt;/);
  assert.ok(!empty.includes('<b>QI</b>'));
  assert.match(empty, /\$1,000\.00/);
  assert.match(empty, /No position yet/);
  b = P.applyBuy(b, buyQ, 'QI', NOW).book;
  const held = P.html(b, P.valueOf(b, { [M]: 0.0001 }), null, null);
  assert.match(held, /data-pt="sell" data-mint="8TiM[^"]+" data-pct="25"/);
  assert.match(held, /Sell 100%/);
  assert.match(held, /My trades \(1\)/);
  const busy = P.html(b, P.valueOf(b, {}), null, 'sell:' + M + ':50');
  assert.match(busy, /Quoting…/);
  assert.match(busy, /disabled/);
  assert.match(P.buyChips(M, 'QI', { ...P.newBook(NOW), cashUsd: 60 }, null, { state: 'on' }), /data-usd="100" data-sym="QI" disabled/, 'a buy bigger than cash is off');
});

test('practice brakes: max per trade, max open tokens, pause, and the daily loss limit with resume', () => {
  let b = P.newBook(NOW);
  assert.deepEqual(b.rails, { maxTradeUsd: 100, maxOpen: 5, dailyLossUsd: 100, paused: false, resumeDay: null });
  assert.equal(P.checkBuy(b, M, 100, NOW, 0), null);
  b = P.setRail(b, 'maxTradeUsd', 50);
  assert.match(P.checkBuy(b, M, 100, NOW, 0), /Over your max per trade \(\$50\)/);
  assert.equal(P.setRail(b, 'maxTradeUsd', 77), b, 'a value not offered is ignored');
  b = P.setRail(b, 'maxOpen', 3);
  for (const m of ['A', 'B', 'C']) b.pos[m.repeat(32)] = { mint: m.repeat(32), sym: m, raw: '1', dec: 0, costUsd: 1, boughtAt: NOW, lastPrice: 1, lastAt: NOW };
  assert.match(P.checkBuy(b, M, 25, NOW, 0), /already hold 3 tokens/);
  assert.equal(P.checkBuy(b, 'A'.repeat(32), 25, NOW, 0), null, 'adding to a token you hold is fine');
  b = P.setRail(b, 'paused', true);
  assert.equal(P.brakeState(b, NOW, 0), 'paused');
  assert.match(P.checkBuy(b, 'A'.repeat(32), 25, NOW, 0), /^Paused/);
  b = P.setRail(b, 'paused', false);
  // Two losing sells today: -$60 and -$45 = -$105, over the $100 limit.
  b.log = [
    { at: '2026-12-06T05:00:00.000Z', side: 'sell', pnlUsd: -60 },
    { at: '2026-12-06T06:00:00.000Z', side: 'sell', pnlUsd: -45 },
    { at: '2026-12-05T06:00:00.000Z', side: 'sell', pnlUsd: -500 },
  ];
  assert.equal(P.pnlToday(b, NOW, 0), -105);
  assert.equal(P.brakeState(b, NOW, 0), 'halted');
  assert.match(P.checkBuy(b, 'A'.repeat(32), 25, NOW, 0), /Daily loss limit hit \(−\$105\.00 today, limit \$100\)/);
  // In Jakarta (UTC+7) 05:00Z and 06:00Z are still 6 Dec; 5 Dec 06:00Z is 5 Dec 13:00.
  assert.equal(P.pnlToday(b, NOW, 420), -105);
  const resumed = P.setRail(b, 'resume', true, NOW, 0);
  assert.equal(P.brakeState(resumed, NOW, 0), 'on');
  assert.equal(P.brakeState(resumed, '2026-12-07T07:00:00.000Z', 0), 'on', 'a new day starts clean');
  const blocked = P.logBlocked(b, M, 'QI', 25, 'Paused', NOW);
  assert.equal(blocked.log[0].side, 'blocked');
  const card = P.html(blocked, P.valueOf(blocked, {}), null, null, { state: 'halted', pnlToday: -105 });
  assert.match(card, /Daily loss limit hit\. Buys are off until you resume\. <button type="button" class="lnk" data-pt="resume">Resume for today/);
  assert.match(card, /Blocked: buy \$25\.00 of QI/);
  assert.match(card, /sold today −\$105\.00/);
  // Saved brakes survive a reload; odd values fall back to the defaults.
  const back = P.parse(JSON.stringify({ ...P.newBook(NOW), rails: { maxTradeUsd: 25, maxOpen: 99, paused: true } }), NOW);
  assert.deepEqual(back.rails, { maxTradeUsd: 25, maxOpen: 5, dailyLossUsd: 100, paused: true, resumeDay: null });
  // Buy chips over the max per trade, or while paused, are off.
  assert.match(P.buyChips(M, 'QI', P.setRail(P.newBook(NOW), 'maxTradeUsd', 50), null, { state: 'on' }), /data-usd="100" data-sym="QI" disabled/);
  assert.match(P.buyChips(M, 'QI', P.newBook(NOW), null, { state: 'paused' }), /Paused in My portfolio/);
});
