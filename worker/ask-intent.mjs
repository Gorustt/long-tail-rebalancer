// Guardian gives an entry call (Entry OK / Wait / Avoid) only when the visitor
// asks for one in their own words. "cek BONK", a bare address or "why is it
// down" get the live numbers without a call. Read from the visitor's own text,
// never from the model's rewrite, so it holds when the model is down.

// Someone who already holds the token is not asking whether to enter.
const HOLDING = /\b(?:sudah|udah|dah|telah|already)\s+(?:beli|membeli|bought|buy|ape[ds]?|masuk|hold|holding|pegang|punya)\b|\bbought\b|\bi(?:'m| am)?\s+holding\b|\bi hold\b|\b(?:lagi|masih)\s+(?:pegang|hold)\b/i;
const ENTRY = /\b(?:entry|entries|buy|ape|aping|worth|layak|beli|dibeli|membeli|serok|nyerok|masuk|invest|investasi)\b/i;

/** True when the question asks whether to enter: "is BONK a good entry", "BONK layak dibeli sekarang?". */
export function entryIntent(q) {
  // Other people buying ("banyak yang beli", "people are buying", "buying pressure") is a reason for a move, not an ask to enter.
  const s = String(q || '').replace(/\b(?:yang|yg|banyak|orang|pada|people|whales?|they|others|everyone)\s+(?:(?:are|lagi|pada)\s+)?(?:beli|membeli|buy|buying|masuk)\b|\bbuy(?:ing)?\s+pressure\b|\bbuys?\s+(?:vs|and)\s+sells?\b/gi, ' ');
  return ENTRY.test(s) && !HOLDING.test(s);
}
