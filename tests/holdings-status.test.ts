import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { holdingStatus, loadHoldingsConfig, readWallet, summarizeTopTraders, type HoldingInputs } from '../src/holdings/status';

const { cfg } = loadHoldingsConfig(path.join(__dirname, '..', '..', 'config', 'holdings.json'));

/** Hourly candles, oldest first: closes[i] with volume vols[i] (or 100). */
function candles(closes: number[], vols?: number[], highs?: number[]): number[][] {
  return closes.map((c, i) => [1_000_000 + i * 3600, c, highs?.[i] ?? c, c, c, vols?.[i] ?? 100]);
}
const flat = (n: number, v = 1) => Array.from({ length: n }, () => v);
const base = (over: Partial<HoldingInputs> = {}): HoldingInputs => ({
  poolUsd: 500_000,
  priceUsd: 1,
  change24h: 0,
  candles: candles(flat(30)),
  avgBuyUsd: null,
  topTraders: { counted: 10, soldOut: 2, holding: 8, netBuyers: 5 },
  ...over,
});

test('holdings h1-v1: a thin pool is Get out', () => {
  const r = holdingStatus(base({ poolUsd: 4_000 }), cfg);
  assert.equal(r.status, 'EXIT');
  assert.match(r.reasons[0].text, /\$4\.0k/);
  assert.ok(r.reasons.length <= 3);
});

test('holdings h1-v1: 50% under the high and still falling is Get out', () => {
  const closes = [...flat(20, 2), 1.6, 1.4, 1.2, 1.1, 1.0, 0.95, 0.9, 0.85, 0.8, 0.8];
  const r = holdingStatus(base({ candles: candles(closes), priceUsd: 0.8 }), cfg);
  assert.equal(r.status, 'EXIT');
  assert.match(r.verdict, /^Get out/);
});

test('holdings h1-v1: most top traders sold out while the price falls is Get out', () => {
  const closes = [...flat(23, 1), 1, 0.98, 0.96, 0.95, 0.94, 0.93, 0.92];
  const r = holdingStatus(base({ candles: candles(closes), topTraders: { counted: 10, soldOut: 8, holding: 2, netBuyers: 0 } }), cfg);
  assert.equal(r.status, 'EXIT');
  assert.match(r.reasons[0].text, /8 of 10 top traders/);
});

test('holdings h1-v1: well up on the buy price with a slowing pace is Take profit', () => {
  const vols = [...flat(24, 100), ...flat(6, 20)];
  const r = holdingStatus(base({ avgBuyUsd: 0.4, priceUsd: 1, candles: candles(flat(30), vols) }), cfg);
  assert.equal(r.status, 'TAKE_PROFIT');
  assert.match(r.reasons[0].text, /up 150% on your average buy price/);
  assert.match(r.reasons[1].text, /Trading slowed/);
});

test('holdings h1-v1: without a buy price, a 2x day and a pullback is Take profit', () => {
  const highs = [...flat(25, 1), 1.5, 1, 1, 1, 1];
  const r = holdingStatus(base({ change24h: 140, candles: candles(flat(30), undefined, highs) }), cfg);
  assert.equal(r.status, 'TAKE_PROFIT');
  assert.ok(r.notChecked.some((x) => /average buy price/.test(x)));
});

test('holdings h1-v1: a 25% day drop is Careful; calm data is OK to hold with top-trader context', () => {
  assert.equal(holdingStatus(base({ change24h: -25 }), cfg).status, 'WARN');
  const ok = holdingStatus(base(), cfg);
  assert.equal(ok.status, 'HOLD');
  assert.ok(ok.reasons.some((x) => /8 of 10 top traders by profit still hold it/.test(x.text)));
  assert.ok(ok.reasons.every((x) => /CoinGecko|\/onchain\//.test(x.call)));
});

test('holdings h1-v1: no candles and no pool money is Not enough data, never a guess', () => {
  const r = holdingStatus(base({ poolUsd: null, candles: [], change24h: null, topTraders: null }), cfg);
  assert.equal(r.status, 'NO_DATA');
  assert.equal(r.reasons.length, 0);
});

test('holdings: top traders leave bots out and count who sold out', () => {
  const t = (bal: number, buys: number, buyAmt: number, sellAmt: number) => ({
    token_balance: String(bal), total_buy_count: buys, total_sell_count: 1, total_buy_token_amount: String(buyAmt), total_sell_token_amount: String(sellAmt),
  });
  const s = summarizeTopTraders({ data: { attributes: { traders: [t(0, 5, 100, 95), t(10, 5, 100, 20), t(5, 5000, 100, 0)] } } }, cfg);
  assert.deepEqual(s, { counted: 2, soldOut: 1, holding: 1, netBuyers: 1 });
  const dust = summarizeTopTraders({ data: { attributes: { traders: [t(1, 5, 100, 95)] } } }, cfg);
  assert.equal(dust!.holding, 0);
});

test('holdings: readWallet uses only CoinGecko calls, leaves out stablecoins and dust', async () => {
  const A = 'So1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1';
  const B = 'Pump1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1';
  const W = 'Wa11etcccccccccccccccccccccccccccccccccccccc';
  const P = 'Poo1dddddddddddddddddddddddddddddddddddddddd';
  const seen: string[] = [];
  const client = {
    get: async (p: string) => {
      seen.push(p);
      if (p.endsWith('/balances')) {
        return { data: { attributes: { balances: [
          { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', coingecko_coin_id: 'usd-coin', value_usd: '50' },
          { address: A, symbol: 'DUST', value_usd: '0.2' },
          { address: B, symbol: 'TRUMPH', value_usd: '120', price_usd: '1', h24_price_change_percentage: '5', total_reserve_in_usd: '80000' },
        ] } } };
      }
      if (p.endsWith('/pnl')) return { data: { attributes: { token_stats: [{ address: B, average_buy_price_usd: '0.5' }] } } };
      if (p.includes('/tokens/multi/')) return { data: [{ attributes: { address: B, name: 'Trumph', image_url: 'https://evil.example/x.png' }, relationships: { top_pools: { data: [{ id: `solana_${P}` }] } } }] };
      if (p.includes('/ohlcv/')) return { data: { attributes: { ohlcv_list: candles(flat(30)) } } };
      if (p.endsWith('/top_traders')) return { data: { attributes: { traders: [] } } };
      throw new Error('unexpected ' + p);
    },
  };
  const r = await readWallet(client, W, cfg, '2026-12-05T18:00:00.000Z');
  assert.equal(r.holdings.length, 1);
  assert.deepEqual(r.leftOut, { dust: 1, stable: 1, beyondMax: 0 });
  assert.equal(r.holdings[0].symbol, 'TRUMPH');
  assert.equal(r.holdings[0].imageUrl, null);
  assert.equal(r.holdings[0].result.status, 'HOLD');
  assert.ok(r.holdings[0].result.reasons.some((x) => /up 100% on your average buy price/.test(x.text)));
  assert.ok(seen.every((p) => p.startsWith('/onchain/')));
  await assert.rejects(readWallet(client, 'not-an-address', cfg));
});
