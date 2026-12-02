/**
 * Historical prices for the backtest (scripts/backtest.ts).
 * GET /coins/{id}/market_chart — free Demo endpoint.
 */
import { CoinGeckoClient } from './client';

export interface MarketChartPoint {
  timestampMs: number;
  priceUsd: number;
}

export async function getMarketChart(
  client: CoinGeckoClient,
  coinId: string,
  days: number,
): Promise<MarketChartPoint[]> {
  const data = await client.get<{ prices: [number, number][] }>(`/coins/${coinId}/market_chart`, {
    days: String(days),
    vs_currency: 'usd',
  });
  return data.prices.map(([ts, price]) => ({ timestampMs: ts, priceUsd: price }));
}

export interface PriceDrops {
  /** % change over the last 15 min (undefined when history is too short). */
  drop15mPct?: number;
  /** % change over the last 1h (undefined when history is too short). */
  drop1hPct?: number;
}

/**
 * 15m / 1h price drops from market_chart (days=1, 5-min points — free
 * Demo endpoint, verified live 2026-12-01: 289 points at 5-min intervals).
 * Returns {} when fewer than 13 points are available (no 1h of history).
 * A point is used only if it lands within 7.5 min of the target time;
 * otherwise that drop is undefined rather than guessed.
 */
export async function getPriceDrops(client: CoinGeckoClient, coinId: string): Promise<PriceDrops> {
  const pts = await getMarketChart(client, coinId, 1);
  if (pts.length < 13) return {};
  const last = pts[pts.length - 1];
  const pick = (msAgo: number): number | undefined => {
    const target = last.timestampMs - msAgo;
    let best: MarketChartPoint | undefined;
    for (const p of pts) {
      if (p.timestampMs <= target) best = p;
      else break;
    }
    if (!best || target - best.timestampMs > 7.5 * 60_000) return undefined;
    return best.priceUsd;
  };
  const out: PriceDrops = {};
  const p15 = pick(15 * 60_000);
  if (p15 !== undefined && p15 > 0) out.drop15mPct = ((last.priceUsd - p15) / p15) * 100;
  const p60 = pick(60 * 60_000);
  if (p60 !== undefined && p60 > 0) out.drop1hPct = ((last.priceUsd - p60) / p60) * 100;
  return out;
}
