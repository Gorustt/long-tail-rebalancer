/**
 * Fix 4 (Risk Guardian in live mode) — Demo-only price-drop signals.
 *
 * Proves with stubbed market_chart data:
 *  - a real crash trips the breaker (15m and 1h drops),
 *  - normal volatility does NOT trip it,
 *  - short/missing history yields no signal (never a guessed trip),
 *  - USDC is skipped, and DCA halts when a trip exists.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CoinGeckoClient } from '../src/coingecko/client';
import { collectBreakerSignals } from '../src/signals/breaker';
import { combineDecisions, decideRebalance, evaluateCircuitBreaker, loadPolicy, valueHoldings } from '../src/agent/policy';
import * as path from 'path';

const policy = loadPolicy(path.join(__dirname, '..', '..', 'config', 'policy.example.json'));

const MIN = 60_000;
const T0 = 1_800_000_000_000; // fixed "now" for deterministic series

/** 5-min points ending at T0. priceAt(ts) defines the series. */
function series(priceAt: (ts: number) => number): { prices: [number, number][] } {
  const prices: [number, number][] = [];
  for (let ts = T0 - 130 * MIN; ts <= T0; ts += 5 * MIN) {
    prices.push([ts, Math.round(priceAt(ts) * 100) / 100]);
  }
  return { prices };
}

function stubClient(getImpl: (path: string) => Promise<unknown>): CoinGeckoClient {
  return { get: getImpl } as unknown as CoinGeckoClient;
}

function valued() {
  return valueHoldings(policy, [
    { amount: 6.2, coinId: 'solana', priceUsd: 55, symbol: 'SOL' },
    { amount: 100, coinId: 'usd-coin', priceUsd: 1, symbol: 'USDC' },
    { amount: 45, coinId: 'jupiter-exchange-solana', priceUsd: 0.5, symbol: 'JUP' },
  ]);
}

test('crash over 1h (-45%) trips the breaker; DCA halts', async () => {
  const crash = series((ts) => {
    if (ts <= T0 - 60 * MIN) return 100;
    return 100 - 45 * ((ts - (T0 - 60 * MIN)) / (60 * MIN));
  });
  const client = stubClient(async () => crash);
  const signals = await collectBreakerSignals(client, valued());
  const sol = signals.find((s) => s.symbol === 'SOL');
  assert.ok(sol);
  // Last point is 55; 1h-ago point is 100 -> -45%.
  assert.ok(sol.priceDrop1hPct !== undefined && sol.priceDrop1hPct <= -40, `drop1h=${sol.priceDrop1hPct}`);
  assert.equal(signals.some((s) => s.symbol === 'USDC'), false, 'USDC skipped');
  const trip = evaluateCircuitBreaker(policy, sol);
  assert.equal(trip.tripped, true);
  const c = combineDecisions(policy, decideRebalance(policy, valued()), null, [trip], valued());
  assert.equal(c.dcaHalted, true);
  assert.equal(c.kind, 'circuit-breaker');
});

test('sharp 15m drop (-30%) trips the breaker on the 15m rule alone', async () => {
  const crash = series((ts) => (ts <= T0 - 15 * MIN ? 100 : 70));
  const client = stubClient(async () => crash);
  const signals = await collectBreakerSignals(client, valued());
  const sol = signals.find((s) => s.symbol === 'SOL');
  assert.ok(sol?.priceDrop15mPct !== undefined && sol.priceDrop15mPct <= -25, `drop15m=${sol?.priceDrop15mPct}`);
  // 1h drop is (70-100)/100 = -30%: above the -40 1h threshold, so only the 15m rule trips.
  assert.ok(sol?.priceDrop1hPct !== undefined && sol.priceDrop1hPct > -40, `drop1h=${sol?.priceDrop1hPct}`);
  assert.equal(evaluateCircuitBreaker(policy, sol).tripped, true);
});

test('normal volatility (-3% over 1h) does NOT trip', async () => {
  const calm = series((ts) => 100 - 3 * ((ts - (T0 - 130 * MIN)) / (130 * MIN)));
  const client = stubClient(async () => calm);
  const signals = await collectBreakerSignals(client, valued());
  for (const s of signals) {
    assert.equal(evaluateCircuitBreaker(policy, s).tripped, false, `${s.symbol} must not trip`);
  }
});

test('short history (<13 points) yields no drops — never a guessed trip', async () => {
  const short = { prices: [[T0 - 20 * MIN, 100], [T0 - 15 * MIN, 90], [T0 - 10 * MIN, 80], [T0 - 5 * MIN, 70], [T0, 55]] as [number, number][] };
  const client = stubClient(async () => short);
  const signals = await collectBreakerSignals(client, valued());
  for (const s of signals) {
    assert.equal(s.priceDrop15mPct, undefined);
    assert.equal(s.priceDrop1hPct, undefined);
    assert.equal(evaluateCircuitBreaker(policy, s).tripped, false);
  }
});

test('history fetch failure yields an empty signal — no false trip', async () => {
  const client = stubClient(async () => {
    throw new Error('simulated CoinGecko outage');
  });
  const signals = await collectBreakerSignals(client, valued());
  assert.equal(signals.length, 2, 'SOL + JUP signals present, USDC skipped');
  for (const s of signals) {
    assert.equal(evaluateCircuitBreaker(policy, s).tripped, false);
  }
});
