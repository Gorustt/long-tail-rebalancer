/**
 * Stage D3 — chat daily limits (ChatLimits unit tests + engine
 * integration) and the Stage D2 privacy guard.
 *
 * Temp files/dirs only; no network, no real keys.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { answerQuestion } from '../src/chat/engine';
import { CHAT_DAILY_LIMIT, CHAT_OUTPUT_HARD_CAP_TOKENS, ChatLimits, chatDailyLimitFromEnv } from '../src/chat/limits';
import type { ChatProvider } from '../src/chat/provider';
import { defaultState, saveAgentState } from '../src/agent/state';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-chat-limits-'));
}

function limitsFile(): string {
  return path.join(tmpDir(), 'chat-limits.json');
}

const DAY_A = new Date('2026-12-03T10:00:00.000Z');
const DAY_B = new Date('2026-12-04T10:00:00.000Z');

test('constants: 20 requests/day, 4,000-token hard cap', () => {
  assert.equal(CHAT_DAILY_LIMIT, 20);
  assert.equal(CHAT_OUTPUT_HARD_CAP_TOKENS, 4000);
});

test('fresh counter allows 20 then denies the 21st; checkAndRecord increments', async () => {
  const limits = new ChatLimits(limitsFile());
  const first = await limits.read(DAY_A);
  assert.equal(first.allowed, true);
  assert.equal(first.used, 0);
  assert.equal(first.remaining, 20);
  for (let i = 1; i <= 20; i += 1) {
    const check = await limits.checkAndRecord(DAY_A);
    assert.equal(check.allowed, true, `call ${i} should be allowed`);
    assert.equal(check.used, i, `call ${i} should report used=${i}`);
    assert.equal(check.remaining, 20 - i);
  }
  const denied = await limits.checkAndRecord(DAY_A);
  assert.equal(denied.allowed, false);
  assert.equal(denied.used, 20);
  assert.equal(denied.remaining, 0);
  // A denied call does not increment past the limit.
  const after = await limits.read(DAY_A);
  assert.equal(after.used, 20);
  assert.equal(after.allowed, false);
});

test('date rollover resets the counter (explicit dates)', async () => {
  const file = limitsFile();
  const limits = new ChatLimits(file);
  await limits.checkAndRecord(DAY_A);
  await limits.checkAndRecord(DAY_A);
  await limits.checkAndRecord(DAY_A);
  assert.equal((await limits.read(DAY_A)).used, 3);
  // Next UTC day reads as a fresh counter.
  const nextDay = await limits.read(DAY_B);
  assert.equal(nextDay.allowed, true);
  assert.equal(nextDay.used, 0);
  assert.equal(nextDay.remaining, 20);
  assert.equal(nextDay.date, '2026-12-04');
  const recorded = await limits.checkAndRecord(DAY_B);
  assert.equal(recorded.allowed, true);
  assert.equal(recorded.used, 1);
  assert.equal(recorded.date, '2026-12-04');
});

test('corrupt file (invalid JSON) denies and never silently resets', async () => {
  const file = limitsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ this is not json', 'utf-8');
  const limits = new ChatLimits(file);
  const read = await limits.read(DAY_A);
  assert.equal(read.allowed, false);
  assert.equal(read.used, 20);
  assert.equal(read.remaining, 0);
  const check = await limits.checkAndRecord(DAY_A);
  assert.equal(check.allowed, false);
  // The corrupt file is untouched (no silent reset to 0).
  assert.equal(fs.readFileSync(file, 'utf-8'), '{ this is not json');
});

test('corrupt file (invalid shape) denies: missing used, negative used, bad date', async () => {
  const shapes = ['{"date":"2026-12-03"}', '{"date":"2026-12-03","used":-1}', '{"date":"not-a-date","used":0}', '{"date":"2026-12-03","used":1.5}', '[]'];
  for (const shape of shapes) {
    const file = limitsFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, shape, 'utf-8');
    const limits = new ChatLimits(file);
    assert.equal((await limits.read(DAY_A)).allowed, false, `shape ${shape} should deny`);
    assert.equal((await limits.checkAndRecord(DAY_A)).allowed, false, `shape ${shape} should deny on record`);
  }
});

test('reset() restores a fresh counter for the day', async () => {
  const limits = new ChatLimits(limitsFile());
  await limits.checkAndRecord(DAY_A);
  await limits.checkAndRecord(DAY_A);
  assert.equal((await limits.read(DAY_A)).used, 2);
  await limits.reset(DAY_A);
  const after = await limits.read(DAY_A);
  assert.equal(after.allowed, true);
  assert.equal(after.used, 0);
  assert.equal(after.remaining, 20);
});

test('defaultPath points at <cwd>/state/chat-limits.json; dateFor uses UTC', () => {
  assert.equal(ChatLimits.defaultPath(), path.join(process.cwd(), 'state', 'chat-limits.json'));
  assert.equal(ChatLimits.dateFor(new Date('2026-12-03T23:30:00.000Z')), '2026-12-03');
  assert.equal(ChatLimits.dateFor(new Date('2026-12-04T00:30:00.000Z')), '2026-12-04');
});

/** State dir with real holdings, at a normal (non-demo) path. */
function holdingsDir(): string {
  const base = tmpDir();
  const dir = path.join(base, 'state-live');
  fs.mkdirSync(dir, { recursive: true });
  const s = defaultState();
  s.totalUsd = 1039.5;
  s.lastCycle = '2026-12-03T04:00:00.000Z';
  s.holdings = [
    { amount: 6.2, currentPct: 86.48, driftPct: 36.48, priceUsd: 145, symbol: 'SOL', targetPct: 50, valueUsd: 899 },
  ];
  saveAgentState(dir, s);
  return dir;
}

