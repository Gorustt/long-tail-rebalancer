// CoinGecko-listed market assets. No chain selection, wallet, or execution.
import { safeName } from './research.mjs';
export const MARKET_ID = /^[a-z0-9][a-z0-9-]{0,95}$/;
export const MARKET_TERM = /^[a-zA-Z0-9][a-zA-Z0-9 ._+&'-]{0,63}$/;

export function historyIntent(question) {
  const q = String(question).trim().replace(/[?!.]+$/, '').trim();
  let m = q.match(/^(?:ath(?: of)?|all-time high of|what (?:was|is) the ath of|kapan ath|berapa ath)\s+(.+)$/i)
    || q.match(/^(.+)\s+ath$/i);
  let mode = 'ath', days = null;
  if (!m) {
    m = q.match(/^(?:history|price history(?: of| for)?|riwayat harga)\s+(.+?)\s+(7|30)(?:d|\s+days?|\s+hari)$/i);
    if (!m) return null;
    mode = 'history'; days = Number(m[2]);
  }
  const term = m[1].replace(/^\$/, '').trim();
  if (/^cg:/i.test(term)) {
    const id = term.slice(3).toLowerCase();
    return MARKET_ID.test(id) ? { mode, id, days } : null;
  }
  if (!MARKET_TERM.test(term) || /^(?:it|this|that|ini|itu|0x[0-9a-f]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/i.test(term)) return null;
  return { mode, term, days };
}

// A closed vocabulary for references, never a fuzzy interpretation of a new asset.
export function listedFollowUp(question) {
  const q = String(question).trim().replace(/[?!.]+$/, '').trim().replace(/[’‘]/g, "'");
  if (/^(?:how far (?:is it |is this |are we )?(?:from|below) (?:its |the )?(?:ath|all-time high)|(?:how far )?below (?:its )?ath|(?:berapa )?(?:jaraknya |jauhnya |jarak )?(?:dari|di bawah) ath)$/i.test(q)) return { mode: 'ath-gap' };
  if (/^(?:what(?:'s| is| was) its (?:ath|all-time high)|(?:and |what about )?(?:its |the )?(?:ath|all-time high)|(?:berapa |kapan )?ath(?:-?nya)?)$/i.test(q)) return { mode: 'ath' };
  const window = q.match(/^(?:(?:and|what about|show me|(?:now )?show|how about|kalau|tampilkan)\s+)?(?:the (?:last )?|last |rentang )?(7|30)(?:d|\s+days?|\s+hari)$/i);
  if (window) return { mode: 'history', days: Number(window[1]) };
  if (/^(?:what(?:'s| is) (?:its|the) price now|how much is it now|price now|harga sekarang|harganya sekarang|berapa harganya sekarang)$/i.test(q)) return {};
  return null;
}

export function listedHistorySwitch(question, days) {
  const m = String(question).trim().replace(/[?!.]+$/, '').match(/^(?:same for|do the same for|yang sama untuk)\s+(.+)$/i);
  if (!m) return null;
  const term = m[1].replace(/^\$/, '').trim();
  if (!MARKET_TERM.test(term) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(term) || /^0x/i.test(term)) return null;
  return { mode: 'history', term, days: [7,30].includes(days) ? days : null };
}

export function listedAthGap(id, listing, data, now = Date.now()) {
  const ath = listedAth(id, listing, data, now);
  if (!ath) return null;
  const raw = data.market_data.current_price?.usd;
  const observed = Date.parse(data.market_data.last_updated || data.last_updated || '');
  const latest = Number.isFinite(raw) && raw > 0 ? raw : null;
  const dated = Number.isFinite(observed) && observed > 0 && observed <= now;
  const fresh = dated && now - observed <= 15 * 60 * 1000;
  const comparable = fresh && latest !== null && latest <= ath.high && (!ath.highAt || observed >= Date.parse(ath.highAt));
  return { ...ath, mode: 'ath-gap', latest, latestAt: dated ? new Date(observed).toISOString() : null, old: dated && !fresh,
    belowAthPct: comparable ? (1 - latest / ath.high) * 100 : null };
}

export function listedAth(id, listing, data, now = Date.now()) {
  if (data?.id !== id || !Number.isFinite(data?.market_data?.ath?.usd) || data.market_data.ath.usd <= 0) return null;
  const time = Date.parse(data.market_data.ath_date?.usd || '');
  return { mode: 'ath', id, name: listing?.name || safeName(data.name), symbol: listing?.symbol || safeName(data.symbol),
    high: data.market_data.ath.usd, highAt: Number.isFinite(time) && time > 0 && time <= now ? new Date(time).toISOString() : null };
}

export function listedHistory(id, listing, data, days, now = Date.now()) {
  if (![7,30].includes(days) || !Array.isArray(data?.prices)) return null;
  const floor = now - days * 86400000, samples = new Map();
  for (const row of data.prices.slice(0, 2000)) {
    if (!Array.isArray(row) || !Number.isSafeInteger(row[0]) || row[0] < floor || row[0] > now ||
        !Number.isFinite(row[1]) || row[1] <= 0) continue;
    if (!samples.has(row[0])) samples.set(row[0], row[1]);
    else if (samples.get(row[0]) !== row[1]) samples.set(row[0], null);
  }
  const series = [...samples].filter(([, price]) => price !== null).sort((a,b) => a[0]-b[0]);
  if (series.length < 2) return null;
  const first = series[0], last = series.at(-1), chg = (last[1] / first[1] - 1) * 100;
  const step = Math.max(1, Math.ceil((series.length - 1) / 55));
  const points = series.filter((p,i) => i % step === 0 || i === series.length - 1);
  return { mode: 'history', id, name: listing?.name || null, symbol: listing?.symbol || null,
    days, points, start: first, end: last, change: Number.isFinite(chg) ? chg : null };
}

export function marketSelection(intent, id) {
  if (intent.mode === 'ath') return 'ATH cg:' + id;
  if (intent.mode === 'history') return 'History cg:' + id + ' ' + intent.days + 'd';
  return 'Market cg:' + id;
}

export function globalMarketIntent(question) {
  const q = String(question).trim().replace(/[?!.]+$/, '').trim();
  const explicit = q.match(/^(?:coin(?:gecko)? id|market cg:) *([a-z0-9-]+)$/i);
  if (explicit) return MARKET_ID.test(explicit[1].toLowerCase()) ? { id: explicit[1].toLowerCase() } : null;
  const m = q.match(/^(?:market(?: snapshot| data)?(?: for| on)?|coin ?gecko(?: price(?: of)?)?|price of|harga(?: sekarang)?|cek harga)\s+(.+)$/i)
    || q.match(/^what(?:'s| is) the price of\s+(.+)$/i)
    || q.match(/^(.+)\s+(?:price|market snapshot)$/i);
  const possessive = q.match(/^(?:what(?:'s| is) )?(.+?)[’']s price$/i);
  if (!m && !possessive) return null;
  const term = (possessive || m)[1].replace(/^\$/, '').trim();
  if (/^(?:it|this|that|ini|itu|now|sekarang|today|hari ini)$/i.test(term) ||
      /^(?:0x[a-f0-9]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(term) || !MARKET_TERM.test(term)) return null;
  return { term };
}

export function findListedAssets(payload, term) {
  if (!Array.isArray(payload?.coins)) return null;
  const normalize = (v) => typeof v === 'string' ? v.toLowerCase().trim().replace(/\s+/g, ' ') : '';
  const needle = normalize(term);
  const matches = new Map();
  for (const x of payload.coins) {
    if (!x || typeof x.id !== 'string' || !MARKET_ID.test(x.id) ||
      ![x.id, normalize(x.name), normalize(x.symbol)].includes(needle)) continue;
    if (!matches.has(x.id)) matches.set(x.id, { id: x.id, name: safeName(x.name), symbol: safeName(x.symbol) });
  }
  return { total: matches.size, options: [...matches.values()].slice(0, 5) };
}

export function listedQuote(id, listing, response, now = Date.now()) {
  const raw = response && Object.hasOwn(response, id) ? response[id] : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  const amount = (v) => finite(v) && v >= 0 ? v : null;
  const price = amount(raw.usd), cap = amount(raw.usd_market_cap), vol = amount(raw.usd_24h_vol);
  const change = finite(raw.usd_24h_change) && raw.usd_24h_change >= -100 ? raw.usd_24h_change : null;
  if (price === null && cap === null && vol === null && change === null) return null;
  const timestamp = Number.isSafeInteger(raw.last_updated_at) && raw.last_updated_at > 0 && raw.last_updated_at * 1000 <= now
    ? raw.last_updated_at * 1000 : null;
  return { id, name: listing?.name || null, symbol: listing?.symbol || null, price, cap, vol, change,
    updatedAt: timestamp === null ? null : new Date(timestamp).toISOString(), old: timestamp !== null && now - timestamp > 15 * 60 * 1000 };
}

// Listing comparisons are explicit about their data type; plain "$BONK vs $WIF"
// remains a Solana contract comparison rather than being silently reinterpreted.
const PAIR_METRICS = {
  'market cap': 'cap', 'market capitalization': 'cap', 'kapitalisasi pasar': 'cap',
  '24h volume': 'vol', '24h trading volume': 'vol', 'volume 24 jam': 'vol',
  '24h change': 'change', '24h price change': 'change', 'perubahan 24 jam': 'change',
  price: 'price', harga: 'price',
};
const METRIC_WORD = { cap:'market cap', vol:'24h volume', change:'24h change', price:'price' };

export function listedComparisonIntent(question) {
  const clean = String(question).trim().replace(/[?!.]+$/, '').trim();
  const tail = clean.match(/\s+(?:by|berdasarkan)\s+(market cap(?:italization)?|kapitalisasi pasar|24h (?:trading )?volume|volume 24 jam|24h (?:price )?change|perubahan 24 jam|price|harga)$/i);
  const body = tail ? clean.slice(0, tail.index) : clean;
  const pref = body.match(/^(?:compare\s+(?:(listed|market|coingecko)\s+)?|bandingkan\s+(?:(listing|pasar|coingecko)\s+)?)(.+)$/i);
  if (!pref) return null;
  const names = pref[3].split(/\s+(?:vs\.?|versus|and|with|dan|dengan)\s+/i);
  if (!tail && !pref[1] && !pref[2] && !names.some(x => /^cg:/i.test(x.trim()))) return null;
  const metric = tail ? PAIR_METRICS[tail[1].toLowerCase()] : 'cap';
  if (names.length !== 2) return { invalid: true };
  const pair = names.map((name) => {
    const term = name.trim().replace(/^\$/, '');
    if (/^cg:/i.test(term)) {
      const id = term.slice(3).toLowerCase();
      return MARKET_ID.test(id) ? { id } : null;
    }
    if (!MARKET_TERM.test(term) || /^(?:it|this|that|ini|itu)$|^0x/i.test(term) ||
        /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(term)) return null;
    return { term };
  });
  return pair.every(Boolean) ? { pair, metric } : { invalid: true };
}

export function listedPairSelection(pair, metric) {
  const name = (x) => x.id ? 'cg:' + x.id : x.term;
  return 'Compare listed ' + pair.map(name).join(' vs ') + ' by ' + METRIC_WORD[metric];
}

export function compareListedQuotes(assets, metric) {
  const [a,z] = assets;
  const times = [a,z].map(x => Date.parse(x?.updatedAt || ''));
  const values = [a?.[metric],z?.[metric]];
  let reason = null;
  if (values.some(x => !Number.isFinite(x))) reason = 'missing';
  else if (a.old || z.old || times.some(t => !Number.isFinite(t))) reason = 'stale';
  else if (Math.abs(times[0]-times[1]) > 5*60000) reason = 'misaligned';
  const order = reason ? null : values[0] > values[1] ? 0 : values[0] < values[1] ? 1 : -1;
  return { assets, metric, reason, order };
}

export function listedPairMetricFollowUp(q) {
  const clean = String(q).trim().replace(/[?!.,]+$/, '').trim();
  const m = clean.match(/^(?:what about|how about|and|compare by|kalau|bagaimana dengan|bandingkan berdasarkan)\s+(?:the |their )?(volume(?:nya| 24 jam)?|24h (?:trading )?volume|price(?: per token)?|harga(?:nya)?|market cap(?:italization)?|kapitalisasi(?: pasar|nya)?|24h (?:price )?change|perubahan 24 jam)$/i);
  if (!m) return null;
  const term = m[1].toLowerCase();
  if (/^(?:volume|24h .*volume)/.test(term)) return 'vol';
  if (/^(?:price|harga)/.test(term)) return 'price';
  if (/^(?:market cap|kapitalisasi)/.test(term)) return 'cap';
  return 'change';
}

export function validListedPairIds(ids) {
  return Array.isArray(ids) && ids.length === 2 && ids[0] !== ids[1] &&
    ids.every(x => typeof x === 'string' && MARKET_ID.test(x));
}
