/**
 * Jupiter Swap API V2 — Meta-Aggregator (/order + /execute).
 * https://api.jup.ag/swap/v2
 *
 * Replaces the v6 legacy integration (/quote + /swap).
 * Per D-P0-1 (APPROVED): Meta-Aggregator only — router ∈ {metis, dflow,
 * okx}, JupiterZ excluded, transactionVersion pinned to 0, and every
 * /order response is validated fail-closed BEFORE any signing
 * (see validateOrderResponse and the 12 D-P0-1 safeguards).
 *
 * IMPORTANT — Jupiter is MAINNET-ONLY. Its docs have no devnet support
 * and no cluster parameter; devnet mints have no mainnet liquidity to
 * route against, so a devnet swap via Jupiter cannot execute.
 * Live execution therefore requires mainnet (LIVE_MAINNET=1) and is
 * out of scope for the cron loop — the approved $2–5 mainnet micro-swap
 * is a separate, explicitly approved step, never an automatic action.
 *
 * Dry-run (default): no network call is made at all — the caller builds
 * a mock order and validates it with the same fail-closed checks.
 * Live mode: /order → validate → sign locally → /execute (single
 * attempt, NEVER retried — a retry could double-send). The returned
 * signature only proves the tx was SENT, not confirmed; confirmation
 * is Item 6 (RPC reconciliation), never a time-based poll here.
 *
 * SECURITY (D-P0-1 safeguard 12): signed transaction bytes are NEVER
 * logged, persisted, or returned. Only the signature (base58) and the
 * UNSIGNED tx bytes (Stage B) leave this module.
 */
import { VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';

export const JUP_V2_API = 'https://api.jup.ag/swap/v2';

/** Routers the Meta-Aggregator may use (D-P0-1 safeguard 5). JupiterZ is excluded. */
export const ALLOWED_ROUTERS = ['metis', 'dflow', 'okx'] as const;

export interface OrderRequest {
  inputMint: string;
  outputMint: string;
  /** Raw units, as a decimal string. */
  amount: string;
  /**
   * Taker public key (base58) — must be the Guardian wallet.
   * Optional: omit it for the API's documented quote-only mode
   * (GET /order without taker returns transaction: null with the
   * quote data still present). The execution path always passes it.
   */
  taker?: string;
  slippageBps?: number;
}

export interface OrderResponse {
  transaction: string | null;
  requestId: string;
  outAmount: string;
  router: string;
  /**
   * Live-shape note (verified 2026-12-04 against api.jup.ag):
   * the live API does NOT send this field. It is optional here so
   * live-shaped responses typecheck; validateOrderResponse still
   * requires it to be 0 for the execution path (fail-closed).
   */
  transactionVersion?: number;
  mode?: string;
  /** Live-shape note: the live API sends a NUMBER here (e.g. 1). */
  errorCode?: string | number;
  errorMessage?: string;
  lastValidBlockHeight?: number;
  /** Live-shape note: the live API sends null here. */
  signatureFeePayer?: string | null;
  gasless?: boolean;
}

export interface ExecuteResponse {
  signature?: string;
  status?: string;
  error?: string;
  code?: number;
}

/** PlannedSwap: the order-derived quote the agent acts on. */
export interface PlannedSwap {
  inputMint: string;
  outputMint: string;
  inAmount: string; // raw units
  outAmount: string; // raw units (quoted)
  priceImpactPct: number;
  routePlan: unknown;
  requestId?: string;
  router?: string;
  transactionVersion?: number;
  lastValidBlockHeight?: number;
}

type FetchFn = typeof fetch;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function apiKeyHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers['x-api-key'] = apiKey;
  return headers;
}

/**
 * GET /order — request a quote (+ unsigned swap transaction when a
 * taker is given) from the Meta-Aggregator. Verified live
 * 2026-12-04: /order is a GET endpoint with query parameters — the
 * previous POST-with-JSON-body form returns HTTP 404 from the live
 * API. Retries transient failures (429/5xx/network, 3 attempts with
 * backoff); 4xx fails immediately — a bad request will not fix
 * itself by retrying. The caller MUST run validateOrderResponse()
 * (execution) or validateQuoteResponse() (quote-only, in
 * src/analysis/quote.ts) on the result before using it.
 */
export async function getOrder(
  req: OrderRequest,
  opts: { apiKey?: string; fetchFn?: FetchFn } = {},
): Promise<OrderResponse> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const params = new URLSearchParams({
    amount: req.amount,
    excludeRouters: 'jupiterz',
    inputMint: req.inputMint,
    maxSupportedTransactionVersion: '0',
    outputMint: req.outputMint,
    slippageBps: String(req.slippageBps ?? 50),
    ...(req.taker !== undefined ? { taker: req.taker } : {}),
  });
  const headers: Record<string, string> = {};
  if (opts.apiKey) headers['x-api-key'] = opts.apiKey;
  let lastErr: Error | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchFn(`${JUP_V2_API}/order?${params.toString()}`, {
        headers,
        method: 'GET',
      });
      if (res.ok) {
        return (await res.json()) as OrderResponse;
      }
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`Jupiter /order ${res.status} (attempt ${attempt + 1}/3)`);
        await sleep(1000 * (attempt + 1));
        continue;
      }
      throw new Error(`Jupiter /order ${res.status}: ${(await res.text()).slice(0, 200)}`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Jupiter /order')) throw err;
      lastErr = err instanceof Error ? err : new Error(String(err));
      await sleep(1000 * (attempt + 1));
    }
  }
  throw lastErr ?? new Error('Jupiter /order failed');
}

