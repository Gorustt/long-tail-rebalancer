/**
 * Rebalance + DCA actions via Jupiter Swap API V2 Meta-Aggregator
 * (/order + /execute). Both go through the same execution path:
 *  - dry-run: build a MOCK order from prices, validate it with the
 *    same fail-closed checks as a live order, log the planned swap,
 *    send NOTHING. No network call is ever made in dry-run.
 *  - live:    /order → validateOrderResponse (fail-closed) → persist
 *    Stage B (unsigned tx) → sign locally → persist Stage C
 *    (signature) → persist Stage D (attempt marker, BEFORE /execute)
 *    → /execute (single attempt, never retried) → Item 6 RPC
 *    reconciliation (getSignatureStatuses + getTransaction +
 *    getBlockHeight vs lastValidBlockHeight) → persist Stage E with
 *    the RECONCILED outcome ('confirmed' / 'failed' / 'unknown' /
 *    'expired_unresolved'). 'confirmed' only ever comes from
 *    reconciliation, never from the /execute response. There is NO
 *    time-based confirmation here; the old time-based confirmer is deleted.
 *
 *    An /execute throw or error-code return does NOT prove the tx was
 *    not received: the pre-send signature is reconciled the same way
 *    (Item 6 correction of Item 1's gap — Item 1 returned 'failed'
 *    with the signature and no Stage E). NO retry of /execute, ever.
 *    Live mode REQUIRES a connection: without one the flow cannot
 *    proceed at all and returns 'quote-failed' BEFORE any /order call
 *    — never send a tx that cannot be reconciled.
 *
 * Jupiter is MAINNET-ONLY (no devnet support, no cluster parameter).
 * Live execution therefore requires mainnet + LIVE_MAINNET=1 (guarded
 * in wallet.clusterGuard) and is out of scope for the cron loop.
 *
 * SECURITY (D-P0-1 safeguard 12): signed transaction bytes are NEVER
 * logged, persisted, or returned. Only the signature (base58) and the
 * UNSIGNED tx bytes (Stage B) are persisted.
 */
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import {
  deserializeTx,
  executeOrder,
  extractSignature,
  getOrder,
  validateOrderResponse,
} from '../solana/jupiter';
import type { OrderResponse, PlannedSwap } from '../solana/jupiter';
import type { RebalanceTrade, HoldingValue, Policy } from '../agent/policy';
import { reconcileTransaction, type ReconcileOutcome, type ReconcileResult, type RpcLike } from '../solana/reconcile';
import { revalidateQuote, revalidateTrade, type TradeKind } from './revalidate';

/** 'unknown' = sent, outcome pending/unresolved — never recorded as a success. 'expired-unresolved' = blockhash expired with RPC null on >= 2 distinct heights — an operational conclusion, never 'failed'. */
export type TradeStatus = 'dry-run-planned' | 'confirmed' | 'failed' | 'unknown' | 'quote-failed' | 'expired-unresolved';

export interface ActionResult {
  trade: RebalanceTrade;
  status: TradeStatus;
  quote?: PlannedSwap;
  txSignature?: string;
  requestId?: string;
  lastValidBlockHeight?: number;
  /** Full Item 6 reconciliation record (live path only). */
  reconciliation?: ReconcileResult;
  error?: string;
}

/** ReconcileOutcome -> TradeStatus (kebab-case, matching existing style). */
const OUTCOME_TO_STATUS: Record<ReconcileOutcome, TradeStatus> = {
  confirmed: 'confirmed',
  expired_unresolved: 'expired-unresolved',
  failed: 'failed',
  unknown: 'unknown',
};

/**
 * Stage B order data, persisted via IntentStore (Item 5 implements the
 * store against intent.ts; this module only calls the interface).
 * unsignedTxBase64 is OPTIONAL: a mock (dry-run) order must NEVER
 * carry transaction bytes, so the field is omitted for mock orders.
 */
export interface OrderStageData {
  requestId: string;
  router: string;
  outAmount: string;
  lastValidBlockHeight: number;
  unsignedTxBase64?: string;
  feeBps?: number;
  dryRun?: boolean;
}

