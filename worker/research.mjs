// worker/research.mjs — one token's research for the Ask tab (Minara-style answers).
//
// The Worker reads a token from the CoinGecko API (onchain, Solana only),
// works out every number here in plain code, and hands the AI a short list
// of facts. The AI writes only the first sentence and two or three reasons;
// the card on the site draws every number from this object, so the AI
// cannot invent one. Guardian's verdict comes from the radar file when the
// token is on it; a token Guardian has not scored is "Not enough data".
// Nothing here changes a rule, a preset or a trade.

const NET = '/onchain/networks/solana';

/**
 * Guardian's locked exit rules (config/portfolio-pf3.json, anchored on
 * devnet). Copied, not read, because the Worker has no repo files; a test
 * checks they still match the config.
 */
export const EXIT_RULES = { version: 'pf3', stopLossPct: -40, takeHalfPct: 50, halfShare: 0.5, trailingPct: 25, maxHoldHours: 24 };

/* ---------- display-safe names (same list as src/server/display-name.ts) ---------- */

const MASK = ['fuck', 'shit', 'cunt', 'nigger', 'nigga', 'faggot', 'retard', 'porn', 'pussy', 'whore', 'slut', 'bitch'];
const DISGUISED = [...MASK, 'penis', 'fentanyl', 'cocaine', 'heroin'];
const FOLD = { '=': 'e', '3': 'e', '1': 'i', '!': 'i', '0': 'o', '@': 'a', '4': 'a', '$': 's', '5': 's', '7': 't' };
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿�]/g;

/** A token name the site may show: control characters removed, obscene names masked ("P****"). */
export function safeName(s) {
  const clean = String(s || '').replace(UNSAFE, '').trim().slice(0, 24);
  if (!clean) return null;
  const folded = [...clean.toLowerCase()].map((c) => FOLD[c] || c).join('').replace(/[^a-z]/g, '');
  if (/8\s*[=~-]{2,}\s*[D>]/i.test(clean) || DISGUISED.some((w) => folded.includes(w))) return clean.charAt(0).toUpperCase() + '****';
  return clean;
}

/* ---------- which token a question names ---------- */

const B58 = /[1-9A-HJ-NP-Za-km-z]{32,44}/;
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** A Solana address is 32 decoded bytes, not merely 32–44 base58 characters. */
export function validChatAddress(s) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(s || ''))) return false;
  let value = 0n;
  for (const ch of s) value = value * 58n + BigInt(BASE58.indexOf(ch));
  let bytes = (s.match(/^1+/)?.[0] || '').length;
  while (value > 0n) { bytes++; value >>= 8n; }
  return bytes === 32;
}
// Words that are never a token name in a question.
const STOP = new Set(('is the a an for safe check about what whats how why token coin price of it its this that should i buy sell exit me tell on now today any risk risky ' +
  'can you please and ok good bad legit scam rug to do does did in at with my your is are was be will would could pump pumping dump dumping ' +
  'chart holders holder liquidity mc market cap volume analysis analyze analyse research report deep dive look up show give info news entry ' +
  'guardian agent rules rule decide decides works work trading trade trades preset presets balanced degen strategy ' +
  'trending trend today top best hot which tokens coins radar list bought pick new pairs pair launch launches ' +
  'aman ga gak cek ini itu apa bro gimana kenapa beli jual keluar masuk dong ya sih nih analisa analisis harga ' +
  'riset mendalam telat peluang masih ada still early late too hold holding holds held own owns owned pegang portfolio posisi anything ' +
  'doesn not again currently yesterday now give me this one that one still cut get out bought sold did past please status ' +
  'aku kamu lu lo gue gw apakah dan dengan untuk hari sekarang risikonya harganya likuiditasnya bandingkan compare versus vs compared ' +
  'about looks look like happened change changed next movement fell fall falling rise rising matter because real really now should ' +
  'current hi hello hey thanks thank please already still was wasnt not checked verified verify data bukti buktinya dicek belum nggak jualnya yang wasn t wait avoid layak dipegang rugi untung bagaimana doing pulled removed withdrawal drain drained dicabut cabut solana sejak terakhir perubahan last since checked cekku berubah ' +
  'naik turun anjlok meroket karena gara banyak sedikit tolong tolongin koin sudah udah lagi kok berapa bisa mau harus kalau kalo atau tapi saja aja ' +
  'banget lihat liat kasih tau tahu jam kemarin coba deh mending tekanan pembeli penjual holdernya gan kak mengapa kapan siapa mana tidak enggak bagus jelek'
).split(/\s+/));

