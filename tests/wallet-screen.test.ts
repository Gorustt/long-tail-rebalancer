import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const W = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'wallet.js')) as {
  render: (w: unknown) => string;
  handoffLink: (bot: unknown, mint: unknown, usd?: unknown) => string | null;
  esc: (s: unknown) => string;
};

const MINT = 'So11111111111111111111111111111111111111112';

test('wallet: hand-over link carries mint and size, rejects bad input', () => {
  assert.equal(W.handoffLink('guardian_bot', MINT, '250'), `https://t.me/guardian_bot?start=watch_${MINT}_250`);
  assert.equal(W.handoffLink('guardian_bot', MINT, ''), `https://t.me/guardian_bot?start=watch_${MINT}`);
  assert.equal(W.handoffLink('guardian_bot', 'not-a-mint', '1'), null);
  assert.equal(W.handoffLink('bad bot', MINT), null);
  assert.equal(W.handoffLink(null, MINT), null);
});

test('wallet: token names are escaped', () => {
  const html = W.render({
    rulesVersion: 'w1',
    chainOk: true,
    targets: [{ mint: MINT, symbol: '<img src=x onerror=alert(1)>', level: 'EXIT', signals: [{ code: 'X', detail: '<b>x</b>' }], notChecked: [] }],
    alerts: [],
    anchors: [],
  });
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img'));
  assert.ok(!html.includes('<b>x</b>'));
});

test('wallet: replay shows N, CI and too early to call', () => {
  const rate = (k: number, n: number) => ({ k, n, pct: Math.round((k / n) * 1000) / 10, lo: 1, hi: 60 });
  const s = (cad: number) => ({
    cadenceMin: cad,
    status: 'too early to call',
    caught: rate(3, 9),
    falseAlarm: rate(12, 28),
    judged: 37,
    priceRugs: 9,
    rugTiming: { within5: 7, within15: 1, within60: 0, later: 1 },
    returns: { watch: { n: 37, totalUsd: 2771 }, hold: { n: 37, totalUsd: 2473 }, stopLoss: { n: 37, totalUsd: 2708 } },
  });
  const html = W.render({ rulesVersion: 'w1', chainOk: true, targets: [], alerts: [], anchors: [], replay: { rulesVersion: 'w1', rulesHash: 'a'.repeat(64), cadences: { '15': s(15), '1': s(1) } } });
  assert.ok(html.includes('too early to call'));
  assert.ok(html.includes('3 of 9'));
  assert.ok(html.includes('95% CI'));
  assert.ok(html.includes('$2.8k'));
});

test('wallet: no data renders a plain notice; no bot shows setup text, not a form', () => {
  assert.ok(W.render(null).includes('No watch data yet'));
  const html = W.render({ rulesVersion: 'w1', chainOk: true, targets: [], alerts: [], anchors: [] });
  assert.ok(!html.includes('<form'));
  assert.ok(html.includes('/watch'));
});
