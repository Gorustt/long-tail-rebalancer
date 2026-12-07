// worker/deep.mjs — Deep Research for the Ask tab, on top of the quick research in research.mjs.
//
// Everything here is plain code over CoinGecko answers: the extra reads,
// cross-checks between them, and bullish and bearish findings with a
// confidence. Safety and Upside are never scored here: they come from
// Guardian's own locked rules (shield.mjs, or the radar's saved check).
// The AI only words the summary, and a number guard drops any sentence
// whose numbers are not in the facts. Nothing here feeds the books,
// policy.json, the presets or a buy or sell decision.

const NET = '/onchain/networks/solana';
const n = (x) => (x === null || x === undefined || x === '' || !isFinite(Number(x)) ? null : Number(x));
const round = (x, d) => (x === null ? null : Math.round(x * 10 ** d) / 10 ** d);
const pctChange = (now, then) => (now !== null && then !== null && then > 0 ? round(((now - then) / then) * 100, 1) : null);
const usd = (x) => (x === null || x === undefined ? 'not available' : '$' + (x >= 1e6 ? (x / 1e6).toFixed(2) + 'M' : x >= 1e3 ? (x / 1e3).toFixed(1) + 'K' : x >= 1 ? x.toFixed(2) : x.toPrecision(3)));
const pc = (x) => (x === null || x === undefined ? 'not available' : (x > 0 ? '+' : '') + x + '%');

/** A question that asks for Deep Research (English or Indonesian). */
export const DEEP_Q = /\b(deep|riset|mendalam|dive|still early|too late|late to|telat|peluang|masih ada)\b/i;

/* ---------- extra reads ---------- */

/** The extra CoinGecko reads Deep Research needs, beside the quick ones. */
export async function deepGather(raw, one) {
  const tok = (raw && raw.token) || {};
  const p0 = (tok.included || []).find((x) => x && x.type === 'pool');
  const addr = p0 && p0.attributes && p0.attributes.address;
  const ta = (tok.data && tok.data.attributes) || {};
  const ia = ((raw && raw.info && raw.info.data) || {}).attributes || {};
  const cgid = ta.coingecko_coin_id || ia.coingecko_coin_id || null;
  const okId = typeof cgid === 'string' && /^[a-z0-9-]{1,64}$/.test(cgid);
  const [daily, trades, coin] = await Promise.all([
    addr ? one('Daily chart, 30 days', `${NET}/pools/${addr}/ohlcv/day`, 'limit=30') : null,
    raw && raw.trades ? raw.trades : addr ? one('Latest trades', `${NET}/pools/${addr}/trades`, '') : null,
    okId ? one('Coin page: all-time high, 7d and 30d', `/coins/${cgid}`, 'community_data=false&developer_data=false&localization=false&sparkline=false&tickers=false') : null,
  ]);
  return { daily, trades, coin, cgid: okId ? cgid : null, poolAddr: addr || null };
}

/* ---------- reads ---------- */

/** Daily candles (oldest first): 30-day high, 7d and 30d change, and 24h volume against the 7 days before. */
export function dailyRead(json, volH24) {
  const list = (((json || {}).data || {}).attributes || {}).ohlcv_list;
  if (!Array.isArray(list) || !list.length) return null;
  const rows = list.map((r) => ({ t: n(r[0]), h: n(r[2]), c: n(r[4]), v: n(r[5]) })).filter((r) => r.t !== null && r.c !== null).sort((a, b) => a.t - b.t);
  if (!rows.length) return null;
  const now = rows[rows.length - 1].c;
  const hi = Math.max(...rows.map((r) => r.h ?? r.c));
  // The newest candle is today's and not finished, so the 7 before it are the baseline.
  const prior = rows.slice(-8, -1).map((r) => r.v).filter((v) => v !== null);
  const avg = prior.length >= 3 ? prior.reduce((a, b) => a + b, 0) / prior.length : null;
  const vh = n(volH24);
  return {
    days: rows.length,
    closes: rows.map((r) => r.c),
    hi30: hi,
    fromHi30Pct: pctChange(now, hi),
    chg7d: rows.length >= 8 ? pctChange(now, rows[rows.length - 8].c) : null,
    chg30d: rows.length >= 20 ? pctChange(now, rows[0].c) : null,
    volAvg7: avg === null ? null : round(avg, 0),
    volTrend: avg && vh !== null ? round(vh / avg, 2) : null,
  };
}

