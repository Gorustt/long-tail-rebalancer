/**
 * The chat's non-LLM data answer (owner 2026-12-05): local times,
 * compact USD, the preset table, and the cooldown / cache helpers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatLocalTime, formatUsd, renderTokenDataAnswer, safeTimeZone } from '../src/chat/data-answer';
import { AnswerCache, ProviderCooldown } from '../src/chat/engine';

test('safeTimeZone: a valid zone passes, junk falls back to Asia/Jakarta', () => {
  assert.equal(safeTimeZone('Europe/Berlin'), 'Europe/Berlin');
  assert.equal(safeTimeZone('Not/AZone'), 'Asia/Jakarta');
  assert.equal(safeTimeZone(42), 'Asia/Jakarta');
  assert.equal(safeTimeZone('x'.repeat(100)), 'Asia/Jakarta');
});

test('formatLocalTime: WIB by default, the zone short name elsewhere, raw text on a bad date', () => {
  assert.equal(formatLocalTime('2026-12-04T18:25:00.000Z'), '5 Dec 01:25 WIB');
  assert.match(formatLocalTime('2026-12-04T18:25:00.000Z', 'UTC'), /^4 Dec 18:25 UTC$/);
  assert.equal(formatLocalTime('nope'), 'nope');
});

test('formatUsd: compact units, null for non-numbers', () => {
  assert.equal(formatUsd(1_234_567), '$1.2M');
  assert.equal(formatUsd(45_200), '$45.2K');
  assert.equal(formatUsd(1.234), '$1.23');
  assert.equal(formatUsd(0.000123456), '$0.000123');
  assert.equal(formatUsd(0), '$0');
  assert.equal(formatUsd(null), null);
  assert.equal(formatUsd(Number.NaN), null);
});

test('renderTokenDataAnswer: header, preset rows, dangers, basics, last flag, data time', () => {
  const out = renderTokenDataAnswer(
    {
      mint: 'MintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAZZZZ',
      symbol: 'AAA',
      safety: { score: 40, confidence: 70, dangers: ['mint authority ACTIVE'], reasons: ['top-10 hold 61%', 'young pool', 'third'], unavailable: ['LP lock'] },
      opportunity: { score: 66, confidence: 55, unavailable: ['LP lock', 'holder growth'] },
      presets: {
        safe: { verdict: 'fail', reason: 'Safety 40 < 85' },
        balanced: { verdict: 'fail', reason: 'Safety 40 < 70 | danger' },
        degen: { verdict: 'not_enough_data' },
      },
      priceUsd: 0.00042,
      liquidityUsd: 52_000,
      volumeH24Usd: 1_300_000,
      fetchedAt: '2026-12-05T05:00:00.000Z',
    },
    { flags: [{ ts: '2026-12-05T04:00:00.000Z', preset: 'safe', kind: 'block' }] },
  );
  assert.ok(out !== null);
  const lines = out.split('\n');
  assert.equal(lines[0], '**AAA** · Safety 40 (confidence 70) · Opportunity 66 (confidence 55)');
  assert.match(out, /\| Safe \| Fails · Safety 40 < 85 \|/);
  // A pipe inside a reason never breaks the table.
  assert.match(out, /\| Balanced \| Fails · Safety 40 < 70 \/ danger \|/);
  assert.match(out, /\| Degen \| Not enough data \|/);
  assert.match(out, /^Danger: mint authority ACTIVE$/m);
  assert.match(out, /^Why: top-10 hold 61%; young pool$/m);
  assert.match(out, /^Not checked: LP lock, holder growth$/m);
  assert.match(out, /^Price \$0\.000420 · Liquidity \$52\.0K · Volume 24h \$1\.3M$/m);
  assert.match(out, /^Last blocked: 5 Dec 11:00 WIB \(Safe\)$/m);
  assert.match(out, /^Data as of 5 Dec 12:00 WIB$/m);
});

test('renderTokenDataAnswer: short mint when no symbol; null on junk', () => {
  const out = renderTokenDataAnswer({ mint: 'ABCDEFGHIJKLMNOP', symbol: ' ' }, null);
  assert.ok(out?.startsWith('**ABCD…MNOP** · Safety n/a · Opportunity n/a'));
  assert.equal(renderTokenDataAnswer(null, null), null);
  assert.equal(renderTokenDataAnswer({ error: 'NOT_FOUND' }, null), null);
});

test('ProviderCooldown: inactive until tripped, then for the set time', () => {
  let now = 1_000;
  const c = new ProviderCooldown(500, () => now);
  assert.equal(c.active(), false);
  c.trip();
  assert.equal(c.active(), true);
  now += 499;
  assert.equal(c.active(), true);
  now += 1;
  assert.equal(c.active(), false);
});

test('AnswerCache: normalized key, TTL expiry, size cap evicts the oldest', () => {
  let now = 0;
  const cache = new AnswerCache(100, 2, () => now);
  const k1 = AnswerCache.key(' Is  BB84 safe? ', 'v1');
  assert.equal(k1, AnswerCache.key('is bb84 SAFE?', 'v1'));
  assert.notEqual(k1, AnswerCache.key('is bb84 SAFE?', 'v2'));
  cache.set(k1, { answer: 'a', engine: 'llm' });
  assert.equal(cache.get(k1)?.answer, 'a');
  now = 101;
  assert.equal(cache.get(k1), null);
  cache.set('x', { answer: 'x', engine: 'llm' });
  cache.set('y', { answer: 'y', engine: 'llm' });
  cache.set('z', { answer: 'z', engine: 'llm' });
  assert.equal(cache.get('x'), null);
  assert.equal(cache.get('z')?.answer, 'z');
});
