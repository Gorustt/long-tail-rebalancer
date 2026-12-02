/**
 * Jupiter swap API (v6, free, no key).
 * https://quote-api.jup.ag/v6 — quote, then swap-transaction.
 *
 * IMPORTANT — Jupiter is MAINNET-ONLY. Its docs have no devnet support
 * and no cluster parameter; devnet mints have no mainnet liquidity to
 * route against, so a devnet swap via Jupiter cannot execute. The
 * previous comment claiming devnet support was wrong and is removed.
 * Live execution therefore requires mainnet (LIVE_MAINNET=1) and is
 * out of scope for the cron loop — the approved $2–5 mainnet micro-swap
 * is a separate, explicitly approved step, never an automatic action.
 *
 * Dry-run (default): returns the planned swap (quote + route) WITHOUT
 * building or sending a transaction. Live mode builds the Versioned
 * transaction from the swap API, signs+sends it, and then CONFIRMS it
 * (see confirmSwap) — a trade is only "confirmed" after the receipt
 * is verified, never merely because it was sent.
 */
import { Connection, Keypair, VersionedTransaction } from '@solana/web3.js';

const JUP_QUOTE_API = 'https://quote-api.jup.ag/v6';

export interface PlannedSwap {
  inputMint: string;
  outputMint: string;
  inAmount: string; // raw units
  outAmount: string; // raw units (quoted)
  priceImpactPct: number;
  routePlan: unknown;
}

export async function getQuote(
  inputMint: string,
  outputMint: string,
  amountRaw: number,
  slippageBps = 50,
): Promise<PlannedSwap> {
  const url = new URL(`${JUP_QUOTE_API}/quote`);
  url.searchParams.set('inputMint', inputMint);
  url.searchParams.set('outputMint', outputMint);
  url.searchParams.set('amount', String(Math.floor(amountRaw)));
  url.searchParams.set('slippageBps', String(slippageBps));
  // Retry transient failures (429/5xx/network). 4xx fails immediately:
  // a bad request will not fix itself by retrying.
  let lastErr: Error | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url.toString());
      if (res.ok) {
        const q = (await res.json()) as {
          inAmount: string;
          outAmount: string;
          priceImpactPct: string;
          routePlan: unknown;
        };
        return {
          inAmount: q.inAmount,
          inputMint,
          outAmount: q.outAmount,
          outputMint,
          priceImpactPct: Number(q.priceImpactPct),
          routePlan: q.routePlan,
        };
      }
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`Jupiter quote ${res.status} (attempt ${attempt + 1}/3)`);
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      throw new Error(`Jupiter quote ${res.status}: ${(await res.text()).slice(0, 200)}`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Jupiter quote')) throw err;
      lastErr = err instanceof Error ? err : new Error(String(err));
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw lastErr ?? new Error('Jupiter quote failed');
}

export async function executeSwap(
  connection: Connection,
  keypair: Keypair,
  quote: unknown,
): Promise<string> {
  const res = await fetch(`${JUP_QUOTE_API}/swap`, {
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey: keypair.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
    }),
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
  });
  if (!res.ok) throw new Error(`Jupiter swap ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const { swapTransaction } = (await res.json()) as { swapTransaction: string };
  const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, 'base64'));
  tx.sign([keypair]);
  // NOTE: send is deliberately NOT retried — a retry could double-send.
  // The returned signature only proves the tx was SENT, not confirmed;
  // callers must run confirmSwap() before recording any success.
  return connection.sendTransaction(tx);
}

export type ConfirmationOutcome =
  | { status: 'confirmed'; slot: number }
  | { status: 'failed'; slot: number; error: string }
  | { status: 'timeout'; error: string };

/**
 * Confirm a sent transaction: poll getSignatureStatus until the tx is
 * confirmed/finalized, then verify the receipt (getTransaction) has no
 * error. Only 'confirmed' means the trade happened. 'failed' means the
 * tx landed but errored on-chain. 'timeout' means sent-but-unknown —
 * never record it as a success; a human must check the signature.
 */
export async function confirmSwap(
  connection: Connection,
  signature: string,
  timeoutMs = 60_000,
  pollIntervalMs = 2000,
): Promise<ConfirmationOutcome> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let status: Awaited<ReturnType<typeof connection.getSignatureStatus>> | undefined;
    try {
      status = await connection.getSignatureStatus(signature);
    } catch {
      // Transient RPC error: keep polling until the deadline.
    }
    const v = status?.value;
    if (v && (v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized')) {
      if (v.err) {
        return { error: `Transaction failed on-chain: ${JSON.stringify(v.err)}`, slot: v.slot, status: 'failed' };
      }
      try {
        const receipt = await connection.getTransaction(signature, {
          commitment: 'confirmed',
          maxSupportedTransactionVersion: 0,
        });
        if (!receipt) {
          return {
            error: 'Status says confirmed but getTransaction returned no receipt.',
            status: 'timeout',
          };
        }
        if (receipt.meta?.err) {
          return {
            error: `Transaction failed on-chain: ${JSON.stringify(receipt.meta.err)}`,
            slot: v.slot,
            status: 'failed',
          };
        }
        return { slot: v.slot, status: 'confirmed' };
      } catch (err) {
        return { error: `Receipt fetch failed: ${String(err)}`, status: 'timeout' };
      }
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  return { error: `No confirmation within ${timeoutMs}ms for ${signature}.`, status: 'timeout' };
}
