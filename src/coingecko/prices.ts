/**
 * Price reads — all FREE Demo endpoints, so the core loop works with no key.
 * Sources: /simple/price, /coins/markets, /onchain token_price + pools,
 * /search/trending. Every decision the agent makes is a function of these
 * prices: no price, no decision.
 */
import { CoinGeckoClient } from './client';

export interface SimplePrice {
  [coinId: string]: { usd: number; usd_24h_change?: number };
}

export interface MarketRow {
  id: string;
  symbol: string;
  name: string;
  current_price: number;
  market_cap: number;
  total_volume: number;
  price_change_percentage_24h: number;
}

export interface PoolInfo {
  id: string;
  attributes: {
    base_token_price_usd: string;
    reserve_in_usd: string;
    fdv_usd: string;
    pool_created_at: string;
  };
}

export interface TrendingCoin {
  item: { id: string; name: string; symbol: string; market_cap_rank: number };
}

export async function getPrices(
  client: CoinGeckoClient,
  coinIds: string[],
): Promise<SimplePrice> {
  return client.get<SimplePrice>('/simple/price', {
    ids: coinIds.join(','),
    include_24hr_change: 'true',
    vs_currencies: 'usd',
  });
}

export async function getMarkets(
  client: CoinGeckoClient,
  coinIds: string[],
): Promise<MarketRow[]> {
  return client.get<MarketRow[]>('/coins/markets', {
    ids: coinIds.join(','),
    order: 'market_cap_desc',
    per_page: String(coinIds.length),
    price_change_percentage: '24h',
    sparkline: 'false',
    vs_currency: 'usd',
  });
}

export async function getTokenPricesByMint(
  client: CoinGeckoClient,
  mints: string[],
): Promise<Record<string, { price_usd: string; price_change_24h?: number }>> {
  // GET /onchain/simple/networks/solana/token_price/{addresses}
  const joined = mints.join(',');
  const data = await client.get<{ data: { attributes: { token_prices: Record<string, string> } } }>(
    `/onchain/simple/networks/solana/token_price/${joined}`,
  );
  const out: Record<string, { price_usd: string }> = {};
  for (const [mint, price] of Object.entries(data.data.attributes.token_prices)) {
    out[mint] = { price_usd: price };
  }
  return out;
}

export async function getPool(
  client: CoinGeckoClient,
  poolAddress: string,
): Promise<PoolInfo> {
  const data = await client.get<{ data: PoolInfo }>(
    `/onchain/networks/solana/pools/${poolAddress}`,
  );
  return data.data;
}

export async function getTrending(client: CoinGeckoClient): Promise<TrendingCoin[]> {
  const data = await client.get<{ coins: TrendingCoin[] }>('/search/trending');
  return data.coins;
}
