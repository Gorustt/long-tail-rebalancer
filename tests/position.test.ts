import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import * as fs from 'fs';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PS = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'position.js')) as any;
const M = '8TiMkgvsrat9tM2esko8zVTt99LZLpefUM4SnZaziXaQ';

test('position: the exit plan, fees and limits match the locked portfolio config', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config', 'portfolio.json'), 'utf8'));
  assert.equal(PS.COST_PCT, cfg.costPctPerSide);
  assert.equal(PS.MAX_OPEN, cfg.maxOpen);
  assert.equal(PS.EXIT.takeProfitPct, cfg.exit.takeProfitPct);
  assert.equal(PS.EXIT.stopLossPct, cfg.exit.stopLossPct);
  assert.equal(PS.EXIT.poolDropPct, cfg.exit.poolDropPct);
  assert.equal(PS.EXIT.maxHoldHours, cfg.exit.maxHoldHours);
  assert.match(PS.exitPlan(), /\+100% \(take profit\), at −40% \(stop loss\), if liquidity falls 50%/);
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
  const h = PS.sheetHtml(p, { avatar: '<span class="av">QI</span>' });
  assert.match(h, /Open position/);
  assert.match(h, /\$3\.32M/);
  assert.match(h, /Balance \(197\.00K QI\)/);
  assert.match(h, /−\$3\.47/);
  assert.match(h, /−3\.47%/);
  assert.match(h, /\$100\.00<\/span> \/ <span class="dn">\$0\.00/);
  assert.match(h, /Share PNL/);
  assert.match(h, /data-ps="open"/);
  assert.match(h, /take profit/, 'Guardian positions show the exit plan');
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