test('engine integration: 20 allowed calls, 21st returns limitReached and never calls the provider', async () => {
  // Fixture holdings are synthetic demo data, so demo mode is
  // asserted EXPLICITLY here (Stage D follow-up) — the directory
  // name plays no role.
  const dir = holdingsDir();
  const limits = new ChatLimits(limitsFile());
  let calls = 0;
  const provider: ChatProvider = {
    complete: async () => {
      calls += 1;
      return 'llm answer';
    },
    completeDetailed: async () => {
      calls += 1;
      return { completionTokens: 10, text: 'llm answer' };
    },
    model: 'stub',
  };
  for (let i = 1; i <= 20; i += 1) {
    const result = await answerQuestion('What is my portfolio balance?', dir, { chatLimits: limits, provider, demoMode: true });
    assert.equal(result.engine, 'llm', `call ${i} should reach the provider`);
    assert.equal(result.limitReached, undefined);
  }
  assert.equal(calls, 20);
  const blocked = await answerQuestion('What is my portfolio balance?', dir, { chatLimits: limits, provider, demoMode: true });
  assert.equal(blocked.engine, 'rules');
  assert.equal(blocked.limitReached, true);
  assert.match(blocked.note ?? '', /Daily chat limit reached \(20 requests\/day\)/);
  assert.match(blocked.answer, /1039\.5/);
  // The limit check happens before the provider call: still 20 calls.
  assert.equal(calls, 20);
});

test('privacy guard: real holdings in a non-demo dir never reach the provider', async () => {
  const dir = holdingsDir();
  let calls = 0;
  const provider: ChatProvider = {
    complete: async () => {
      calls += 1;
      return 'should never be called';
    },
    completeDetailed: async () => {
      calls += 1;
      return { completionTokens: 1, text: 'should never be called' };
    },
    model: 'stub',
  };
  const result = await answerQuestion('What is my portfolio balance?', dir, { provider });
  assert.equal(calls, 0);
  assert.equal(result.engine, 'rules');
  assert.match(result.note ?? '', /Personal portfolio data is not sent to the AI provider/);
  assert.match(result.answer, /1039\.5/);
});

test('privacy guard: a state-demo path alone does NOT let the provider be called (Stage D follow-up)', async () => {
  // The same fixture, deliberately placed in a directory named
  // `state-demo` WITHOUT the explicit demoMode flag. The old
  // path-based classification would have let the provider be
  // called; the explicit-flag guard must block it.
  const base = tmpDir();
  const dir = path.join(base, 'state-demo');
  fs.mkdirSync(dir, { recursive: true });
  const s = defaultState();
  s.totalUsd = 1039.5;
  s.holdings = [
    { amount: 6.2, currentPct: 86.48, driftPct: 36.48, priceUsd: 145, symbol: 'SOL', targetPct: 50, valueUsd: 899 },
  ];
  saveAgentState(dir, s);
  let calls = 0;
  const provider: ChatProvider = {
    complete: async () => {
      calls += 1;
      return 'demo answer';
    },
    completeDetailed: async () => {
      calls += 1;
      return { completionTokens: 5, text: 'demo answer' };
    },
    model: 'stub',
  };
  const result = await answerQuestion('What is my portfolio balance?', dir, { provider });
  assert.equal(calls, 0);
  assert.equal(result.engine, 'rules');
  assert.match(result.note ?? '', /Personal portfolio data is not sent to the AI provider/);
  assert.match(result.answer, /1039\.5/);
});

test('chatDailyLimitFromEnv: whole numbers 1..500 only, else the default 20', () => {
  assert.equal(chatDailyLimitFromEnv(undefined), 20);
  assert.equal(chatDailyLimitFromEnv(''), 20);
  assert.equal(chatDailyLimitFromEnv('50'), 50);
  assert.equal(chatDailyLimitFromEnv('0'), 20);
  assert.equal(chatDailyLimitFromEnv('501'), 20);
  assert.equal(chatDailyLimitFromEnv('7.5'), 20);
  assert.equal(chatDailyLimitFromEnv('lots'), 20);
});
