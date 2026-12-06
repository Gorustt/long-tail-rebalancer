import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import * as fs from 'fs';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PS = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'position.js')) as any;
const M = '8TiMkgvsrat9tM2esko8zVTt99LZLpefUM4SnZaziXaQ';

test('position: the exit plan, fees and limits match the locked portfolio config', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config', 'portfolio-pf3.json'), 'utf8'));
  assert.equal(cfg.version, 'pf3');
  assert.equal(PS.COST_PCT, cfg.costPctPerSide);
  assert.equal(PS.MAX_OPEN, cfg.maxOpen);
  for (const k of ['takeHalfPct', 'halfShare', 'trailingPct', 'stopLossPct', 'poolDropPct', 'maxHoldHours']) assert.equal(PS.EXIT[k], cfg.exit[k], k);
  assert.equal(PS.EXIT.takeProfitPct, undefined, 'the +100% take profit was dropped in pf3');
  assert.match(PS.exitPlan(), /sells half at \+50% and the rest on a 25% trailing stop from the high\. It sells all at −40% \(stop loss\), if liquidity falls 50%/);
  assert.doesNotMatch(PS.exitPlan(), /100%/);
});

test('position: a Guardian position shows invested, balance and PNL from the book', () => {
  const o = { mint: M, symbol: 'QI', entryAt: '2026-12-06T00:33:45.019Z', entryPrice: 0.0005, priceUsd: 0.00049, valueUsd: 96.53, pnlPct: -3.47 };
  const p = PS.fromGuardian(o, 100, { sym: 'QI', name: 'Quantum Intelligence', mc: 3_320_000 });
  assert.equal(p.qty, 197000, '$100 less 1.5% at $0.0005');
  assert.equal(p.investedUsd, 100);
  assert.equal(p.soldUsd, 0);
  assert.equal(p.buys, 1);
  assert.equal(p.sells, 0);
  assert.equal(p.pnlUsd, -3.47);
  assert.equal(PS.fromGuardian({ ...o, entryPrice: 0 }, 100, null), null);
  // After the half sale: what is left plus the cash the half took out.
  const half = PS.fromGuardian({ ...o, priceUsd: 0.0008, qty: 98500, valueUsd: 77.62, soldUsd: 82.73, pnlPct: 60.35 }, 100, null);
  assert.equal(half.qty, 98500);
  assert.equal(half.soldUsd, 82.73);
  assert.equal(half.sells, 1);
  assert.equal(half.pnlUsd, 60.35);
  const h = PS.sheetHtml(p, { avatar: '<span class="av">QI</span>' });
  assert.match(h, /Open position/);
  assert.match(h, /\$3\.32M/);
  assert.match(h, /Balance \(197\.00K QI\)/);
  assert.match(h, /−\$3\.47/);
  assert.match(h, /−3\.47%/);
  assert.match(h, /Invested \/ Sold<\/small><b class="mono">\$100\.00 \/ \$0\.00/);
  assert.match(h, /Share PNL/);
  assert.match(h, /data-ps="open"/);
  assert.match(h, /sells half at \+50%.*25% trailing stop/, 'Guardian positions show the exit plan');
  assert.ok(!/data-ps="sell"/.test(h), 'the 25/50/100 row shows only after Sell position');
  const open = PS.sheetHtml(p, { open: true, busy: 'sell:50' });
  assert.match(open, /data-ps="sell" data-pct="25" disabled>Sell 25%/);
  assert.match(open, /Quoting…/);
  assert.match(open, /Simulated sell/);
  assert.ok(!PS.sheetHtml({ ...p, book: 'wallet' }, {}).includes('take profit'), 'no exit plan on your own wallet');
  assert.ok(!PS.sheetHtml({ ...p, sym: '<b>x</b>' }, {}).includes('<b>x</b>'));
});

