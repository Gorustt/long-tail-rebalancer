// Bounded market evidence for one Solana mint, not a causal explanation.
import { safeName, validChatAddress } from './research.mjs';
import { verifyPool, verifiedTradeSample } from './exit-evidence.mjs';

const WINDOW = { '1h': { key: 'h1', ms: 3600000 }, '24h': { key: 'h24', ms: 86400000 } };

export function movementIntent(q) {
  const clean = String(q).trim().replace(/[?!]+$/, '').trim();
  const compareHours = clean.match(/^compare (?:trade activity|buy\/sell activity) over (?:the )?(?:last )?two hours(?: for (.+))?$/i);
  if (compareHours) return { window: '1h', subject: compareHours[1] || '', activity: true };
  const activity = clean.match(/^check (1h|24h) (?:trade activity|buy\/sell activity)(?: for (.+))?$/i);
  if (activity) return { window: activity[1].toLowerCase(), subject: activity[2] || '', activity: true };
  const direct = clean.match(/^check (1h|24h) (?:price )?move(?: for (.+))?$/i);
  if (direct) return { window: direct[1].toLowerCase(), subject: direct[2] || '' };
  const suffix = clean.match(/\s+(?:in the last |over the last |over |dalam |selama )?(1h|24h|1 hour|24 hours|1 jam|24 jam)$/i);
  const window = suffix && /^24/.test(suffix[1]) ? '24h' : '1h';
  const body = suffix ? clean.slice(0, suffix.index) : clean;
  if (/^(?:was it (?:sell(?:ing)? pressure|buy(?:ing)? pressure)|did sell(?:ing)? pressure increase|apakah karena banyak yang jual|apakah tekanan jual meningkat|apa karena banyak yang jual)$/i.test(body)) {
    return { window, subject: '', activity: true, implicitWindow: !suffix };
  }
  const natural = body.match(/^(?:(?:why (?:is|was|did|has))|kenapa|mengapa)\s+(.+?)\s+(?:up|down|fall|falling|fell|drop|dropping|dropped|rise|rising|rose|pump|pumping|dump|dumping|move|moving|moved|naik|turun|anjlok|meroket)$/i);
  // "harga BONK", "koin BONK", "the price of BONK": the token is the rest, not the filler word.
  const subject = natural ? natural[1].replace(/^(?:(?:the )?price of|harga|koin|coin|token)\s+(?=\S)/i, '') : '';
  return natural ? { window, subject, implicitWindow: !suffix } : null;
}

// Explicit pool language opts in to this route; a pool key is not a token mint.
export function closedPoolIntent(q) {
  const m = String(q).trim().match(/^(?:did sell(?:ing)? pressure increase[?!.]\s*)?compare (?:the )?latest completed hour (?:to|with|vs\.?) (?:the )?preceding hour in (?:this |the )?exact pool\s+([1-9A-HJ-NP-Za-km-z]{32,44})(?:[?!.]\s*does that prove why (?:the )?price moved)?[?!.]*$/i);
  return m ? { address: validChatAddress(m[1]) ? m[1] : null } : null;
}

export function closedPoolTradeReport(address, poolBody, tradeBody, now = Date.now(), cached = false) {
  const pool = poolBody?.data;
  const baseId = ref(pool, 'base_token');
  const mint = tokenRef(baseId) ? baseId.slice(7) : null;
  const pair = verifyPool(pool, mint);
  if (!pair || pair.address !== address) return null;
  const end = Math.floor(now / 3600000) * 3600000;
  const start = end - 7200000;
  const sample = verifiedTradeSample(tradeBody, pair, now);
  const trend = !sample
    ? { lead: 'CoinGecko did not return usable swaps for this exact pool.' }
    : cached ? { lead: 'The swap read was cached. I couldn’t verify the comparison for the latest completed hours.' }
    : compareObservedHours(sample.rows, end);
  return { address, mint, other: pair.other, start, end, cached, capped: sample?.observed === 300, trend,
    limit: 'These are sampled swaps for the pool’s base token. They do not show every trade or establish why the price moved.' };
}

export function movementContextWindow(intent, hint, context, { contextual = false, hasAddress = false } = {}) {
  const reuse = intent?.implicitWindow && contextual && !hasAddress && validChatAddress(hint) &&
    context?.mint === hint && (context.window === '1h' || context.window === '24h');
  return reuse ? { ...intent, window: context.window, windowFromContext: true } : intent;
}

