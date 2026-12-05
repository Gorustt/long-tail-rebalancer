/**
 * Token logo URLs from CoinGecko / GeckoTerminal (the `image_url` on
 * the token objects that trending_pools and new_pools already return
 * with include=base_token, so logos cost zero extra API calls).
 *
 * Display only: a logo never feeds Safety, Opportunity or a decision.
 * Only https URLs on CoinGecko / GeckoTerminal hosts pass, so a token
 * creator cannot point the dashboard at an arbitrary server. The
 * GeckoTerminal placeholder ("missing.png") counts as no logo.
 */
const ALLOWED_HOSTS = ['coingecko.com', 'geckoterminal.com'];
const MAX_LEN = 600;

export function safeImageUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_LEN) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.some((h) => host === h || host.endsWith('.' + h))) return null;
  if (/\/missing(_[a-z]+)?\.png$/i.test(u.pathname)) return null;
  return u.toString();
}
