/**
 * Trade features (P2-4) — computed from CoinGecko pool trades.
 *
 * Two windows:
 *  - "latest": the newest trades page (300 rows) — Opportunity inputs
 *    (unique buyers, buy/sell ratio, tx count).
 *  - "early": the first 5 minutes after pool creation (trades/range) —
 *    captured when a token is FIRST seen, because the latest-trades
 *    endpoint only returns recent trades and the early minutes are
 *    lost if we wait (arXiv 2608.20271: rug pulls are mostly in the
 *    first hour and predictable from the first 5 minutes of trades).
 *
 * A wallet is a BUYER on a 'buy' trade (tx_from_address pays the
 * quote token) and a SELLER on a 'sell' trade. Concentration is the
 * top-3 buyers' share of total BUY volume in the window (a bundling
 * signal for the Safety layer). Everything is null when the window
 * has no usable trades — never guessed.
 */
import { TradeData } from './fetch';

/** One raw trades page as fetched (kept in memory for Real Volume rv1; never persisted raw). */
export interface TradesPage {
  pool: string;
  fetchedAt: string;
  source: string;
  trades: TradeData[];
}

export interface TradeFeatures {
  /** Distinct buyer wallets in the window. */
  uniqueBuyers: number | null;
  /** Buys / (buys + sells) in the window, 0-1. */
  buySellRatio: number | null;
  buyCount: number;
  sellCount: number;
  /** Total volume in USD in the window. */
  totalVolumeUsd: number | null;
  /** Top-3 buyers' share (%) of total buy volume. null when no buy volume. */
  top3BuyerConcentrationPct: number | null;
  /** Number of trades in the window. */
  tradeCount: number;
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

export function computeTradeFeatures(trades: TradeData[]): TradeFeatures {
  const buys = trades.filter((t) => t.kind === 'buy');
  const sells = trades.filter((t) => t.kind === 'sell');
  const buyers = new Set<string>();
  for (const b of buys) if (b.txFromAddress) buyers.add(b.txFromAddress);
  const buyVolume = buys.reduce((s, t) => s + (t.volumeUsd ?? 0), 0);
  const totalVolume = trades.reduce((s, t) => s + (t.volumeUsd ?? 0), 0);
  let top3: number | null = null;
  if (buyVolume > 0) {
    const byWallet = new Map<string, number>();
    for (const b of buys) {
      if (!b.txFromAddress || b.volumeUsd === null) continue;
      byWallet.set(b.txFromAddress, (byWallet.get(b.txFromAddress) ?? 0) + b.volumeUsd);
    }
    const sorted = [...byWallet.values()].sort((a, b) => b - a);
    const top3Volume = sorted.slice(0, 3).reduce((s, v) => s + v, 0);
    top3 = round1((top3Volume / buyVolume) * 100);
  }
  return {
    uniqueBuyers: buys.length > 0 ? buyers.size : null,
    buySellRatio:
      buys.length + sells.length > 0 ? buys.length / (buys.length + sells.length) : null,
    buyCount: buys.length,
    sellCount: sells.length,
    totalVolumeUsd: trades.length > 0 ? round1(totalVolume) : null,
    top3BuyerConcentrationPct: top3,
    tradeCount: trades.length,
  };
}
