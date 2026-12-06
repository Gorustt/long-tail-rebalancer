import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bondingPoolFrom,
  boughtInWindow,
  chainRows,
  earliestBasePool,
  GENESIS,
  holdersWithAmounts,
  launchpadFrom,
  measureSnipers,
  parseTokenTradesPage,
  sn2Summary,
  supplyFrom,
  type Sn2Row,
} from '../src/portfolio/snipers-log';
import { readLaunch } from '../src/portfolio/snipers-read';

const MINT = 'Mint1111pump';
const tr = (wallet: string, ts: string, amt: number, pool = 'BOND', to = MINT) => ({ attributes: { tx_from_address: wallet, kind: to === MINT ? 'buy' : 'sell', to_token_address: to, to_token_amount: String(amt), pool_address: pool, block_timestamp: ts } });

test('token trades page: trades and cursor', () => {
  const p = parseTokenTradesPage({ data: [tr('W1', '2026-12-05T00:32:00Z', 100)], meta: { next_cursor: 'abc' } });
  assert.equal(p.cursor, 'abc');
  assert.deepEqual(p.trades[0], { wallet: 'W1', kind: 'buy', toToken: MINT, toAmount: 100, fromToken: null, fromAmount: null, pool: 'BOND', ts: '2026-12-05T00:32:00Z' });
  assert.equal(parseTokenTradesPage({ data: [], meta: { next_cursor: null } }).cursor, null);
});

test('launchpad details and the bonding curve of a graduated token', () => {
  const lp = launchpadFrom({ data: { attributes: { launchpad_details: { completed: true, completed_at: '2026-12-05T00:35:16.000Z', migrated_destination_pool_address: 'SWAP' } } } });
  assert.deepEqual(lp, { completed: true, completedAt: '2026-12-05T00:35:16.000Z', migratedPool: 'SWAP' });
  assert.equal(launchpadFrom({ data: { attributes: {} } }), null);
  const trades = parseTokenTradesPage({ data: [tr('A', 'x', 1, 'SWAP'), tr('B', 'x', 1, 'BOND'), tr('C', 'x', 1, 'BOND')] }).trades;
  assert.equal(bondingPoolFrom(trades, 'SWAP'), 'BOND');
  assert.equal(bondingPoolFrom([], 'SWAP'), null);
});

test('earliest pool counts only pools where the token is the base', () => {
  const raw = { data: [
    { attributes: { address: 'OTHER', pool_created_at: '2026-12-05T00:10:00Z' }, relationships: { base_token: { data: { id: 'solana_X' } }, dex: { data: { id: 'pump-fun' } } } },
    { attributes: { address: 'LATE', pool_created_at: '2026-12-05T02:00:00Z' }, relationships: { base_token: { data: { id: `solana_${MINT}` } }, dex: { data: { id: 'raydium' } } } },
    { attributes: { address: 'FIRST', pool_created_at: '2026-12-05T01:00:00Z' }, relationships: { base_token: { data: { id: `solana_${MINT}` } }, dex: { data: { id: 'pump-fun' } } } },
  ] };
  assert.deepEqual(earliestBasePool(raw, MINT), { address: 'FIRST', createdAt: '2026-12-05T01:00:00Z', dex: 'pump-fun' });
});

test('bought in window keeps buys of the token in the first 15 seconds only', () => {
  const t = parseTokenTradesPage({ data: [
    tr('W1', '2026-12-05T00:32:00Z', 100),
    tr('W1', '2026-12-05T00:32:10Z', 50),
    tr('W2', '2026-12-05T00:32:14Z', 30),
    tr('W3', '2026-12-05T00:32:20Z', 999),
    tr('W2', '2026-12-05T00:32:05Z', 7, 'BOND', 'SOL'),
  ] }).trades;
  assert.deepEqual(boughtInWindow(t, MINT, '2026-12-05T00:32:00Z', 15), { W1: 150, W2: 30 });
});

test('Snipers still held is the smaller of bought and held per wallet, a floor; bought counts sold wallets too', () => {
  const holders = holdersWithAmounts({ data: { attributes: { holders: [
    { address: 'POOL', percentage: '40', amount: '400', label: 'Pump.fun bonding curve' },
    { address: 'W1', percentage: '5', amount: '50' },
    { address: 'W2', percentage: '20', amount: '200' },
    { address: 'X', percentage: '3', amount: '30' },
  ] } } });
  assert.equal(supplyFrom(holders), 1000);
  const m = measureSnipers({ complete: true, bought: { W1: 100, W2: 30, W3: 70, POOL: 10 } }, holders, new Set(['POOL']));
  // bought: 10% + 3% + 7% + 1% = 21%; held: min(10,5) + min(3,20) = 8%; W3 sold out (outside top 40).
  assert.deepEqual(m, { boughtPct: 21, heldPct: 8, sniperWallets: 4, snipersHolding: 2 });
  assert.deepEqual(measureSnipers({ complete: false, bought: {} }, holders, new Set()), { boughtPct: null, heldPct: null, sniperWallets: 0, snipersHolding: 0 });
  // Shares only (no amounts): the supply kept from an earlier read is used.
  const shares = holders.map((h) => ({ ...h, amount: null }));
  assert.equal(measureSnipers({ complete: true, bought: { W1: 100 } }, shares, new Set(), 1000).heldPct, 5);
  assert.equal(measureSnipers({ complete: true, bought: { W1: 100 } }, shares, new Set()).heldPct, null);
});

