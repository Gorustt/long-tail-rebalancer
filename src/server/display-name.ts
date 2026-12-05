/**
 * Display-safe token names (owner 2026-12-05). Token symbols are
 * written by anyone who launches a token, so the dashboard and the
 * judge Snapshot never show them raw:
 * - bidi overrides, zero-width and control characters are removed
 *   (they can reverse or hide text, e.g. a fake "USDC");
 * - a short list of slurs and obscene words is masked;
 * - an empty or fully stripped symbol falls back to the short mint
 *   ("AbCd…WxYz") and is marked unverified.
 * - a famous ticker ("BTC", "SOL", "TRUMP") on a mint that is not
 *   that coin's known Solana mint is marked unverified.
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

// Names that dodge the list with look-alike characters ("P=NIS",
// "F=NTANYL", "SH1T") are folded to letters before a second test.
// A match there masks the whole name, since the disguise itself is
// the point. Drug names are included because a token named after a
// hard drug is not something a judge or a trader should see raw.
const DISGUISED = [...MASK, 'penis', 'fentanyl', 'cocaine', 'heroin'];
const FOLD: Record<string, string> = { '=': 'e', '3': 'e', '1': 'i', '!': 'i', '0': 'o', '@': 'a', '4': 'a', '$': 's', '5': 's', '7': 't' };
const PHALLIC = /8\s*[=~-]{2,}\s*[D>]/i;

function isDisguisedAbuse(clean: string): boolean {
  if (PHALLIC.test(clean)) return true;
  const folded = [...clean.toLowerCase()].map((c) => FOLD[c] ?? c).join('').replace(/[^a-z]/g, '');
  return DISGUISED.some((w) => folded.includes(w));
}

export const MAX_NAME_CHARS = 24;

/**
 * Famous tickers that anyone can copy on a launchpad (the radar logs
 * dozens of "BTC", "SOL" and "TRUMP" tokens). A token using one of
 * them is shown as "Unverified ticker" unless its mint is the known
 * Solana mint of that coin. Tickers with no native Solana mint (BTC,
 * BNB, DOGE...) map to an empty list: on Solana they are always copies.
 */
const FAMOUS: Record<string, string[]> = {
  SOL: ['So11111111111111111111111111111111111111112'],
  WSOL: ['So11111111111111111111111111111111111111112'],
  USDC: ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'],
  TRUMP: ['6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN'],
  WBTC: ['3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh'],
  ETH: ['7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs'],
  WIF: ['EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm'],
  BONK: ['DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'],
  JUP: ['JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN'],
  BTC: [],
  BNB: [],
  XRP: [],
  DOGE: [],
  ADA: [],
  TRX: [],
  TON: [],
  AVAX: [],
  LINK: [],
  DOT: [],
  LTC: [],
  SHIB: [],
  PEPE: [],
};

/** True when the symbol copies a famous ticker and the mint is not that coin's known Solana mint. */
export function isTickerCopy(symbol: string, mint: string): boolean {
  const key = symbol.replace(/^\$/, '').trim().toUpperCase();
  const known = Object.prototype.hasOwnProperty.call(FAMOUS, key) ? FAMOUS[key] : undefined;
  return known !== undefined && !known.includes(mint);
}

export function shortMint(mint: string): string {
  return mint.length <= 10 ? mint : `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

/** Display name + whether it could not be shown as the token itself states it. */
export function displayName(symbol: string | null | undefined, mint: string): { name: string; nameUnverified: boolean } {
  const raw = typeof symbol === 'string' ? symbol : '';
  let clean = raw.replace(UNSAFE, '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  let changed = clean !== raw.trim();
  let masked = false;
  if (MASK_TEST.test(clean)) {
    clean = clean.replace(MASK_RE, (m) => `${m[0]}${'*'.repeat(m.length - 1)}`);
    changed = masked = true;
  } else if (isDisguisedAbuse(clean)) {
    const chars = [...clean];
    clean = `${chars[0]}${'*'.repeat(Math.min(chars.length - 1, 7))}`;
    changed = masked = true;
  }
  if ([...clean].length > MAX_NAME_CHARS) {
    clean = `${[...clean].slice(0, MAX_NAME_CHARS - 1).join('')}…`;
  }
  if (clean === '') return { name: shortMint(mint), nameUnverified: true };
  // A masked name gets the mint's first characters, so two masked tokens
  // ("P****") stay told apart (review 2026-12-05).
  if (masked) clean = `${clean} · ${mint.slice(0, 4)}`;
  return { name: clean, nameUnverified: changed || isTickerCopy(clean, mint) };
}
