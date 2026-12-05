import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import {
  classifyExit,
  loadExitCheckConfig,
  pickExitTokens,
  rawAmount,
  refreshExitChecks,
  sellQuote,
  type ExitCandidate,
} from '../src/intelligence/exit-check';

const { cfg, sha256 } = loadExitCheckConfig(path.join(process.cwd(), 'config', 'exit-check.json'));
const R = cfg.rules;

/** Fake Jupiter: answers by the USD size implied by the raw amount (price $0.01, 6 decimals). */
function fakeFetch(answer: (usd: number) => { status: number; outLamports?: number }): typeof fetch {
  return (async (url: string) => {
    const amount = Number(new URL(url).searchParams.get('amount'));
    const usd = Math.round((amount / 1e6) * 0.01);
    const a = answer(usd);
    if (a.status !== 200) return { ok: false, status: a.status, text: async () => 'no route found' } as Response;
    return { ok: true, status: 200, json: async () => ({ outAmount: String(a.outLamports ?? 0), router: 'metis', transaction: null, requestId: 'r' }) } as Response;
  }) as unknown as typeof fetch;
}

const SOL = 200; // $ per SOL in the fakes
const lamportsFor = (usd: number) => Math.round((usd / SOL) * 1e9);

test('exit check: config is xc1 with the three sizes and a hash', () => {
  assert.equal(cfg.version, 'xc1');
  assert.deepEqual(cfg.read.sizesUsd, [100, 1000, 10000]);
  assert.match(sha256, /^[0-9a-f]{64}$/);
});

test('exit check: raw amount is integer math in token units', () => {
  assert.equal(rawAmount(100, 0.01, 6), '10000000000');
  assert.equal(rawAmount(1, 2, 9), '500000000');
  assert.equal(rawAmount(100, 0, 6), null);
  assert.equal(rawAmount(100, 0.01, 40), null);
});

test('exit check: no route for $100 is the honeypot-style danger', () => {
  const c = classifyExit([{ usd: 100, route: false }, { usd: 1000, route: false }, { usd: 10000, route: false }], R);
  assert.equal(c.status, 'NO_ROUTE');
  assert.match(c.text, /honeypot/);
});

test('exit check: a big loss at $1,000 is a thin exit; a small one passes', () => {
  const thin = classifyExit([{ usd: 100, route: true, receiveUsd: 95, lossPct: 5 }, { usd: 1000, route: true, receiveUsd: 600, lossPct: 40 }], R);
  assert.equal(thin.status, 'THIN');
  assert.match(thin.text, /−40%/);
  const ok = classifyExit([{ usd: 100, route: true, receiveUsd: 98, lossPct: 2 }, { usd: 1000, route: true, receiveUsd: 970, lossPct: 3 }, { usd: 10000, route: true, receiveUsd: 5000, lossPct: 50 }], R);
  assert.equal(ok.status, 'OK');
  assert.match(ok.text, /\$1k sells back for about \$970/);
});

test('exit check: a network failure is not checked, never no route', async () => {
  const boom = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  const q = await sellQuote('M', 100, 0.01, 6, SOL, cfg, { fetchFn: boom });
  assert.equal(q.route, null);
  assert.equal(classifyExit([q], R).status, 'NOT_CHECKED');
});

test('exit check: a 400 from Jupiter is no route', async () => {
  const q = await sellQuote('M', 100, 0.01, 6, SOL, cfg, { fetchFn: fakeFetch(() => ({ status: 400 })) });
  assert.equal(q.route, false);
});

test('exit check: refresh quotes picks, stops at the first size with no route, and reuses fresh results', async () => {
  const picks: ExitCandidate[] = [
    { mint: 'A', symbol: 'A', trendingRank: 1, opportunity: 50 },
    { mint: 'B', symbol: 'B', trendingRank: null, opportunity: 80, presets: { balanced: { verdict: 'pass' } } },
  ];
  const market = { A: { priceUsd: 0.01, decimals: 6 }, B: { priceUsd: 0.01, decimals: 6 } };
  let calls = 0;
  const f = fakeFetch((usd) => {
    calls += 1;
    return usd >= 1000 ? { status: 400 } : { status: 200, outLamports: lamportsFor(usd * 0.97) };
  });
  const now = Date.parse('2026-12-05T20:00:00Z');
  const { file, fresh } = await refreshExitChecks(picks, market, SOL, null, cfg, sha256, '2026-12-05T19:00:00Z', { nowMs: now, fetchFn: f, sleep: async () => {} });
  assert.equal(fresh.length, 2);
  assert.equal(calls, 4); // $100 and $1,000 each; $10,000 skipped after no route
  assert.equal(file.tokens.A.status, 'THIN');
  assert.equal(file.tokens.A.sizes.length, 3);
  assert.ok(Math.abs((file.tokens.A.sizes[0].lossPct ?? 0) - 3) < 0.01);
  const again = await refreshExitChecks(picks, market, SOL, file, cfg, sha256, null, { nowMs: now + 10 * 60_000, fetchFn: f, sleep: async () => {} });
  assert.equal(again.fresh.length, 0);
  assert.equal(calls, 4);
  assert.equal(again.file.tokens.B.status, 'THIN');
});

test('exit check: trending first, then preset passes, then the rest with enough data', () => {
  const t = (mint: string, over: Partial<ExitCandidate> = {}): ExitCandidate => ({ mint, symbol: mint, trendingRank: null, opportunity: 10, ...over });
  const picks = pickExitTokens([t('x', { opportunity: 99 }), t('p', { presets: { degen: { verdict: 'pass' } } }), t('t2', { trendingRank: 2 }), t('t1', { trendingRank: 1 }), t('lo', { lowConfidence: true, opportunity: 100 })], 4);
  assert.deepEqual(picks.map((p) => p.mint), ['t1', 't2', 'p', 'x']);
});
