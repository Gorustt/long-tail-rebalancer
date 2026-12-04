import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTradeAttributes, TradeData } from '../src/intelligence/fetch';
import { computeTradeFeatures } from '../src/intelligence/trades';

function trade(over: Partial<TradeData> & { kind?: 'buy' | 'sell' | null }): TradeData {
  return {
    blockNumber: 1,
    blockTimestamp: '2026-12-04T10:00:00Z',
    txHash: 'h1',
    txFromAddress: 'WalletA',
    kind: 'buy',
    fromTokenAddress: 'So11111111111111111111111111111111111111112',
    toTokenAddress: 'Mint111111111111111111111111111111111',
    fromTokenAmount: 1,
    toTokenAmount: 100,
    priceFromUsd: 64,
    priceToUsd: 0.001,
    volumeUsd: 10,
    ...over,
  };
}

test('trades: parser accepts the verified live shape', () => {
  const raw = {
    block_number: 477469306,
    block_timestamp: '2026-12-04T18:09:37Z',
    tx_hash: '6RSRZPP8to8tPCNxP8U4aofSuaq71x5foWzr51ziMwMQubf46mFah97vkVtNw2mgAnuk9wqb18jKeirg7p42htd',
    tx_from_address: '7dsm83ByzfCFgfyHmLJ5Dn28spgUK1Xzv9GfYNGE58pd',
    kind: 'sell',
    from_token_address: '8TiMkgvsrat9tM2esko8zVTt99LZLpefUM4SnZaziXaQ',
    to_token_address: 'So11111111111111111111111111111111111111112',
    from_token_amount: '19786.98327',
    to_token_amount: '0.31713682',
    price_from_in_usd: '0.00101797270970184387117849538145323245436075671206610217925009358',
    price_to_in_usd: '63.513940059646656291266058367047503173847448594',
    volume_in_usd: '20.14260897618695136716092329658737',
  };
  const t = parseTradeAttributes(raw);
  assert.equal(t.kind, 'sell');
  assert.equal(t.txFromAddress, '7dsm83ByzfCFgfyHmLJ5Dn28spgUK1Xzv9GfYNGE58pd');
  assert.equal(t.volumeUsd, 20.142608976186951367);
  assert.equal(t.priceFromUsd, 0.001017972709701844);
});

test('trades: features — unique buyers, buy/sell ratio, top-3 concentration', () => {
  const trades = [
    trade({ txFromAddress: 'A', kind: 'buy', volumeUsd: 10 }),
    trade({ txFromAddress: 'B', kind: 'buy', volumeUsd: 20 }),
    trade({ txFromAddress: 'C', kind: 'buy', volumeUsd: 30 }),
    trade({ txFromAddress: 'A', kind: 'buy', volumeUsd: 5 }),
    trade({ txFromAddress: 'D', kind: 'sell', volumeUsd: 50 }),
  ];
  const f = computeTradeFeatures(trades);
  assert.equal(f.uniqueBuyers, 3);
  assert.equal(f.buySellRatio, 0.8);
  assert.equal(f.buyCount, 4);
  assert.equal(f.sellCount, 1);
  assert.equal(f.tradeCount, 5);
  assert.equal(f.totalVolumeUsd, 115);
  // Buy volume 65; top 3 buyers: C 30 + B 20 + A 15 = 65 -> 100%.
  assert.equal(f.top3BuyerConcentrationPct, 100);
});

test('trades: 10 equal buyers -> top-3 is 30%', () => {
  const trades = Array.from({ length: 10 }, (_, i) =>
    trade({ txFromAddress: `Buyer${i}`, kind: 'buy', volumeUsd: 10 }),
  );
  const f = computeTradeFeatures(trades);
  assert.equal(f.uniqueBuyers, 10);
  assert.equal(f.buySellRatio, 1);
  assert.equal(f.top3BuyerConcentrationPct, 30);
});

test('trades: empty window -> nulls, never guessed', () => {
  const f = computeTradeFeatures([]);
  assert.equal(f.uniqueBuyers, null);
  assert.equal(f.buySellRatio, null);
  assert.equal(f.top3BuyerConcentrationPct, null);
  assert.equal(f.totalVolumeUsd, null);
  assert.equal(f.tradeCount, 0);
});

test('trades: sells only -> no buyers, ratio 0', () => {
  const f = computeTradeFeatures([
    trade({ txFromAddress: 'A', kind: 'sell', volumeUsd: 10 }),
    trade({ txFromAddress: 'B', kind: 'sell', volumeUsd: 10 }),
  ]);
  assert.equal(f.uniqueBuyers, null);
  assert.equal(f.buySellRatio, 0);
  assert.equal(f.top3BuyerConcentrationPct, null);
});
