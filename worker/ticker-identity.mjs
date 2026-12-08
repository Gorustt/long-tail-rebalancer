import { safeName, validChatAddress } from './research.mjs';

const DAY = 86400000;
const CONTRACT = x => typeof x === 'string' && x.startsWith('solana_') && validChatAddress(x.slice(7)) ? x.slice(7) : null;
const fold = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g,'');
const amount = x => (typeof x === 'number' || typeof x === 'string' && x.trim()) &&
  Number.isFinite(Number(x)) && Number(x) >= 0 ? Number(x) : null;

export function simpleTickerCheck(q) {
  const m = /^(?:(?:cek|check|lihat|show me)(?:\s+(?:token|coin))?\s+|(?:gimana|bagaimana)\s+(?:kondisi\s+)?|(?:kondisi|status)\s+)\$?([A-Za-z][A-Za-z0-9]{1,19})(?:\s+(?:di Solana|on Solana|sekarang|hari ini))?[?.!]*$/i.exec(String(q).trim());
  const bare = /^(?:token\s+)?\$?([a-z][a-z0-9]{1,19})[?.!]*$/i.exec(String(q).trim());
  return m?.[1] || bare?.[1] || null;
}

export function soleListedTicker(payload,ticker,pick) {
  if (!pick?.others || !Array.isArray(payload?.included)) return null;
  const byMint = new Map();
  for (const x of payload.included) {
    const mint=CONTRACT(x?.id), listing=x?.attributes?.coingecko_coin_id;
    if (x?.type!=='token' || !pick.mints.includes(mint) || fold(x.attributes?.symbol)!==fold(ticker) ||
        typeof listing!=='string' || !/^[a-z0-9][a-z0-9-]{0,95}$/.test(listing)) continue;
    if (!byMint.has(mint)) byMint.set(mint,new Set());
    byMint.get(mint).add(listing);
  }
  if (byMint.size!==1) return null;
  const [[mint,listings]]=byMint;
  const o=pick.options.find(x=>x.mint===mint && x.pool?.address);
  const pool=payload.data.find(x=>x.type==='pool' && x.id==='solana_'+o?.pool.address && x.attributes?.address===o?.pool.address);
  const quote=CONTRACT(pool?.relationships?.quote_token?.data?.id);
  if (!o || !quote || quote===mint || listings.size!==1) return null;
  return {mint,listing:[...listings][0],address:o.pool.address,quote,ticker:safeName(ticker),name:safeName(o.name)||safeName(ticker),
    matches:pick.mints.length,
    alternatives:pick.options.filter(op=>op.mint!==mint).slice(0,3).map(op=>({...op,question:'Check '+op.mint}))};
}

/** Infer a market referent, not provenance, organic users, or an investment verdict. */
export function establishedTicker(payload, ticker, pick, now=Date.now()) {
  const key=fold(ticker);
  if (!key || !pick?.others || !Array.isArray(payload?.data) || !Array.isArray(payload.included)) return null;
  const exactSymbols=new Set(payload.included.filter(x=>x?.type==='token' && CONTRACT(x.id) &&
    fold(x.attributes?.symbol)===key).map(x=>CONTRACT(x.id)));
  if (!exactSymbols.has(pick.mint)) return null;
  const ids=new Set(pick.mints), pools=new Map(), seen=new Set();
  for(const p of payload.data.slice(0,30)) {
    const a=p?.attributes, mint=CONTRACT(p?.relationships?.base_token?.data?.id), quote=CONTRACT(p?.relationships?.quote_token?.data?.id);
    if(!ids.has(mint)) continue;
    if(!validChatAddress(a?.address) || p.id!=='solana_'+a.address || p.type!=='pool' || !quote || mint===quote || seen.has(p.id)) continue;
    seen.add(p.id);
    const liq=amount(a.reserve_in_usd),vol=amount(a.volume_usd?.h24),buyers=amount(a.transactions?.h24?.buyers),sellers=amount(a.transactions?.h24?.sellers);
    if([liq,vol,buyers,sellers].some(v=>v===null)) return null;
    const age=(now-Date.parse(a.pool_created_at || ''))/DAY;
    const dex=p.relationships?.dex?.data?.id;
    const venue=typeof dex==='string' && /^[a-z0-9-]{1,40}$/i.test(dex) ? dex.toLowerCase().split('-')[0] : null;
    const row={mint,address:a.address,quote,age,venue,liq,vol,activity:Math.min(buyers,sellers)};
    const current=pools.get(mint)||[];current.push(row);pools.set(mint,current);
  }
  if([...ids].some(id=>!pools.has(id))) return null;
  const own=pools.get(pick.mint), rivals=[...pools].filter(([id])=>id!==pick.mint).flatMap(([,rs])=>rs);
  const sorted=[...own].sort((a,b)=>b.vol-a.vol);
  const first=sorted[0];
  const supportingActivity = Math.max(...own.filter(r=>r.age>=14 && r.quote===first?.quote && r.liq>=25000 && r.vol>=5000).map(r=>r.activity));
  if(!first || !(first.age>=14) || !first.venue || first.liq<75000 || first.vol<25000 || first.activity<25 || supportingActivity<100 ||
     !own.some(r=>r.address!==first.address && r.venue && r.venue!==first.venue && r.quote===first.quote && r.age>=14 && r.liq>=25000 && r.vol>=5000 && r.activity>=25) ||
     !rivals.every(r=>first.liq>=3*r.liq && first.vol>=2*r.vol && supportingActivity>=3*r.activity)) return null;
  return {mint:pick.mint,name:safeName(pick.name)||safeName(ticker),ticker:safeName(ticker),address:first.address,quote:first.quote,
    ageDays:Math.floor(first.age),matches:ids.size,
    alternatives:pick.options.filter(o=>o.mint!==pick.mint).slice(0,3).map(o=>({...o,question:'Check '+o.mint}))};
}