/**
 * POST /execute — submit a signed transaction for broadcast.
 * SINGLE ATTEMPT, never retried: a retry could double-send
 * (D-P0-1 safeguard 11). On HTTP error throws with a body snippet.
 * On a 200 response carrying an error code, returns it (does NOT
 * throw) so the caller can record the failure.
 */
export async function executeOrder(
  signedTxBase64: string,
  requestId: string,
  opts: { apiKey?: string; fetchFn?: FetchFn } = {},
): Promise<ExecuteResponse> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const res = await fetchFn(`${JUP_V2_API}/execute`, {
    body: JSON.stringify({ requestId, signedTransaction: signedTxBase64 }),
    headers: apiKeyHeaders(opts.apiKey),
    method: 'POST',
  });
  if (!res.ok) {
    throw new Error(`Jupiter /execute ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return (await res.json()) as ExecuteResponse;
}

/** Deserialize a base64 unsigned (or signed) VersionedTransaction. Throws on bad input. */
export function deserializeTx(txBase64: string): VersionedTransaction {
  return VersionedTransaction.deserialize(Buffer.from(txBase64, 'base64'));
}

/**
 * Required signers of a transaction, as base58 addresses:
 * message.staticAccountKeys[0..numRequiredSignatures).
 */
export function getRequiredSigners(txBase64: string): string[] {
  const tx = deserializeTx(txBase64);
  const n = tx.message.header.numRequiredSignatures;
  return tx.message.staticAccountKeys.slice(0, n).map((k) => k.toBase58());
}

/** Base58 signature of tx.signatures[0] — call only after signing. Throws when unsigned. */
export function extractSignature(tx: VersionedTransaction): string {
  const sig = tx.signatures[0];
  if (!sig || sig.length === 0) {
    throw new Error('extractSignature: transaction has no signature (sign it first)');
  }
  return bs58.encode(sig);
}

/**
 * Fail-closed validation of an /order response (D-P0-1 safeguards 3–8).
 * Throws an Error naming the violated check on ANY of:
 *  - errorCode present
 *  - transaction null/empty, or not deserializable
 *  - transactionVersion !== 0 (response field AND deserialized tx)
 *  - signatureFeePayer !== taker (missing/null/different)
 *  - gasless !== false (missing/null/true)
 *  - router outside {metis, dflow, okx}
 *  - required signers !== exactly 1
 *  - the single required signer !== taker
 *  - deserialized tx fee payer (staticAccountKeys[0]) !== taker
 * Never returns a partial pass: any violation aborts the trade.
 */
export function validateOrderResponse(resp: OrderResponse, taker: string): void {
  if (resp.errorCode) {
    throw new Error(
      `Order validation failed: errorCode present (${resp.errorCode}${resp.errorMessage ? `: ${resp.errorMessage}` : ''})`,
    );
  }
  if (!resp.transaction || resp.transaction.trim() === '') {
    throw new Error('Order validation failed: transaction is null or empty');
  }
  let tx: VersionedTransaction;
  try {
    tx = deserializeTx(resp.transaction);
  } catch (err) {
    throw new Error(`Order validation failed: transaction not deserializable (${String(err)})`);
  }
  if (resp.transactionVersion !== 0) {
    throw new Error(
      `Order validation failed: transactionVersion is ${resp.transactionVersion}, expected 0`,
    );
  }
  if (tx.version !== 0) {
    throw new Error(`Order validation failed: deserialized transaction version is ${tx.version}, expected 0`);
  }
  if (resp.signatureFeePayer !== taker) {
    throw new Error(
      `Order validation failed: signatureFeePayer is ${resp.signatureFeePayer ?? 'missing'}, expected taker ${taker}`,
    );
  }
  if (resp.gasless !== false) {
    throw new Error(`Order validation failed: gasless is ${String(resp.gasless)}, expected false`);
  }
  if (!(ALLOWED_ROUTERS as readonly string[]).includes(resp.router)) {
    throw new Error(
      `Order validation failed: router '${resp.router}' not in {${ALLOWED_ROUTERS.join(', ')}}`,
    );
  }
  const signers = getRequiredSigners(resp.transaction);
  if (signers.length !== 1) {
    throw new Error(
      `Order validation failed: required signers is ${signers.length}, expected exactly 1`,
    );
  }
  if (signers[0] !== taker) {
    throw new Error(
      `Order validation failed: required signer is ${signers[0]}, expected taker ${taker}`,
    );
  }
  const feePayer = tx.message.staticAccountKeys[0]?.toBase58();
  if (feePayer !== taker) {
    throw new Error(`Order validation failed: fee payer is ${feePayer}, expected taker ${taker}`);
  }
}
