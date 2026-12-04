/**
 * AI Chat engine — refusal pre-check, provider routing, and fallback.
 * Fixtures reuse the rule-based responder's data files; the provider
 * is always a stub (no network, no key).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ACTION_REFUSAL, answerQuestion, isActionRequest } from '../src/chat/engine';
import { ChatProviderError, type ChatMessage, type ChatProvider } from '../src/chat/provider';
import { defaultState, saveAgentState } from '../src/agent/state';
import { DecisionLog, type LogEntry } from '../src/agent/decision-log';
import { writeSnapshot } from '../src/intelligence/snapshot';
import type { RadarSnapshot } from '../src/intelligence/types';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-chat-engine-'));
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

function fullDir(): string {
  // Fixtures are synthetic demo data. Demo mode is asserted
  // EXPLICITLY via `demoMode: true` in the answerQuestion calls
  // below — never by the directory name (Stage D follow-up:
  // a `state-demo` path segment classifies nothing). Real
  // holdings without the flag are fail-closed by the guard and
  // must never reach a provider — see
  // tests/chat-privacy-guard.test.ts.
  const dir = path.join(tmpDir(), 'state');
  fs.mkdirSync(dir, { recursive: true });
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

test('isActionRequest: imperatives are actions, past-tense questions are not', () => {
  assert.equal(isActionRequest('buy SOL'), true);
  assert.equal(isActionRequest('approve the exit'), true);
  assert.equal(isActionRequest('execute the rebalance'), true);
  assert.equal(isActionRequest('do it'), true);
  assert.equal(isActionRequest('please sell my JUP'), true);
  assert.equal(isActionRequest('did you buy SOL?'), false);
  assert.equal(isActionRequest('why was my trade rejected?'), false);
  assert.equal(isActionRequest('what did you do last?'), false);
  assert.equal(isActionRequest('was the trade executed?'), false);
  assert.equal(isActionRequest('show me the radar top tokens'), false);
});

test('action request is refused without calling the provider', async () => {
  const dir = fullDir();
  let calls = 0;
  const provider: ChatProvider = {
    complete: async () => {
      calls += 1;
      return 'should never be called';
    },
    model: 'stub',
  };
  const result = await answerQuestion('buy SOL now', dir, { provider });
  assert.equal(calls, 0);
  assert.equal(result.engine, 'rules');
  assert.equal(result.answer, ACTION_REFUSAL);
  assert.match(result.answer, /read-only/);
  assert.match(result.answer, /EXIT_APPROVED/);
});

test('no provider configured -> rule-based answer, engine rules', async () => {
  const dir = fullDir();
  const result = await answerQuestion('What is my portfolio balance?', dir, { provider: null, demoMode: true });
  assert.equal(result.engine, 'rules');
  assert.equal(result.model, undefined);
  assert.match(result.answer, /1039\.5/);
  assert.match(result.answer, /SOL/);
});

test('provider stub answers from the grounded context it receives', async () => {
  const dir = fullDir();
  let received: ChatMessage[] = [];
  const provider: ChatProvider = {
    complete: async (messages) => {
      received = messages;
      return 'The portfolio totals $1039.5 and SI leads the radar at 89.1.';
    },
    model: 'stub-model',
  };
  const result = await answerQuestion('Summarize my portfolio and radar', dir, { provider, demoMode: true });
  assert.equal(result.engine, 'llm');
  assert.equal(result.model, 'stub-model');
  assert.match(result.answer, /1039\.5/);
  // The provider received the system prompt + the grounded context.
  assert.equal(received[0].role, 'system');
  assert.match(received[0].content, /read-only/);
  assert.match(received[0].content, /never invent/);
  assert.equal(received[1].role, 'user');
  assert.match(received[1].content, /1039\.5/);
  assert.match(received[1].content, /89\.1/);
  assert.match(received[1].content, /SOL drifted 36\.48pp/);
  assert.match(received[1].content, /Summarize my portfolio and radar/);
});

test('provider failure falls back to rules with a note', async () => {
  const dir = fullDir();
  const provider: ChatProvider = {
    complete: async () => {
      throw new ChatProviderError('http', 'chat provider returned HTTP 500');
    },
    model: 'stub-model',
  };
  const result = await answerQuestion('What is my portfolio balance?', dir, { provider, demoMode: true });
  assert.equal(result.engine, 'rules');
  assert.match(result.note ?? '', /AI provider unavailable \(http\)/);
  assert.match(result.answer, /1039\.5/);
});
