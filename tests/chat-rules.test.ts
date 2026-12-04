/**
 * Rule-based AI chat responder (local files only, no live AI).
 * Temp stateDir fixtures: state.json via `saveAgentState`,
 * decisions.jsonl via `DecisionLog.append`, intelligence.json via
 * `writeSnapshot` (validates, same shape as the real snapshot).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ruleBasedReply, RULE_BASED_FALLBACK } from '../src/chat/rules';
import { defaultState, saveAgentState } from '../src/agent/state';
import { DecisionLog, type LogEntry } from '../src/agent/decision-log';
import { writeSnapshot } from '../src/intelligence/snapshot';
import type { RadarSnapshot } from '../src/intelligence/types';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-chat-rules-'));
}

function fixtureSnapshot(): RadarSnapshot {
  return {
    generatedAt: '2026-12-02T13:31:06.691Z',
    mode: 'live',
    screenedOut: [],
    source: 'coingecko-pro',
    stats: { apiCalls: 10, discoveredPools: 1, distinctTokens: 1, scored: 1, screenedOut: 0 },
    tokens: [
      {
        advice: 'INVESTIGATE',
        components: [],
        composite: 89.1,
        confidenceBand: 'LOW_CONFIDENCE',
        confidencePct: 61.1,
        coveragePct: 61.1,
        facts: {
          holderCount: null,
          holderTrend7dPct: null,
          marketCapUsd: null,
          mcLiqRatio: null,
          poolCount: 1,
          poolCreatedAt: null,
          priceUsd: null,
          top10SumPct: null,
          top1Pct: null,
          totalReserveUsd: null,
          uniqueTradersH24: null,
          volumeH24Usd: null,
        },
        fetchedAt: '2026-12-02T13:31:06.691Z',
        flags: [],
        lifecycle: 'MATURE',
        mint: 'DEW9dSN6QpWy111111111111111111111111111111',
        missing: [],
        name: 'Super Inu',
        oldestPool: null,
        primaryPool: null,
        scoreStatus: 'PROVISIONAL',
        symbol: 'SI',
      },
    ],
    version: 1,
  };
}

function baseEntry(): LogEntry {
  return {
    breakerTrips: [],
    decision: 'rebalance',
    details: {},
    execution: 'dry-run',
    mode: 'demo',
    reason: 'SOL drifted 36.48pp beyond the ±5% threshold.',
    recommendedExit: [{ amountUsd: 40.5, asset: 'JUP', reason: 'Circuit breaker tripped.' }],
    smartMoneySignals: [],
    timestamp: '2026-12-03T04:00:00.000Z',
    totalUsd: 1039.5,
    trades: [{ status: 'dry-run-planned', trade: { amountUsd: 211.85, from: 'SOL', to: 'USDC' } }],
    txConfirmed: [],
    txOutcomes: [],
    txSignatures: [],
  };
}

/** stateDir with all three local files present. */
function fullDir(): string {
  const dir = tmpDir();
  const s = defaultState();
  s.totalUsd = 1039.5;
  s.lastCycle = '2026-12-03T04:00:00.000Z';
  s.holdings = [
    { amount: 6.2, currentPct: 86.48, driftPct: 36.48, priceUsd: 145, symbol: 'SOL', targetPct: 50, valueUsd: 899 },
    { amount: 100, currentPct: 9.62, driftPct: -20.38, priceUsd: 1, symbol: 'USDC', targetPct: 30, valueUsd: 100 },
  ];
  s.trips = [{ exitTo: 'USDC', reasons: ['Price fell -28% in 15 min (threshold -25%).'], symbol: 'JUP', tripped: true }];
  saveAgentState(dir, s);
  new DecisionLog(dir).append(baseEntry());
  writeSnapshot(dir, fixtureSnapshot());
  return dir;
}

test('portfolio answer contains the fixture total and holdings', () => {
  const dir = fullDir();
  const reply = ruleBasedReply('What is my portfolio balance?', dir);
  assert.match(reply, /1039\.5/);
  assert.match(reply, /SOL/);
  assert.match(reply, /USDC/);
});

