/**
 * Stage D follow-up — Privacy Guard regression tests.
 *
 * Root cause fixed here: the guard used to classify demo data by
 * directory name (any path containing a `state-demo` segment), so
 * personal portfolio data placed in such a directory bypassed the
 * guard and could be sent to the provider. Demo mode is now an
 * EXPLICIT option (default off); the path classifies nothing.
 *
 * All providers are stubs (no network, no real keys). The holdings
 * fixtures are synthetic demo data in shape, but they are treated
 * as PERSONAL unless the test passes demoMode: true explicitly —
 * that is exactly the property under test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { answerQuestion, CHAT_FOOTER } from '../src/chat/engine';
import { buildChatContext } from '../src/chat/context';
import type { ChatMessage, ChatProvider } from '../src/chat/provider';
import { defaultState, saveAgentState } from '../src/agent/state';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-privacy-guard-'));
}

/** State dir with holdings, under the given leaf directory name. */
function holdingsDir(leaf: string): string {
  const dir = path.join(tmpDir(), leaf);
  fs.mkdirSync(dir, { recursive: true });
  const s = defaultState();
  s.totalUsd = 1039.5;
  s.lastCycle = '2026-12-03T04:00:00.000Z';
  s.holdings = [
    { amount: 6.2, currentPct: 86.48, driftPct: 36.48, priceUsd: 145, symbol: 'SOL', targetPct: 50, valueUsd: 899 },
    { amount: 100, currentPct: 9.62, driftPct: -20.38, priceUsd: 1, symbol: 'USDC', targetPct: 30, valueUsd: 100 },
  ];
  saveAgentState(dir, s);
  return dir;
}

interface CapturingStub {
  provider: ChatProvider;
  state: { calls: number; messagesSeen: ChatMessage[] };
}

/** Stub provider that records every call and every message it receives. */
function capturingStub(text = 'stub provider answer'): CapturingStub {
  const state: { calls: number; messagesSeen: ChatMessage[] } = { calls: 0, messagesSeen: [] };
  const provider: ChatProvider = {
    complete: async (messages) => {
      state.calls += 1;
      state.messagesSeen.push(...messages);
      return text;
    },
    completeDetailed: async (messages) => {
      state.calls += 1;
      state.messagesSeen.push(...messages);
      return { completionTokens: 10, text };
    },
    model: 'stub',
  };
  return { provider, state };
}

const QUESTION = 'What is my portfolio balance?';

test('(1) synthetic data with explicit demoMode: true → fake provider IS used', async () => {
  const dir = holdingsDir('state');
  const stub = capturingStub('demo-mode answer');
  const result = await answerQuestion(QUESTION, dir, { provider: stub.provider, demoMode: true });
  assert.equal(stub.state.calls, 1);
  assert.equal(result.engine, 'llm');
  assert.equal(result.answer, `demo-mode answer\n\n${CHAT_FOOTER}`);
});

test('(2) personal portfolio data in a directory named state-demo (no flag) → BLOCKED', async () => {
  const dir = holdingsDir('state-demo');
  const stub = capturingStub('must never appear');
  const result = await answerQuestion(QUESTION, dir, { provider: stub.provider });
  assert.equal(stub.state.calls, 0);
  assert.equal(result.engine, 'rules');
  assert.match(result.note ?? '', /Personal portfolio data is not sent to the AI provider/);
  assert.doesNotMatch(result.answer, /must never appear/);
});

test('(3) personal portfolio data in a normal directory, demoMode: false → BLOCKED', async () => {
  const dir = holdingsDir('state-live');
  const stub = capturingStub('must never appear');
  const result = await answerQuestion(QUESTION, dir, { provider: stub.provider, demoMode: false });
  assert.equal(stub.state.calls, 0);
  assert.equal(result.engine, 'rules');
  assert.match(result.note ?? '', /Personal portfolio data is not sent to the AI provider/);
});

test('(4) unclassifiable data (demoMode omitted) → fail-closed', async () => {
  const dir = holdingsDir('state');
  // Content-based classification: holdings are present and no
  // demo assertion was ever made, so the context is personal.
  assert.equal(buildChatContext(dir).containsPersonalData, true);
  const stub = capturingStub('must never appear');
  const result = await answerQuestion(QUESTION, dir, { provider: stub.provider });
  assert.equal(stub.state.calls, 0);
  assert.equal(result.engine, 'rules');
  assert.match(result.note ?? '', /Personal portfolio data is not sent to the AI provider/);
});

test('(5) the provider never receives sensitive context', async () => {
  // Blocked call: the stub records nothing at all.
  const blockedDir = holdingsDir('state-demo');
  const blocked = capturingStub('must never appear');
  await answerQuestion(QUESTION, blockedDir, { provider: blocked.provider });
  assert.equal(blocked.state.calls, 0);
  assert.equal(blocked.state.messagesSeen.length, 0);
  // Allowed call (explicit demo mode): the stub receives exactly
  // the demo context — and nothing else was ever sent to it.
  const demoDir = holdingsDir('state');
  const allowed = capturingStub('demo-mode answer');
  const result = await answerQuestion(QUESTION, demoDir, { provider: allowed.provider, demoMode: true });
  assert.equal(result.engine, 'llm');
  assert.equal(allowed.state.calls, 1);
  const userMsg = allowed.state.messagesSeen.find((m) => m.role === 'user');
  assert.ok(userMsg, 'provider must receive a user message with the context');
  assert.match(userMsg.content, /1039\.5/);
  assert.match(userMsg.content, /SOL/);
});

test('(6) Rules Fallback still returns a safe answer when blocked', async () => {
  const dir = holdingsDir('state-demo');
  const stub = capturingStub('PROVIDER-ONLY-TEXT-7f3a');
  const result = await answerQuestion(QUESTION, dir, { provider: stub.provider });
  assert.equal(stub.state.calls, 0);
  assert.equal(result.engine, 'rules');
  assert.match(result.note ?? '', /Personal portfolio data is not sent to the AI provider/);
  // The fallback answers from local data: grounded, non-empty,
  // and provably not the provider's text.
  assert.match(result.answer, /1039\.5/);
  assert.match(result.answer, /SOL/);
  assert.doesNotMatch(result.answer, /PROVIDER-ONLY-TEXT-7f3a/);
});
