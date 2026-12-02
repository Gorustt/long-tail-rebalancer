/**
 * Risk Guardian — DEMO-ONLY signals.
 *
 * Live signals, all derived from GET /coins/{id}/market_chart
 * (free Demo endpoint, verified live 2026-12-01: 289 points at 5-min
 * intervals for days=1):
 *  - 15m price drop and 1h price drop per holding.
 *
 * What this module deliberately does NOT detect:
 *  - liquidity-removal events (needs Pro-only liquidity_events),
 *  - holder dumps (needs Pro-only top_holders / holders_chart),
 *  - pool sell-volume anomalies (needs onchain pool trades).
 * Live probes 2026-12-01 showed every /onchain/* endpoint returns 401
 * without an API key, so none of those signals are available on Demo
 * and they are NOT implemented here. Do not re-add them without a
 * verified endpoint + a probe against the hackathon Analyst key.
 *
 * USDC (and any stablecoin target) is skipped: a price-drop breaker is
 * meaningless for a $1 peg.
 */
import { CoinGeckoClient } from '../coingecko/client';
import { getPriceDrops } from '../coingecko/history';
import { BreakerSignals, HoldingValue } from '../agent/policy';

export async function collectBreakerSignals(
  client: CoinGeckoClient,
  valued: HoldingValue[],
): Promise<BreakerSignals[]> {
  const signals: BreakerSignals[] = [];
  for (const h of valued) {
    if (h.coinId === 'usd-coin') continue;
    try {
      const drops = await getPriceDrops(client, h.coinId);
      signals.push({ priceDrop15mPct: drops.drop15mPct, priceDrop1hPct: drops.drop1hPct, symbol: h.symbol });
    } catch {
      // No history data -> no signal for this holding. A missing signal
      // can never trip the breaker (fail-safe: no false exits).
      signals.push({ symbol: h.symbol });
    }
  }
  return signals;
}
