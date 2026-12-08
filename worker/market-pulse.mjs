// Global CoinGecko metrics and search interest are distinct signals.
import { MARKET_ID } from './global-market.mjs';
import { safeName } from './research.mjs';

export function marketPulseIntent(q) {
  const s = String(q).trim().toLowerCase().replace(/[?!.]+$/, '');
  if (/^(?:market pulse|crypto market overview|global (?:crypto )?market(?: overview)?|how(?:'s| is) the (?:crypto )?market(?: today)?|pasar kripto(?: global)?(?: hari ini)?|kondisi pasar kripto(?: hari ini)?)$/.test(s)) return 'both';
  if (/^(?:trending (?:on )?coingecko|coingecko trending(?: searches)?|what(?:'s| is) trending on coingecko|apa yang (?:lagi )?trending di coingecko|aset ramai dicari di coingecko)$/.test(s)) return 'attention';
  if (/^(?:global crypto stats|crypto market stats|statistik pasar kripto)$/.test(s)) return 'global';
  return null;
}
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const amount = (v) => finite(v) && v >= 0 ? v : null;
const share = (v) => finite(v) && v >= 0 && v <= 100 ? v : null;

export function globalMarketStats(data, now = Date.now()) {
  const d = data?.data;
  if (!d) return null;
  const cap = amount(d.total_market_cap?.usd), vol = amount(d.total_volume?.usd);
  const chg = d.market_cap_change_percentage_24h_usd;
  const change = finite(chg) && chg >= -100 ? chg : null;
  const btcShare = share(d.market_cap_percentage?.btc), ethShare = share(d.market_cap_percentage?.eth);
  if ([cap,vol,change,btcShare,ethShare].every(v => v === null)) return null;
  const t = d.updated_at;
  const updatedAt = Number.isSafeInteger(t) && t > 0 && t * 1000 <= now ? new Date(t*1000).toISOString() : null;
  return { cap, vol, change, btcShare, ethShare, updatedAt };
}

export function trendingAssets(data) {
  if (!Array.isArray(data?.coins)) return null;
  const seen = new Set(), rows = [];
  for (const e of data.coins.slice(0,30)) {
    const c = e?.item;
    if (!c || typeof c.id !== 'string' || !MARKET_ID.test(c.id) || seen.has(c.id)) continue;
    seen.add(c.id);
    rows.push({ id: c.id, name: safeName(c.name), symbol: safeName(c.symbol) });
    if (rows.length === 5) break;
  }
  return rows;
}
