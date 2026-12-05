/**
 * CoinGecko capability probe (owner 2026-12-05: "exploit everything
 * CoinGecko gives us"). One call per endpoint, about 20 calls in
 * total, run by hand in GitHub Actions (.github/workflows/api-probe.yml)
 * with the repo secret. It prints, per endpoint, the HTTP status and
 * the field names the answer carries, plus a few public market values
 * for the interesting ones (GT score, holder distribution, mint and
 * freeze authority). It never prints the key, and nothing it prints
 * feeds a score.
 *
 * Usage: COINGECKO_API_KEY=... node dist/scripts/api-probe.js
 */
import { CoinGeckoClient, CoinGeckoError, EnvKeyTransport } from '../src/intelligence/coingecko';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null);

function shape(body: unknown): string[] {
  const root = rec(body);
  if (!root) return Array.isArray(body) ? [`array[${body.length}]`, ...keysOf(body[0])] : ['(not an object)'];
  const data = root.data;
  const first = Array.isArray(data) ? data[0] : data;
  const attrs = rec(rec(first)?.attributes);
  if (attrs) return [`data${Array.isArray(data) ? `[${data.length}]` : ''}.attributes`, ...keysOf(attrs, 'attr')];
  return keysOf(root);
}
function keysOf(v: unknown, prefix = ''): string[] {
  const r = rec(v);
  if (!r) return [];
  const out: string[] = [];
  for (const [k, val] of Object.entries(r)) {
    const nested = rec(val);
    out.push(nested ? `${prefix ? prefix + '.' : ''}${k}{${Object.keys(nested).slice(0, 12).join(',')}}` : `${prefix ? prefix + '.' : ''}${k}`);
  }
  return out;
}

