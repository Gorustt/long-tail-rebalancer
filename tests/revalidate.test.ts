/**
 * Item 4 (MVP BASIC) — pre-execution revalidation tests.
 *
 * Pure-function tests only (revalidateTrade / revalidateQuote) plus
 * executeTrade wiring tests live in tests/execution.test.ts and
 * tests/jupiter-v2.test.ts. No network, no live API, no signing.
 *
 * Approved tolerances (config/policy.json, do NOT change): drift 5%,
 * slippage 50 bps, minTradeUsd $1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { revalidateQuote, revalidateTrade, type TradeKind } from '../src/actions/revalidate';
import type { HoldingValue, Policy, RebalanceTrade } from '../src/agent/policy';

function makePolicy(overrides: Partial<Policy> = {}): Policy {
  return {
    circuitBreaker: { enabled: true, priceDrop15mPct: -25, priceDrop1hPct: -40 },
    dca: { amountUsd: 5, buyCoin: 'SOL', enabled: true, intervalHours: 24, payWith: 'USDC' },
    driftThresholdPct: 5,
    maxSlippageBps: 50,
    minTradeUsd: 1,
    smartMoney: { enabled: false, maxMirrorUsd: 0, minPnl30dPct: 0, watchWallets: [] },
    targets: {
      JUP: { coinId: 'jupiter-exchange-solana', targetPct: 20 },
      SOL: { coinId: 'solana', targetPct: 50 },
      USDC: { coinId: 'usd-coin', targetPct: 30 },
    },
    version: 1,
    ...overrides,
  };
}

function holding(symbol: string, valueUsd: number, driftPct: number): HoldingValue {
  return {
    amount: valueUsd,
    coinId: symbol === 'SOL' ? 'solana' : symbol === 'JUP' ? 'jupiter-exchange-solana' : 'usd-coin',
    currentPct: 50 + driftPct,
    driftPct,
    priceUsd: 1,
    symbol,
    targetPct: 50,
    valueUsd,
  };
}

const HOLDINGS = [
  holding('SOL', 620, 12),
  holding('USDC', 100, -20),
  holding('JUP', 40.5, 8),
];

function trade(amountUsd: number, from = 'SOL', to = 'USDC'): RebalanceTrade {
  return { amountUsd, from, reason: 'test', to };
}

function check(t: RebalanceTrade, kind: TradeKind, holdings: HoldingValue[] = HOLDINGS) {
  return revalidateTrade({ holdings, kind, policy: makePolicy(), prices: { JUP: 0.5, SOL: 100, USDC: 1 }, trade: t });
}

// ---------------------------------------------------------------------------
// revalidateTrade — size
// ---------------------------------------------------------------------------

test('revalidateTrade: size below minTradeUsd -> abort', () => {
  const r = check(trade(0.5), 'rebalance');
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /below minTradeUsd/);
});

test('revalidateTrade: size exactly at minTradeUsd -> ok', () => {
  assert.deepEqual(check(trade(1), 'rebalance'), { ok: true });
});

test('revalidateTrade: first failure wins — size beats balance', () => {
  // $0.50 is below min AND over the (missing) balance, but the size
  // reason must win because checks run (a) -> (b) -> (c).
  const r = check(trade(0.5, 'JUP'), 'rebalance', [holding('SOL', 620, 12)]);
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /below minTradeUsd/);
});

// ---------------------------------------------------------------------------
// revalidateTrade — balance
// ---------------------------------------------------------------------------

test('revalidateTrade: amount over balance -> abort', () => {
  const r = check(trade(700), 'rebalance');
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /insufficient balance/);
});

test('revalidateTrade: amount exactly equal to balance -> ok', () => {
  assert.deepEqual(check(trade(620), 'rebalance'), { ok: true });
});

test('revalidateTrade: missing from-holding -> abort', () => {
  const r = check(trade(10, 'BTC'), 'rebalance');
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /no holding for BTC/);
});

// ---------------------------------------------------------------------------
// revalidateTrade — drift (rebalance only)
// ---------------------------------------------------------------------------

test('revalidateTrade: drift back within threshold -> abort (rebalance only)', () => {
  const r = check(trade(10), 'rebalance', [holding('SOL', 620, 2)]);
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /drift back within threshold/);
});

test('revalidateTrade: drift exactly at threshold -> abort (<= threshold)', () => {
  const r = check(trade(10), 'rebalance', [holding('SOL', 620, 5)]);
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /drift back within threshold/);
});

test('revalidateTrade: DCA skips drift — drift 0, balance ok -> ok', () => {
  assert.deepEqual(check(trade(5, 'USDC', 'SOL'), 'dca', [holding('USDC', 100, 0)]), { ok: true });
});

test('revalidateTrade: exit skips drift — drift 0, balance ok -> ok', () => {
  assert.deepEqual(check(trade(40.5, 'JUP', 'USDC'), 'exit', [holding('JUP', 40.5, 0)]), { ok: true });
});

test('revalidateTrade: DCA still fails on size and balance (only drift is skipped)', () => {
  const tooSmall = check(trade(0.5, 'USDC', 'SOL'), 'dca', [holding('USDC', 100, 0)]);
  assert.equal(tooSmall.ok, false);
  assert.match((tooSmall as { reason: string }).reason, /below minTradeUsd/);
  const tooBig = check(trade(200, 'USDC', 'SOL'), 'dca', [holding('USDC', 100, 0)]);
  assert.equal(tooBig.ok, false);
  assert.match((tooBig as { reason: string }).reason, /insufficient balance/);
});

// ---------------------------------------------------------------------------
// revalidateTrade — happy paths
// ---------------------------------------------------------------------------

test('revalidateTrade: happy path — rebalance (drift above threshold)', () => {
  assert.deepEqual(check(trade(10), 'rebalance'), { ok: true });
});

test('revalidateTrade: happy path — dca', () => {
  assert.deepEqual(check(trade(5, 'USDC', 'SOL'), 'dca'), { ok: true });
});

test('revalidateTrade: happy path — exit', () => {
  assert.deepEqual(check(trade(40.5, 'JUP', 'USDC'), 'exit'), { ok: true });
});

// ---------------------------------------------------------------------------
// revalidateQuote — slippage
// ---------------------------------------------------------------------------

test('revalidateQuote: impact over max -> abort', () => {
  const r = revalidateQuote({ maxSlippageBps: 50, priceImpactPct: 0.6 });
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /exceeds max slippage/);
});

test('revalidateQuote: impact exactly at max -> ok', () => {
  assert.deepEqual(revalidateQuote({ maxSlippageBps: 50, priceImpactPct: 0.5 }), { ok: true });
});

test('revalidateQuote: impact below max -> ok', () => {
  assert.deepEqual(revalidateQuote({ maxSlippageBps: 50, priceImpactPct: 0.05 }), { ok: true });
});

test('revalidateQuote: non-finite impact -> abort (NaN and Infinity)', () => {
  for (const priceImpactPct of [NaN, Infinity, -Infinity]) {
    const r = revalidateQuote({ maxSlippageBps: 50, priceImpactPct });
    assert.equal(r.ok, false, `impact ${priceImpactPct} must abort`);
    assert.match((r as { reason: string }).reason, /not finite/);
  }
});
