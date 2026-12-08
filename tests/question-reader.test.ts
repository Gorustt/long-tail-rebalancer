import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { pathToFileURL } from 'url';

// 9 Dec: Gemini reads an Indonesian or mixed question first and puts it in the router's own words.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const load = new Function('u', 'return import(u)') as (u: string) => Promise<any>;
const Q = () => load(pathToFileURL(path.join(process.cwd(), 'worker', 'question-reader.mjs')).href);
const R = () => load(pathToFileURL(path.join(process.cwd(), 'worker', 'research.mjs')).href);
const W = () => load(pathToFileURL(path.join(process.cwd(), 'worker', 'guardian-api.mjs')).href);

const CA = 'J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump';
const ORIGIN = 'https://gorustt.github.io';
const ENV = { COINGECKO_API_KEY: 'cg-test', CHAT_API_KEY: 'ai-test', ALLOWED_ORIGINS: ORIGIN, SNAPSHOT_BASE: 'https://raw.example/snapshot/', COINGECKO_TIER: 'pro', CHAT_MODEL: 'test-model', CHAT_DAILY_LIMIT: '300' };

test('reader: only non-English questions go to Gemini first', async () => {
  const q = await Q();
  for (const s of ['MIHAO naik karena banyak yang beli?', 'Tolong cek koin troll', '$TROLL masih aman?', 'Kenapa harga BONK turun hari ini?']) assert.equal(q.looksIndonesian(s), true, s);
  for (const s of ['Is WIF safe to buy?', "What did you buy today?", "Is today's #1 trending token safe?", 'check ' + CA]) assert.equal(q.looksIndonesian(s), false, s);
});

test('reader: the router command is built in code from a verified token word', async () => {
  const q = await Q();
  assert.equal(q.canonicalQuestion({ intent: 'activity', token: 'MIHAO', window: '1h' }, 'MIHAO naik karena banyak yang beli?'), 'Check 1h trade activity for $MIHAO');
  assert.equal(q.canonicalQuestion({ intent: 'overview', token: 'troll' }, 'Tolong cek koin troll'), 'Check $troll');
  assert.equal(q.canonicalQuestion({ intent: 'check', token: 'troll' }, 'Tolong cek koin troll'), 'Check $troll', 'the old intent name is an overview');
  assert.equal(q.canonicalQuestion({ intent: 'entry', token: 'BONK' }, 'BONK layak dibeli sekarang?'), 'Is $BONK a good entry right now?');
  assert.equal(q.canonicalQuestion({ intent: 'movement', token: 'BONK', window: '24h' }, 'Kenapa harga BONK turun hari ini?'), 'Check 24h price move for $BONK');
  assert.equal(q.canonicalQuestion({ intent: 'risk', token: '$TROLL' }, '$TROLL masih aman?'), 'Buy risk check for $TROLL');
  assert.equal(q.canonicalQuestion({ intent: 'exit', token: 'WIF', usd: 500 }, 'bisa jual $500 WIF?'), 'Exit check for $WIF $500');
  assert.equal(q.canonicalQuestion({ intent: 'overview', token: null }, 'cek ' + CA + ' dong', [CA]), `Check ${CA}`);
  assert.equal(q.canonicalQuestion({ intent: 'holder_change', token: 'SATINU' }, 'holder SATINU banyak yang keluar?'), 'Check holder count for $SATINU');
  // A normal word, a token not in the question, an invented amount or "other" never become a command.
  assert.equal(q.canonicalQuestion({ intent: 'check', token: 'tolong' }, 'Tolong cek koin troll'), null);
  assert.equal(q.canonicalQuestion({ intent: 'check', token: 'BONK' }, 'Tolong cek koin troll'), null);
  assert.equal(q.canonicalQuestion({ intent: 'exit', token: 'WIF', usd: 9000 }, 'bisa jual WIF?'), 'Exit check for $WIF');
  assert.equal(q.canonicalQuestion({ intent: 'other', token: 'WIF' }, 'kamu beli WIF?'), null);
  assert.equal(q.canonicalQuestion({ intent: 'buy now', token: 'WIF' }, 'beli WIF?'), null);
  assert.equal(q.canonicalQuestion(null, 'cek WIF'), null);
  assert.deepEqual(q.parsePlan('```json\n{"intent":"check","token":"WIF"}\n```'), { intent: 'check', token: 'WIF' });
  assert.equal(q.parsePlan('not json'), null);
});

test('fallback: the word reader finds the token in Indonesian questions when Gemini is unavailable', async () => {
  const r = await R();
  assert.deepEqual(r.nameCandidates('MIHAO naik karena banyak yang beli?'), ['mihao']);
  assert.deepEqual(r.nameCandidates('Tolong cek koin troll'), ['troll']);
  assert.deepEqual(r.nameCandidates('Kenapa harga BONK turun hari ini?'), ['bonk']);
  assert.deepEqual(r.nameCandidates('$TROLL masih aman?'), ['TROLL']);
  assert.deepEqual(r.nameCandidates('Is WIF safe to buy?'), ['wif']);
  assert.deepEqual(r.nameCandidates('MIHAO lagi pump gara gara whale nggak sih bro?'), ['mihao whale', 'mihao']);
});