export interface IntentStore {
  updateOrder(intentId: string, order: OrderStageData): void;
  updateSignature(intentId: string, signature: string): void;
  markAttempt(intentId: string, attemptId: string): void;
  updateResult(
    intentId: string,
    result: { outcome: 'confirmed' | 'failed' | 'unknown' | 'expired_unresolved'; signature?: string; slot?: number; error?: string },
  ): void;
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

/** Dummy fee payer used for mock orders when no keypair is present. */
export const DUMMY_TAKER = '11111111111111111111111111111111';

/**
 * Build a mock /order response for dry-run / mockQuotes mode: a real
 * minimal UNSIGNED VersionedTransaction (fee payer = taker, one
 * 0-lamport SystemProgram.transfer from taker to taker, version 0)
 * wrapped as a 'metis' order that passes validateOrderResponse.
 * The mock transaction bytes are NEVER a real order — callers must
 * not persist them (Stage B omits unsignedTxBase64 for mock orders).
 */
export function buildMockOrderResponse(
  taker: string,
  outAmount: string,
  requestId = 'mock-order',
): OrderResponse {
  const takerKey = new PublicKey(taker);
  const msg = new TransactionMessage({
    instructions: [
      SystemProgram.transfer({ fromPubkey: takerKey, lamports: 0, toPubkey: takerKey }),
    ],
    payerKey: takerKey,
    recentBlockhash: '11111111111111111111111111111111',
  }).compileToV0Message();
  const txBase64 = Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64');
  return {
    gasless: false,
    lastValidBlockHeight: 0,
    outAmount,
    requestId,
    router: 'metis',
    signatureFeePayer: taker,
    transaction: txBase64,
    transactionVersion: 0,
  };
}

/** Live-mode price impact vs the priced expectation (0 when uncomputable). */
function computePriceImpactPct(
  amountRaw: number,
  inDecimals: number,
  inPrice: number,
  outAmountRaw: string,
  outDecimals: number,
  outPrice: number,
): number {
  if (outPrice <= 0 || inPrice <= 0) return 0;
  const expectedOut = (amountRaw / 10 ** inDecimals) * (inPrice / outPrice) * 10 ** outDecimals;
  if (!Number.isFinite(expectedOut) || expectedOut <= 0) return 0;
  return ((expectedOut - Number(outAmountRaw)) / expectedOut) * 100;
}

export async function executeTrade(
  trade: RebalanceTrade,
  opts: {
    cluster: string;
    prices: Record<string, number>;
    executionMode: 'dry-run' | 'live';
    connection?: unknown;
    keypair?: Keypair;
    maxSlippageBps: number;
    /** Mock the Jupiter order (offline verification / --mock runs). */
    mockQuotes?: boolean;
    /** Item 4 (MVP BASIC) pre-execution revalidation inputs. `holdings`,
     *  `minTradeUsd` and `driftThresholdPct` are REQUIRED (fail-closed):
     *  without them the balance/size/drift checks cannot run and the
     *  trade is refused before any /order call. `kind` defaults to
     *  'rebalance' when omitted. */
    holdings?: HoldingValue[];
    kind?: TradeKind;
    minTradeUsd?: number;
    driftThresholdPct?: number;
    /** State dir for Item 5 intent persistence (reserved; unused here). */
    stateDir?: string;
    intentId?: string;
    intentStore?: IntentStore;
    fetchFn?: typeof fetch;
    jupiterApiKey?: string;
  },
): Promise<ActionResult> {
  const inputMint = mintFor(trade.from, opts.cluster);
  const outputMint = mintFor(trade.to, opts.cluster);
  const inDecimals = MINTS[trade.from].decimals;
  const outDecimals = MINTS[trade.to].decimals;
  const amountRaw = toRaw(trade.amountUsd, opts.prices[trade.from] ?? 0, inDecimals);
  if (amountRaw <= 0) {
    return { error: `Cannot size trade: no price for ${trade.from}`, status: 'quote-failed', trade };
  }
  // --- Item 4 (MVP BASIC) pre-order revalidation: size, balance,
  // drift-still-valid. Runs in BOTH dry-run and live mode, BEFORE any
  // /order call (mock or real). Missing inputs fail closed — refusing
  // to trade without a balance check.
  if (opts.holdings === undefined || opts.minTradeUsd === undefined || opts.driftThresholdPct === undefined) {
    const missing = [
      opts.holdings === undefined ? 'holdings' : null,
      opts.minTradeUsd === undefined ? 'minTradeUsd' : null,
      opts.driftThresholdPct === undefined ? 'driftThresholdPct' : null,
    ]
      .filter((x): x is string => x !== null)
      .join(', ');
    return { error: `revalidation inputs missing (${missing}) — refusing to trade without a balance check`, status: 'quote-failed', trade };
  }
  const kind: TradeKind = opts.kind ?? 'rebalance';
  const pre = revalidateTrade({
    holdings: opts.holdings,
    kind,
    // executeTrade receives only the two policy values revalidation
    // needs (via opts), not the full Policy — the rest is unused by
    // the MVP checks, so a partial object cast as Policy is safe here.
    policy: { driftThresholdPct: opts.driftThresholdPct, minTradeUsd: opts.minTradeUsd } as Policy,
    prices: opts.prices,
    trade,
  });
  if (!pre.ok) {
    return { error: `Revalidation failed: ${pre.reason}`, status: 'quote-failed', trade };
  }
  const inPrice = opts.prices[trade.from] ?? 0;
  const outPrice = opts.prices[trade.to] ?? 0;
  const store = opts.intentId && opts.intentStore ? opts.intentStore : undefined;
  const intentId = opts.intentId;

  // --- Mock-order path: dry-run mode, or live mode with mockQuotes.
  // NEVER calls the network. The mock order is validated with the
  // same fail-closed checks as a live order, then planned only.
  if (opts.mockQuotes || opts.executionMode === 'dry-run') {
    const taker = opts.keypair ? opts.keypair.publicKey.toBase58() : DUMMY_TAKER;
    const outAmount = String(Math.floor((trade.amountUsd / (outPrice || 1)) * 10 ** outDecimals));
    const order = buildMockOrderResponse(taker, outAmount);
    validateOrderResponse(order, taker);
    const quote: PlannedSwap = {
      inAmount: String(amountRaw),
      inputMint,
      lastValidBlockHeight: 0,
      outAmount,
      outputMint,
      priceImpactPct: 0.05,
      requestId: order.requestId,
      routePlan: [{ mock: true, note: `Mock order: $${trade.amountUsd} ${trade.from} @ $${inPrice} -> ${trade.to} @ $${outPrice}` }],
      router: order.router,
      transactionVersion: 0,
    };
    // Item 4 (MVP BASIC) post-order slippage check — runs on the mock
    // order too (mock impact 0.05% passes a 50 bps budget). BEFORE any
    // Stage B persist or return.
    const mockPost = revalidateQuote({ maxSlippageBps: opts.maxSlippageBps, priceImpactPct: quote.priceImpactPct });
    if (!mockPost.ok) {
      return { error: `Revalidation failed: ${mockPost.reason}`, status: 'quote-failed', trade };
    }
    if (store && intentId) {
      // dryRun: true and NO unsignedTxBase64 — a mock tx must never
      // be mistaken for a real order.
      store.updateOrder(intentId, {
        dryRun: true,
        lastValidBlockHeight: 0,
        outAmount,
        requestId: order.requestId,
        router: order.router,
      });
    }
    return { quote, status: 'dry-run-planned', trade };
  }

  // --- Live path: /order → validate → Stage B → sign → Stage C →
  // Stage D marker (BEFORE /execute) → /execute → Item 6 RPC
  // reconciliation → Stage E (reconciled outcome).
  //
  // Item 6: a connection is REQUIRED. Without one the flow cannot
  // proceed at all — refuse BEFORE any /order call. Never send a
  // transaction that cannot be reconciled.
  if (!opts.connection) {
    return { error: 'Live mode needs a connection for reconciliation', status: 'quote-failed', trade };
  }
  const taker = opts.keypair ? opts.keypair.publicKey.toBase58() : '';
  if (!opts.keypair) {
    return { error: 'Live mode needs a keypair', status: 'quote-failed', trade };
  }
  let order: OrderResponse;
  try {
    order = await getOrder(
      { amount: String(amountRaw), inputMint, outputMint, slippageBps: opts.maxSlippageBps, taker },
      { apiKey: opts.jupiterApiKey, fetchFn: opts.fetchFn },
    );
  } catch (err) {
    return { error: String(err), status: 'quote-failed', trade };
  }
  try {
    validateOrderResponse(order, taker);
  } catch (err) {
    return { error: String(err), status: 'quote-failed', trade };
  }
  const lastValidBlockHeight = order.lastValidBlockHeight;
  const quote: PlannedSwap = {
    inAmount: String(amountRaw),
    inputMint,
    lastValidBlockHeight,
    outAmount: order.outAmount,
    outputMint,
    priceImpactPct: computePriceImpactPct(amountRaw, inDecimals, inPrice, order.outAmount, outDecimals, outPrice),
    requestId: order.requestId,
    routePlan: [{ router: order.router }],
    router: order.router,
    transactionVersion: order.transactionVersion,
  };
  // Item 4 (MVP BASIC) post-order slippage check — AFTER order
  // validation, BEFORE deserializeTx/sign (no Stage C/D/E calls, no
  // /execute). A quote whose impact exceeds the slippage budget is
  // refused before anything is signed.
  const post = revalidateQuote({ maxSlippageBps: opts.maxSlippageBps, priceImpactPct: quote.priceImpactPct });
  if (!post.ok) {
    return { error: `Revalidation failed: ${post.reason}`, status: 'quote-failed', trade };
  }
  if (store && intentId && order.transaction) {
    store.updateOrder(intentId, {
      lastValidBlockHeight: lastValidBlockHeight ?? 0,
      outAmount: order.outAmount,
      requestId: order.requestId,
      router: order.router,
      unsignedTxBase64: order.transaction,
    });
  }
  // Sign locally. Signed bytes are used ONLY for this /execute call —
  // never logged, persisted, or returned.
  const tx = deserializeTx(order.transaction as string);
  tx.sign([opts.keypair]);
  const signature = extractSignature(tx);
  if (store && intentId) store.updateSignature(intentId, signature);
  if (store && intentId) store.markAttempt(intentId, `attempt-${order.requestId}`);
  const signedTxBase64 = Buffer.from(tx.serialize()).toString('base64');
  let exec: Awaited<ReturnType<typeof executeOrder>>;
  try {
    exec = await executeOrder(signedTxBase64, order.requestId, {
      apiKey: opts.jupiterApiKey,
      fetchFn: opts.fetchFn,
    });
  } catch (err) {
    // /execute threw: no receipt came back, so the tx may or may not
    // have been received. Do NOT retry (A5). Item 6 correction of
    // Item 1's gap: reconcile the pre-send signature instead of
    // declaring failure — a throw is not proof the tx never landed.
    // The connection is guaranteed present here (checked at the top
    // of the live path); the no-connection branch below is defensive.
    const execErr = `Execute failed: ${String(err)}`;
    if (opts.connection) {
      const reconciliation = await reconcileTransaction(opts.connection as RpcLike, signature, lastValidBlockHeight ?? 0, { marginBlocks: 20 });
      if (store && intentId) {
        store.updateResult(intentId, {
          error: reconciliation.error,
          outcome: reconciliation.outcome,
          signature,
          slot: reconciliation.slot,
        });
      }
      return {
        error: `${execErr}; reconciled outcome: ${reconciliation.outcome}${reconciliation.error ? ` (${reconciliation.error})` : ''}`,
        lastValidBlockHeight,
        quote,
        reconciliation,
        requestId: order.requestId,
        status: OUTCOME_TO_STATUS[reconciliation.outcome],
        trade,
        txSignature: signature,
      };
    }
    return {
      error: `${execErr}; reconciliation unavailable (no connection) — outcome unknown, signature retained for later reconciliation`,
      lastValidBlockHeight,
      quote,
      requestId: order.requestId,
      status: 'failed',
      trade,
      txSignature: signature,
    };
  }
  if (exec.error !== undefined || exec.code !== undefined) {
    // Same as the throw path: an error-code return does not prove the
    // tx was not received. Reconcile the pre-send signature; never retry.
    const execErr = `Execute rejected: ${exec.error ?? ''}${exec.code !== undefined ? ` (code ${exec.code})` : ''}`;
    if (opts.connection) {
      const reconciliation = await reconcileTransaction(opts.connection as RpcLike, signature, lastValidBlockHeight ?? 0, { marginBlocks: 20 });
      if (store && intentId) {
        store.updateResult(intentId, {
          error: reconciliation.error,
          outcome: reconciliation.outcome,
          signature,
          slot: reconciliation.slot,
        });
      }
      return {
        error: `${execErr}; reconciled outcome: ${reconciliation.outcome}${reconciliation.error ? ` (${reconciliation.error})` : ''}`,
        lastValidBlockHeight,
        quote,
        reconciliation,
        requestId: order.requestId,
        status: OUTCOME_TO_STATUS[reconciliation.outcome],
        trade,
        txSignature: signature,
      };
    }
    return {
      error: `${execErr}; reconciliation unavailable (no connection) — outcome unknown, signature retained for later reconciliation`,
      lastValidBlockHeight,
      quote,
      requestId: order.requestId,
      status: 'failed',
      trade,
      txSignature: signature,
    };
  }
  // Sent — reconcile via RPC. 'confirmed' comes ONLY from here, never
  // from the /execute response. Single RPC connection (P0) -> margin 20.
  const reconciliation = await reconcileTransaction(opts.connection as RpcLike, signature, lastValidBlockHeight ?? 0, { marginBlocks: 20 });
  if (store && intentId) {
    store.updateResult(intentId, {
      error: reconciliation.error,
      outcome: reconciliation.outcome,
      signature,
      slot: reconciliation.slot,
    });
  }
  return {
    lastValidBlockHeight,
    quote,
    reconciliation,
    requestId: order.requestId,
    status: OUTCOME_TO_STATUS[reconciliation.outcome],
    trade,
    txSignature: signature,
  };
}
