/**
 * Display-safe token names (owner 2026-12-05): bidi/zero-width/control
 * characters stripped, obvious abuse masked, empty names fall back to
 * the short mint and are marked unverified. Ordinary tickers that
 * merely contain a masked word's letters are not mangled.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { displayName, shortMint, MAX_NAME_CHARS } from '../src/server/display-name';

const MINT = 'AbCdEfGhJkLmNoPqRsTuVwXyZ123456789abcdWxYz';

test('display-name: a plain ticker is shown as is and verified', () => {
  assert.deepEqual(displayName('BONK', MINT), { name: 'BONK', nameUnverified: false });
  assert.deepEqual(displayName('  wif  ', MINT), { name: 'wif', nameUnverified: false });
});

test('display-name: bidi overrides and zero-width characters are removed and flagged', () => {
  const rlo = String.fromCharCode(0x202e);
  const zw = String.fromCharCode(0x200b);
  const r = displayName(`US${zw}DC${rlo}`, MINT);
  assert.equal(r.name, 'USDC');
  assert.equal(r.nameUnverified, true);
  const ctrl = displayName(`A${String.fromCharCode(0x07)}B`, MINT);
  assert.equal(ctrl.name, 'AB');
  assert.equal(ctrl.nameUnverified, true);
});

test('display-name: abusive words are masked, real tickers that contain similar letters are kept', () => {
  const bad = ['f', 'u', 'c', 'k'].join('');
  const r = displayName(`${bad.toUpperCase()}COIN`, MINT);
  assert.equal(r.name, 'F***COIN');
  assert.equal(r.nameUnverified, true);
  assert.deepEqual(displayName('GRAPE', MINT), { name: 'GRAPE', nameUnverified: false });
  assert.deepEqual(displayName('PEACOCK', MINT), { name: 'PEACOCK', nameUnverified: false });
});

test('display-name: empty or fully stripped names fall back to the short mint', () => {
  assert.deepEqual(displayName(null, MINT), { name: shortMint(MINT), nameUnverified: true });
  assert.deepEqual(displayName('', MINT), { name: 'AbCd…WxYz', nameUnverified: true });
  assert.deepEqual(displayName(String.fromCharCode(0x202e, 0x200b), MINT), { name: 'AbCd…WxYz', nameUnverified: true });
  assert.equal(shortMint('short'), 'short');
});

test('display-name: very long names are cut to the display limit', () => {
  const r = displayName('A'.repeat(80), MINT);
  assert.equal([...r.name].length, MAX_NAME_CHARS);
  assert.ok(r.name.endsWith('…'));
});
