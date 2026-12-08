// CoinGecko historical swaps. Never an executable quote or a trade instruction.
import { safeName, validChatAddress } from './research.mjs';

const H24 = 86400000;
const ID = /^solana_/;
const SIG = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const usd = (n) => '$' + n.toLocaleString('en-US', { maximumFractionDigits: 2 });
const positive = (v) => ((typeof v === 'number' || typeof v === 'string') && Number.isFinite(Number(v)) && Number(v) > 0) ? Number(v) : null;
const related = (r, key) => r?.relationships?.[key]?.data?.id;
const token = (v) => typeof v === 'string' && ID.test(v) && validChatAddress(v.slice(7)) ? v.slice(7) : null;

export function exitIntent(q) {
  const clean = String(q).trim().replace(/^this token is up[.!]\s+(?=what could make it hard to sell)/i, '').replace(/[?!]+$/, '').trim();
  const amount = String.raw`(?:\$\s*\d+(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:,\d{3})*(?:\.\d{1,2})?\s*(?:USD|dollars?|dolar)\b)`;
  const plainExample = new RegExp(`^kalau jual[ ]+(${amount}),[ ]*ada contoh transaksi yang sebanding$`, 'i').exec(clean);
  if (plainExample) {
    const size = positive(plainExample[1].replace(/[^0-9.]/g, ''));
    return size === null || size > 1000000000 ? { invalidSize: true } : { size, subject: '' };
  }
  const lead = /^(?:exit check|check exit risk|cek risiko jual|cek jual|how hard is it to sell|what could make it hard to sell)(?:\s+(?:for|untuk))?(?:\s+(.*))?$/i.exec(clean);
  const trailing = new RegExp(`^(?:can i sell|could i sell|should i sell|bisa jual|bisa nggak jual|gimana kalau jual|what if i sell)\\s+(?:${amount}\\s+)?(.+)$`, 'i').exec(clean);
  const contextAmount = new RegExp(`^(?:can i sell|could i sell|should i sell|bisa jual|bisa nggak jual|gimana kalau jual|what if i sell)\\s+${amount}$`, 'i').test(clean);
  if (!lead && !trailing && !contextAmount && !/^(?:can i sell|could i sell|should i sell|bisa jual|bisa nggak jual)$/i.test(clean)) return null;
  const amounts = [...clean.matchAll(new RegExp(`(?:^|\\s)(${amount})(?=\\s|$)`, 'gi'))];
  const size = amounts.length === 1 ? positive(amounts[0][1].replace(/[^0-9.]/g, '')) : null;
  const subject = (contextAmount ? '' : lead?.[1] ?? trailing?.[1] ?? '')
    .replace(new RegExp(`(?:^|\\s)(?:for |worth |senilai )?${amount}(?=\\s|$)`, 'gi'), ' ')
    .replace(/^\s*(?:of |worth of |untuk )/i, '').trim().replace(/(?:^|\s+)(?:right now|now|today|sekarang|hari ini)$/i, '').trim();
  if (/^\d[\d,.]*\s+/.test(subject) || amounts.length > 1 || (amounts.length === 1 && (size === null || size > 1000000000)) ||
      /(?:\$\s*\d|\b(?:rp\s*\d|\d[\d.,]*\s*(?:idr|eur|gbp|rupiah|k|m)\b))/i.test(subject)) {
    return { invalidSize: true };
  }
  return { size, subject: /^(?:it|this|this token|that|that token|token ini|token itu|ini|itu)$/i.test(subject) ? '' : subject };
}


// An amount-only follow-up is never a new token selector.
export function exitSizeFollowUp(q) {
  const m = /^(kalau(?: jual)?|what about|how about)\s+\$\s*(\d{1,10}(?:[,.]\d{1,3})*(?:\.\d{1,2})?)[?!.]*$/i.exec(String(q).trim());
  if (!m) return null;
  const raw = m[2];
  const idThousands = /^kalau/i.test(m[1]) && /^\d{1,3}(?:\.\d{3})+$/.test(raw);
  const standard = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(raw);
  const size = idThousands || standard ? positive(raw.replace(idThousands ? /\./g : /,/g, '')) : null;
  return size !== null && size <= 1000000000 ? {size, subject: '', pinned: true} : {invalidSize:true};
}

export function verifyPool(r, mint) {
  const address = r?.attributes?.address;
  if (!validChatAddress(mint) || r?.type !== 'pool' || !validChatAddress(address) || r.id !== 'solana_' + address) return null;
  const base = token(related(r, 'base_token')), quote = token(related(r, 'quote_token'));
  if (!base || !quote || base === quote || (mint !== base && mint !== quote)) return null;
  return { address, mint, other: mint === base ? quote : base, liquidity: positive(r.attributes.reserve_in_usd) };
}

export function selectExitPools(payload, mint) {
  if (!Array.isArray(payload?.data)) return [];
  const rows = new Map();
  for (const row of payload.data.slice(0, 20)) {
    const p = verifyPool(row, mint);
    if (p) rows.set(p.address, rows.has(p.address) ? null : p);
  }
  const ranked = [...rows.values()].filter(p => p?.liquidity > 0)
    .sort((a, b) => b.liquidity - a.liquidity || a.address.localeCompare(b.address));
  const first = ranked[0];
  if (!first) return [];
  const second = ranked.slice(1).find(p => p.other === first.other);
  return second ? [first, second] : [first];
}