async function main(): Promise<void> {
  const key = process.env.COINGECKO_API_KEY;
  if (!key) {
    console.log('COINGECKO_API_KEY is not set: nothing probed.');
    return;
  }
  const tier = (process.env.COINGECKO_API_TIER || 'pro').toLowerCase() === 'demo' ? 'demo' : 'pro';
  const client = new CoinGeckoClient(new EnvKeyTransport(key, tier));
  const results: { endpoint: string; status: string; fields: string[]; sample?: unknown }[] = [];
  async function probe(endpoint: string, path: string, params: Record<string, string> = {}, sample?: (b: unknown) => unknown): Promise<unknown> {
    try {
      const body = await client.get(path, params);
      results.push({ endpoint, status: 'ok', fields: shape(body), sample: sample ? sample(body) : undefined });
      return body;
    } catch (err) {
      const status = err instanceof CoinGeckoError ? String(err.status ?? 'network') : 'error';
      results.push({ endpoint, status, fields: [] });
      return null;
    }
  }

  const trending = rec(await probe('trending_pools (include base_token)', '/onchain/networks/solana/trending_pools', { include: 'base_token,dex', page: '1' }, (b) => {
    const inc = (rec(b)?.included as unknown[] | undefined) ?? [];
    const tok = inc.map(rec).find((r) => r?.type === 'token');
    return { tokenFields: keysOf(rec(tok)?.attributes), imageUrlSample: rec(rec(tok)?.attributes)?.image_url ?? null };
  }));
  const pools = (trending?.data as unknown[] | undefined) ?? [];
  const p0 = rec(pools[0]);
  const pool = String(rec(p0?.attributes)?.address ?? '');
  const mintOf = (p: unknown): string => String(rec(rec(rec(rec(p)?.relationships)?.base_token)?.data)?.id ?? '').replace(/^solana_/, '');
  const mint = mintOf(p0);
  const mints = pools.slice(0, 5).map(mintOf).filter(Boolean);
  const fresh = rec(await probe('new_pools', '/onchain/networks/solana/new_pools', { include: 'base_token', page: '1' }));
  const newMint = mintOf(((fresh?.data as unknown[] | undefined) ?? [])[0]);
  console.log(`probe token: trending #1 ${mint}, pool ${pool}; newest pair ${newMint}`);

  await probe('trending_pools duration=5m', '/onchain/networks/solana/trending_pools', { duration: '5m', page: '1' }, (b) => ((rec(b)?.data as unknown[]) ?? []).length);
  await probe('trending_pools duration=1h', '/onchain/networks/solana/trending_pools', { duration: '1h', page: '1' }, (b) => ((rec(b)?.data as unknown[]) ?? []).length);
  const info = (b: unknown) => {
    const a = rec(rec(rec(b)?.data)?.attributes) ?? {};
    return { gt_score: a.gt_score, gt_score_details: a.gt_score_details, holders: a.holders, mint_authority: a.mint_authority, freeze_authority: a.freeze_authority, is_honeypot: a.is_honeypot, categories: a.categories, has_socials: Boolean(a.twitter_handle || a.telegram_handle || (Array.isArray(a.websites) && a.websites.length)) };
  };
  if (mint) await probe('tokens/{mint}/info (trending)', `/onchain/networks/solana/tokens/${mint}/info`, {}, info);
  if (newMint) await probe('tokens/{mint}/info (new pair)', `/onchain/networks/solana/tokens/${newMint}/info`, {}, info);
  if (mints.length) await probe('tokens/multi/{5 mints}', `/onchain/networks/solana/tokens/multi/${mints.join(',')}`, {}, (b) => ((rec(b)?.data as unknown[]) ?? []).length);
  if (mint) await probe('tokens/{mint} include=top_pools', `/onchain/networks/solana/tokens/${mint}`, { include: 'top_pools' });
  if (mint) await probe('tokens/{mint}/top_traders', `/onchain/networks/solana/tokens/${mint}/top_traders`, { traders: '10', sort: 'realized_pnl_usd_desc' }, (b) => {
    const a = rec(rec(rec(b)?.data)?.attributes);
    const t = Array.isArray(a?.traders) ? (a?.traders as unknown[]) : [];
    return { traders: t.length, traderFields: keysOf(t[0]) };
  });
  if (mint) await probe('tokens/{mint}/top_holders', `/onchain/networks/solana/tokens/${mint}/top_holders`, {}, (b) => keysOf(rec(rec(rec(b)?.data)?.attributes)));
  if (mint) await probe('tokens/{mint}/holders_chart', `/onchain/networks/solana/tokens/${mint}/holders_chart`, { days: '7' });
  if (pool) await probe('pools/{pool}', `/onchain/networks/solana/pools/${pool}`, {}, (b) => {
    const a = rec(rec(rec(b)?.data)?.attributes) ?? {};
    return { locked_liquidity_percentage: a.locked_liquidity_percentage, transactions: a.transactions, price_change_percentage: a.price_change_percentage };
  });
  if (pool) await probe('pools/{pool}/info', `/onchain/networks/solana/pools/${pool}/info`);
  if (pool) await probe('pools/{pool}/trades', `/onchain/networks/solana/pools/${pool}/trades`);
  if (pool) await probe('pools/{pool}/ohlcv/minute', `/onchain/networks/solana/pools/${pool}/ohlcv/minute`, { aggregate: '5', limit: '12' });
  await probe('pools/megafilter (solana, pump.fun)', '/onchain/pools/megafilter', { networks: 'solana', dexes: 'pump-fun', sort: 'h1_trending', page: '1' }, (b) => ((rec(b)?.data as unknown[]) ?? []).length);
  await probe('onchain/categories', '/onchain/categories', { page: '1' }, (b) => ((rec(b)?.data as unknown[]) ?? []).slice(0, 40).map((c) => String(rec(c)?.id)));
  await probe('onchain/categories/pump-fun/pools', '/onchain/categories/pump-fun/pools', { page: '1', sort: 'h6_trending' }, (b) => ((rec(b)?.data as unknown[]) ?? []).length);
  await probe('onchain/tokens/info_recently_updated', '/onchain/tokens/info_recently_updated', { network: 'solana' }, (b) => ((rec(b)?.data as unknown[]) ?? []).length);
  await probe('search/trending', '/search/trending', {}, (b) => keysOf(b));
  await probe('coins/categories (meme)', '/coins/categories', { order: 'market_cap_change_24h_desc' }, (b) => (Array.isArray(b) ? b.filter((c) => /meme|pump|solana/i.test(String(rec(c)?.name))).slice(0, 8).map((c) => String(rec(c)?.id)) : null));

  for (const r of results) {
    console.log(`\n## ${r.endpoint}: ${r.status}`);
    if (r.fields.length) console.log('fields: ' + r.fields.join(', '));
    if (r.sample !== undefined) console.log('sample: ' + JSON.stringify(r.sample).slice(0, 1500));
  }
  console.log(`\nTotal CoinGecko calls: ${client.callCount}`);
}

main().catch((err) => {
  console.log(`probe failed: ${err instanceof Error ? err.message : 'unknown error'}`);
  process.exitCode = 1;
});