function metric(v) {
  if ((typeof v !== 'number' && typeof v !== 'string') || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function ref(row, side) { return row?.relationships?.[side]?.data?.id; }
function tokenRef(id) { return typeof id === 'string' && id.startsWith('solana_') && validChatAddress(id.slice(7)); }

export function buildMovement(payload, mint, window, { now = Date.now(), cached = false, symbol = null } = {}) {
  const cfg = WINDOW[window];
  const target = 'solana_' + mint;
  const base = { mint, window, at: new Date(now).toISOString(), symbol: safeName(symbol), cached, rows: [], otherQuote: 0 };
  const gap = 'Price moves and trade counts do not establish why the price moved or whether liquidity was withdrawn.';
  if (!cfg || !Array.isArray(payload?.data)) return { ...base, lead: 'CoinGecko pool data is unavailable right now.', gap };
  const included = Array.isArray(payload.included) ? payload.included : [];
  const named = (id) => included.find(x => x?.type === 'token' && x.id === id && x.attributes?.address === id.slice(7));
  base.symbol = safeName(named(target)?.attributes?.symbol) || base.symbol;
  const matches = new Map();
  for (const pool of payload.data.slice(0, 20)) {
    const a = pool?.attributes, addr = a?.address, quote = ref(pool, 'quote_token');
    if (pool?.type !== 'pool' || !validChatAddress(addr) || pool.id !== 'solana_' + addr ||
        ref(pool, 'base_token') !== target || !tokenRef(quote) || quote === target) continue;
    const liquidity = metric(a.reserve_in_usd);
    if (liquidity === null || liquidity <= 0) continue;
    // Duplicate rows cannot act as independent evidence and must not supply conflicting values.
    if (matches.has(addr)) { matches.set(addr, null); continue; }
    const vol = metric(a.volume_usd?.[cfg.key]);
    const change = metric(a.price_change_percentage?.[cfg.key]);
    const created = Date.parse(a.pool_created_at || '');
    // The provider can echo a short lifetime change in longer windows. Never compare that with a complete window.
    const fullWindow = Number.isFinite(created) && now - created >= cfg.ms + 300000;
    const status = !fullWindow ? 'short-history' : !(vol > 0) ? 'no-activity-data'
      : change === null || change < -100 ? 'no-price-data' : 'ok';
    const dex = ref(pool, 'dex');
    matches.set(addr, { address: addr, quote, liquidity, change: status === 'ok' ? Number(change.toFixed(1)) : null,
      volume: fullWindow && vol !== null && vol >= 0 ? vol : null, status,
      label: typeof dex === 'string' && /^[a-z0-9_-]{1,40}$/i.test(dex) ? dex.replace(/[_-]/g, ' ') : null });
  }
  const sorted = [...matches.values()].filter(Boolean).sort((a, b) => b.liquidity - a.liquidity || a.address.localeCompare(b.address));
  const chosenQuote = sorted[0]?.quote;
  base.quoteMint = chosenQuote?.slice(7) || null;
  base.quoteSymbol = chosenQuote ? safeName(named(chosenQuote)?.attributes?.symbol) : null;
  base.otherQuote = sorted.filter(r => r.quote !== chosenQuote).length;
  base.rows = sorted.filter(r => r.quote === chosenQuote).slice(0, 3).map(({ quote, ...r }) => r);
  const valid = base.rows.filter(r => r.status === 'ok'), changes = valid.map(r => r.change);
  const up = changes.filter(n => n > 0).length, down = changes.filter(n => n < 0).length;
  let lead;
  if (!base.rows.length) lead = 'CoinGecko did not return a verifiable pool for this exact token.';
  else if (valid.length < 2) lead = 'Not enough comparable pools to confirm whether the move is shared.';
  else if (up && down) lead = 'The checked pools disagree: price rose in some and fell in others.';
  else if (up === changes.length || down === changes.length) lead = `All ${changes.length} comparable pools report a price ${up ? 'rise' : 'drop'}.`;
  else if (!up && !down) lead = 'The comparable pools show no visible price change at the displayed precision.';
  else lead = 'Some comparable pools moved; others showed no visible price change.';
  return { ...base, lead: cached ? 'Cached data. ' + lead : lead, gap };
}

/** Only a contradictory read earns an extra round. Freeze both pools to the same closed interval. */
export function planCandleCheck(m, now = Date.now()) {
  if (m.cached || !['1h', '24h'].includes(m.window)) return null;
  const a = m.rows.find(r => r.status === 'ok' && r.change > 0);
  const b = m.rows.find(r => r.status === 'ok' && r.change < 0);
  if (!a || !b) return null;
  const step = m.window === '1h' ? 300 : 3600;
  const span = m.window === '1h' ? 3600 : 86400;
  const end = Math.floor(now / 1000 / step) * step;
  return { start: end - span, end, step, interval: step === 300 ? 'minute' : 'hour',
    aggregate: step === 300 ? 5 : 1, limit: span / step + 2, addresses: [a.address, b.address] };
}

/** Reject different tokens, stale or synthetic endpoints, and partial intervals. */
export function candleMove(payload, mint, quote, plan) {
  if (payload?.meta?.base?.address !== mint || payload?.meta?.quote?.address !== quote ||
      payload?.data?.type !== 'ohlcv_request_response') return null;
  const rows = payload.data?.attributes?.ohlcv_list;
  if (!Array.isArray(rows)) return null;
  const endpoint = (ts, i) => {
    const matches = rows.filter(r => Array.isArray(r) && r[0] === ts);
    if (matches.length !== 1) return null;
    const [r] = matches;
    const val = metric(r[i]), vol = metric(r[5]);
    return val > 0 && vol > 0 ? val : null;
  };
  const open = endpoint(plan.start, 1);
  const close = endpoint(plan.end - plan.step, 4);
  if (open === null || close === null) return null;
  const delta = (close / open - 1) * 100;
  return Number.isFinite(delta) ? Number(delta.toFixed(1)) : null;
}

export function summarizeCandleCheck(plan, results) {
  const comparable = results.length === 2 && results.every(r => Number.isFinite(r.change));
  const [a, b] = results;
  const opposite = comparable && Math.sign(a.change) * Math.sign(b.change) < 0;
  return { start: plan.start, end: plan.end, rows: results,
    lead: !comparable ? 'Could not verify both pools in the same closed window. The rolling pool figures are still shown above.'
    : opposite ? 'The two pools also moved in opposite directions over the same closed window.'
    : 'The closed price window did not show opposite moves. It uses a different cutoff from the rolling figures above.' };
}


// Compare non-overlapping observed hours, only when the verified sample reaches
// the start of the older window. This does not prove complete trade coverage.
function compareObservedHours(rows, end) {
  const hour = 3600000;
  const cut = end - hour, start = end - 2 * hour;
  if (!rows.some(r => r.time <= start)) return { lead: 'The verified sample doesn’t reach the start of the prior hour. A change in selling activity can’t be verified.' };
  const summarize = (lo, hi) => {
    const part = rows.filter(r => r.time >= lo && r.time < hi);
    let buyUsd = 0, sellUsd = 0;
    for (const r of part) if (r.side === 'buy') buyUsd += r.volume; else sellUsd += r.volume;
    const total = buyUsd + sellUsd;
    return part.length >= 3 && total > 0 && Number.isFinite(total)
      ? { count: part.length, sellUsd, sellShare: Math.round((sellUsd / total) * 1000) / 10, start: lo, end: hi } : null;
  };
  const prior = summarize(start, cut), recent = summarize(cut, end);
  if (!prior || !recent) return { lead: 'At least three verifiable swaps in each hour are required for this sample comparison.' };
  const usdDir = Math.abs(recent.sellUsd - prior.sellUsd) < 0.005 ? 0 : Math.sign(recent.sellUsd - prior.sellUsd);
  const shareDir = Math.sign(recent.sellShare - prior.sellShare);
  const direction = d => d > 0 ? 'rose' : d < 0 ? 'fell' : 'was unchanged';
  return { prior, recent, lead: `In this pool’s sample, sell value ${direction(usdDir)} and the share of swap value on the sell side ${direction(shareDir)}.` };
}

/** Test the narrow hypothesis, not the cause of the move or a market-wide claim. */
export function sellingHypothesis(movement, activity) {
  if (movement?.window !== '1h' || !activity?.address) return null;
  const note = 'This does not establish what caused the price move or what happened in other pools.';
  const result = (state, text) => ({ state, text, note });
  const pool = movement.rows?.find(r => r.address === activity.address);
  const before = activity.trend?.prior, recent = activity.trend?.recent;
  if (movement.cached || activity.cached) {
    return result('cached', 'One of the reads was cached; don’t treat the price and swap windows as synchronized.');
  }
  if (!pool || pool.status !== 'ok' || !Number.isFinite(pool.change)) {
    return result('unverified-price', 'The sampled trades do not establish a price move in the same pool.');
  }
  if (!before || !recent || ![before.sellUsd, before.sellShare, recent.sellUsd, recent.sellShare].every(Number.isFinite)) {
    return result('not-enough-trades', 'There isn’t enough comparable trade evidence to say whether selling picked up in this pool.');
  }
  if (pool.change >= 0) {
    return result('no-drop', 'This pool didn’t report a 1-hour price drop. The sampled trades below still show how selling changed.');
  }
  const dv = recent.sellUsd - before.sellUsd;
  const ds = recent.sellShare - before.sellShare;
  if (dv < -0.005 && ds < 0) {
    return result('does-not-support', 'Price fell in the checked pool, but both sell value and its share of sampled trades fell. This sample doesn’t support the idea that selling picked up.');
  }
  if (dv > 0.005 && ds > 0) {
    return result('consistent', 'Price fell in the checked pool, while both sell value and its share of sampled trades rose. This is consistent with more selling in the sample, not proof of cause.');
  }
  return result('mixed', 'Price fell in the checked pool, but sell value and its share of sampled trades don’t both show more selling.');
}

/** One exact pool, bounded provider sample, no cross-pool or causal attribution. */
export function sampledTradeActivity(payload, movement, address, { now = Date.now(), cached = false } = {}) {
  const window = WINDOW[movement?.window];
  const row = movement?.rows?.find(r => r.address === address);
  const pair = row && validChatAddress(movement.mint) && validChatAddress(movement.quoteMint) && movement.mint !== movement.quoteMint
    ? { mint: movement.mint, other: movement.quoteMint } : null;
  const scope = 'This is one pool’s sample, not the entire market. A buy/sell imbalance does not establish why the price moved.' +
    (movement?.window === '24h' ? ' This sample cannot compare with the preceding 24 hours.' : '');
  const base = { address: row ? address : null, cached, start: window ? now - window.ms : null, end: now, scope,
    status: 'unavailable', count: null, buyUsd: null, sellUsd: null, firstAt: null, lastAt: null, capped: false };
  if (!pair || !window) return { ...base, lead: 'No exact pool was verified for the trade activity check.' };
  const sample = verifiedTradeSample(payload, pair, now);
  if (!sample) return { ...base, lead: 'Recent trades for this pool were unavailable. The price check above is still shown.' };
  const trades = sample.rows.filter(r => r.time >= base.start && r.time < now);
  const count = trades.length, capped = sample.observed === 300;
  if (!count) return { ...base, count, capped, status: 'empty', lead: 'No swap direction could be verified inside this window. That does not mean nobody traded.' };
  let buyUsd = 0, sellUsd = 0, buys = 0, sells = 0;
  for (const r of trades) {
    if (r.side === 'buy') {buyUsd += r.volume;buys++;}
    else {sellUsd += r.volume;sells++;}
  }
  if (!Number.isFinite(buyUsd) || !Number.isFinite(sellUsd)) return { ...base, lead: 'Trade sizes in this sample could not be summarized reliably.' };
  const times = trades.map(r => r.time);
  const lead = Math.abs(sellUsd - buyUsd) < 0.005
    ? 'Verified buy and sell values were similar at the shown precision.'
    : sellUsd > buyUsd ? 'More value was observed on the sell side in this sample.' : 'More value was observed on the buy side in this sample.';
  return { ...base, status: 'sample', lead, count, capped, buyUsd, sellUsd, buys, sells, firstAt: Math.min(...times), lastAt: Math.max(...times),
    trend: movement.window === '1h' ? compareObservedHours(sample.rows, now) : null };

}
