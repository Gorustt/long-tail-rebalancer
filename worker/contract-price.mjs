// Fast, read-only quote by exact Solana mint. This is not a token safety check.
import { validChatAddress } from './research.mjs';

export function contractPriceIntent(q) {
  const s = String(q || '').trim().replace(/[?!.]+$/, '').trim();
  const m = s.match(/^(?:(?:what(?:'s| is) the )?(?:current )?price (?:of|for)|(?:what(?:'s| is) the )?24h (?:price )?change (?:of|for)|contract price(?: (?:of|for))?|solana price(?: (?:of|for))?|harga(?: kontrak)?|perubahan 24 jam)\s+([A-Za-z0-9]{28,80})(?:\s+(?:on solana|di solana))?$/i)
    || s.match(/^([A-Za-z0-9]{28,80})\s+(?:price|24h change)$/i);
  return m ? { raw: m[1], mint: validChatAddress(m[1]) ? m[1] : null } : null;
}

export function parseContractPrice(payload, mint, now = Date.now(), { marketStats = false } = {}) {
  if (!validChatAddress(mint) || payload?.data?.type !== 'simple_token_price') return null;
  const attrs = payload.data.attributes;
  const exact = (key) => {
    const map = attrs?.[key];
    if (!map || typeof map !== 'object' || Array.isArray(map) || !Object.hasOwn(map, mint)) return null;
    const v = map[mint];
    if (typeof v !== 'number' && (typeof v !== 'string' || !/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(v.trim()))) return null;
    const out = Number(v);
    return Number.isFinite(out) ? out : null;
  };
  const price = exact('token_prices');
  if (!(price > 0)) return null;
  const change = exact('h24_price_change_percentage');
  const t = exact('last_trade_timestamp');
  const validLast = Number.isSafeInteger(t) && t > 0 && t * 1000 <= now;
  const volume = marketStats ? exact('h24_volume_usd') : null;
  const reserve = marketStats ? exact('total_reserve_in_usd') : null;
  return { ...(marketStats ? { volume24h:volume >= 0 ? volume : null, liquidity:reserve >= 0 ? reserve : null } : {}),
    mint, price, change: change !== null && change >= -100 ? change : null,
    lastTradeAt: validLast ? new Date(t * 1000).toISOString() : null };
}