/** The pool's latest trades (up to 300): buy and sell dollars, wallets, the biggest trade and flagged trades. */
export function tradesRead(json) {
  const list = ((json || {}).data || []).map((x) => (x && x.attributes) || {}).filter((a) => a.kind === 'buy' || a.kind === 'sell');
  if (!list.length) return null;
  const times = list.map((a) => Date.parse(a.block_timestamp)).filter(isFinite);
  const by = new Map();
  let buyUsd = 0, sellUsd = 0, big = 0, anomalous = 0, buys = 0;
  for (const a of list) {
    const v = n(a.volume_in_usd) || 0;
    if (a.kind === 'buy') { buyUsd += v; buys += 1; } else sellUsd += v;
    if (v > big) big = v;
    if (a.is_anomalous === true) anomalous += 1;
    if (a.tx_from_address) by.set(a.tx_from_address, (by.get(a.tx_from_address) || 0) + v);
  }
  const total = buyUsd + sellUsd;
  const topWallet = by.size ? Math.max(...by.values()) : 0;
  return {
    n: list.length,
    buys,
    sells: list.length - buys,
    buyUsd: round(buyUsd, 0),
    sellUsd: round(sellUsd, 0),
    wallets: by.size,
    biggestUsd: round(big, 0),
    topWalletPct: total > 0 ? round((topWallet / total) * 100, 1) : null,
    anomalousPct: round((anomalous / list.length) * 100, 1),
    spanMin: times.length >= 2 ? Math.round((Math.max(...times) - Math.min(...times)) / 60000) : null,
  };
}

/** The coin page (only when CoinGecko lists the token as a coin): all-time high, 7d and 30d. */
export function coinRead(json) {
  const md = json && json.market_data;
  if (!md) return null;
  const v = (o) => (o && typeof o === 'object' ? n(o.usd) : null);
  return {
    rank: n(json.market_cap_rank),
    ath: v(md.ath),
    fromAthPct: round(v(md.ath_change_percentage), 1),
    athDate: md.ath_date && typeof md.ath_date.usd === 'string' ? md.ath_date.usd.slice(0, 10) : null,
    chg7d: round(n(md.price_change_percentage_7d), 1),
    chg30d: round(n(md.price_change_percentage_30d), 1),
    price: v(md.current_price),
  };
}

/** Liquidity, price and volume of the token's top pools, as CoinGecko lists them. */
export function poolsRead(tokenJson) {
  return ((tokenJson && tokenJson.included) || []).filter((x) => x && x.type === 'pool').slice(0, 5).map((p) => {
    const a = p.attributes || {};
    return { dex: (p.relationships && p.relationships.dex && p.relationships.dex.data && p.relationships.dex.data.id) || null, liq: n(a.reserve_in_usd), price: n(a.base_token_price_usd), vol24: n(a.volume_usd && a.volume_usd.h24) };
  });
}

/** The last holder count in holders_chart, to compare with the count in token info. */
function chartLastHolders(json) {
  const list = (((json || {}).data || {}).attributes || {}).token_holders_list;
  if (!Array.isArray(list) || !list.length) return null;
  const pts = list.map((r) => [Date.parse(r[0]), n(r[1])]).filter((r) => isFinite(r[0]) && r[1] !== null).sort((a, b) => a[0] - b[0]);
  return pts.length ? pts[pts.length - 1][1] : null;
}

/* ---------- cross-checks ---------- */

