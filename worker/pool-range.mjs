// Compare two equal, fixed hours in one verified pool. Totals mean provider-returned
// coverage, not independent chain completeness. A partial read cannot rank shares.
import { validChatAddress } from './research.mjs';

const H = 3600000;
const D = 86400000;
export const RANGE_PAGE = 100;
export const RANGE_PAGES = 3;
const dexes = { meteora: /^meteora(?:[-_](?:dlmm|dynamic[-_]amm|damm[-_]v2))?$/i, pumpswap: /^(?:pump[-_]?swap|pump-fun-amm)$/i };
export function poolFollowUp(q) {
  const text = String(q).trim().replace(/[?!.]+$/, '');
  const n = /^(?:apakah )?pola yang sama (?:terjadi )?di (meteora|pumpswap) pada jam yang sama$/i.exec(text);
  if (n) return {dex:n[1].toLowerCase(),address:null};
  const m = /^(?:kalau (?:di )?|(?:what|how) about (?:in |on )?|same (?:hours |window )?(?:in |on )|compare the same hours in (?:the )?pool )(?:(meteora|pumpswap)|(?:pool\s+)?([1-9A-HJ-NP-Za-km-z]{32,44}))$/i.exec(text);
  return m ? { dex: m[1]?.toLowerCase(), address: m[2] || null } : null;
}

export function validPoolContext(v, now = Date.now()) {
  return v && [v.address, v.mint, v.other].every(validChatAddress) && v.mint !== v.other &&
    Number.isSafeInteger(v.end) && Number.isSafeInteger(v.start) && v.end - v.start === 2*H &&
    v.end <= now && v.start >= now - 30*D;
}

export function matchesDex(dex, id) {
  return !!dexes[dex]?.test(String(id || ''));
}

export function summarizePoolRange({ pair, start, end, rows, complete, reason, cached = false }) {
  const mid = end - H;
  const buckets = [[], []], byId = new Map(), invalidIds = new Set();
  let rejected = 0;
  const countRows = rows.length;
  for (const row of rows) {
    const a = row?.attributes;
    const time = Date.parse(a?.block_timestamp || '');
    if (Number.isFinite(time) && (time < start || time >= end)) continue;
    const side = a?.from_token_address === pair.mint && a?.to_token_address === pair.other ? 'sell' :
      a?.from_token_address === pair.other && a?.to_token_address === pair.mint ? 'buy' : null;
    const usd = (typeof a?.volume_in_usd === 'number' || typeof a?.volume_in_usd === 'string' && a.volume_in_usd.trim()) ? Number(a.volume_in_usd) : NaN;
    if (row?.type !== 'trade' || typeof row.id !== 'string' || !row.id || !side ||
        !Number.isFinite(time) || !Number.isFinite(usd) || usd < 0 ||
        !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(a?.tx_hash || '') || a.is_anomalous !== false) {
      if (typeof row?.id === 'string') invalidIds.add(row.id);
      rejected++; continue;
    }
    const v = { time, side, usd, hash: a.tx_hash };
    const prior = byId.get(row.id);
    if (!prior) byId.set(row.id, v);
    else if (prior.time !== v.time || prior.side !== v.side || prior.usd !== v.usd || prior.hash !== v.hash) {
      invalidIds.add(row.id); rejected++;
    }
  }
  for (const [id, v] of byId) if (!invalidIds.has(id)) buckets[v.time < mid ? 0 : 1].push(v);
  const windows = buckets.map((group, i) => {
    let sellUsd = 0, buyUsd = 0;
    for (const v of group) if (v.side === 'sell') sellUsd += v.usd; else buyUsd += v.usd;
    const volume = buyUsd + sellUsd;
    return { start: i ? mid : start, end: i ? end : mid, count: group.length,
      transactions: new Set(group.map(v=>v.hash)).size,
      sellUsd: Number.isFinite(volume) ? sellUsd : null,
      sellShare: Number.isFinite(volume) && volume > 0 ? 100 * (sellUsd / volume) : null };
  });
  const full = complete && rejected === 0 && windows.every(x=>x.sellUsd !== null);
  const comparable = full && windows.every(x=>x.sellShare !== null);
  const [a,b] = windows;
  const lead = comparable ?
    b.sellUsd < a.sellUsd && b.sellShare < a.sellShare ? 'Both sell value and sell share fell in this pool’s CoinGecko trade record.' :
    b.sellUsd > a.sellUsd && b.sellShare > a.sellShare ? 'Both sell value and sell share rose in this pool’s CoinGecko trade record.' :
    'Sell value and sell share did not both move in the same direction in this pool’s CoinGecko trade record.' :
    full ? 'At least one hour has no nonzero verified swap value. Its sell share is undefined.' :
    'I couldn’t verify full coverage for these hours, so I won’t compare pool-wide selling.';
  return { address: pair.address, mint: pair.mint, other: pair.other, start, end, windows, cached, complete:full,
    reason: full ? null : reason || 'At least one return row could not be verified.', countRows, lead,
    limit:'CoinGecko’s non-anomalous trades for this pool only. This does not establish why the price moved.' };
}