test('position: sell sizes in raw units, and the simulated toast takes fees off', () => {
  assert.equal(PS.sellRaw(197000, 6, 50), '98500000000');
  assert.equal(PS.sellRaw(197000, 6, 100), '197000000000');
  assert.equal(PS.sellRaw(197000, 6, 33), null);
  assert.equal(PS.sellRaw(197000, null, 50), null);
  assert.equal(PS.sellRaw(0.0000001, 0, 25), null);
  assert.equal(PS.sellText({ usd: 48.84, impactPct: 0.4 }, 50, 'QI'), 'Simulated: selling 50% of QI gets about $48.11 after $0.73 fees (price impact 0.4%). Nothing traded.');
  assert.equal(PS.sellText({ usd: 0 }, 50, 'QI'), null);
  assert.match(PS.shareText({ sym: 'QI', pnlPct: -3.47, pnlUsd: -3.47, investedUsd: 100 }), /^Guardian AI paper trade: QI −3\.47% \(−\$3\.47\) on \$100\.00 invested\. Simulation only/);
});

test('position: a real-wallet token adds up its buys and sells from CoinGecko wallet trades', () => {
  const W = '4xbeoxDPTUeiaAvt5afxNtLHPYqUW7Xb3X4sK8sMvCqQ';
  const h = { mint: M, symbol: 'MSTR', name: 'Musk Strategy', imageUrl: null, mc: 25_904, valueUsd: 1500, priceUsd: 0.0000254, balance: 59125561.845208, balanceRaw: '59125561845208', decimals: 6 };
  const loading = PS.fromWallet(h, null);
  assert.equal(loading.loading, true);
  assert.equal(loading.pnlUsd, null);
  assert.match(PS.sheetHtml(loading, {}), /Reading this wallet's trades in MSTR/);
  const trades = [
    { attributes: { kind: 'buy', from_token_address: 'SOL', to_token_address: M, volume_in_usd: '1000', to_token_amount: '40000000', block_timestamp: '2026-12-06T02:57:00Z' } },
    { attributes: { kind: 'buy', from_token_address: 'SOL', to_token_address: M, volume_in_usd: '300.5', to_token_amount: '10000000', block_timestamp: '2026-12-05T22:10:00Z' } },
    { attributes: { kind: 'sell', from_token_address: M, to_token_address: 'SOL', volume_in_usd: '325' } },
    { attributes: { kind: 'buy', from_token_address: 'SOL', to_token_address: 'OTHER', volume_in_usd: '99' } },
  ];
  const p = PS.fromWallet(h, trades, true);
  assert.equal(p.book, 'wallet');
  assert.equal(p.buys, 2);
  assert.equal(p.sells, 1);
  assert.equal(p.investedUsd, 1300.5);
  assert.equal(p.soldUsd, 325);
  assert.equal(p.pnlUsd, 524.5, '1500 held + 325 sold - 1300.50 in');
  assert.equal(p.entryPrice, 1300.5 / 50_000_000, 'average price paid on the buys');
  assert.equal(p.since, '2026-12-05T22:10:00.000Z', 'held since the first buy');
  assert.equal(p.pnlPct, 40.33);
  const html = PS.sheetHtml(p, { open: true });
  assert.match(html, /\+\$524\.50/);
  assert.match(html, /Your real wallet, read only/);
  assert.match(html, /latest 300 trades/);
  assert.match(html, /your wallet stays as it is/);
  assert.ok(!html.includes('take profit'), 'Guardian\'s exit plan is only on Guardian tokens');
  // Came in by transfer: nothing invested, no PNL %.
  const gift = PS.fromWallet(h, []);
  assert.equal(gift.investedUsd, 0);
  assert.equal(gift.pnlPct, null);
  assert.match(PS.sheetHtml(gift, {}), /came in by transfer/);
  assert.match(PS.sheetHtml(PS.fromWallet(h, false), {}), /Could not read this wallet's trades/);
  assert.match(PS.shareText(p), /^MSTR PNL \+\$524\.50 \(\+40\.33%\)/);
  // Exact raw shares of the balance for the simulated sell.
  assert.equal(PS.sellRawOf('59125561845208', 25), '14781390461302');
  assert.equal(PS.sellRawOf('59125561845208', 100), '59125561845208');
  assert.equal(PS.sellRawOf('3', 25), null);
  assert.equal(PS.sellRawOf('12x', 50), null);
  assert.equal(PS.sellRawOf('100', 33), null);
  void W;
});
