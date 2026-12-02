/**
 * Rebalance + DCA actions. Both go through the same execution path:
 *  - dry-run: quote via Jupiter, log the planned swap, send NOTHING.
 *  - live:    quote, build, sign, send, then CONFIRM (see jupiter.ts).
 *             A trade is 'confirmed' only after the receipt is verified;
 *             'unknown' means sent but unconfirmed (timeout) — never
 *             recorded as a success.
 *
 * Jupiter is MAINNET-ONLY (no devnet support, no cluster parameter).
 * Live execution therefore requires mainnet + LIVE_MAINNET=1 (guarded
 * in wallet.clusterGuard) and is out of scope for the cron loop.
 */
import { Connection, Keypair } from '@solana/web3.js';
import { getQuote, executeSwap, confirmSwap, ConfirmationOutcome, PlannedSwap } from '../solana/jupiter';
import type { RebalanceTrade } from '../agent/policy';

/** 'unknown' = sent but confirmation timed out — the tx may or may not have landed. */
export type TradeStatus = 'dry-run-planned' | 'confirmed' | 'failed' | 'unknown' | 'quote-failed';

export interface ActionResult {
  trade: RebalanceTrade;
  status: TradeStatus;
  quote?: PlannedSwap;
  txSignature?: string;
  confirmation?: ConfirmationOutcome;
  error?: string;
}

// Well-known mints (devnet USDC differs; SOL is wrapped SOL on Jupiter).
export const MINTS: Record<string, { devnet: string; mainnet: string; decimals: number }> = {
  JUP: { decimals: 6, devnet: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', mainnet: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN' },
  SOL: { decimals: 9, devnet: 'So11111111111111111111111111111111111111112', mainnet: 'So11111111111111111111111111111111111111112' },
  USDC: { decimals: 6, devnet: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', mainnet: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
};

export function mintFor(symbol: string, cluster: string): string {
  const m = MINTS[symbol];
  if (!m) throw new Error(`Unknown mint for symbol ${symbol}`);
  return cluster === 'mainnet-beta' ? m.mainnet : m.devnet;
}

export function toRaw(amountUsd: number, priceUsd: number, decimals: number): number {
  if (priceUsd <= 0) return 0;
  return Math.floor((amountUsd / priceUsd) * 10 ** decimals);
}

export async function executeTrade(
  trade: RebalanceTrade,
  opts: {
    cluster: string;
    prices: Record<string, number>;
    executionMode: 'dry-run' | 'live';
    connection?: Connection;
    keypair?: Keypair;
    maxSlippageBps: number;
    /** Mock the Jupiter quote (offline verification / --mock runs). */
    mockQuotes?: boolean;
    /** How long to wait for on-chain confirmation in live mode. */
    confirmTimeoutMs?: number;
  },
): Promise<ActionResult> {
  const inputMint = mintFor(trade.from, opts.cluster);
  const outputMint = mintFor(trade.to, opts.cluster);
  const decimals = MINTS[trade.from].decimals;
  const amountRaw = toRaw(trade.amountUsd, opts.prices[trade.from] ?? 0, decimals);
  if (amountRaw <= 0) {
    return { error: `Cannot size trade: no price for ${trade.from}`, status: 'quote-failed', trade };
  }
  let quote: PlannedSwap;
  if (opts.mockQuotes) {
    const outPrice = opts.prices[trade.to] ?? 0;
    const inPrice = opts.prices[trade.from] ?? 0;
    const outDecimals = MINTS[trade.to].decimals;
    quote = {
      inAmount: String(amountRaw),
      inputMint,
      outAmount: String(Math.floor((trade.amountUsd / (outPrice || 1)) * 10 ** outDecimals)),
      outputMint,
      priceImpactPct: 0.05,
      routePlan: [{ mock: true, note: `Mock quote: $${trade.amountUsd} ${trade.from} @ $${inPrice} -> ${trade.to} @ $${outPrice}` }],
    };
  } else {
    try {
      quote = await getQuote(inputMint, outputMint, amountRaw, opts.maxSlippageBps);
    } catch (err) {
      return { error: String(err), status: 'quote-failed', trade };
    }
  }
  if (opts.executionMode === 'dry-run') {
    return { quote, status: 'dry-run-planned', trade };
  }
  if (!opts.connection || !opts.keypair) {
    return { error: 'Live mode needs a connection + keypair', quote, status: 'quote-failed', trade };
  }
  let sig: string;
  try {
    sig = await executeSwap(opts.connection, opts.keypair, quote);
  } catch (err) {
    // No signature: the tx may not have been sent at all. Recorded as
    // failed with the error; a human can check the wallet if in doubt.
    return { error: `Send failed: ${String(err)}`, quote, status: 'failed', trade };
  }
  const confirmation = await confirmSwap(opts.connection, sig, opts.confirmTimeoutMs ?? 60_000);
  if (confirmation.status === 'confirmed') {
    return { confirmation, quote, status: 'confirmed', trade, txSignature: sig };
  }
  if (confirmation.status === 'failed') {
    return { confirmation, error: confirmation.error, quote, status: 'failed', trade, txSignature: sig };
  }
  return { confirmation, error: confirmation.error, quote, status: 'unknown', trade, txSignature: sig };
}
