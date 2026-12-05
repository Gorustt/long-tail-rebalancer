/**
 * Display-safe token names (owner 2026-12-05). Token symbols are
 * written by anyone who launches a token, so the dashboard and the
 * judge Snapshot never show them raw:
 * - bidi overrides, zero-width and control characters are removed
 *   (they can reverse or hide text, e.g. a fake "USDC");
 * - a short list of slurs and obscene words is masked;
 * - an empty or fully stripped symbol falls back to the short mint
 *   ("AbCd…WxYz") and is marked unverified.
 * The original symbol stays in the data files untouched.
 */

// Bidi controls (U+202A–U+202E, U+2066–U+2069), zero-width and BOM
// (U+200B–U+200F, U+FEFF), C0/C1 controls and the replacement char.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿�]/g;

// Kept short and literal on purpose: mask obvious abuse, never guess.
// Words that hide inside ordinary names (e.g. "rape" in GRAPE,
// "cock" in PEACOCK) are left out so real tickers are not mangled.
const MASK = ['fuck', 'shit', 'cunt', 'nigger', 'nigga', 'faggot', 'retard', 'porn', 'pussy', 'whore', 'slut', 'bitch'];
const MASK_RE = new RegExp(`(${MASK.join('|')})`, 'gi');
const MASK_TEST = new RegExp(`(${MASK.join('|')})`, 'i');

export const MAX_NAME_CHARS = 24;

export function shortMint(mint: string): string {
  return mint.length <= 10 ? mint : `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

/** Display name + whether it could not be shown as the token itself states it. */
export function displayName(symbol: string | null | undefined, mint: string): { name: string; nameUnverified: boolean } {
  const raw = typeof symbol === 'string' ? symbol : '';
  let clean = raw.replace(UNSAFE, '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  let changed = clean !== raw.trim();
  if (MASK_TEST.test(clean)) {
    clean = clean.replace(MASK_RE, (m) => `${m[0]}${'*'.repeat(m.length - 1)}`);
    changed = true;
  }
  if ([...clean].length > MAX_NAME_CHARS) {
    clean = `${[...clean].slice(0, MAX_NAME_CHARS - 1).join('')}…`;
  }
  if (clean === '') return { name: shortMint(mint), nameUnverified: true };
  return { name: clean, nameUnverified: changed };
}
