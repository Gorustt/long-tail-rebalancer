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
import {
  ACTION_REFUSAL,
  answerQuestion,
  composeAnswer,
  formatWib,
  isActionRequest,
  renderFlagHistory,
  renderRadarList,
  renderTrendingList,
} from '../src/chat/engine';
import { callRadarTool, radarToolDefinitions } from '../src/chat/radar-tools';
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

test('no provider configured -> clear "needs a Gemini key" message, never the old rule-based FAQ', async () => {
  const dir = fullDir();
  const result = await answerQuestion('What is my portfolio balance?', dir, { provider: null, demoMode: true });
  assert.equal(result.engine, 'rules');
  assert.equal(result.model, undefined);
  // The message says plainly what is missing (owner 2026-12-05,
  // judge fix B). The old rule-based FAQ is never shown: its
  // safeguards text is stale and it never computes a decision card.
  assert.match(result.answer, /Chat needs a Gemini API key \(free at Google AI Studio\)/);
  assert.match(result.answer, /See README > Getting free keys/);
  assert.doesNotMatch(result.answer, /1039\.5/);
  assert.doesNotMatch(result.answer, /safeguards/i);
  assert.equal(result.decisionCard?.verdict, 'pending');
});

test('no provider configured + token question -> message + engine verdict + pending card', async () => {
  const dir = fullDir();
  // A BB84 snapshot with P2 scores, so the deterministic prefetch
  // can render its verdict without any LLM.
  const snapshot = fixtureSnapshot();
  const bb84 = {
    ...snapshot.tokens[0],
    mint: 'BB843oCDKgqZyQXiGfF5RAHF1ZYsEBQx8oxGq5dPZqHq',
    name: 'BB84',
    symbol: 'BB84',
    safety: { score: 80, confidence: 83.3, dangers: [], reasons: ['Mint authority revoked', 'Freeze authority revoked'], unavailable: ['LP lock/burn state'] },
    opportunity: { score: 74.2, confidence: 65, components: [], fading: false, reasons: ['holders +12%'], unavailable: [] },
  };
  writeSnapshot(dir, { ...snapshot, tokens: [bb84] });
  const tools = {
    definitions: radarToolDefinitions(),
    call: (name: string, input: unknown) =>
      callRadarTool(name as never, input, { liveClient: null, radarConfigPath: path.join(dir, 'radar.json'), stateDir: dir }),
  };
  const result = await answerQuestion('Is BB84 safe for the Balanced preset?', dir, { provider: null, demoMode: true, tools });
  assert.equal(result.engine, 'rules');
  // The message comes first, then the engine-rendered verdict.
  // d1-v2: every Safety/Opportunity number carries its confidence.
  assert.ok(result.answer.startsWith('Chat needs a Gemini API key (free at Google AI Studio).'));
  // The data answer (owner 2026-12-05): one row per preset, the
  // fail reason copied from the engine's own verdict.
  assert.match(result.answer, /\*\*BB84\*\* · Safety 80 \(confidence 83\.3\) · Opportunity 74\.2 \(confidence 65\)/);
  assert.match(result.answer, /\| Safe \| Fails · Safety 80 \(confidence 83\.3\) < 85 \|/);
  assert.match(result.answer, /\| Balanced \| Passes \|/);
  assert.match(result.answer, /Not checked: LP lock\/burn state/);
  // No decision service was injected, so the card stays pending —
  // the verdict is shown, but no decision is claimed.
  assert.equal(result.decisionCard?.verdict, 'pending');
  assert.equal(result.decisionCard?.proofStatus, 'pending');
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

test('formatWib converts an ISO timestamp to WIB (UTC+7)', () => {
  assert.equal(formatWib('2026-12-04T18:25:13.000Z'), '2026-12-05 01:25 WIB');
  assert.equal(formatWib('2026-12-05T00:00:00.000Z'), '2026-12-05 07:00 WIB');
  assert.equal(formatWib('not-a-date'), 'not-a-date');
});

test('renderTrendingList renders the engine list with scores and the (light) tag', () => {
  const text = renderTrendingList({
    asOf: '2026-12-05T03:40:00.000Z',
    tokens: [
      { symbol: 'QI', safety: 100, safetyConfidence: 66.7, opportunity: 60.3, opportunityConfidence: 66.7, lowConfidence: false, scoring: 'full' },
      { symbol: 'Jesus', safety: 100, safetyConfidence: 50, opportunity: 57.8, opportunityConfidence: 50, lowConfidence: false, scoring: 'light' },
      { symbol: 'ZEC', safety: 40, safetyConfidence: 50, opportunity: 50, opportunityConfidence: 30, lowConfidence: false, scoring: 'light' },
    ],
  });
  assert.ok(text !== null);
  assert.match(text, /The top 3 trending tokens on Solana/);
  assert.match(text, /1\. QI: Safety 100 \(confidence 66\.7\), Opportunity 60\.3 \(confidence 66\.7\)/);
  // The light tag is visible, so a provisional score is never
  // mistaken for a full one (the 2026-12-05 Jesus/SQI problem).
  assert.match(text, /2\. Jesus \(light\): Safety 100 \(confidence 50\), Opportunity 57\.8 \(confidence 50\)/);
  assert.match(text, /3\. ZEC \(light\): Safety 40 \(confidence 50\)/);
  assert.equal(renderTrendingList({ tokens: 'nope' }), null);
});

test('renderRadarList renders passing and blocked with the block reason', () => {
  const text = renderRadarList({
    preset: 'balanced',
    thresholds: { safetyMin: 70, opportunityMin: 60 },
    passing: [
      { symbol: 'QI', safety: 100, safetyConfidence: 66.7, opportunity: 60.3, opportunityConfidence: 66.7, lowConfidence: false, scoring: 'full' },
    ],
    blocked: [
      { symbol: 'BB84', safety: 80, safetyConfidence: 50, opportunity: 70.8, opportunityConfidence: 66.7, lowConfidence: false, scoring: 'full', reason: 'safety 80 < 85' },
    ],
  });
  assert.ok(text !== null);
  assert.match(text, /Tokens passing the Balanced preset \(Safety ≥ 70 , Opportunity ≥ 60\)/);
  assert.match(text, /- QI: Safety 100 \(confidence 66\.7\), Opportunity 60\.3 \(confidence 66\.7\)/);
  assert.match(text, /Blocked \(met the Opportunity minimum but failed Safety/);
  assert.match(text, /- BB84: Safety 80 \(confidence 50\), Opportunity 70\.8 \(confidence 66\.7\) — safety 80 < 85/);
  assert.equal(renderRadarList({ preset: 'balanced', passing: [] }), null);
});

test('renderRadarList disambiguates two different tokens sharing a symbol, and dedupes one mint twice', () => {
  // Live 2026-12-05: two different "Organic" mints, both passing
  // Balanced with identical scores, rendered as two identical
  // lines. They are different tokens — both stay, with the mint
  // prefix telling them apart.
  const text = renderRadarList({
    preset: 'balanced',
    thresholds: { safetyMin: 70, opportunityMin: 60 },
    passing: [
      { mint: '5476LRjpVnKqoTPP9PPT8AzNBk15u5KviGcW8Chypump', symbol: 'Organic', safety: 80, safetyConfidence: 42.9, opportunity: 63.2, opportunityConfidence: 45, lowConfidence: false, scoring: 'full' },
      { mint: '6TfxJpNgsaS8DL1zGYcuArKRfEcqwdrENc5nAU8vCx3A', symbol: 'Organic', safety: 80, safetyConfidence: 42.9, opportunity: 63.2, opportunityConfidence: 45, lowConfidence: false, scoring: 'full' },
      { mint: '6TfxJpNgsaS8DL1zGYcuArKRfEcqwdrENc5nAU8vCx3A', symbol: 'Organic', safety: 80, safetyConfidence: 42.9, opportunity: 63.2, opportunityConfidence: 45, lowConfidence: false, scoring: 'full' },
      { mint: 'BB843oCDKgqZyQXiGfF5RAHF1ZYsEBQx8oxGq5dPZqHq', symbol: 'BB84', safety: 80, safetyConfidence: 83.3, opportunity: 62.7, opportunityConfidence: 100, lowConfidence: false, scoring: 'full' },
    ],
    blocked: [],
  });
  assert.ok(text !== null);
  assert.match(text, /Organic \(5476…\): Safety 80/);
  assert.match(text, /Organic \(6Tfx…\): Safety 80/);
  // The same mint twice collapses to one line.
  assert.equal((text.match(/Organic \(6Tfx…\)/g) ?? []).length, 1);
  // A unique symbol renders bare, with no mint prefix.
  assert.match(text, /- BB84: Safety 80/);
  assert.doesNotMatch(text, /BB84 \(/);
});

test('renderTrendingList disambiguates two different tokens sharing a symbol', () => {
  const text = renderTrendingList({
    asOf: '2026-12-05T03:40:00.000Z',
    tokens: [
      { mint: '5476LRjpVnKqoTPP9PPT8AzNBk15u5KviGcW8Chypump', symbol: 'Organic', safety: 80, safetyConfidence: 42.9, opportunity: 63.2, opportunityConfidence: 45, lowConfidence: false, scoring: 'full' },
      { mint: '6TfxJpNgsaS8DL1zGYcuArKRfEcqwdrENc5nAU8vCx3A', symbol: 'Organic', safety: 80, safetyConfidence: 42.9, opportunity: 63.2, opportunityConfidence: 45, lowConfidence: false, scoring: 'full' },
    ],
  });
  assert.ok(text !== null);
  assert.match(text, /1\. Organic \(5476…\): Safety 80/);
  assert.match(text, /2\. Organic \(6Tfx…\): Safety 80/);
});

test('renderFlagHistory cites the flag time in WIB and the current snapshot', () => {
  const text = renderFlagHistory(
    {
      symbol: 'BB84',
      flags: [
        { ts: '2026-12-04T18:25:13.000Z', kind: 'flag', preset: 'balanced', safety: 80, safetyConfidence: 50, opportunity: 70.8, opportunityConfidence: 75, reason: 'opportunity 70.8 >= 60, safety 80 >= 70' },
        { ts: '2026-12-04T18:25:13.000Z', kind: 'block', preset: 'safe', safety: 80, safetyConfidence: 50, opportunity: 70.8, opportunityConfidence: 75, reason: 'safety 80 < 85' },
      ],
    },
    { safety: { score: 80, confidence: 83.3 }, opportunity: { score: 61.6, confidence: 100 } },
  );
  assert.ok(text !== null);
  assert.match(text, /Flag history for BB84 \(times are WIB/);
  assert.match(text, /- 2026-12-05 01:25 WIB — Balanced flagged: Safety 80 \(confidence 50\), Opportunity 70\.8 \(confidence 75\)\./);
  assert.match(text, /- 2026-12-05 01:25 WIB — Safe BLOCKED: Safety 80 \(confidence 50\), Opportunity 70\.8 \(confidence 75\)\./);
  assert.match(text, /Current snapshot: Safety 80 \(confidence 83\.3\), Opportunity 61\.6 \(confidence 100\)\./);
  assert.match(text, /Opportunity 70\.8 at 01:25 WIB, now 61\.6/);
  assert.equal(renderFlagHistory({ flags: [] }, null), null);
});

test('composeAnswer puts the rendered list first, then the model text, then the footer', () => {
  const out = composeAnswer('1. QI: Safety 100, Opportunity 60.3', 'QI leads the list.');
  assert.ok(out.startsWith('1. QI: Safety 100, Opportunity 60.3\n\nQI leads the list.'));
  assert.match(out, /Simulation only · not financial advice · Data by CoinGecko API/);
  const plain = composeAnswer(null, 'Just text.');
  assert.ok(plain.startsWith('Just text.'));
});