/** Where two CoinGecko answers about the same thing disagree. Each item lowers the confidence of its area. */
export function crossChecks(r, raw, d) {
  const out = [];
  const pools = poolsRead(raw.token);
  const main = pools[0] && pools[0].liq;
  if (r.liq !== null && main !== null && main > r.liq * 1.05) {
    out.push({ area: 'liquidity', text: `Token total liquidity (${usd(r.liq)}) is below its main pool alone (${usd(main)}), so the liquidity figure is uncertain.` });
  }
  const priced = pools.filter((p) => p.price !== null && p.liq !== null && p.liq >= 10000);
  if (priced.length >= 2) {
    const lo = Math.min(...priced.map((p) => p.price)), hi = Math.max(...priced.map((p) => p.price));
    const gap = pctChange(hi, lo);
    if (gap !== null && gap > 5) out.push({ area: 'price', text: `Prices across its pools differ by ${gap}%.` });
  }
  const last = chartLastHolders(raw.holdersChart);
  const cnt = r.holders && r.holders.count;
  if (last !== null && cnt !== null && cnt > 0 && Math.abs(last - cnt) / cnt > 0.05) {
    out.push({ area: 'holders', text: `Holder count is ${cnt} in token info but ${last} in the holder chart.` });
  }
  if (d.coin && d.coin.price !== null && r.price !== null) {
    const g = Math.abs(pctChange(d.coin.price, r.price) || 0);
    if (g > 5) out.push({ area: 'price', text: `The coin page price (${usd(d.coin.price)}) differs from the pool price (${usd(r.price)}) by ${round(g, 1)}%.` });
  }
  if (d.trades && d.trades.anomalousPct !== null && d.trades.anomalousPct >= 20) {
    out.push({ area: 'flow', text: `CoinGecko flags ${d.trades.anomalousPct}% of the latest ${d.trades.n} trades as unusual.` });
  }
  return out;
}

/* ---------- findings ---------- */

/**
 * Bullish and bearish findings, each one number from the data, its source and
 * a confidence: High when read straight from CoinGecko, Medium when a
 * cross-check on the same area disagrees or the window is short.
 */
