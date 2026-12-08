// A read-only first-pass Solana risk screen for Ask, not a verdict to buy.
import { safeName, validChatAddress } from './research.mjs';
import { selectExitPool } from './exit-evidence.mjs';

export function buyRiskIntent(q) {
  const clean = String(q).trim().replace(/[?!.;,]+$/, '').trim();
  const history = clean.match(/^(?:check holder count|holder count change|cek perubahan jumlah holder)(?:\s+(?:(?:for|untuk)\s+)?(.+))?$/i)
    || /^(?:did (?:its |the )?holder(?: count)?s? (?:fall|drop|decrease|increase|rise|grow|change)|did holders leave|(?:apa(?:kah)?\s+)?(?:jumlah\s+)?holder(?:nya)?\s+(?:berkurang|bertambah|turun|naik))$/i.exec(clean);
  const holders = clean.match(/^(?:check holder concentration|holder concentration|cek konsentrasi holder)(?:\s+(?:(?:for|untuk)\s+)?(.+))?$/i)
    || clean.match(/^how concentrated (?:is|are)\s+(.+)$/i);
  const match = history || holders || clean.match(/^(?:buy risk check|check buy risk|cek risiko beli)(?:\s+(?:(?:for|untuk)\s+)?(.+))?$/i)
    || clean.match(/^is\s+(.+?)\s+safe to buy(?:\s+(?:right now|now|today))?$/i)
    || clean.match(/^(?:apakah\s+)?(.+?)\s+aman\s+(?:untuk\s+)?(?:dibeli|di beli|beli)(?:\s+sekarang)?$/i)
    // "is BONK safe?", "BONK aman gak?", "apakah TROLL masih aman?"
    || clean.match(/^is\s+(.+?)\s+(?:still\s+)?safe(?:\s+(?:right now|now|today))?$/i)
    || clean.match(/^(?:apakah\s+)?(.+?)\s+(?:masih\s+)?aman(?:\s+(?:gak|ga|nggak|ngga|enggak|tidak|kah|ya|sih|nih|bro|gan|kak|sekarang|gk|g))*$/i);
  if (!match) return null;
  // Leading filler ("tolong cek koin X") is not part of the token name.
  const subject = (match[1] || '').trim().replace(/^(?:(?:tolong|coba|please|cek|check|lihat|the token|token|koin|coin)\s+)+(?=[$a-z0-9])/i, '');
  const contextual = /^(?:it|this|this token|that|that token|my token|token ini|token itu|ini|itu)$/i.test(subject) ||
    (holders && /^(?:the supply|ownership|its ownership|its supply)$/i.test(subject));
  return { subject: contextual ? '' : subject, ...(history ? { holderHistory: true } : holders ? { holders: true } : {}) };
}

function exactTokenInfo(mint, body) {
  const data = body?.data, attrs = data?.attributes;
  return validChatAddress(mint) && data?.type === 'token' && data.id === 'solana_' + mint && attrs?.address === mint ? attrs : null;
}

function isoTime(raw) {
  return typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(raw) ? Date.parse(raw) : NaN;
}

export function buildHolderConcentration(mint, tokenInfo, { now = Date.now(), cached = false, symbol = null } = {}) {
  const a = exactTokenInfo(mint, tokenInfo), raw = a?.holders?.distribution_percentage?.top_10;
  const value = typeof raw === 'number' || (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw)) ? Number(raw) : NaN;
  const pct = Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
  const rawAt = a?.holders?.last_updated;
  const t = isoTime(rawAt);
  const sourceAt = pct !== null && Number.isFinite(t) && t <= now ? new Date(t).toISOString() : null;
  const older = sourceAt !== null && now - t > 86400000;
  const shown = pct !== null ? pct.toLocaleString('en-US', { maximumFractionDigits: 2 }) + '%' : '';
  const lead = pct === null ? 'CoinGecko did not return a verifiable top-10 holder share for this exact token.' :
    `CoinGecko reported ${shown} of the supply in the ten largest holder addresses${sourceAt ? '.' : ', without a source timestamp.'}`;
  const meaning = pct === null ? 'Missing data is not evidence that ownership is spread out.' :
    'This shows how much supply sits in a small set of addresses. It doesn’t identify the people who control them.';
  const dataNote = pct === null ? '' : !sourceAt ? 'We can’t tell when CoinGecko measured this figure.' :
    (older ? 'This holder snapshot is more than 24 hours old. ' : '') + 'Holder data updated at ' + sourceAt + '.';
  return { mint, symbol: safeName(a?.symbol) || safeName(symbol), top10Pct: pct, sourceAt, older, cached,
    lead, meaning, dataNote,
    limit: pct === null ? 'This check did not determine owner identity or whether any holder is selling.' :
      'Pools, exchanges or custodians may appear in the ranking. This figure does not prove common ownership or that anyone is selling.' };
}

