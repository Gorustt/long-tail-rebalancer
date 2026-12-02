/**
 * Backtest: replay the policy over historical CoinGecko prices
 * (GET /coins/{id}/market_chart — free Demo endpoint).
 *
 * Simulates a fixed starting portfolio (policy targets at day 0, $1,000
 * notional) and counts how many rebalances the policy would have fired
 * over the last N days, with the drift that triggered each one.
 *
 * Usage: node dist/scripts/backtest.js [--days 30] [--mock]
 * --mock uses a synthetic price series (no network).
 */
import { CoinGeckoClient } from '../src/coingecko/client';
import { getMarketChart } from '../src/coingecko/history';
import { loadPolicy, valueHoldings, decideRebalance } from '../src/agent/policy';
import * as fs from 'fs';

function mockSeries(days: number): { timestampMs: number; priceUsd: number }[] {
  const out = [];
  let price = 145;
  for (let i = days; i >= 0; i--) {
    // Deterministic wiggle: SOL drifts up then down, crossing the threshold.
    price = 145 + 30 * Math.sin((days - i) / 4) + (days - i) * 0.4;
    out.push({ priceUsd: Math.round(price * 100) / 100, timestampMs: Date.now() - i * 86_400_000 });
  }
  return out;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const daysIdx = args.indexOf('--days');
  const days = daysIdx >= 0 ? Number(args[daysIdx + 1] ?? 30) : 30;
  const mock = args.includes('--mock');
  const policy = loadPolicy(fs.existsSync('config/policy.json') ? 'config/policy.json' : 'config/policy.example.json');
  const client = new CoinGeckoClient();

  const symbols = Object.keys(policy.targets);
  const series: Record<string, { timestampMs: number; priceUsd: number }[]> = {};
  for (const symbol of symbols) {
    if (mock) {
      series[symbol] = symbol === 'SOL' ? mockSeries(days) : mockSeries(days).map((p) => ({ ...p, priceUsd: symbol === 'USDC' ? 1 : 0.9 + 0.2 * Math.sin(p.timestampMs / 1e8) }));
      continue;
    }
    series[symbol] = await getMarketChart(client, policy.targets[symbol].coinId, days);
  }

  // Start at target allocation with $1,000 notional.
  const startPrices: Record<string, number> = {};
  for (const s of symbols) startPrices[s] = series[s][0].priceUsd;
  const amounts: Record<string, number> = {};
  for (const s of symbols) amounts[s] = (1000 * (policy.targets[s].targetPct / 100)) / startPrices[s];

  let rebalances = 0;
  const n = Math.min(...symbols.map((s) => series[s].length));
  const events: string[] = [];
  for (let i = 0; i < n; i++) {
    const holdings = symbols.map((s) => ({
      amount: amounts[s],
      coinId: policy.targets[s].coinId,
      priceUsd: series[s][i].priceUsd,
      symbol: s,
    }));
    const valued = valueHoldings(policy, holdings);
    const decision = decideRebalance(policy, valued);
    if (decision.kind === 'rebalance') {
      rebalances++;
      const total = valued.reduce((x, h) => x + h.valueUsd, 0);
      events.push(
        `${new Date(series[symbols[0]][i].timestampMs).toISOString().slice(0, 10)}: ${decision.reason} (total $${total.toFixed(2)})`,
      );
      // Apply the trades to the simulated amounts.
      for (const t of decision.trades) {
        const sellPrice = series[t.from][i].priceUsd;
        const buyPrice = series[t.to][i].priceUsd;
        amounts[t.from] -= t.amountUsd / sellPrice;
        amounts[t.to] += t.amountUsd / buyPrice;
      }
    }
  }
  const finalPrices: Record<string, number> = {};
  for (const s of symbols) finalPrices[s] = series[s][n - 1].priceUsd;
  const finalValue = symbols.reduce((sum, s) => sum + amounts[s] * finalPrices[s], 0);
  console.log(`Backtest: ${days} days, ${symbols.join('/')} targets ${symbols.map((s) => `${s} ${policy.targets[s].targetPct}%`).join(' ')}`);
  console.log(`Rebalances fired: ${rebalances}`);
  for (const e of events.slice(0, 20)) console.log(`  ${e}`);
  console.log(`Final simulated value: $${finalValue.toFixed(2)} (from $1,000 notional, no fees)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
