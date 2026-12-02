/**
 * Real holdings: read every policy target's balance from Solana RPC.
 *
 * There is intentionally NO mock fallback in this module. If the RPC
 * read fails, the error propagates and the cycle fails loudly — the
 * loop must never silently value a mock portfolio as if it were real.
 * One narrow exception lives in getSplBalance: on devnet only, a mint
 * that does not unpack as a token mint on that cluster reads as 0
 * (no such token can be held there — a live-RPC verdict, logged loudly);
 * on mainnet the same condition still throws.
 * The mock portfolio exists only in --mock mode (see src/agent/index.ts).
 */
import { Connection, PublicKey } from '@solana/web3.js';
import { getSolBalance, getSplBalance } from '../solana/wallet';
import { mintFor } from '../actions/rebalance';
import { Holding, Policy } from './policy';

export async function loadHoldings(
  connection: Connection,
  owner: PublicKey,
  cluster: string,
  prices: Record<string, number>,
  policy: Policy,
): Promise<Holding[]> {
  const out: Holding[] = [];
  for (const [symbol, target] of Object.entries(policy.targets)) {
    const priceUsd = prices[symbol] ?? 0;
    // SOL is the native token (lamports); everything else is an SPL token.
    const amount =
      symbol === 'SOL'
        ? await getSolBalance(connection, owner)
        : await getSplBalance(connection, owner, mintFor(symbol, cluster), cluster);
    out.push({ amount, coinId: target.coinId, priceUsd, symbol });
  }
  return out;
}