function harness(reader: (body: any) => string | null) {
  const searched: string[] = [];
  const models: any[] = [];
  const prev = globalThis.fetch;
  (globalThis as any).fetch = async (u: string, init: any) => {
    const url = String(u);
    if (url.endsWith('/chat/completions')) {
      const body = JSON.parse(init.body);
      models.push(body);
      if (/read one question about Solana tokens/.test(body.messages[0].content)) {
        const out = reader(body);
        return out === null ? new Response('{}', { status: 500 }) : new Response(JSON.stringify({ choices: [{ message: { content: out } }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"evidenceIds":[]}' } }] }), { status: 200 });
    }
    if (url.includes('/search/pools')) { searched.push(new URL(url).searchParams.get('query') || ''); return new Response(JSON.stringify({ data: [], included: [] }), { status: 200 }); }
    if (url.endsWith('radar.json')) return new Response(JSON.stringify({ generatedAt: new Date().toISOString(), tokens: [] }), { status: 200 });
    if (url.endsWith('.json')) return new Response('{}', { status: 200 });
    return new Response('{}', { status: 404 });
  };
  return { searched, models, restore: () => { (globalThis as any).fetch = prev; } };
}

test('worker /api/chat: Gemini reads "Tolong cek koin troll" and the search asks CoinGecko for troll, not tolong', async () => {
  const mod = await W();
  mod._resetForTests();
  const h = harness(() => '{"intent":"check","token":"troll","window":"1h","usd":null}');
  try {
    const post = (b: unknown) => mod.default.fetch(new Request('https://w.example/api/chat', { method: 'POST', body: JSON.stringify(b), headers: { origin: ORIGIN } }), ENV, {});
    const b = await (await post({ question: 'Tolong cek koin troll' })).json();
    assert.ok(h.searched.length >= 1);
    assert.ok(h.searched.every((s) => s.toLowerCase() === 'troll'), JSON.stringify(h.searched));
    assert.match(b.answer, /“troll”/);
    assert.match(h.models[0].messages[1].content, /QUESTION: Tolong cek koin troll/);
    assert.equal(h.models[0].temperature, 0);
  } finally { h.restore(); }
});

test('worker /api/chat: a token Gemini made up is refused and the word fallback runs', async () => {
  const mod = await W();
  mod._resetForTests();
  const h = harness(() => '{"intent":"movement","token":"BONK","window":"1h"}');
  try {
    const post = (b: unknown) => mod.default.fetch(new Request('https://w.example/api/chat', { method: 'POST', body: JSON.stringify(b), headers: { origin: ORIGIN } }), ENV, {});
    await (await post({ question: 'MIHAO naik karena banyak yang beli?' })).json();
    assert.ok(h.searched.length >= 1);
    assert.ok(h.searched.every((s) => s.toLowerCase() === 'mihao'), JSON.stringify(h.searched));
  } finally { h.restore(); }
});

test('worker /api/chat: the three screenshot-style questions reach the reader; $TICKER and context questions do not', async () => {
  const mod = await W();
  mod._resetForTests();
  const asked: string[] = [];
  const h = harness((body) => { asked.push(body.messages[1].content); return null; });
  try {
    const post = (b: unknown) => mod.default.fetch(new Request('https://w.example/api/chat', { method: 'POST', body: JSON.stringify(b), headers: { origin: ORIGIN } }), ENV, {});
    for (const question of ['MIHAO naik karena banyak yang beli?"', 'Tolong cek koin troll', 'Kenapa harga BONK turun hari ini?']) await post({ question });
    assert.deepEqual(asked, ['QUESTION: MIHAO naik karena banyak yang beli?"', 'QUESTION: Tolong cek koin troll', 'QUESTION: Kenapa harga BONK turun hari ini?']);
    asked.length = 0;
    for (const question of ['$TROLL masih aman?', 'Apa yang belum dicek?', 'cek ' + CA]) await post({ question });
    assert.deepEqual(asked, []);
  } finally { h.restore(); }
});

test('worker /api/chat: Gemini down still finds the token; English questions skip the reader', async () => {
  const mod = await W();
  mod._resetForTests();
  const h = harness(() => null);
  try {
    const post = (b: unknown) => mod.default.fetch(new Request('https://w.example/api/chat', { method: 'POST', body: JSON.stringify(b), headers: { origin: ORIGIN } }), ENV, {});
    await (await post({ question: 'Kenapa harga BONK turun hari ini?' })).json();
    assert.ok(h.searched.length >= 1 && h.searched.every((s) => s.toLowerCase() === 'bonk'), JSON.stringify(h.searched));
    h.models.length = 0;
    await (await post({ question: 'Is WIF safe to buy?' })).json();
    assert.ok(h.models.every((m) => !/read one question about Solana tokens/.test(m.messages[0].content)));
  } finally { h.restore(); }
});

test('worker /api/chat: "Kenapa harga BONK turun?" checks BONK, not "harga BONK"; "cek koin troll" goes to the reader', async () => {
  const mod = await W();
  mod._resetForTests();
  const asked: string[] = [];
  const h = harness((body) => { asked.push(body.messages[1].content); return null; });
  try {
    const post = (b: unknown) => mod.default.fetch(new Request('https://w.example/api/chat', { method: 'POST', body: JSON.stringify(b), headers: { origin: ORIGIN } }), ENV, {});
    const b = await (await post({ question: 'Kenapa harga BONK turun?' })).json();
    assert.doesNotMatch(b.answer, /harga BONK/);
    assert.ok(h.searched.length >= 1 && h.searched.every((s) => s.toLowerCase() === 'bonk'), JSON.stringify(h.searched));
    await post({ question: 'cek koin troll' });
    assert.deepEqual(asked, ['QUESTION: cek koin troll']);
  } finally { h.restore(); }
});