/** Search words for a token name in a question: a $TICKER first, else the words that are left (at most 4). */
export function nameCandidates(q) {
  const s = String(q || '');
  if (B58.test(s)) return [];
  const tick = s.match(/\$([A-Za-z0-9]{2,20})\b/);
  if (tick) return [tick[1]];
  let words = s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w) && !/^\d+[a-z]?$/.test(w));
  // "Why does low liquidity matter?" names no token: in a why/how question only a word typed with a capital
  // letter after the first word (TripleT, BONK) is taken as a name.
  if (/^\s*(why|how|what(?:'?s| is| are| does| do)|explain|when|where|define)\b/i.test(s) &&
      !/^\s*(how is|what about|why is|what(?:'s| is) the (?:current )?(?:price|liquidity|volume) of)\b/i.test(s)) {
    const caps = new Set(s.replace(/[^A-Za-z0-9\s]/g, ' ').split(/\s+/).slice(1).filter((w) => /[A-Z]/.test(w)).map((w) => w.toLowerCase()));
    words = words.filter((w) => caps.has(w));
  }
  // A word typed in capitals after the first word (MIHAO, BONK) is the likeliest name: try it on its own early.
  const caps = s.replace(/[^A-Za-z0-9\s]/g, ' ').split(/\s+/).filter((w, i) => w.length >= 2 && (i > 0 ? /[A-Z]/.test(w) : /^[A-Z0-9]+$/.test(w)))
    .map((w) => w.toLowerCase()).filter((w) => words.includes(w));
  if (!words.length || (words.length > 4 && !caps.length)) return [];
  if (words.length > 4) return [...new Set(caps)].slice(0, 2);
  const out = [];
  if (words.length > 1) out.push(words.join(' '));
  for (const w of caps) if (!out.includes(w)) out.push(w);
  for (const w of [...words].sort((a, b) => b.length - a.length)) if (w.length >= 2 && !out.includes(w)) out.push(w);
  return out.slice(0, 2);
}

const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const n = (x) => (x === null || x === undefined || x === '' || !isFinite(Number(x)) ? null : Number(x));

/**
 * Pick the token a name search means: pools whose base token's ticker or
 * name equals the words. Retain one activity example per mint and expose
 * all found identities to the caller; ranking previews is not resolution.
 */
export function pickFromSearch(json, cand) {
  const key = norm(cand);
  if (!json || !Array.isArray(json.data) || key.length < 2) return null;
  const toks = new Map((json.included || []).filter((t) => t && t.type === 'token').map((t) => [t.id, t.attributes || {}]));
  const best = new Map();
  for (const p of json.data) {
    const id = p && p.relationships && p.relationships.base_token && p.relationships.base_token.data && p.relationships.base_token.data.id;
    if (typeof id !== 'string' || !id.startsWith('solana_') || !validChatAddress(id.slice(7))) continue;
    const t = toks.get(id) || {};
    const base = String((p.attributes && p.attributes.name) || '').split(' / ')[0];
    if (![norm(t.symbol), norm(t.name), norm(base)].includes(key)) continue;
    const rawVol = n(p.attributes?.volume_usd?.h24);
    const vol = rawVol !== null && rawVol >= 0 ? rawVol : 0;
    const cur = best.get(id);
    if (!cur || vol > cur.vol) {
      const address = p.attributes?.address;
      const quoteId = p.relationships?.quote_token?.data?.id;
      const quote = typeof quoteId === 'string' && quoteId.startsWith('solana_') && validChatAddress(quoteId.slice(7)) && quoteId !== id
        ? safeName(toks.get(quoteId)?.symbol) : null;
      const dexId = p.relationships?.dex?.data?.id;
      const dex = typeof dexId === 'string' && /^[a-z0-9_-]{1,40}$/i.test(dexId) ? dexId.replace(/[-_]/g,' ') : null;
      const pool = p.type === 'pool' && validChatAddress(address) && p.id === 'solana_' + address
        ? { address, quote, dex, volume24h: rawVol !== null && rawVol >= 0 ? vol : null } : null;
      best.set(id, { mint: id.slice(7), sym: t.symbol || base, name: t.name || base, vol, pool });
    }
  }
  const list = [...best.values()].sort((a, b) => b.vol - a.vol);
  if (!list.length) return null;
  return { ...list[0], others: list.length - 1, mints: list.map((x) => x.mint), options: list.slice(0, 5).map(({ mint, sym, name, pool }) => ({ mint, sym, name, ...(pool ? {pool} : {}) })) };
}

/* ---------- numbers ---------- */

const round = (x, d) => (x === null ? null : Math.round(x * 10 ** d) / 10 ** d);
const pctChange = (now, then) => (now !== null && then !== null && then > 0 ? round(((now - then) / then) * 100, 1) : null);

/** Holder count change over the last 24h and 7d from holders_chart. */
export function holderTrend(json) {
  const list = (((json || {}).data || {}).attributes || {}).token_holders_list;
  if (!Array.isArray(list) || list.length < 2) return { chg24: null, chg7d: null };
  const pts = list.map((r) => [Date.parse(r[0]), n(r[1])]).filter((r) => isFinite(r[0]) && r[1] !== null).sort((a, b) => a[0] - b[0]);
  if (pts.length < 2) return { chg24: null, chg7d: null };
  const last = pts[pts.length - 1];
  const at = (h) => { const t = last[0] - h * 3600000; const p = pts.filter((x) => x[0] <= t).pop(); return p ? p[1] : null; };
  return { chg24: pctChange(last[1], at(24)), chg7d: pctChange(last[1], pts[0][0] <= last[0] - 6 * 86400000 ? pts[0][1] : null) };
}

/** Top 10 share without pool and LP accounts (by CoinGecko label or the pool's own address). */
export function topHolders(json, poolAddrs) {
  const rows = ((((json || {}).data || {}).attributes || {}).holders) || [];
  if (!Array.isArray(rows) || !rows.length) return { top10: null, top: null, n: 0 };
  const skip = new Set(poolAddrs || []);
  const real = rows.filter((h) => h && !skip.has(h.address) && !(h.label && /lp|pool|bonding|burn|lock/i.test(h.label)));
  const p = real.map((h) => n(h.percentage)).filter((x) => x !== null);
  if (!p.length) return { top10: null, top: null, n: 0 };
  return { top10: round(p.slice(0, 10).reduce((a, b) => a + b, 0), 1), top: round(p[0], 1), n: p.length };
}

/** Hourly closes (oldest first) and where the price sits against its recent highs. */
export function chartRead(json) {
  const list = (((json || {}).data || {}).attributes || {}).ohlcv_list;
  if (!Array.isArray(list) || !list.length) return null;
  const rows = list.map((r) => ({ t: n(r[0]), h: n(r[2]), l: n(r[3]), c: n(r[4]) })).filter((r) => r.t !== null && r.c !== null).sort((a, b) => a.t - b.t);
  if (!rows.length) return null;
  const now = rows[rows.length - 1].c;
  const last24 = rows.slice(-24);
  const hi24 = Math.max(...last24.map((r) => r.h ?? r.c));
  const lo24 = Math.min(...last24.map((r) => r.l ?? r.c));
  let peak = rows[0];
  for (const r of rows) if ((r.h ?? r.c) >= (peak.h ?? peak.c)) peak = r;
  return {
    closes: rows.map((r) => r.c),
    hours: rows.length,
    hi24, lo24,
    fromHi24Pct: pctChange(now, hi24),
    fromPeakPct: pctChange(now, peak.h ?? peak.c),
    peakAgoH: Math.round((rows[rows.length - 1].t - peak.t) / 3600),
  };
}

/** What the top traders did, summed: bought, sold and realized profit in USD. */
export function tradersRead(json) {
  const list = ((((json || {}).data || {}).attributes || {}).traders) || [];
  if (!Array.isArray(list) || !list.length) return null;
  const sum = (k) => round(list.reduce((a, t) => a + (n(t[k]) || 0), 0), 0);
  return { n: list.length, buyUsd: sum('total_buy_usd'), sellUsd: sum('total_sell_usd'), realizedUsd: sum('realized_pnl_usd') };
}

const tx = (t) => (t ? { buys: n(t.buys), sells: n(t.sells), buyers: n(t.buyers), sellers: n(t.sellers) } : null);

/**
 * The research object the site draws, from the raw CoinGecko answers.
 * Every field is a number from the API or null ("—" on the card).
 */
export function buildResearch(mint, raw, extra) {
  const e = extra || {};
  const tok = raw.token || {};
  const a = (tok.data && tok.data.attributes) || {};
  const ia = ((raw.info || {}).data || {}).attributes || {};
  const pools = (tok.included || []).filter((x) => x && x.type === 'pool');
  const pool = (raw.pool && raw.pool.data) || pools[0] || null;
  const pa = (pool && pool.attributes) || {};
  const verifiedBase = validChatAddress(pa.address) && pool?.id === 'solana_' + pa.address &&
    pool?.relationships?.base_token?.data?.id === 'solana_' + mint;
  const flowAttrs = verifiedBase ? pa : {};
  const dex = pool?.relationships?.dex?.data?.id ?? null;
  const mc = n(a.market_cap_usd) ?? (verifiedBase ? n(pa.market_cap_usd) : null);
  const price = n(a.price_usd) ?? (verifiedBase ? n(pa.base_token_price_usd) : null);
  const created = pa.pool_created_at ? Date.parse(pa.pool_created_at) : NaN;
  const holders = topHolders(raw.topHolders, pools.map((p) => p.attributes && p.attributes.address));
  // On a pump.fun bonding curve the curve account holds most of the supply and carries no label, so Top 10 can't be read.
  const bonding = dex === 'pump-fun';
  const trend = holderTrend(raw.holdersChart);
  const sell = e.sell || null;
  const auth = (x) => (x === 'no' ? 'pass' : x === 'yes' ? 'fail' : 'na');
  const locked = n(pa.locked_liquidity_percentage);
  const checks = [
    { k: 'Mint', s: auth(ia.mint_authority), v: ia.mint_authority === 'no' ? 'revoked' : ia.mint_authority === 'yes' ? 'not revoked' : null },
    { k: 'Freeze', s: auth(ia.freeze_authority), v: ia.freeze_authority === 'no' ? 'revoked' : ia.freeze_authority === 'yes' ? 'not revoked' : null },
    { k: 'LP locked or burned', s: locked === null ? 'na' : locked >= 90 ? 'pass' : 'fail', v: locked === null ? null : round(locked, 0) + '%' },
    // Same-name tokens alone don't make this one a copy: the busiest by 24h volume is
    // treated as the original (a copy can fake liquidity, rarely volume).
    { k: 'Copycat', s: e.others === undefined || e.others === null ? 'na' : e.others === 0 || e.copyTop === true ? 'pass' : e.copyTop === false ? 'fail' : 'na',
      v: e.others === undefined || e.others === null ? null : e.others === 0 ? 'no other token with this name'
        : e.copyTop === true ? 'busiest of ' + (e.others + 1) + ' tokens with this name'
        : e.copyTop === false ? 'a busier token uses this name' : e.others + ' other token' + (e.others > 1 ? 's use' : ' uses') + ' this name' },
    { k: 'Honeypot check', s: !sell ? 'na' : sell.noRoute ? 'fail' : sell.impactPct !== null && sell.impactPct < 5 ? 'pass' : sell.impactPct !== null ? 'fail' : 'na', v: !sell ? null : sell.noRoute ? 'no sell route' : sell.impactPct !== null ? 'selling $' + sell.usd + ' loses ' + sell.impactPct + '%' : null },
    { k: 'Top holder', s: bonding || holders.top === null ? 'na' : holders.top > 10 ? 'fail' : 'pass', v: bonding || holders.top === null ? null : holders.top + '% of supply' },
  ];
  const sym = safeName(a.symbol || ia.symbol || e.sym) || mint.slice(0, 4) + '…' + mint.slice(-4);
  const hidden = sym.includes('*');
  return {
    mint,
    sym,
    name: hidden ? null : safeName(a.name || ia.name || e.name),
    // A masked name hides its logo too (the logo can show what the name says).
    img: !hidden && a.image_url && /^https:\/\//.test(a.image_url) ? a.image_url : null,
    by: e.by || 'ca',
    others: e.others ?? null,
    copyTop: e.copyTop ?? null,
    dex,
    poolAddress: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(pa.address || '')) ? pa.address : null,
    price,
    priceBasis: n(a.price_usd) !== null ? 'token-usd' : price !== null ? 'pool-usd' : null,
    mc: mc ?? n(a.fdv_usd),
    mcIsFdv: mc === null && n(a.fdv_usd) !== null,
    liq: n(a.total_reserve_in_usd) ?? n(flowAttrs.reserve_in_usd),
    liquidityBasis: n(a.total_reserve_in_usd) !== null ? 'token-total' : 'pool',
    chg: { h1: n(flowAttrs.price_change_percentage && flowAttrs.price_change_percentage.h1), h6: n(flowAttrs.price_change_percentage && flowAttrs.price_change_percentage.h6), h24: n(flowAttrs.price_change_percentage && flowAttrs.price_change_percentage.h24) },
    ageH: isFinite(created) ? round((Date.now() - created) / 3600000, 1) : null,
    flow: { h1: tx(flowAttrs.transactions && flowAttrs.transactions.h1), h24: tx(flowAttrs.transactions && flowAttrs.transactions.h24), volH1: n(flowAttrs.volume_usd && flowAttrs.volume_usd.h1), volH24: n(flowAttrs.volume_usd && flowAttrs.volume_usd.h24) },
    holders: { count: n(ia.holders && ia.holders.count), chg24: trend.chg24, chg7d: trend.chg7d, top10: bonding ? null : holders.top10, top: bonding ? null : holders.top, bonding },
    chart: verifiedBase ? chartRead(raw.ohlcv) : null,
    traders: tradersRead(raw.topTraders),
    checks,
    rules: price !== null ? { ...EXIT_RULES, stopAt: price * (1 + EXIT_RULES.stopLossPct / 100), halfAt: price * (1 + EXIT_RULES.takeHalfPct / 100) } : { ...EXIT_RULES },
    calls: e.calls || [],
    at: new Date().toISOString(),
  };
}

/* ---------- facts for the AI ---------- */

const usd = (x) => (x === null || x === undefined ? 'not available' : '$' + (x >= 1e6 ? (x / 1e6).toFixed(2) + 'M' : x >= 1e3 ? (x / 1e3).toFixed(1) + 'K' : x >= 1 ? x.toFixed(2) : x.toPrecision(3)));
const pc = (x) => (x === null || x === undefined ? 'not available' : (x > 0 ? '+' : '') + x + '%');

/** The research as fact lines for the AI (no mint in full, no raw names). */
export function researchFacts(r) {
  const f = r.flow || {};
  const h1 = f.h1 || {}, h24 = f.h24 || {};
  const c = r.chart;
  const lines = [
    `Live research for ${r.sym}, read from the CoinGecko API just now:`,
    `Price: ${usd(r.price)} · ${r.mcIsFdv ? 'FDV' : 'MC'}: ${usd(r.mc)} · Liquidity: ${usd(r.liq)} · Age: ${r.ageH === null ? 'not available' : r.ageH < 48 ? Math.round(r.ageH) + 'h' : Math.round(r.ageH / 24) + 'd'}`,
    `Price change: 1h ${pc(r.chg.h1)}, 6h ${pc(r.chg.h6)}, 24h ${pc(r.chg.h24)}`,
    `Reported pool counts last hour: ${h1.buys ?? 'n/a'} buys vs ${h1.sells ?? 'n/a'} sells (${h1.buyers ?? 'n/a'} buyers, ${h1.sellers ?? 'n/a'} sellers); 24h: ${h24.buys ?? 'n/a'} buys vs ${h24.sells ?? 'n/a'} sells; volume 24h ${usd(f.volH24)}`,
    `Holders: ${r.holders.count ?? 'not available'} (24h ${pc(r.holders.chg24)}, 7d ${pc(r.holders.chg7d)}); Top 10 without pools: ${r.holders.bonding ? 'not checked (still on the pump.fun bonding curve)' : r.holders.top10 === null ? 'not available' : r.holders.top10 + '%'}`,
    c ? `Chart (hourly, last ${c.hours}h): ${pc(c.fromHi24Pct)} from the 24h high, ${pc(c.fromPeakPct)} from the ${c.hours}h peak (${c.peakAgoH}h ago)` : 'Chart: not available',
    r.traders ? `Top ${r.traders.n} traders: bought ${usd(r.traders.buyUsd)}, sold ${usd(r.traders.sellUsd)}, realized profit ${usd(r.traders.realizedUsd)}` : 'Top traders: not available',
    'Checks: ' + r.checks.map((x) => `${x.k} ${x.s === 'pass' ? 'Pass' : x.s === 'fail' ? 'Fail' : 'Not checked'}${x.v ? ' (' + x.v + ')' : ''}`).join('; '),
  ];
  return lines.join('\n');
}

/** How the AI writes a research answer: one verdict sentence, then two or three reasons. */
export const RESEARCH_STYLE =
  'Style: always answer in English. Write the first line as one plain sentence with the token name and the one number that matters most. ' +
  'Give Guardian\'s verdict word for the visitor\'s preset exactly as the facts give it (Entry OK, Wait, Avoid or Not enough data), with ' +
  'Safety and Upside and the reason it failed if it did (for example "Guardian checked TROLL just now: Wait under Balanced, Upside 48 needs 60."). ' +
  'When the facts say "Guardian\'s check now", say it was checked just now. Never start with a verdict word followed by a semicolon. Then write two or ' +
  'three lines that start with "- ", each one reason with a number copied from the facts, in trader words. Under 70 words in total. ' +
  'Copy every number exactly as the facts write it and never work out a new one. ' +
  'No greeting, no headings, no footer; the card under your answer shows the numbers, the checks and the sources.';

/** Deep Research adds one summary line after the reasons. */
export const DEEP_STYLE =
  ' After the reasons, write one line that starts with "Summary: " and has two or three sentences on whether the move looks early or late ' +
  'and what would change the picture, only from the Deep facts. Never say buy or sell.';

/** Split the AI's text into the lead sentence, up to three reasons and an optional summary. */
export function splitAnswer(text) {
  const lines = String(text || '').split('\n').map((s) => s.trim()).filter(Boolean)
    .filter((s) => !/simulation only|not financial advice|data by coingecko/i.test(s));
  const isSum = (s) => /^\**summary:?\**:?\s/i.test(s);
  const lead = (lines.find((s) => !/^[-•*]\s/.test(s) && !isSum(s)) || '').replace(/^\*\*|\*\*$/g, '');
  const why = lines.filter((s) => /^[-•*]\s/.test(s)).map((s) => s.replace(/^[-•*]\s+/, '').replace(/\*\*/g, '')).slice(0, 3);
  const sum = lines.filter(isSum).map((s) => s.replace(/^\**summary:?\**:?\s*/i, '').replace(/\*\*/g, '')).join(' ');
  return lead ? { lead, why, summary: sum || null } : null;
}

/* ---------- gather ---------- */

/**
 * Read everything for one mint. `one(path, query)` returns the parsed JSON
 * or null and records the call; `sellQuote(price, decimals)` returns the
 * honeypot check or null. Two waves: what the mint alone needs, then what
 * needs the top pool's address or the price.
 */
export async function gather(mint, one, sellQuote) {
  let [token, info, topHolders, holdersChart, topTraders, trending] = await Promise.all([
    one('Token and top pools', `${NET}/tokens/${mint}`, 'include=top_pools'),
    one('Token info and holders', `${NET}/tokens/${mint}/info`, ''),
    one('Top holders', `${NET}/tokens/${mint}/top_holders`, 'holders=20'),
    one('Holder count history', `${NET}/tokens/${mint}/holders_chart`, 'days=7'),
    one('Top traders', `${NET}/tokens/${mint}/top_traders`, 'traders=10'),
    one('Trending pools on Solana', `${NET}/trending_pools`, ''),
  ]);
  // Every answer is fetched live from CoinGecko at question time. A read that failed is asked once more
  // before the card calls it "not available", so a passing hiccup never reads as missing data.
  [token, info, topHolders] = await Promise.all([
    token || one('Token and top pools, second try', `${NET}/tokens/${mint}`, 'include=top_pools'),
    info || one('Token info and holders, second try', `${NET}/tokens/${mint}/info`, ''),
    topHolders || one('Top holders, second try', `${NET}/tokens/${mint}/top_holders`, 'holders=20'),
  ]);
  let p0 = ((token && token.included) || []).find((x) => x && x.type === 'pool');
  let addr = p0 && p0.attributes && p0.attributes.address;
  if (!addr && token) {
    // No top pool on the token page: ask for its pools directly.
    const pools = await one('Token pools', `${NET}/tokens/${mint}/pools`, '');
    const first = pools && Array.isArray(pools.data) ? pools.data.find((x) => x && x.attributes && x.attributes.address) : null;
    if (first) { addr = first.attributes.address; token.included = [...(token.included || []), first]; }
  }
  const a = (token && token.data && token.data.attributes) || {};
  const price = n(a.price_usd);
  const dec = Number.isInteger(a.decimals) ? a.decimals : null;
  const [pool, ohlcv, trades, sell] = await Promise.all([
    addr ? one('Pool, liquidity lock', `${NET}/pools/${addr}`, '') : null,
    addr ? one('Hourly chart', `${NET}/pools/${addr}/ohlcv/hour`, 'aggregate=1&limit=48') : null,
    addr ? one('Latest trades', `${NET}/pools/${addr}/trades`, '') : null,
    price && dec !== null && sellQuote ? sellQuote(price, dec).catch(() => null) : null,
  ]);
  return { raw: { token, info, topHolders, holdersChart, topTraders, pool, ohlcv, trades, tradePool: addr || null, trending }, sell };
}
