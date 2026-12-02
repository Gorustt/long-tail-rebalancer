/**
 * Smart-money mirror — OPTIONAL SIGNAL ONLY.
 *
 * Deliberately NOT an execution path: this module only reads Pro-only
 * wallet data (wallets/pnl, wallets/trades, top_traders) and returns an
 * informational signal for Telegram. It can never build or send a swap,
 * and maxMirrorUsd is always 0 in the policy.
 *
 * It also degrades cleanly: if no Analyst key is configured, it returns
 * "unavailable" instead of failing the loop.
 */
import { CoinGeckoClient, ProEndpointError } from '../coingecko/client';

export interface SmartMoneySignal {
  wallet: string;
  pnl30dPct: number | null;
  recentTrade: { token: string; side: string; amountUsd: number } | null;
  note: string;
}

export async function checkSmartMoney(
  client: CoinGeckoClient,
  watchWallets: string[],
  minPnl30dPct: number,
): Promise<{ available: boolean; signals: SmartMoneySignal[]; note: string }> {
  if (watchWallets.length === 0) {
    return { available: false, note: 'No watch wallets configured.', signals: [] };
  }
  const signals: SmartMoneySignal[] = [];
  try {
    for (const wallet of watchWallets) {
      const pnl = await client.get<{ pnl_30d?: number }>(
        `/onchain/wallets/${wallet}/pnl`,
        {},
        { proOnly: true },
      );
      const pnl30d = pnl.pnl_30d ?? null;
      signals.push({
        note:
          pnl30d !== null && pnl30d >= minPnl30dPct
            ? `Wallet clears the smart filter (30d PnL ${pnl30d}%). Signal only — no trade.`
            : `Wallet does not clear the smart filter (30d PnL ${pnl30d ?? 'n/a'}%).`,
        pnl30dPct: pnl30d,
        recentTrade: null,
        wallet,
      });
    }
    return { available: true, note: 'Signal only. No mirror trades are ever executed.', signals };
  } catch (err) {
    if (err instanceof ProEndpointError) {
      return {
        available: false,
        note: 'Smart-money signal needs the Analyst key (Pro-only wallets/pnl). Skipped, loop unaffected.',
        signals: [],
      };
    }
    throw err;
  }
}