function fakeClient(pages: number) {
  const seen: string[] = [];
  let n = 0;
  return {
    seen,
    async get(p: string, params: Record<string, string> = {}): Promise<unknown> {
      seen.push(p + (params.cursor ? '#c' : ''));
      if (p.endsWith('/info')) return { data: { attributes: { launchpad_details: { completed: true, completed_at: '2026-12-05T00:35:16Z', migrated_destination_pool_address: 'SWAP' } } } };
      if (p.endsWith('/pools/BOND')) return { data: { attributes: { pool_created_at: '2026-12-05T00:31:58Z' }, relationships: { dex: { data: { id: 'pump-fun' } } } } };
      if (p.endsWith('/trades/range') && Number(params.to) < Date.parse('2026-12-05T00:35:16Z') / 1000 - 100) {
        n += 1;
        return { data: [tr('Z', '2026-12-05T00:32:05Z', 1), tr('Y', '2026-12-05T00:32:06Z', 2)], meta: { next_cursor: n < pages ? 'more' : null } };
      }
      if (p.endsWith('/trades/range')) return { data: [tr('Q', '2026-12-05T00:35:00Z', 1, 'BOND'), tr('R', '2026-12-05T00:35:20Z', 1, 'SWAP')], meta: {} };
      throw new Error('unexpected ' + p);
    },
  };
}

test('readLaunch: a graduated token is read on its bonding curve, paged until complete', async () => {
  const c = fakeClient(2);
  const { launch, calls } = await readLaunch(c, MINT, { windowSeconds: 15, perPage: 100, maxPages: 5, graduationLookbackSeconds: 3600 }, '2026-12-06T17:00:00Z');
  assert.equal(launch.launchPool, 'BOND');
  assert.equal(launch.launchAt, '2026-12-05T00:31:58Z');
  assert.equal(launch.migratedPool, 'SWAP');
  assert.equal(launch.complete, true);
  assert.equal(launch.pages, 2);
  assert.deepEqual(launch.bought, { Z: 2, Y: 4 });
  assert.equal(calls, 5);
});

test('readLaunch: more pages than allowed is not measured, never guessed', async () => {
  const { launch } = await readLaunch(fakeClient(99), MINT, { windowSeconds: 15, perPage: 100, maxPages: 3, graduationLookbackSeconds: 3600 }, '2026-12-06T17:00:00Z');
  assert.equal(launch.complete, false);
  assert.deepEqual(launch.bought, {});
  assert.match(launch.why, /more than 3 pages/);
});

test('sn2 summary: median + n of both numbers per book', () => {
  const r = (book: string, b: number | null, h: number | null): Sn2Row => ({ ts: 't', rulesVersion: 'sn2', book, buyTs: 't', buyHash: null, mint: 'm', symbol: null, snipersBoughtPct: b, snipersHeldPct: h, sniperWallets: null, snipersHolding: null, launchPool: null, launchAt: null, lagMinutes: 5, late: false, why: '', fearGreed: null });
  const rows = chainRows(GENESIS, [r('all', 40, 0), r('all', 60, 10), r('all', null, null), r('A', 20, 2)]);
  assert.deepEqual(sn2Summary(rows), {
    A: { buys: 1, measured: 1, medianBoughtPct: 20, medianHeldPct: 2 },
    all: { buys: 3, measured: 2, medianBoughtPct: 50, medianHeldPct: 5 },
  });
});

test('sn2.1 counts bought at launch net per wallet: buys minus sells in the window, floored at 0', () => {
  const sell = (wallet: string, ts: string, amt: number) => ({ attributes: { tx_from_address: wallet, kind: 'sell', from_token_address: MINT, from_token_amount: String(amt), to_token_address: 'SOL', to_token_amount: '1', pool_address: 'BOND', block_timestamp: ts } });
  const { trades } = parseTokenTradesPage({
    data: [
      tr('DEV', '2026-12-05T00:31:58Z', 300),
      sell('DEV', '2026-12-05T00:32:05Z', 290),
      tr('A', '2026-12-05T00:32:01Z', 50),
      tr('B', '2026-12-05T00:32:02Z', 40),
      sell('B', '2026-12-05T00:32:09Z', 60),
      sell('A', '2026-12-05T00:32:30Z', 50),
    ],
  });
  const gross = boughtInWindow(trades, MINT, '2026-12-05T00:31:58Z', 15);
  assert.deepEqual(gross, { DEV: 300, A: 50, B: 40 });
  const net = boughtInWindow(trades, MINT, '2026-12-05T00:31:58Z', 15, true);
  // DEV kept 10; A's sale is after the window so it still counts 50; B sold more than it bought: dropped.
  assert.deepEqual(net, { DEV: 10, A: 50 });
});