test('last-decision answer contains the fixture kind and reason', () => {
  const dir = fullDir();
  const reply = ruleBasedReply('What did you do last?', dir);
  assert.match(reply, /rebalance/);
  assert.match(reply, /SOL drifted 36\.48pp/);
  assert.match(reply, /SOL → USDC/);
});

test('radar answer lists the fixture top token', () => {
  const dir = fullDir();
  const reply = ruleBasedReply('What is the best token on the radar?', dir);
  assert.match(reply, /SI/);
  assert.match(reply, /89\.1/);
});

test('breaker answer mentions the trip and the recommended exit', () => {
  const dir = fullDir();
  const reply = ruleBasedReply('Is the breaker tripped?', dir);
  assert.match(reply, /JUP TRIPPED/);
  assert.match(reply, /Recommended exit \(needs owner approval\): JUP \$40\.5/);
});

test('safeguards answer contains dry-run and Stage 2', () => {
  const dir = fullDir();
  const reply = ruleBasedReply('Is this safe? Is it real money?', dir);
  assert.match(reply, /dry-run/);
  assert.match(reply, /Stage 2/);
  assert.match(reply, /LIVE_MAINNET is OFF/);
});

test('unknown question -> fallback text', () => {
  const dir = fullDir();
  assert.equal(ruleBasedReply('What is the weather on Mars?', dir), RULE_BASED_FALLBACK);
});

test('missing files -> "not available yet", no invented numbers', () => {
  const dir = tmpDir(); // empty: no state.json, no decisions.jsonl, no intelligence.json
  const portfolio = ruleBasedReply('What is my balance?', dir);
  assert.match(portfolio, /not available yet/);
  assert.doesNotMatch(portfolio, /\$\d/);
  const radar = ruleBasedReply('Show me the radar top tokens', dir);
  assert.match(radar, /not available yet|No radar data yet/);
  assert.doesNotMatch(radar, /89\.1/);
  const last = ruleBasedReply('What did you do last?', dir);
  assert.match(last, /not available yet/);
});

test('malformed radar snapshot -> radar unavailable, never invented', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'intelligence.json'), '{broken');
  const reply = ruleBasedReply('radar top tokens please', dir);
  assert.match(reply, /not available yet/);
});

test('strategy answer shows holdings drift vs target and the last decision reason', () => {
  const dir = fullDir();
  const reply = ruleBasedReply('What is the strategy? Why rebalance?', dir);
  assert.match(reply, /SOL: current 86\.5% vs target 50% \(drift \+36\.48pp\)/);
  assert.match(reply, /USDC: current 9\.6% vs target 30%/);
  assert.match(reply, /SOL drifted 36\.48pp/);
});

test('trade-engine answer shows execution mode, trades, and tx outcomes', () => {
  const dir = fullDir();
  const reply = ruleBasedReply('What is the trade engine status?', dir);
  assert.match(reply, /execution=dry-run, mode=demo/);
  assert.match(reply, /SOL → USDC/);
  assert.match(reply, /No transactions were sent/);
});

test('rejection answer explains the recorded reason when a decision was blocked', () => {
  const dir = fullDir();
  const entry = baseEntry();
  entry.reason = 'UNKNOWN lock: skipping trade SOL -> USDC $211.85 — blocked by pending unknown intent intent-1.';
  entry.trades = [];
  new DecisionLog(dir).append(entry);
  const reply = ruleBasedReply('Why was my trade rejected?', dir);
  assert.match(reply, /Why it was rejected/);
  assert.match(reply, /UNKNOWN lock/);
});

test('rejection answer falls back to the gates when nothing was rejected', () => {
  const dir = fullDir();
  const reply = ruleBasedReply('Why was my trade rejected?', dir);
  assert.match(reply, /No rejection is recorded in the last decision/);
  assert.match(reply, /UNKNOWN lock|UNKNOWN transaction outcome/);
  assert.match(reply, /EXIT_APPROVED/);
});