export function findings(r, d, xc) {
  const out = [];
  const doubt = new Set((xc || []).map((x) => x.area));
  const conf = (area, short) => (doubt.has(area) || short ? 'Medium' : 'High');
  const push = (side, area, text, src, short) => out.push({ side, area, text, src, conf: conf(area, short) });
  const f24 = (r.flow && r.flow.h24) || {};
  const h24 = r.chg && n(r.chg.h24);
  if (h24 !== null && h24 >= 20) push('bull', 'price', `Up ${round(h24, 1)}% in 24h.`, 'Pool');
  if (h24 !== null && h24 <= -20) push('bear', 'price', `Down ${round(h24, 1)}% in 24h.`, 'Pool');
  if (n(f24.buyers) !== null && n(f24.sellers) !== null && f24.buyers + f24.sellers >= 20) {
    const share = round((f24.buyers / (f24.buyers + f24.sellers)) * 100, 0);
    if (share >= 55) push('bull', 'flow', `More buyers than sellers in 24h: ${f24.buyers} vs ${f24.sellers}.`, 'Pool');
    if (share <= 45) push('bear', 'flow', `More sellers than buyers in 24h: ${f24.sellers} vs ${f24.buyers}.`, 'Pool');
  }
  if (d.daily && d.daily.volTrend !== null) {
    if (d.daily.volTrend >= 1.5) push('bull', 'flow', `24h volume is ${d.daily.volTrend}x its 7-day daily average.`, 'Daily chart');
    if (d.daily.volTrend <= 0.5) push('bear', 'flow', `Volume is fading: 24h volume is ${d.daily.volTrend}x its 7-day daily average.`, 'Daily chart');
  }
  if (d.trades && d.trades.n >= 50 && d.trades.buyUsd + d.trades.sellUsd > 0) {
    const s = round((d.trades.sellUsd / (d.trades.buyUsd + d.trades.sellUsd)) * 100, 0);
    if (s >= 65) push('bear', 'flow', `Sells were ${s}% of the dollars in the latest ${d.trades.n} trades.`, 'Latest trades');
    if (s <= 35) push('bull', 'flow', `Buys were ${100 - s}% of the dollars in the latest ${d.trades.n} trades.`, 'Latest trades');
  }
  const lm = n(r.liq) !== null && n(r.mc) !== null && r.mc > 0 ? round((r.liq / r.mc) * 100, 1) : null;
  if (lm !== null && lm < 2) push('bear', 'liquidity', `Thin liquidity: ${usd(r.liq)} is ${lm}% of MC.`, 'Token');
  if (lm !== null && lm >= 10) push('bull', 'liquidity', `Deep liquidity for its size: ${usd(r.liq)} is ${lm}% of MC.`, 'Token');
  if (n(r.liq) !== null && r.liq < 20000) push('bear', 'liquidity', `Liquidity is only ${usd(r.liq)}.`, 'Token');
  const hd = r.holders || {};
  if (n(hd.chg7d) !== null && hd.chg7d >= 5) push('bull', 'holders', `Holders up ${hd.chg7d}% in 7 days.`, 'Holder chart');
  if (n(hd.chg7d) !== null && hd.chg7d <= -5) push('bear', 'holders', `Holders down ${hd.chg7d}% in 7 days.`, 'Holder chart');
  if (n(hd.top10) !== null && hd.top10 > 30) push('bear', 'holders', `Top 10 hold ${hd.top10}% of supply, pools left out.`, 'Top holders');
  if (n(hd.top10) !== null && hd.top10 < 20) push('bull', 'holders', `Spread out: Top 10 hold ${hd.top10}%, pools left out.`, 'Top holders');
  const tr = r.traders;
  if (tr && n(tr.buyUsd) !== null && n(tr.sellUsd) !== null && tr.buyUsd > 0 && tr.sellUsd > tr.buyUsd * 1.5) {
    push('bear', 'holders', `Top ${tr.n} traders sold ${usd(tr.sellUsd)} against ${usd(tr.buyUsd)} bought: they are taking profit.`, 'Top traders');
  }
  if (d.daily && d.daily.fromHi30Pct !== null) {
    if (d.daily.fromHi30Pct >= -10) push('bull', 'price', `Within 10% of its 30-day high (${pc(d.daily.fromHi30Pct)}).`, 'Daily chart', d.daily.days < 20);
    if (d.daily.fromHi30Pct <= -60) push('bear', 'price', `${pc(d.daily.fromHi30Pct)} from its 30-day high.`, 'Daily chart', d.daily.days < 20);
  }
  if (d.coin && d.coin.fromAthPct !== null && d.coin.fromAthPct <= -80) push('bear', 'price', `${pc(d.coin.fromAthPct)} from its all-time high${d.coin.athDate ? ' of ' + d.coin.athDate : ''}.`, 'Coin page');
  for (const c of r.checks || []) {
    if (c.s === 'fail') push('bear', 'risk', `${c.k} fails${c.v ? ': ' + c.v : ''}.`, c.k === 'Honeypot check' ? 'Jupiter quote' : 'Token info');
  }
  const lp = (r.checks || []).find((c) => c.k === 'LP locked or burned');
  if (lp && lp.s === 'pass') push('bull', 'risk', `LP locked or burned: ${lp.v}.`, 'Pool');
  return out;
}

/** Early or late: the facts that answer it, nothing guessed. */
export function earlyLate(r, d) {
  return {
    ageH: r.ageH,
    fromHi30Pct: d.daily ? d.daily.fromHi30Pct : null,
    chg7d: d.daily && d.daily.chg7d !== null ? d.daily.chg7d : d.coin ? d.coin.chg7d : null,
    chg30d: d.daily && d.daily.chg30d !== null ? d.daily.chg30d : d.coin ? d.coin.chg30d : null,
    fromAthPct: d.coin ? d.coin.fromAthPct : null,
    athDate: d.coin ? d.coin.athDate : null,
    holders7d: r.holders ? r.holders.chg7d : null,
    volTrend: d.daily ? d.daily.volTrend : null,
  };
}

