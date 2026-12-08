// Shared CoinGecko identity index. It contains identifiers, never prices or risk signals.
import { safeName, validChatAddress } from './research.mjs';
import { MARKET_ID } from './global-market.mjs';

const fold = x => typeof x === 'string' && x.length <= 180
  ? x.normalize('NFKC').trim().replace(/^\$/, '').replace(/\s+/g, ' ').toLowerCase() : '';

export function buildAssetCatalog(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 75000) return null;
  const ids = new Map(), names = new Map(), symbols = new Map();
  for (const r of rows) {
    if (typeof r?.id !== 'string' || !MARKET_ID.test(r.id)) continue;
    const name = fold(r.name), symbol = fold(r.symbol);
    // Avoid trusting an unexpected response shape or selecting a conflicting duplicate ID.
    if (ids.has(r.id)) return null;
    if (!r.platforms || typeof r.platforms !== 'object' || Array.isArray(r.platforms)) return null;
    const solana = r.platforms.solana;
    const row = { id: r.id, name: safeName(r.name), symbol: safeName(r.symbol),
      mint: typeof solana === 'string' && validChatAddress(solana) ? solana : null };
    ids.set(row.id, row);
    for (const [index, key] of [[names, name], [symbols, symbol]]) {
      if (!key) continue;
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(row);
    }
  }
  return ids.size ? { ids, names, symbols } : null;
}

export function lookupAsset(catalog, term, { solana = false } = {}) {
  const key = fold(term);
  if (!catalog || !key) return { total: 0, options: [] };
  const groups = [[catalog.ids.get(key)].filter(Boolean), catalog.names.get(key) || [], catalog.symbols.get(key) || []];
  // Only an explicit cg: ID outranks an exact name. For bare input, an ID
  // collision alone must not override a competing ticker of the same text.
  const exactNames = groups[1].filter(r => !solana || r.mint);
  const matches = exactNames.length ? exactNames :
    [...new Map([...groups[0], ...groups[2]].filter(r => !solana || r.mint).map(r => [r.id, r])).values()];
  const unique = solana ? [...new Map(matches.map(r => [r.mint, r])).values()] : matches;
  return { total: unique.length, options: unique.slice(0, 5) };
}

export function createCatalogReader(load, { now = Date.now, ttl = 6 * 60 * 60 * 1000, cooldown = 60000 } = {}) {
  let cached = null, expires = 0, retryAfter = 0, pending;
  return async (request) => {
    const t = now();
    if (cached && t < expires) return cached;
    if (pending) return pending;
    if (t < retryAfter) return null;
    pending = Promise.resolve().then(() => load(request)).then(buildAssetCatalog).catch(() => null).then(index => {
      if (!index) { retryAfter = now() + cooldown; return null; }
      cached = index;
      expires = now() + ttl;
      return index;
    }).finally(() => { pending = null; });
    return pending;
  };
}

/** Routes describe which kind of evidence to request, not which asset to guess. */
export function quickAssetSubject(q) {
  const text = String(q || '').trim().replace(/[?!.]+$/, '').trim();
  const m = /^(?:(?:check|cek|lihat|show me)(?:\s+(?:token|coin))?|gimana(?:\s+kondisi)?|bagaimana(?:\s+kondisi)?|status|kondisi)\s+(.+)$/i.exec(text);
  const subject = (m?.[1] || text).trim().replace(/\s+(?:on solana|di solana|sekarang|hari ini)$/i, '');
  if (/\b(?:on|di|vs|dan|and)\b/i.test(subject) || /^(?:harga|price|holders?|volume|risiko|risk|liquidity|likuiditas)\s/i.test(subject)) return null;
  return (m ? /^\$?[\p{L}\p{N}][\p{L}\p{N} ._-]{1,69}$/u : /^\$?[a-z][a-z0-9]{1,19}$/i).test(subject) ? subject : null;
}

export function namedAssetRoute({ holderHistory, holders, buyRisk, exit, movement, deep, quick, solana }) {
  if (holderHistory) return { kind: 'holder-history', scope: 'solana' };
  if (holders) return { kind: 'holders', scope: 'solana' };
  if (buyRisk) return { kind: 'risk', scope: 'solana' };
  if (exit) return { kind: 'exit', scope: 'solana' };
  if (movement) return { kind: 'movement', scope: 'solana' };
  if (deep) return { kind: 'deep', scope: 'solana' };
  return quick ? { kind: 'quick', scope: solana ? 'solana' : 'any' } : { kind: 'general', scope: 'solana' };
}