export function buildHolderHistory(mint, payload, { now = Date.now(), cached = false, symbol = null } = {}) {
  const valid = validChatAddress(mint) && payload?.meta?.token?.address === mint && payload?.data?.type === 'token_holders_snapshot';
  const limit = 'Counts reflect addresses, not individual people. A change in count does not establish ownership concentration or show who bought or sold.';
  const points = new Map();
  const raw = valid ? payload.data.attributes?.token_holders_list : null;
  const bounded = Array.isArray(raw) && raw.length <= 10000;
  if (bounded) for (const row of raw) {
    if (!Array.isArray(row)) continue;
    const t = isoTime(row[0]), n = row[1];
    if (!Number.isFinite(t) || t > now || t < now - 8 * 86400000 || !Number.isSafeInteger(n) || n < 0) continue;
    // A contradictory duplicate is not a usable observation.
    points.set(t, points.has(t) && points.get(t) !== n ? null : n);
  }
  const sorted = [...points].filter(([,n]) => n !== null).sort(([a],[b]) => b - a);
  const latest = sorted[0];
  const at = point => point ? { at: new Date(point[0]).toISOString(), count: point[1] } : null;
  const out = { mint, cached, symbol: safeName(valid ? payload.meta.token.symbol : null) || safeName(symbol),
    latest: at(latest), earlier: null, hours: null, change: null, limit, older: latest ? now - latest[0] > 86400000 : false };
  if (!latest) return { ...out, lead: !payload ? 'CoinGecko holder history is unavailable right now.' :
    'This response did not contain verifiable holder counts for the exact token.' };
  const baselineAt = latest[0] - 86400000;
  const candidates = sorted.filter(([t]) => Math.abs(t - baselineAt) <= 2 * 3600000)
    .sort(([a],[b]) => Math.abs(a - baselineAt) - Math.abs(b - baselineAt) || a - b);
  const older = candidates[0];
  const fmt = n => n.toLocaleString('en-US');
  if (!older) return { ...out, lead: `The latest recorded holder count is ${fmt(latest[1])}. No comparable observation about a day earlier was available.` };
  const change = latest[1] - older[1], hours = Math.round((latest[0] - older[0]) / 360000) / 10;
  return { ...out, earlier: at(older), hours, change, lead: change === 0 ?
    `CoinGecko recorded ${fmt(latest[1])} holder addresses at both observations, ${hours}h apart.` :
    `CoinGecko recorded ${fmt(Math.abs(change))} ${change > 0 ? 'more' : 'fewer'} holder addresses across ${hours}h: ${fmt(older[1])} to ${fmt(latest[1])}.` };
}

export function buildBuyRisk(mint, tokenInfo, pools, { now = Date.now(), cached = false, symbol = null } = {}) {
  const a = exactTokenInfo(mint, tokenInfo) || {};
  const pool = selectExitPool(pools, mint);
  const checks = [];
  function check(key, name, raw, flag, absent, unknown) {
    const state = raw === 'yes' || raw === true ? 'flag' : raw === 'no' || raw === false ? 'reported' : 'unknown';
    checks.push({ key, name, state, text: state === 'flag' ? flag : state === 'reported' ? absent : unknown });
  }
  check('supply', 'Can more tokens be created?', a.mint_authority,
    'CoinGecko reports that an authority can still mint more tokens.',
    'CoinGecko reports that the mint authority is disabled.',
    'Could not verify whether more tokens can be minted.');
  check('freeze', 'Can token accounts be frozen?', a.freeze_authority,
    'CoinGecko reports that an authority can still freeze token accounts.',
    'CoinGecko reports that the freeze authority is disabled.',
    'Could not verify whether token accounts can be frozen.');
  check('sell-restriction', 'Did CoinGecko flag a selling restriction?', a.is_honeypot,
    'CoinGecko flags a possible selling restriction. This is a provider flag, not a swap test.',
    'CoinGecko did not flag this check. That does not verify you can sell.',
    'A selling restriction was not verified either way.');
  const [supply, freeze, restriction] = checks;
  let lead, meaning;
  if (restriction.state === 'flag') {
    lead = 'CoinGecko flags a possible restriction on selling this token.';
    meaning = 'That is a warning from the data provider, not the result of a test order.';
  } else if (supply.state === 'flag' && freeze.state === 'flag') {
    lead = 'CoinGecko reports active controls over token supply and freezing accounts.';
    meaning = 'More tokens can still be created, and token accounts can still be frozen.';
  } else if (freeze.state === 'flag') {
    lead = 'CoinGecko reports that token accounts can still be frozen.';
    meaning = 'A frozen account may be unable to transfer or sell its tokens.';
  } else if (supply.state === 'flag') {
    lead = 'CoinGecko reports that more tokens can still be created.';
    meaning = 'That means the token supply is not fixed by this control.';
  } else if (supply.state === 'reported' && freeze.state === 'reported') {
    lead = 'CoinGecko reports that the permissions to create more tokens and freeze token accounts are disabled.';
    meaning = 'That addresses two specific risks, not whether you could sell.';
  } else if (supply.state === 'reported' || freeze.state === 'reported') {
    const onlySupply = supply.state === 'reported';
    lead = onlySupply ? 'CoinGecko reports that the permission to create more tokens is disabled.' :
      'CoinGecko reports that the permission to freeze token accounts is disabled.';
    meaning = onlySupply ? 'We could not verify whether token accounts can still be frozen.' :
      'We could not verify whether more tokens can still be created.';
  } else {
    lead = pool ? 'We found a pool for this token, but could not verify who can mint more tokens or freeze accounts.' :
      'We could not verify the token’s controls or identify a pool with usable liquidity.';
    meaning = pool ? 'Liquidity tells you what the pool holds, not what the token’s authorities can do.' : '';
  }
  const limit = restriction.state === 'unknown' ? 'We couldn’t verify whether selling is restricted.' :
    restriction.state === 'reported' ? 'No selling restriction was flagged in the provider’s data, but we didn’t test a sell order.' :
    'We didn’t test a sell order or measure what it could receive.';
  return { mint, symbol: safeName(a.symbol) || safeName(symbol), at: new Date(now).toISOString(), cached,
    lead, meaning, checks, pool: pool ? { address: pool.address, liquidity: pool.liquidity } : null,
    poolNote: pool ? 'This is the value held in one pool, not the amount you could sell.'
      : Array.isArray(pools?.data) ? 'No exact pool with usable liquidity was verified.' : 'CoinGecko pool data was unavailable.',
    limit, next: 'Review actual past swaps for context, not a quote for your order.' };
}
