// Follow-ups that lean on what is already on the visitor's screen:
// "yang kedua gimana?" picks from the candidate list shown last, and
// "dibanding BONK?" compares the token in focus with another one.
// The client sends the list and the token in focus; code checks both.
import { validChatAddress } from './research.mjs';

const ORD = { pertama: 1, first: 1, satu: 1, kedua: 2, second: 2, dua: 2, ketiga: 3, third: 3, tiga: 3, keempat: 4, fourth: 4, empat: 4, kelima: 5, fifth: 5, lima: 5 };
const ORD_WORD = Object.keys(ORD).join('|');
const FILLER = '(?:\\s+(?:gimana|bagaimana|dong|ya|sih|nih|deh|aja|saja|please|then|instead|bro|kak|gan))*';
const ORDINAL = new RegExp(`^(?:(?:kalau|kalo|terus|trus|lalu|and|what about|how about|check|cek|coba|pilih|pick)\\s+)?` +
  `(?:(?:yang|yg|the|nomor|no\\.?|number|option|opsi|pilihan|#)\\s*)?(${ORD_WORD}|[1-5])(?:\\s+(?:one|option|token|koin|coin))?${FILLER}\\s*[?!.]*$`, 'i');

/** 1-based position for "yang kedua gimana?", "the second one", "nomor 2", or null. */
export function ordinalPick(q) {
  const m = ORDINAL.exec(String(q || '').trim());
  if (!m) return null;
  // A bare digit needs a word in front ("nomor 2", "#2"); "2" alone is not a pick.
  if (/^[1-5]$/.test(m[1]) && !/(?:yang|yg|nomor|no\.?|number|option|opsi|pilihan|#)\s*[1-5]/i.test(q)) return null;
  return ORD[m[1].toLowerCase()] || Number(m[1]);
}

/**
 * The candidate list the client says is on screen, in order, at most 5: each entry is
 * a Solana mint or the question that option's button sends (exactly what a tap would send).
 */
export function activeCandidates(body) {
  const list = Array.isArray(body?.candidates) ? body.candidates : null;
  if (!list || !list.length || list.length > 5) return null;
  const ok = list.every((x) => typeof x === 'string' && x.trim().length > 0 && x.length <= 160 && !/[\u0000-\u001f]/.test(x));
  return ok && new Set(list).size === list.length ? list.map((x) => x.trim()) : null;
}

/** What picking that entry asks: "Check <mint>" for a mint, else the option's own question. */
export function candidateQuestion(entry) {
  return validChatAddress(entry) ? `Check ${entry}` : entry;
}

const OTHER = '(\\$?[A-Za-z0-9][A-Za-z0-9_.-]{1,43})';
const COMPARE_ACTIVE = new RegExp(`^(?:(?:kalau|kalo|terus|trus|lalu|and|how|what)\\s+)?(?:(?:is it|does it)\\s+)?` +
  `(?:(?:dibanding(?:kan|in)?|banding(?:in|kan)?)(?:\\s+(?:sama|dengan))?|compared?\\s+(?:to|with)|vs\\.?|versus)\\s+${OTHER}${FILLER}\\s*[?!.]*$`, 'i');

/** "dibanding BONK?", "compared to WIF", "vs $TROLL": the other token, or null. */
export function compareWithActive(q) {
  const m = COMPARE_ACTIVE.exec(String(q || '').trim());
  return m ? m[1] : null;
}
