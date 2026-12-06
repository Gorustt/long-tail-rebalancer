import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const V = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'vault.js')) as any;
const MY = '4xbeoxDPTUeiaAvt5afxNtLHPYqUW7Xb3X4sK8sMvCqQ';
const T0 = '2026-12-06T08:00:00Z';
const seven = () => new Uint8Array(32).fill(7);

test('vault: addresses are base58 like Solana writes them', () => {
  assert.equal(V.base58(new Uint8Array(32)), '11111111111111111111111111111111', 'the System Program address');
  assert.equal(V.base58(new Uint8Array([0, 0, 1])), '112');
  assert.equal(V.base58(new Uint8Array([255])), '5Q');
});

test('vault: a new Guardian wallet starts with 1,000 USDC of paper money', () => {
  const a = V.newAccount(T0, seven);
  assert.match(a.address, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.deepEqual(a.cash, { SOL: 0, USDC: 1000 });
  assert.deepEqual(a.transfers, []);
  assert.equal(a.createdAt, T0);
  // A broken save gets a new wallet, a good one comes back as it was.
  assert.equal(V.parse('{nope', T0, seven).cash.USDC, 1000);
  assert.equal(V.parse(JSON.stringify({ ...a, cash: { SOL: -1, USDC: 5 } }), T0, seven).cash.USDC, 1000);
  const back = V.parse(JSON.stringify({ ...a, cash: { SOL: 0.5, USDC: 12.34 }, transfers: [{ kind: 'withdraw', asset: 'USDC', amount: 1, at: T0, my: MY }, { kind: 'steal', asset: 'USDC', amount: 1, at: T0, my: MY }] }), T0);
  assert.equal(back.address, a.address);
  assert.deepEqual(back.cash, { SOL: 0.5, USDC: 12.34 });
  assert.equal(back.transfers.length, 1, 'a bad transfer row is dropped');
});

test('vault: typed amounts are checked, and 25/50/Max round down', () => {
  assert.deepEqual(V.checkAmount('', 'USDC', 10), { error: 'Enter an amount.' });
  assert.deepEqual(V.checkAmount('abc', 'USDC', 10), { error: 'Enter a number, like 0.5.' });
  assert.deepEqual(V.checkAmount('1.1234567', 'USDC', 10), { error: 'USDC takes up to 6 decimals.' });
  assert.deepEqual(V.checkAmount('0', 'USDC', 10), { error: 'Enter an amount above 0.' });
  assert.deepEqual(V.checkAmount('11', 'USDC', 10), { error: 'More than you have: 10 USDC available.' });
  assert.deepEqual(V.checkAmount('2,5', 'SOL', 3), { amount: 2.5 });
  assert.deepEqual(V.checkAmount('10', 'USDC', 10), { amount: 10 });
  assert.equal(V.quick(10.01, 25, 'USDC'), 2.5025);
  assert.equal(V.quick(0.333333333, 50, 'SOL'), 0.166666666);
  assert.equal(V.quick(7.5, 100, 'USDC'), 7.5);
  assert.equal(V.quick(0, 50, 'USDC'), 0);
  assert.equal(V.quick(10, 33, 'USDC'), 0);
});

test('vault: withdraw is instant, deposit needs a signature, and nothing goes over what you have', () => {
  const a = V.newAccount(T0, seven);
  const w = V.applyTransfer(a, 'withdraw', 'USDC', 250, { at: T0, my: MY });
  assert.equal(w.ok, true);
  assert.equal(w.acct.cash.USDC, 750);
  assert.equal(a.cash.USDC, 1000, 'pure: the old account is untouched');
  assert.equal(w.transfer.kind, 'withdraw');
  assert.equal(V.applyTransfer(a, 'withdraw', 'USDC', 1000.01, { at: T0, my: MY }).error, 'More than you have: 1,000 USDC available.');
  assert.equal(V.applyTransfer(a, 'withdraw', 'SOL', 1, { at: T0, my: MY }).ok, false);
  assert.equal(V.applyTransfer(a, 'withdraw', 'USDC', 1, { at: T0, my: 'not-an-address' }).error, 'Connect My wallet first.');
  assert.equal(V.applyTransfer(a, 'withdraw', 'BONK', 1, { at: T0, my: MY }).ok, false);
  assert.equal(V.applyTransfer(a, 'deposit', 'SOL', 1, { at: T0, my: MY, avail: 2 }).error, 'Confirm in your wallet first.');
  assert.equal(V.applyTransfer(a, 'deposit', 'SOL', 3, { at: T0, my: MY, avail: 2, sig: 'abc' }).ok, false);
  const d = V.applyTransfer(w.acct, 'deposit', 'SOL', 1.5, { at: '2026-12-06T08:05:00Z', my: MY, avail: 2, sig: '5hJ9signature', wallet: 'Phantom' });
  assert.equal(d.ok, true);
  assert.equal(d.acct.cash.SOL, 1.5);
  assert.equal(d.acct.transfers.length, 2);
  assert.equal(d.acct.transfers[0].kind, 'deposit', 'newest first');
  // My wallet: real balance plus paper moves.
  assert.deepEqual(V.paperNet(d.acct, MY), { SOL: -1.5, USDC: 250 });
  assert.deepEqual(V.myAvailable({ SOL: 2, USDC: 0 }, d.acct, MY), { SOL: 0.5, USDC: 250 });
  assert.deepEqual(V.myAvailable(null, d.acct, MY), { SOL: 0, USDC: 250 });
  assert.equal(V.totalUsd(d.acct.cash, 140), 960);
  assert.equal(V.totalUsd(d.acct.cash, null), null, 'no SOL price yet');
  assert.equal(V.transferLine(w.transfer), 'Withdrew 250 USDC to My wallet 4xbe…vCqQ, no signature');
  assert.equal(V.transferLine(d.transfer), 'Deposited 1.5 SOL from My wallet 4xbe…vCqQ, signed in Phantom');
  const msg = V.depositMessage(a.address, MY, 'SOL', 1.5, T0);
  assert.match(msg, /This is a signature, not a transaction/);
  assert.ok(msg.includes(MY) && msg.includes(a.address));
});

test('vault: the Guardian wallet card, transfer sheet and history', () => {
  const a = V.newAccount(T0, seven);
  const card = V.cardHtml(a, 140);
  assert.match(card, /Guardian wallet/);
  assert.match(card, /Created with your account/);
  assert.match(card, /data-vt="copy"/);
  assert.match(card, /\$1,000\.00/);
  assert.match(card, /data-vt="deposit">Deposit<\/button><button type="button" class="pbtn" data-vt="withdraw">Withdraw<\/button><button type="button" class="pbtn" data-vt="history">History/);
  assert.match(card, /never send real funds/);
  // No My wallet yet: the sheet sends you there.
  const none = V.transferHtml({ kind: 'withdraw', asset: 'USDC', my: null, guardian: a.address });
  assert.match(none, /Connect My wallet first/);
  assert.match(none, /data-go="watch" data-seg="me"/);
  const wd = V.transferHtml({ kind: 'withdraw', asset: 'USDC', my: MY, guardian: a.address, avail: { SOL: 0, USDC: 1000 }, text: '"><b>', error: 'More than you have' });
  assert.match(wd, /Instant, no signature/);
  assert.match(wd, /Withdraw now/);
  assert.match(wd, /data-q="100"[^>]*>Max/);
  assert.match(wd, /Available: <span class="mono">1,000 USDC/);
  assert.ok(!wd.includes('"><b>'), 'typed text is escaped');
  const dep = V.transferHtml({ kind: 'deposit', asset: 'SOL', my: MY, guardian: a.address, avail: { SOL: 2, USDC: 0 }, live: true, walletName: 'Phantom' });
  assert.match(dep, /Confirm in Phantom/);
  assert.match(dep, /free signature/);
  assert.match(V.transferHtml({ kind: 'deposit', asset: 'SOL', my: MY, guardian: a.address, live: false }), /Connect wallet to confirm/);
  assert.match(V.historyHtml(a), /No transfer yet/);
  const moved = V.applyTransfer(a, 'withdraw', 'USDC', 5, { at: T0, my: MY }).acct;
  const h = V.historyHtml(moved, () => '2m ago');
  assert.match(h, /Withdraw/);
  assert.match(h, /−5 USDC/);
  assert.match(h, /2m ago · Done/);
  assert.match(h, /Nothing here happened on Solana/);
});

test('vault: Paper buy size comes from the sell test (loss under 5%)', () => {
  const sizes = [[100, 98.7], [1000, 888], [10000, 7000]];
  assert.equal(V.lossAt(sizes, 100), 1.3);
  assert.ok(V.lossAt(sizes, 500) > 1.3 && V.lossAt(sizes, 500) < 11.2, 'between the tested sizes, on a log scale');
  assert.equal(V.lossAt([], 100), null);
  assert.equal(V.sizeFromSellTest(sizes, [25, 50, 100, 250, 500], 5), 100, "$250 would lose about 5.2%");
  assert.equal(V.sizeFromSellTest([[100, 90]], [25, 50, 100], 5), null, 'no size is safe when even $100 loses 10%');
});

test('vault: a paper buy debits USDC, holds the tokens, and a sell closes it', () => {
  const MINT = 'So11111111111111111111111111111111111111112'.replace(/So1/, 'Ab1');
  const a = V.newAccount(T0, seven);
  const buy = V.applyPaperBuy(a, { side: 'buy', mint: MINT, outRaw: '1000000', decimals: 6, usd: 100, priceUsd: 0.1, impactPct: 0.4 }, 'DOG', T0);
  assert.equal(buy.ok, true);
  assert.equal(buy.acct.cash.USDC, 900);
  const p = buy.acct.paper.pos[MINT];
  assert.equal(p.raw, '985000', '1.5% cost taken from the tokens');
  assert.equal(buy.trade.feeUsd, 1.5);
  assert.equal(V.applyPaperBuy(buy.acct, { side: 'buy', mint: MINT, outRaw: '1', decimals: 6, usd: 5000 }, 'DOG', T0).ok, false, 'not enough USDC');
  // It survives a save and load, and its value follows the snapshot price.
  const back = V.parse(JSON.stringify(buy.acct), T0, seven);
  assert.equal(back.paper.pos[MINT].raw, '985000');
  const rows = V.paperRows(back, { [MINT]: 0.2 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].valueUsd, 0.2, "0.985 tokens at $0.20, in cents");
  const old = V.paperRows(back, { [MINT]: 0.2, _at: Date.parse(T0) - 600000 })[0];
  assert.equal(old.live, false, 'a price read before the buy does not move the position');
  assert.equal(old.valueUsd, 100, 'shown at the buy price');
  assert.equal(V.applyPaperSell(back, { side: 'sell', mint: MINT, inRaw: '1', usd: 50 }, T0).ok, false, 'must sell the whole position');
  const sell = V.applyPaperSell(back, { side: 'sell', mint: MINT, inRaw: '985000', usd: 120 }, T0);
  assert.equal(sell.ok, true);
  assert.equal(sell.acct.cash.USDC, 900 + 118.2);
  assert.equal(sell.trade.pnlUsd, 18.2);
  assert.equal(sell.acct.paper.pos[MINT], undefined);
});
