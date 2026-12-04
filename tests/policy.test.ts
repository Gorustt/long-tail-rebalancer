/**
 * Fix 1 (DCA schedule) + Fix 4 (breaker merge / DCA halt) — pure-function tests.
 *
 * Fix 1 proof: DCA fires exactly on schedule and never twice in a row,
 * including the old bug case (lastDcaAtMs === null must NOT mean "due now").
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
  combineDecisions,
  decideDca,
  decideRebalance,
  evaluateCircuitBreaker,
  loadPolicy,
  valueHoldings,
  HoldingValue,
  Policy,
} from '../src/agent/policy';

const policy: Policy = loadPolicy(path.join(__dirname, '..', '..', 'config', 'policy.example.json'));

const HOUR = 3_600_000;

function valuedPortfolio(): HoldingValue[] {
  return valueHoldings(policy, [
    { amount: 6.2, coinId: 'solana', priceUsd: 145, symbol: 'SOL' },
    { amount: 100, coinId: 'usd-coin', priceUsd: 1, symbol: 'USDC' },
    { amount: 45, coinId: 'jupiter-exchange-solana', priceUsd: 0.9, symbol: 'JUP' },
  ]);
}

test('decideDca: null lastDcaAtMs is NOT due (old bug: fired every cycle)', () => {
  const d = decideDca(policy, Date.now(), null, 100);
  assert.ok(d, 'expected a decision object, not null');
  assert.equal(d.kind, 'no-data');
  assert.deepEqual(d.trades, []);
  assert.match(d.reason, /anchoring/i);
});

test('decideDca: fires only after a full interval, never twice in a row', () => {
  const t0 = 1_800_000_000_000;
  let lastDcaAtMs: number | null = null;
  const fireAt: number[] = [];
  // Simulate 5-minute cycles for 49 hours, threading lastDcaAtMs like the loop does.
  for (let now = t0; now <= t0 + 49 * HOUR; now += 5 * 60_000) {
    if (lastDcaAtMs === null) {
      // First sight: anchor, do not fire (the fix).
      const d = decideDca(policy, now, null, 100);
      assert.equal(d?.kind, 'no-data');
      lastDcaAtMs = now;
      continue;
    }
    const d = decideDca(policy, now, lastDcaAtMs, 100);
    if (d && d.kind === 'dca') {
      fireAt.push(now);
      lastDcaAtMs = now; // loop persists this after a planned/confirmed DCA
    }
  }
  // 24h interval over 49h: exactly 2 fires (t0+24h, t0+48h), never back-to-back.
  assert.equal(fireAt.length, 2);
  assert.equal(fireAt[0], t0 + 24 * HOUR);
  assert.equal(fireAt[1], t0 + 48 * HOUR);
});

test('decideDca: not due before the interval; insufficient USDC skips without a trade', () => {
  const t0 = 1_800_000_000_000;
  assert.equal(decideDca(policy, t0 + 1 * HOUR, t0, 100), null);
  assert.equal(decideDca(policy, t0 + 23 * HOUR, t0, 100), null);
  const due = decideDca(policy, t0 + 24 * HOUR + 1, t0, 100);
  assert.equal(due?.kind, 'dca');
  assert.equal(due?.trades[0].from, 'USDC');
  assert.equal(due?.trades[0].to, 'SOL');
  const poor = decideDca(policy, t0 + 24 * HOUR + 1, t0, 2);
  assert.equal(poor?.kind, 'no-data');
  assert.deepEqual(poor?.trades, []);
  const off = { ...policy, dca: { ...policy.dca, enabled: false } };
  assert.equal(decideDca(off, t0 + 48 * HOUR, t0, 100), null);
});

test('evaluateCircuitBreaker: Demo price drops only — trips on real crashes, not normal volatility', () => {
  assert.equal(evaluateCircuitBreaker(policy, { priceDrop1hPct: -45, symbol: 'SOL' }).tripped, true);
  assert.equal(evaluateCircuitBreaker(policy, { priceDrop15mPct: -30, symbol: 'SOL' }).tripped, true);
  assert.equal(evaluateCircuitBreaker(policy, { priceDrop15mPct: -5, priceDrop1hPct: -8, symbol: 'SOL' }).tripped, false);
  assert.equal(evaluateCircuitBreaker(policy, { symbol: 'SOL' }).tripped, false);
  const off = { ...policy, circuitBreaker: { ...policy.circuitBreaker, enabled: false } };
  assert.equal(evaluateCircuitBreaker(off, { priceDrop1hPct: -90, symbol: 'SOL' }).tripped, false);
});

test('combineDecisions: no trips — DCA included, rebalance intact', () => {
  const valued = valuedPortfolio();
  const rebalance = decideRebalance(policy, valued);
  assert.equal(rebalance.kind, 'rebalance');
  const t0 = 1_800_000_000_000;
  const dca = decideDca(policy, t0 + 25 * HOUR, t0, 100);
  const c = combineDecisions(policy, rebalance, dca, [], valued);
  assert.equal(c.dcaHalted, false);
  assert.deepEqual(c.recommendedExits, [], 'no trips => no recommended exits');
  assert.ok(c.trades.some((t) => t.from === 'USDC' && t.to === 'SOL'), 'DCA trade present');
  assert.ok(c.trades.some((t) => t.from === 'SOL'), 'rebalance sell present');
});

test('combineDecisions: breaker trip halts DCA and supersedes the rebalance sell of the same holding', () => {
  const valued = valuedPortfolio();
  const rebalance = decideRebalance(policy, valued);
  const t0 = 1_800_000_000_000;
  const dca = decideDca(policy, t0 + 25 * HOUR, t0, 100);
  assert.equal(dca?.kind, 'dca');
  // SOL trips: rebalance also wants to sell SOL (overweight) — the breaker exit must win.
  const trips = [evaluateCircuitBreaker(policy, { priceDrop1hPct: -50, symbol: 'SOL' })];
  assert.equal(trips[0].tripped, true);
  const c = combineDecisions(policy, rebalance, dca, trips, valued, { cycleId: 'cycle-test-1', nowMs: t0 });
  assert.equal(c.kind, 'circuit-breaker');
  assert.equal(c.dcaHalted, true);
  assert.match(c.haltReason ?? '', /DCA halted/);
  assert.equal(c.trades.some((t) => t.from === 'USDC' && t.to === 'SOL'), false, 'no DCA trade while halted');
  // INTENTIONALLY CHANGED (Item 2 / D4 / A2): a trip must NOT produce a
  // trade. It produces a recommendedExit; execution needs an owner
  // EXIT_APPROVED matched by exit-approval.ts (Item 5 wires it in).
  assert.equal(c.trades.some((t) => t.from === 'SOL'), false, 'no auto-exit trade for the tripped holding');
  assert.equal(c.recommendedExits.length, 1, 'exactly one recommended exit');
  const rec = c.recommendedExits[0];
  assert.equal(rec.asset, 'SOL');
  assert.ok(rec.amountUsd >= 899, 'exit recommends the whole holding');
  assert.match(rec.reason, /Circuit breaker tripped/);
  assert.equal(rec.breakerSignal, trips[0].reasons.join(' '));
  assert.equal(rec.cycleId, 'cycle-test-1');
  assert.equal(rec.createdAt, new Date(t0).toISOString());
  assert.equal(rec.expiresAt, new Date(t0 + 24 * HOUR).toISOString(), 'A3: recommendation expires 24h after creation');
});

test('combineDecisions: breaker trip below minTradeUsd produces no recommended exit', () => {
  const valued = valueHoldings(policy, [
    { amount: 6.2, coinId: 'solana', priceUsd: 145, symbol: 'SOL' },
    { amount: 100, coinId: 'usd-coin', priceUsd: 1, symbol: 'USDC' },
    { amount: 0.5, coinId: 'jupiter-exchange-solana', priceUsd: 0.9, symbol: 'JUP' }, // $0.45 < minTradeUsd $1
  ]);
  const rebalance = decideRebalance(policy, valued);
  const trips = [evaluateCircuitBreaker(policy, { priceDrop15mPct: -30, symbol: 'JUP' })];
  const c = combineDecisions(policy, rebalance, null, trips, valued);
  assert.deepEqual(c.recommendedExits, [], 'holding below minTradeUsd => no exit recommended');
  assert.equal(c.trades.some((t) => t.from === 'JUP' || t.to === 'JUP'), false, 'no trade touching the tripped holding');
});

test('combineDecisions: breaker trip also drops the rebalance BUY of the tripped holding', () => {
  const valued = valuedPortfolio();
  const rebalance = decideRebalance(policy, valued);
  // Sanity: without a trip, the rebalance buys JUP (underweight).
  assert.ok(rebalance.trades.some((t) => t.to === 'JUP'), 'rebalance buys JUP when no trip');
  const trips = [evaluateCircuitBreaker(policy, { priceDrop15mPct: -30, symbol: 'JUP' })];
  const c = combineDecisions(policy, rebalance, null, trips, valued);
  assert.equal(c.trades.some((t) => t.to === 'JUP'), false, 'no re-buy of the tripped holding');
  // INTENTIONALLY CHANGED (Item 2 / D4 / A2): no auto-exit trade — the
  // trip yields a recommendedExit instead (see previous test for the
  // full field assertions).
  assert.equal(c.trades.some((t) => t.from === 'JUP'), false, 'no auto-exit trade for the tripped holding');
  assert.equal(c.recommendedExits.length, 1);
  assert.equal(c.recommendedExits[0].asset, 'JUP');
  assert.equal(c.recommendedExits[0].amountUsd, 40.5, 'whole JUP holding recommended');
});

test('policy fixture has no holder/liquidity breaker fields (removed by fix 4)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'config', 'policy.example.json'), 'utf-8')) as Record<string, unknown>;
  const cb = raw.circuitBreaker as Record<string, unknown>;
  assert.equal('top10HoldersSoldPct' in cb, false);
  assert.equal('liquidityDrop1hPct' in cb, false);
  assert.equal('abnormalSellVolumeX' in cb, false);
  assert.ok(typeof cb.priceDrop15mPct === 'number' && typeof cb.priceDrop1hPct === 'number');
});
