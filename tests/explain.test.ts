import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanExplanation, explainMessages, pickExplainTokens, refreshExplanations, type ExplainToken } from '../src/chat/explain';
import { ChatProviderError, type ChatProvider } from '../src/chat/provider';

const tok = (mint: string, over: Partial<ExplainToken> = {}): ExplainToken => ({
  mint, symbol: mint.toUpperCase(), trendingRank: null, ageHours: 5, safety: 70, safetyConfidence: 80,
  opportunity: 50, opportunityConfidence: 80, lowConfidence: false,
  brief: { reds: [{ text: 'Pool is only 5h old' }], greens: [{ text: 'Mint authority revoked' }] }, ...over,
});

test('explain: trending first by rank, then tokens with enough data; low confidence left out', () => {
  const picks = pickExplainTokens([tok('a', { opportunity: 90 }), tok('b', { trendingRank: 2 }), tok('c', { trendingRank: 1 }), tok('d', { lowConfidence: true })], 15);
  assert.deepEqual(picks.map((t) => t.mint), ['c', 'b', 'a']);
});

test('explain: the prompt carries only shown facts and says not enough data under 50', () => {
  const m = explainMessages(tok('x', { safetyConfidence: 40 }));
  assert.match(m[1].content, /Safety: not enough data/);
  assert.doesNotMatch(m[1].content, /Safety score/);
  assert.match(m[1].content, /Pool is only 5h old/);
  assert.match(m[0].content, /Never tell the reader to buy/);
});

test('explain: clean drops footers and markdown, refuses verdict words', () => {
  assert.equal(cleanExplanation('**Thin pool.** Holders spread out.\nSimulation only · not financial advice'), 'Thin pool. Holders spread out.');
  assert.equal(cleanExplanation('You should buy now.'), null);
  assert.equal(cleanExplanation('   '), null);
  assert.ok((cleanExplanation('word. '.repeat(200)) ?? '').length <= 421);
});

test('explain: reuses a fresh one, caps new calls, stops on a rate limit and keeps the old text', async () => {
  const NOW = Date.parse('2026-12-05T19:00:00Z');
  let calls = 0;
  const provider: ChatProvider = {
    model: 'm1',
    async complete() {
      calls += 1;
      if (calls === 2) throw new ChatProviderError('rate_limited', 'slow down', 429);
      return 'Young pool. Supply is spread out.';
    },
  };
  const prev = {
    version: 'ex1' as const, generatedAt: '', model: 'm0',
    tokens: {
      fresh: { text: 'old fresh', at: new Date(NOW - 10 * 60_000).toISOString(), model: 'm0', symbol: 'FRESH' },
      stale: { text: 'old stale', at: new Date(NOW - 90 * 60_000).toISOString(), model: 'm0', symbol: 'STALE' },
    },
  };
  const out = await refreshExplanations(provider, [tok('fresh', { trendingRank: 1 }), tok('new', { trendingRank: 2 }), tok('stale', { trendingRank: 3 }), tok('later', { trendingRank: 4 })], prev, { nowMs: NOW });
  assert.equal(out.tokens.fresh.text, 'old fresh');
  assert.equal(out.tokens.new.text, 'Young pool. Supply is spread out.');
  assert.equal(out.tokens.stale.text, 'old stale'); // rate limited: kept
  assert.equal(out.tokens.later, undefined); // never asked after the stop
  assert.equal(calls, 2);
  assert.match(out.note ?? '', /rate_limited/);
});

test('explain: a 404 (model not served) stops the cycle with a plain note', async () => {
  let calls = 0;
  const p: ChatProvider = {
    model: 'm',
    complete: async () => {
      calls += 1;
      throw new ChatProviderError('http', 'chat provider returned HTTP 404', 404);
    },
  } as unknown as ChatProvider;
  const out = await refreshExplanations(p, [tok('a'), tok('b'), tok('c')], null, { nowMs: Date.parse('2026-12-05T20:00:00Z'), sleep: async () => {} });
  assert.equal(calls, 1);
  assert.equal(out.note, 'stopped early: http 404');
});

test('explain: answers the rules reject are counted in the note', async () => {
  const p = { model: 'm', complete: async () => 'You should buy now, it is safe.' } as unknown as ChatProvider;
  const out = await refreshExplanations(p, [tok('a')], null, { nowMs: Date.parse('2026-12-05T20:00:00Z'), sleep: async () => {} });
  assert.deepEqual(out.tokens, {});
  assert.equal(out.note, 'rejected x1');
});

test('provider: the error reason is short and never carries a key', async () => {
  const { providerReason, getChatProviderConfig } = await import('../src/chat/provider');
  assert.equal(providerReason([{ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }]), 'API key not valid. Please pass a valid API key.');
  assert.equal(providerReason({ error: { message: 'bad key AIzaSyA1234567890abcdefghij used' } }), 'bad key [hidden] used');
  assert.equal(providerReason({ nothing: 1 }), undefined);
  const prev = process.env.CHAT_API_KEY;
  process.env.CHAT_API_KEY = '"abc123"\n';
  assert.equal(getChatProviderConfig()?.apiKey, 'abc123');
  if (prev === undefined) delete process.env.CHAT_API_KEY;
  else process.env.CHAT_API_KEY = prev;
});
