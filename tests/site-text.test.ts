import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const T = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'text.js')) as {
  presetIn: (q: string, fallback: string | null) => string | null;
  dangerText: (code: string) => string;
  decisionAge: (ts: string, nowMs: number, maxMin?: number) => { min: number | null; stale: boolean };
  ageText: (min: number | null) => string;
};

test('presetIn: "safe" as a word is not the Safe preset (judge review bug)', () => {
  assert.equal(T.presetIn('Is Jesus safe for the Balanced preset?', 'safe'), 'balanced');
  assert.equal(T.presetIn('Is WIF safe for the Degen preset?', 'balanced'), 'degen');
  assert.equal(T.presetIn('Is BONK safe for the Safe preset?', 'degen'), 'safe');
  assert.equal(T.presetIn('Is BONK safe?', 'degen'), 'degen');
  assert.equal(T.presetIn('Show Safe picks right now', null), 'safe');
  assert.equal(T.presetIn('Balanced picks right now', null), 'balanced');
  assert.equal(T.presetIn('Is it safe to buy?', null), null);
  assert.equal(T.presetIn('anything', 'nonsense'), 'balanced');
});

test('dangerText: plain words, never a raw identifier', () => {
  assert.equal(T.dangerText('mintAuthorityActive'), 'creator can still mint more');
  assert.equal(T.dangerText('freezeAuthorityActive'), 'wallets can be frozen');
  assert.equal(T.dangerText('someNewDanger'), 'some new danger');
  assert.ok(!/[A-Z]/.test(T.dangerText('lpCreatorHeldUnlocked')));
});

test('decisionAge: a decision over an hour old is history', () => {
  const now = Date.parse('2026-12-05T14:00:00Z');
  assert.deepEqual(T.decisionAge('2026-12-05T13:30:00Z', now), { min: 30, stale: false });
  const old = T.decisionAge('2026-12-04T21:58:00Z', now);
  assert.equal(old.stale, true);
  assert.equal(T.ageText(old.min), '16 h ago');
  assert.equal(T.decisionAge('not a date', now).stale, true);
  assert.equal(T.ageText(5), '5 min ago');
  assert.equal(T.ageText(3 * 1440), '3 days ago');
});

test('replayLabel: a flag under 50% confidence reads as Not enough data, never a plain flag', () => {
  const R = (T as unknown as { replayLabel: (f: unknown) => string }).replayLabel;
  assert.equal(R({ kind: 'block', safetyConfidence: 90 }), 'Blocked');
  assert.equal(R({ kind: 'flag', safetyConfidence: 42.9, opportunityConfidence: 80 }), 'Flagged, low data: Not enough data');
  assert.equal(R({ kind: 'flag', safetyConfidence: 83.3, opportunityConfidence: 45 }), 'Flagged, low data: Not enough data');
  assert.equal(R({ kind: 'flag', safetyConfidence: 83.3, opportunityConfidence: 75 }), 'Flagged');
});
