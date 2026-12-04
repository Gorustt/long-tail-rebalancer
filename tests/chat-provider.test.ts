/**
 * AI Chat provider — OpenAI-compatible HTTP provider, stub fetch.
 * Verifies the request shape (URL, auth header, body), the response
 * parsing, and the error kinds. The API key must never appear in a
 * request body or an error message.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ChatProviderError,
  OpenAICompatibleProvider,
  getChatProvider,
  getChatProviderConfig,
  type ChatMessage,
  type ChatProviderConfig,
} from '../src/chat/provider';

const KEY = 'sk-test-key-that-must-never-leak';
const CONFIG: ChatProviderConfig = {
  apiKey: KEY,
  baseUrl: 'https://api.example.test/v1',
  model: 'test-model',
  timeoutMs: 5000,
};

interface Captured {
  url: string;
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal };
}

function okResponse(content: string) {
  return { json: async () => ({ choices: [{ message: { content } }] }), ok: true, status: 200 };
}

test('complete posts to {baseUrl}/chat/completions with bearer auth and temperature 0', async () => {
  let captured: Captured | undefined;
  const fetchFn = async (url: string, init: Captured['init']) => {
    captured = { init, url };
    return okResponse('hello from the provider');
  };
  const provider = new OpenAICompatibleProvider(CONFIG, fetchFn);
  const messages: ChatMessage[] = [
    { content: 'system prompt', role: 'system' },
    { content: 'user question', role: 'user' },
  ];
  assert.equal(await provider.complete(messages), 'hello from the provider');
  assert.ok(captured);
  assert.equal(captured.url, 'https://api.example.test/v1/chat/completions');
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(captured.init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(captured.init.body) as Record<string, unknown>;
  assert.equal(body.model, 'test-model');
  assert.equal(body.temperature, 0);
  assert.deepEqual(body.messages, messages);
  // The key is a header only — never in the body.
  assert.doesNotMatch(captured.init.body, /sk-test-key/);
});

test('non-2xx becomes a ChatProviderError of kind http, without the key', async () => {
  const fetchFn = async () => ({ json: async () => ({ error: { message: 'nope' } }), ok: false, status: 401 });
  const provider = new OpenAICompatibleProvider(CONFIG, fetchFn);
  await assert.rejects(provider.complete([{ content: 'hi', role: 'user' }]), (e: unknown) => {
    assert.ok(e instanceof ChatProviderError);
    assert.equal(e.kind, 'http');
    assert.match(e.message, /401/);
    assert.doesNotMatch(e.message, /sk-test-key/);
    return true;
  });
});

test('empty content becomes a ChatProviderError of kind response', async () => {
  const fetchFn = async () => okResponse('   ');
  const provider = new OpenAICompatibleProvider(CONFIG, fetchFn);
  await assert.rejects(provider.complete([{ content: 'hi', role: 'user' }]), (e: unknown) => {
    assert.ok(e instanceof ChatProviderError);
    assert.equal(e.kind, 'response');
    return true;
  });
});

test('missing choices becomes a ChatProviderError of kind response', async () => {
  const fetchFn = async () => ({ json: async () => ({}), ok: true, status: 200 });
  const provider = new OpenAICompatibleProvider(CONFIG, fetchFn);
  await assert.rejects(provider.complete([{ content: 'hi', role: 'user' }]), (e: unknown) => {
    assert.ok(e instanceof ChatProviderError);
    assert.equal(e.kind, 'response');
    return true;
  });
});

test('fetch throwing becomes a ChatProviderError of kind network', async () => {
  const fetchFn = async () => {
    throw new Error('ECONNREFUSED');
  };
  const provider = new OpenAICompatibleProvider(CONFIG, fetchFn);
  await assert.rejects(provider.complete([{ content: 'hi', role: 'user' }]), (e: unknown) => {
    assert.ok(e instanceof ChatProviderError);
    assert.equal(e.kind, 'network');
    return true;
  });
});

test('getChatProviderConfig returns null without CHAT_API_KEY', () => {
  const saved = process.env.CHAT_API_KEY;
  delete process.env.CHAT_API_KEY;
  try {
    assert.equal(getChatProviderConfig(), null);
    assert.equal(getChatProvider(), null);
  } finally {
    if (saved !== undefined) process.env.CHAT_API_KEY = saved;
  }
});

test('getChatProviderConfig reads key, base URL, model, and timeout from env', () => {
  const saved = { ...process.env };
  process.env.CHAT_API_KEY = 'env-key';
  process.env.CHAT_API_BASE_URL = 'https://api.groq.com/openai/v1/';
  process.env.CHAT_MODEL = 'llama-3.3-70b-versatile';
  process.env.CHAT_TIMEOUT_MS = '10000';
  try {
    const config = getChatProviderConfig();
    assert.ok(config);
    assert.equal(config.apiKey, 'env-key');
    assert.equal(config.baseUrl, 'https://api.groq.com/openai/v1');
    assert.equal(config.model, 'llama-3.3-70b-versatile');
    assert.equal(config.timeoutMs, 10000);
    assert.ok(getChatProvider());
  } finally {
    for (const k of ['CHAT_API_KEY', 'CHAT_API_BASE_URL', 'CHAT_MODEL', 'CHAT_TIMEOUT_MS']) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
