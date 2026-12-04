/**
 * Stage D2 — Gemini provider + chat integration (engine behaviors).
 *
 * All providers are fakes or stub-fetch instances (no network, no
 * real keys — fake key strings only). The state dirs are temp dirs
 * with synthetic holdings; tests pass `demoMode: true` explicitly
 * so the privacy guard lets the provider be called (Stage D
 * follow-up: a directory name classifies nothing).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { answerQuestion, CHAT_BUSY_MESSAGE, CHAT_FOOTER } from '../src/chat/engine';
import {
  ChatProviderError,
  DEFAULT_CHAT_MODEL,
  OpenAICompatibleProvider,
  type ChatCompletion,
  type ChatMessage,
  type ChatProvider,
  type ChatProviderConfig,
} from '../src/chat/provider';
import { defaultState, saveAgentState } from '../src/agent/state';
import type { AnalysisRecord } from '../src/analysis/history';

const FAKE_KEY = 'test-key-not-real';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-chat-gemini-'));
}

/** Temp state dir with synthetic holdings (demo data: the provider may be called only with explicit demoMode). */
function demoDir(): string {
  const dir = path.join(tmpDir(), 'state');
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

function storedRecord(overrides: Partial<AnalysisRecord> = {}): AnalysisRecord {
  return {
    analysisRuleVersion: 'v1',
    endpoint: '/coins/markets',
    fetchedAt: '2026-12-03T04:00:00.000Z',
    freshness: 'fresh',
    mint: 'DEW9dSN6QpWy111111111111111111111111111111',
    policyVersion: 'v1',
    reasons: ['Not enough pools passed the filters.'],
    runId: 'run-9f3a',
    scorerVersion: 'v1',
    source: 'coingecko-pro',
    status: 'DATA BELUM CUKUP',
    timestamp: '2026-12-03T04:00:00.000Z',
    validPoolCount: 1,
    // P0-5b: this factory builds fixture records.
    origin: 'fixture',
    ...overrides,
  };
}

interface FakeBehaviour {
  /** Text the fake returns (ignored when `error` is set). */
  text?: string;
  /** Reported completion tokens (null = unreported). */
  completionTokens?: number | null;
  /** Error the fake throws on every call (when set). */
  error?: ChatProviderError;
}

function fakeProvider(behaviour: FakeBehaviour, counter: { calls: number }): ChatProvider {
  return {
    complete: async () => {
      counter.calls += 1;
      if (behaviour.error !== undefined) throw behaviour.error;
      return behaviour.text ?? 'fake answer';
    },
    completeDetailed: async (): Promise<ChatCompletion> => {
      counter.calls += 1;
      if (behaviour.error !== undefined) throw behaviour.error;
      return { completionTokens: behaviour.completionTokens ?? null, text: behaviour.text ?? 'fake answer' };
    },
    model: 'fake-gemini',
  };
}

const QUESTION = 'What is my portfolio balance?';

test('DEFAULT_CHAT_MODEL is gemini-3.1-flash-lite', () => {
  assert.equal(DEFAULT_CHAT_MODEL, 'gemini-3.1-flash-lite');
});

test('completeDetailed returns text + usage.completion_tokens; complete() delegates to it', async () => {
  const config: ChatProviderConfig = { apiKey: FAKE_KEY, baseUrl: 'https://api.example.test/v1', model: 'gemini-3.1-flash-lite', timeoutMs: 5000 };
  const fetchFn = async () => ({
    json: async () => ({ choices: [{ message: { content: 'detailed answer' } }], usage: { completion_tokens: 42 } }),
    ok: true,
    status: 200,
  });
  const provider = new OpenAICompatibleProvider(config, fetchFn);
  assert.deepEqual(await provider.completeDetailed([{ content: 'hi', role: 'user' }]), {
    completionTokens: 42,
    text: 'detailed answer',
  });
  assert.equal(await provider.complete([{ content: 'hi', role: 'user' }]), 'detailed answer');
});

test('completeDetailed reports null completionTokens when usage is absent', async () => {
  const config: ChatProviderConfig = { apiKey: FAKE_KEY, baseUrl: 'https://api.example.test/v1', model: 'gemini-3.1-flash-lite', timeoutMs: 5000 };
  const fetchFn = async () => ({
    json: async () => ({ choices: [{ message: { content: 'no usage here' } }] }),
    ok: true,
    status: 200,
  });
  const provider = new OpenAICompatibleProvider(config, fetchFn);
  assert.deepEqual(await provider.completeDetailed([{ content: 'hi', role: 'user' }]), {
    completionTokens: null,
    text: 'no usage here',
  });
});

test('HTTP 429 becomes kind rate_limited with status 429', async () => {
  const config: ChatProviderConfig = { apiKey: FAKE_KEY, baseUrl: 'https://api.example.test/v1', model: 'gemini-3.1-flash-lite', timeoutMs: 5000 };
  const fetchFn = async () => ({ json: async () => ({ error: { message: 'quota' } }), ok: false, status: 429 });
  const provider = new OpenAICompatibleProvider(config, fetchFn);
  await assert.rejects(provider.completeDetailed([{ content: 'hi', role: 'user' }]), (e: unknown) => {
    assert.ok(e instanceof ChatProviderError);
    assert.equal(e.kind, 'rate_limited');
    assert.equal(e.status, 429);
    assert.doesNotMatch(e.message, /test-key-not-real/);
    return true;
  });
});

test('other non-2xx stays kind http with status set', async () => {
  const config: ChatProviderConfig = { apiKey: FAKE_KEY, baseUrl: 'https://api.example.test/v1', model: 'gemini-3.1-flash-lite', timeoutMs: 5000 };
  const fetchFn = async () => ({ json: async () => ({ error: { message: 'boom' } }), ok: false, status: 503 });
  const provider = new OpenAICompatibleProvider(config, fetchFn);
  await assert.rejects(provider.completeDetailed([{ content: 'hi', role: 'user' }]), (e: unknown) => {
    assert.ok(e instanceof ChatProviderError);
    assert.equal(e.kind, 'http');
    assert.equal(e.status, 503);
    return true;
  });
});

test('(a) model text never changes the stored status/runId', async () => {
  const dir = demoDir();
  const counter = { calls: 0 };
  const provider = fakeProvider(
    { completionTokens: 50, text: 'Everything is confirmed and all good — status ALL GOOD, run run-other.' },
    counter,
  );
  const result = await answerQuestion(QUESTION, dir, { analysisRecord: storedRecord(), provider, demoMode: true });
  assert.equal(result.engine, 'llm');
  assert.match(result.answer, /ALL GOOD/);
  // The returned status/runId are the STORED ones, verbatim — not the model's.
  assert.equal(result.status, 'DATA BELUM CUKUP');
  assert.equal(result.runId, 'run-9f3a');
  assert.equal(counter.calls, 1);
});

test('(b) provider failure kinds fall back to rules; 429 is not retried, 5xx/timeout retried once', async () => {
  // P3: a rate-limited provider answers with the polite busy message
  // instead of the rules fallback — the other kinds still fall back.
  const cases: { error: ChatProviderError; expectedCalls: number; note: RegExp; kind: string; busy?: boolean }[] = [
    { error: new ChatProviderError('timeout', 'timed out'), expectedCalls: 2, kind: 'timeout', note: /AI provider unavailable \(timeout\)/ },
    { error: new ChatProviderError('network', 'ECONNREFUSED'), expectedCalls: 1, kind: 'network', note: /AI provider unavailable \(network\)/ },
    { error: new ChatProviderError('http', 'chat provider returned HTTP 500', 500), expectedCalls: 2, kind: 'http', note: /AI provider unavailable \(http\)/ },
    { error: new ChatProviderError('rate_limited', 'chat provider quota exhausted (HTTP 429)', 429), expectedCalls: 1, kind: 'rate_limited', note: /AI provider quota exhausted \(rate_limited\)/, busy: true },
    { error: new ChatProviderError('response', 'empty answer'), expectedCalls: 1, kind: 'response', note: /AI provider unavailable \(response\)/ },
  ];
  for (const c of cases) {
    const dir = demoDir();
    const counter = { calls: 0 };
    const provider = fakeProvider({ error: c.error }, counter);
    const result = await answerQuestion(QUESTION, dir, { provider, demoMode: true });
    assert.equal(result.engine, 'rules', `kind ${c.kind} should fall back to rules`);
    assert.match(result.note ?? '', c.note, `kind ${c.kind} note`);
    if (c.busy === true) {
      assert.equal(result.answer, CHAT_BUSY_MESSAGE, `kind ${c.kind} answers with the busy message`);
    } else {
      assert.match(result.answer, /1039\.5/, `kind ${c.kind} falls back to the grounded rules answer`);
    }
    assert.equal(counter.calls, c.expectedCalls, `kind ${c.kind} call count`);
  }
});

test('(c) empty provider response falls back to rules', async () => {
  const dir = demoDir();
  const config: ChatProviderConfig = { apiKey: FAKE_KEY, baseUrl: 'https://api.example.test/v1', model: 'gemini-3.1-flash-lite', timeoutMs: 5000 };
  const fetchFn = async () => ({
    json: async () => ({ choices: [{ message: { content: '   ' } }] }),
    ok: true,
    status: 200,
  });
  const provider = new OpenAICompatibleProvider(config, fetchFn);
  await assert.rejects(provider.completeDetailed([{ content: 'hi', role: 'user' }]), (e: unknown) => {
    assert.ok(e instanceof ChatProviderError);
    assert.equal(e.kind, 'response');
    return true;
  });
  const result = await answerQuestion(QUESTION, dir, { provider, demoMode: true });
  assert.equal(result.engine, 'rules');
  assert.match(result.note ?? '', /AI provider unavailable \(response\)/);
  assert.match(result.answer, /1039\.5/);
});

test('(d) over-cap via usage falls back (provider called once); over-cap via long text falls back; under-cap returns llm with usage', async () => {
  // usage.completionTokens = 4001 (> 4,000 hard cap)
  {
    const dir = demoDir();
    const counter = { calls: 0 };
    const provider = fakeProvider({ completionTokens: 4001, text: 'short but over cap' }, counter);
    const result = await answerQuestion(QUESTION, dir, { provider, demoMode: true });
    assert.equal(result.engine, 'rules');
    assert.match(result.note ?? '', /4,000-token hard cap/);
    assert.equal(counter.calls, 1);
  }
  // No usage reported + very long text: ceil(16004 / 4) = 4001 > 4000
  {
    const dir = demoDir();
    const counter = { calls: 0 };
    const provider = fakeProvider({ completionTokens: null, text: 'x'.repeat(16004) }, counter);
    const result = await answerQuestion(QUESTION, dir, { provider, demoMode: true });
    assert.equal(result.engine, 'rules');
    assert.match(result.note ?? '', /4,000-token hard cap/);
    assert.equal(counter.calls, 1);
  }
  // usage 100, within cap -> llm answer with usage captured
  {
    const dir = demoDir();
    const counter = { calls: 0 };
    const provider = fakeProvider({ completionTokens: 100, text: 'The portfolio totals $1039.5.' }, counter);
    const result = await answerQuestion(QUESTION, dir, { provider, demoMode: true });
    assert.equal(result.engine, 'llm');
    assert.equal(result.answer, `The portfolio totals $1039.5.\n\n${CHAT_FOOTER}`);
    assert.deepEqual(result.usage, { completionTokens: 100 });
    assert.equal(counter.calls, 1);
  }
  // Exactly at the cap (4000) is allowed
  {
    const dir = demoDir();
    const counter = { calls: 0 };
    const provider = fakeProvider({ completionTokens: 4000, text: 'exactly at cap' }, counter);
    const result = await answerQuestion(QUESTION, dir, { provider, demoMode: true });
    assert.equal(result.engine, 'llm');
    assert.equal(result.answer, `exactly at cap\n\n${CHAT_FOOTER}`);
  }
});

test('(e) reasoning_content / thoughts fields are never read or displayed', async () => {
  const dir = demoDir();
  const config: ChatProviderConfig = { apiKey: FAKE_KEY, baseUrl: 'https://api.example.test/v1', model: 'gemini-3.1-flash-lite', timeoutMs: 5000 };
  const fetchFn = async () => ({
    json: async () => ({
      choices: [
        {
          message: {
            content: 'The portfolio totals $1039.5.',
            reasoning_content: 'SECRET-THOUGHT-XYZ must never appear',
            thoughts: [{ text: 'MORE-SECRET-THINKING' }],
          },
        },
      ],
      usage: { completion_tokens: 12 },
    }),
    ok: true,
    status: 200,
  });
  const provider = new OpenAICompatibleProvider(config, fetchFn);
  const detailed = await provider.completeDetailed([{ content: 'hi', role: 'user' }]);
  assert.equal(detailed.text, 'The portfolio totals $1039.5.');
  assert.doesNotMatch(detailed.text, /SECRET-THOUGHT/);
  const result = await answerQuestion(QUESTION, dir, { provider, demoMode: true });
  assert.equal(result.engine, 'llm');
  assert.match(result.answer, /1039\.5/);
  assert.doesNotMatch(result.answer, /SECRET-THOUGHT-XYZ/);
  assert.doesNotMatch(result.answer, /MORE-SECRET-THINKING/);
});

test('(f) legacy provider with only complete() still works', async () => {
  const dir = demoDir();
  let calls = 0;
  const messagesSeen: ChatMessage[] = [];
  const provider: ChatProvider = {
    complete: async (messages) => {
      calls += 1;
      messagesSeen.push(...messages);
      return 'Legacy provider answer: $1039.5 total.';
    },
    model: 'legacy-stub',
  };
  assert.equal(provider.completeDetailed, undefined);
  const result = await answerQuestion(QUESTION, dir, { provider, demoMode: true });
  assert.equal(result.engine, 'llm');
  assert.equal(result.model, 'legacy-stub');
  assert.equal(result.answer, `Legacy provider answer: $1039.5 total.\n\n${CHAT_FOOTER}`);
  // No usage reported -> completionTokens null (short text stays under the cap).
  assert.deepEqual(result.usage, { completionTokens: null });
  assert.equal(calls, 1);
  assert.equal(messagesSeen[0].role, 'system');
});