/** The whole Deep Research object the site draws. */
export function buildDeep(r, raw, deepRaw) {
  const d = {
    daily: deepRaw ? dailyRead(deepRaw.daily, r.flow && r.flow.volH24) : null,
    trades: tradesRead(deepRaw ? deepRaw.trades : raw && raw.trades),
    coin: deepRaw ? coinRead(deepRaw.coin) : null,
  };
  const xc = crossChecks(r, raw, d);
  const missing = [];
  if (deepRaw) {
    if (!d.daily) missing.push('Daily chart (30 days)');
    if (deepRaw.cgid && !d.coin) missing.push('Coin page (all-time high)');
  }
  if (!d.trades) missing.push('Latest trades');
  if (!r.chart) missing.push('Hourly chart');
  if (!r.traders) missing.push('Top traders');
  if (!r.holders || r.holders.chg7d === null) missing.push('Holder trend');
  return {
    on: !!deepRaw,
    daily: d.daily,
    trades: d.trades,
    coin: d.coin,
    coinListed: !!(deepRaw && deepRaw.cgid),
    pools: poolsRead(raw.token),
    crossChecks: xc,
    findings: findings(r, d, xc),
    early: earlyLate(r, d),
    missing,
  };
}

/* ---------- facts for the AI and the number guard ---------- */

/** Deep facts as lines for the AI. */
export function deepFacts(sym, x) {
  const e = x.early;
  const lines = [];
  if (x.on) {
    lines.push(`Early or late for ${sym}: ${pc(e.fromHi30Pct)} from the 30-day high; 7d ${pc(e.chg7d)}; 30d ${pc(e.chg30d)}; from all-time high ${pc(e.fromAthPct)}${e.athDate ? ' (set ' + e.athDate + ')' : ''}; 24h volume ${e.volTrend === null ? 'not available' : e.volTrend + 'x'} the 7-day daily average.`);
    if (x.trades) lines.push(`Latest ${x.trades.n} trades: ${x.trades.buys} buys ${usd(x.trades.buyUsd)}, ${x.trades.sells} sells ${usd(x.trades.sellUsd)}, ${x.trades.wallets} wallets, biggest trade ${usd(x.trades.biggestUsd)}.`);
  }
  const bull = x.findings.filter((f) => f.side === 'bull').map((f) => f.text);
  const bear = x.findings.filter((f) => f.side === 'bear').map((f) => f.text);
  lines.push('Bullish findings: ' + (bull.length ? bull.join(' ') : 'none.'));
  lines.push('Bearish findings: ' + (bear.length ? bear.join(' ') : 'none.'));
  if (x.crossChecks.length) lines.push('Data that disagrees: ' + x.crossChecks.map((c) => c.text).join(' '));
  if (x.missing.length) lines.push('Not read: ' + x.missing.join(', ') + '.');
  return lines.join('\n');
}

const SAFE_NUMS = [1, 2, 3, 4, 6, 7, 10, 12, 24, 30, 48, 100];

/**
 * Every number in a text. A number with 2 or more decimals also allows its
 * shorter forms down to 1 decimal (19.23 allows 19.2, never 19), so a
 * rounded copy passes but a near-miss like 16 for 15.6 does not.
 */
export function numberSet(text) {
  const set = new Set(SAFE_NUMS.map(String));
  for (const m of String(text || '').match(/\d[\d,]*(?:\.\d+)?/g) || []) {
    const clean = m.replace(/,/g, '');
    const v = Number(clean);
    if (!isFinite(v)) continue;
    set.add(String(v));
    const dec = (clean.split('.')[1] || '').length;
    for (let d = 1; d < dec; d++) set.add(String(round(v, d)));
  }
  return set;
}

/** True when every number in a line is in the facts. */
export function numbersOk(line, allowed) {
  return (String(line || '').match(/\d[\d,]*(?:\.\d+)?/g) || []).every((m) => allowed.has(String(Number(m.replace(/,/g, '')))));
}

/** Drop the sentences whose numbers are not in the facts. */
export function guardSentences(text, allowed) {
  const parts = String(text || '').split(/(?<=[.!?])\s+/);
  return parts.map((s) => s.trim()).filter((s) => s && numbersOk(s, allowed)).join(' ');
}
