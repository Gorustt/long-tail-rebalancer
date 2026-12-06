import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PC = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'pnlcard.js')) as any;

test('pnl card: prices and time held read like trader screens', () => {
  assert.equal(PC.priceText(0.0000157), '$0.0₄157');
  assert.equal(PC.priceText(0.0005), '$0.0₃5');
  assert.equal(PC.priceText(0.0123), '$0.0123');
  assert.equal(PC.priceText(1234.5), '$1,234.50');
  assert.equal(PC.priceText(null), '—');
  const t = Date.parse('2026-12-06T08:00:00Z');
  assert.equal(PC.heldText('2026-12-06T07:15:00Z', t), '45m');
  assert.equal(PC.heldText('2026-12-06T04:48:00Z', t), '3h 12m');
  assert.equal(PC.heldText('2026-12-04T04:00:00Z', t), '2d 4h');
  assert.equal(PC.heldText(undefined, t), '—');
  assert.equal(PC.pctText(-3.47), '−3.47%');
  assert.equal(PC.pctText(152.4), '+152%');
});

test('pnl card: the model shows Agent trade or My trade, the big PnL and four facts', () => {
  const now = Date.parse('2026-12-06T08:00:00Z');
  const g = PC.model({ book: 'guardian', sym: 'QI', name: 'Quantum Intelligence', pnlPct: -3.47, pnlUsd: -3.47, entryPrice: 0.0005, priceUsd: 0.00049, investedUsd: 100, since: '2026-12-06T00:33:45Z' }, now);
  assert.equal(g.label, 'Agent trade');
  assert.equal(g.pct, '−3.47%');
  assert.equal(g.usd, '−$3.47');
  assert.equal(g.up, false);
  assert.deepEqual(g.rows, [['Entry', '$0.0₃5'], ['Now', '$0.0₃49'], ['Invested', '$100.00'], ['Held', '7h 26m']]);
  const w = PC.model({ book: 'wallet', sym: 'MSTR', name: 'MSTR', pnlPct: null, pnlUsd: 524.5 }, now);
  assert.equal(w.label, 'My trade');
  assert.equal(w.name, '', 'no name line when it repeats the ticker');
  assert.equal(w.pct, '+$524.50', 'no PnL % (came in by transfer): the $ PnL is the big number');
  assert.equal(w.usd, 'PNL in $');
  assert.equal(PC.model({ sym: 'X', pnlUsd: null }, now), null);
  const v = PC.viewHtml({ ...g, sym: '<b>QI</b>' }, 'data:image/png;base64,AA');
  assert.match(v, /data-ps="save">Save image/);
  assert.match(v, /data-ps="x">Share to X/);
  assert.ok(!v.includes('<b>QI</b>'));
  assert.equal(PC.shareUrl('QI −3%'), 'https://twitter.com/intent/tweet?text=QI%20%E2%88%923%25&url=https%3A%2F%2Fgorustt.github.io%2Flong-tail-rebalancer%2F');
});