export function selectExitPool(payload, mint) {
  return selectExitPools(payload, mint)[0] || null;
}

// Validate each leg's direction against the exact pair. Never fall back to provider kind.
export function verifiedTradeSample(payload, pool, now = Date.now()) {
  if (!pool || !Array.isArray(payload?.data)) return null;
  const source = payload.data.slice(0, 300);
  const identity = new Set(), valid = [], excludedSignatures = new Set();
  const seenId = new Set(), signatures = new Set();
  for (const row of source) {
    const a = row?.attributes;
    if (SIG.test(a?.tx_hash || '')) signatures.add(a.tx_hash);
    if (!a || row.type !== 'trade' || typeof row.id !== 'string' || !row.id) continue;
    if (seenId.has(row.id)) identity.add(row.id);
    seenId.add(row.id);
    if (!SIG.test(a.tx_hash || '')) continue;
    if (a.is_anomalous === true) { excludedSignatures.add(a.tx_hash); continue; }
    const time = Date.parse(a.block_timestamp || ''), volume = positive(a.volume_in_usd);
    if (!Number.isFinite(time) || time < now - H24 || time > now || volume === null) { excludedSignatures.add(a.tx_hash); continue; }
    const from = a.from_token_address, to = a.to_token_address;
    const side = from === pool.mint && to === pool.other ? 'sell' : from === pool.other && to === pool.mint ? 'buy' : null;
    if (!side) { excludedSignatures.add(a.tx_hash); continue; }
    valid.push({ id: row.id, side, time, volume, signature: a.tx_hash, wallet: validChatAddress(a.tx_from_address) ? a.tx_from_address : null });
  }
  for (const r of valid) if (identity.has(r.id)) excludedSignatures.add(r.signature);
  return { rows: valid.filter(r => !identity.has(r.id)), observed: source.length, excludedSignatures, signatures };
}

export function buildExitEvidence(intent, pool, sample, { cached = false, now = Date.now(), symbol = null, poolUnavailable = false } = {}) {
  const size = intent.size;
  const out = { address: pool?.address ?? null, quoteMint: pool?.other ?? null, liquidity: pool?.liquidity ?? null,
    size, cached, at: new Date(now).toISOString(), symbol: safeName(symbol), examples: [], observed: sample?.observed ?? null,
    verified: sample?.rows.length ?? null, rejected: sample ? sample.observed - sample.rows.length : null, sampleWindow: null };
  const common = 'Past swaps do not show what your order would receive now. Pool liquidity is not the amount you can sell.';
  if (!pool) return { ...out, lead: poolUnavailable ? 'CoinGecko pool data is unavailable right now.' :
    'CoinGecko did not return a verifiable pool with usable liquidity for this exact token.', gap: common };
  if (!sample) return { ...out, lead: 'Pool identified, but recent swap data is unavailable or could not be verified.', gap: common };

  if (sample.rows.length) {
    const times = sample.rows.map(r => r.time);
    out.sampleWindow = { firstAt: new Date(Math.min(...times)).toISOString(), lastAt: new Date(Math.max(...times)).toISOString() };
  }
  const groups = new Map();
  for (const r of sample.rows) {
    const group = groups.get(r.signature) ?? [];
    group.push(r);
    groups.set(r.signature, group);
  }
  // Only an unambiguous one-leg sale in this sample is a comparable example.
  // Multiple legs may be routed or round-tripped; don't aggregate or imply a net wallet sale.
  const sells = [...groups.values()].filter(rows => rows.length === 1 && rows[0].side === 'sell' && !sample.excludedSignatures?.has(rows[0].signature) && !sample.comparisonSignatures?.has(rows[0].signature)).map(rows => rows[0]);
  const matches = size === null ? sells : sells.filter(r => Math.abs(r.volume - size) / size <= 0.25);
  // Once a size is comparable, show newer evidence first. A closer but much older swap
  // should not lead the card ahead of a newer swap within the same disclosed band.
  const ranked = matches.sort((a, b) => b.time - a.time ||
    (size === null ? 0 : Math.abs(a.volume - size) - Math.abs(b.volume - size)) ||
    a.signature.localeCompare(b.signature));
  out.examples = ranked.slice(0, 3).map(r => ({ signature: r.signature, usd: r.volume, at: new Date(r.time).toISOString() }));
  const lead = out.examples.length
    ? (size === null ? 'Recent sales were observed in the checked pool.' : `Sales near ${usd(size)} were observed in the checked pool.`)
    : (size === null ? 'No sale could be verified in the checked sample.' : `No comparable sale near ${usd(size)} was verified in the checked sample.`);
  return { ...out, lead, gap: common + ' Only one pool and up to 300 recent swap rows were checked; the sample is not the full market.' };
}


// Keep reports separate. The second pool provides extra evidence, not a larger synthetic market.
export function extendExitEvidence(primary, other) {
  if (!other || primary.address === other.address || primary.quoteMint !== other.quoteMint) return primary;
  const lead = other.observed === null ? 'The first pool had no matching sale in its sample. The second pool’s trades were unavailable.'
    : other.examples.length ? 'Found historical sale evidence in the second pool, not the first.'
    : 'No matching sale was verified in the samples from either pool.';
  return { ...primary, firstLead: primary.lead, lead, comparison: other,
    gap: 'The same token pair was checked in two pools, with up to 300 rows per pool. No liquidity or sale values were added across pools. Past swaps don’t quote your order today.' };
}
