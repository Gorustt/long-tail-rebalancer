/**
 * Item 1 — Jupiter Swap API V2 Meta-Aggregator tests.
 *
 * All tests use mock fetch / mock keypairs — NO network, NO live API,
 * NO real signing/sending. Covers: validateOrderResponse fail-closed
 * (one test per ABORT case + happy path), getOrder (retry, 4xx, api-key
 * header, request body), executeOrder (success, HTTP error, error code,
 * exactly-once), and executeTrade Stage hook ordering (B → C → D → E).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  buildMockOrderResponse,
  executeTrade,
  type IntentStore,
  type OrderStageData,
} from '../src/actions/rebalance';
import {
  executeOrder,
  getOrder,
  getRequiredSigners,
  validateOrderResponse,
  type OrderResponse,
} from '../src/solana/jupiter';
import type { HoldingValue } from '../src/agent/policy';

const PRICES = { JUP: 0.5, SOL: 100, USDC: 1 };
const TRADE = { amountUsd: 10, from: 'SOL', reason: 'test', to: 'USDC' };

/** Item 4 (MVP) revalidation fixture: SOL $620 (drift +12pp) covers the $10 test trade. */
const HOLDINGS: HoldingValue[] = [
  { amount: 6.2, coinId: 'solana', currentPct: 62, driftPct: 12, priceUsd: 100, symbol: 'SOL', targetPct: 50, valueUsd: 620 },
  { amount: 100, coinId: 'usd-coin', currentPct: 10, driftPct: -20, priceUsd: 1, symbol: 'USDC', targetPct: 30, valueUsd: 100 },
  { amount: 45, coinId: 'jupiter-exchange-solana', currentPct: 28, driftPct: 8, priceUsd: 0.5, symbol: 'JUP', targetPct: 20, valueUsd: 22.5 },
];

/** Build a tx base64 with the given payer and extra required signers. */
function makeTxBase64(payer: PublicKey, extraSigners: PublicKey[] = []): string {
  const instructions = [
    SystemProgram.transfer({ fromPubkey: payer, lamports: 0, toPubkey: payer }),
    ...extraSigners.map((s) =>
      SystemProgram.transfer({ fromPubkey: s, lamports: 0, toPubkey: s }),
    ),
  ];
  const msg = new TransactionMessage({
    instructions,
    payerKey: payer,
    recentBlockhash: '11111111111111111111111111111111',
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64');
}

/** A valid mock order for `taker`, with field overrides applied. */
function makeOrder(taker: string, overrides: Partial<OrderResponse> = {}): OrderResponse {
  return { ...buildMockOrderResponse(taker, '9950000', 'req-123'), ...overrides };
}

function okJson(body: unknown, status = 200) {
  return { json: async () => body, ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

// ---------------------------------------------------------------------------
// validateOrderResponse — one test per ABORT case + happy path
// ---------------------------------------------------------------------------

test('validateOrderResponse: happy path — mock order passes', () => {
  const kp = Keypair.generate();
  assert.doesNotThrow(() => validateOrderResponse(makeOrder(kp.publicKey.toBase58()), kp.publicKey.toBase58()));
});

test('validateOrderResponse: ABORT — JupiterZ router', () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  assert.throws(
    () => validateOrderResponse(makeOrder(taker, { router: 'jupiterz' }), taker),
    /router.*jupiterz/,
  );
});

test('validateOrderResponse: ABORT — gasless true', () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  assert.throws(
    () => validateOrderResponse(makeOrder(taker, { gasless: true }), taker),
    /gasless/,
  );
});

test('validateOrderResponse: ABORT — gasless missing', () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  const order = makeOrder(taker);
  delete order.gasless;
  assert.throws(() => validateOrderResponse(order, taker), /gasless/);
});

test('validateOrderResponse: ABORT — signatureFeePayer mismatch', () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  assert.throws(
    () => validateOrderResponse(makeOrder(taker, { signatureFeePayer: Keypair.generate().publicKey.toBase58() }), taker),
    /signatureFeePayer/,
  );
});

test('validateOrderResponse: ABORT — signatureFeePayer missing', () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  const order = makeOrder(taker);
  delete order.signatureFeePayer;
  assert.throws(() => validateOrderResponse(order, taker), /signatureFeePayer/);
});

test('validateOrderResponse: ABORT — router outside {metis, dflow, okx}', () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  assert.throws(
    () => validateOrderResponse(makeOrder(taker, { router: 'raydium' }), taker),
    /router/,
  );
});

test('validateOrderResponse: ABORT — transactionVersion 1', () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  assert.throws(
    () => validateOrderResponse(makeOrder(taker, { transactionVersion: 1 }), taker),
    /transactionVersion/,
  );
});

test('validateOrderResponse: ABORT — 2 required signers', () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  const tx = makeTxBase64(kp.publicKey, [Keypair.generate().publicKey]);
  assert.deepEqual(getRequiredSigners(tx).length, 2, 'fixture must have 2 signers');
  assert.throws(() => validateOrderResponse(makeOrder(taker, { transaction: tx }), taker), /signer/);
});

test('validateOrderResponse: ABORT — single signer != taker', () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  const other = Keypair.generate();
  const tx = makeTxBase64(other.publicKey);
  assert.throws(() => validateOrderResponse(makeOrder(taker, { transaction: tx }), taker), /signer|fee payer/);
});

test('validateOrderResponse: ABORT — null transaction', () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  assert.throws(
    () => validateOrderResponse(makeOrder(taker, { transaction: null }), taker),
    /transaction is null/,
  );
});

test('validateOrderResponse: ABORT — errorCode present', () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  assert.throws(
    () =>
      validateOrderResponse(
        makeOrder(taker, { errorCode: 'NO_ROUTE', errorMessage: 'no route found' }),
        taker,
      ),
    /errorCode.*NO_ROUTE/,
  );
});

test('validateOrderResponse: ABORT — unparseable transaction', () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  assert.throws(
    () => validateOrderResponse(makeOrder(taker, { transaction: 'AA==' }), taker),
    /not deserializable/,
  );
});

// ---------------------------------------------------------------------------
// getOrder
// ---------------------------------------------------------------------------

test('getOrder: mock fetch returns a valid order — GET with query params, fields parsed', async () => {
  const kp = Keypair.generate();
  const taker = kp.publicKey.toBase58();
  const order = makeOrder(taker);
  let seenUrl = '';
  let seenMethod = '';
  let seenHeaders: Record<string, string> = {};
  const res = await getOrder(
    { amount: '1000000000', inputMint: 'So11111111111111111111111111111111111111112', outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', taker },
    {
      fetchFn: (async (url: unknown, init?: Record<string, unknown>) => {
        seenUrl = String(url);
        seenMethod = String((init as { method?: string })?.method);
        seenHeaders = ((init as { headers?: Record<string, string> })?.headers ?? {}) as Record<string, string>;
        return okJson(order);
      }) as unknown as typeof fetch,
    },
  );
  // GET with query parameters (verified live 2026-12-04: POST 404s).
  assert.equal(seenMethod, 'GET');
  const u = new URL(seenUrl);
  assert.equal(`${u.origin}${u.pathname}`, 'https://api.jup.ag/swap/v2/order');
  assert.equal(u.searchParams.get('inputMint'), 'So11111111111111111111111111111111111111112');
  assert.equal(u.searchParams.get('outputMint'), 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  assert.equal(u.searchParams.get('amount'), '1000000000');
  assert.equal(u.searchParams.get('taker'), taker);
  assert.equal(u.searchParams.get('slippageBps'), '50');
  assert.equal(u.searchParams.get('excludeRouters'), 'jupiterz');
  assert.equal(u.searchParams.get('maxSupportedTransactionVersion'), '0');
  assert.equal(seenHeaders['x-api-key'], undefined, 'no x-api-key header when keyless');
  assert.equal(res.requestId, 'req-123');
  assert.equal(res.outAmount, '9950000');
  assert.equal(res.router, 'metis');
  assert.equal(res.transaction, order.transaction);
});

test('getOrder: 429 then success — retried', async () => {
  const kp = Keypair.generate();
  const order = makeOrder(kp.publicKey.toBase58());
  let calls = 0;
  const res = await getOrder(
    { amount: '100', inputMint: 'A', outputMint: 'B', taker: kp.publicKey.toBase58() },
    {
      fetchFn: (async () => {
        calls++;
        if (calls === 1) return { json: async () => ({}), ok: false, status: 429, text: async () => 'rate limited' };
        return okJson(order);
      }) as unknown as typeof fetch,
    },
  );
  assert.equal(calls, 2, 'retried once after 429');
  assert.equal(res.requestId, 'req-123');
});

test('getOrder: 400 — throws immediately, no retry', async () => {
  let calls = 0;
  await assert.rejects(
    getOrder(
      { amount: '100', inputMint: 'A', outputMint: 'B', taker: Keypair.generate().publicKey.toBase58() },
      {
        fetchFn: (async () => {
          calls++;
          return { json: async () => ({}), ok: false, status: 400, text: async () => 'bad request' };
        }) as unknown as typeof fetch,
      },
    ),
    /Jupiter \/order 400/,
  );
  assert.equal(calls, 1, '4xx must not be retried');
});

test('getOrder: x-api-key header sent only when apiKey provided', async () => {
  const seen: Record<string, string>[] = [];
  const fetchFn = (async (_url: unknown, init?: Record<string, unknown>) => {
    seen.push((init?.headers ?? {}) as Record<string, string>);
    return okJson(makeOrder(Keypair.generate().publicKey.toBase58()));
  }) as unknown as typeof fetch;
  const req = { amount: '100', inputMint: 'A', outputMint: 'B', taker: Keypair.generate().publicKey.toBase58() };
  await getOrder(req, { apiKey: 'test-key-123', fetchFn });
  assert.equal(seen[0]['x-api-key'], 'test-key-123');
  await getOrder(req, { fetchFn });
  assert.equal(seen[1]['x-api-key'], undefined, 'no x-api-key header when keyless');
});

// ---------------------------------------------------------------------------
// executeOrder
// ---------------------------------------------------------------------------

test('executeOrder: success — signature returned', async () => {
  let seenUrl = '';
  let seenBody: Record<string, unknown> = {};
  const res = await executeOrder('c2lnbmVkLXR4', 'req-123', {
    fetchFn: (async (url: unknown, init?: Record<string, unknown>) => {
      seenUrl = String(url);
      seenBody = JSON.parse(String(init?.body));
      return okJson({ signature: 'sigABC', status: 'confirmed' });
    }) as unknown as typeof fetch,
  });
  assert.equal(seenUrl, 'https://api.jup.ag/swap/v2/execute');
  assert.equal(seenBody.signedTransaction, 'c2lnbmVkLXR4');
  assert.equal(seenBody.requestId, 'req-123');
  assert.equal(res.signature, 'sigABC');
});

test('executeOrder: HTTP 500 — throws', async () => {
  await assert.rejects(
    executeOrder('c2lnbmVkLXR4', 'req-123', {
      fetchFn: (async () => ({
        json: async () => ({}),
        ok: false,
        status: 500,
        text: async () => 'internal error',
      })) as unknown as typeof fetch,
    }),
    /Jupiter \/execute 500/,
  );
});

test('executeOrder: error code in body — returned, not thrown', async () => {
  const res = await executeOrder('c2lnbmVkLXR4', 'req-123', {
    fetchFn: (async () => okJson({ code: 4001, error: 'SIMULATION_FAILED' })) as unknown as typeof fetch,
  });
  assert.equal(res.error, 'SIMULATION_FAILED');
  assert.equal(res.code, 4001);
});

test('executeOrder: fetch called exactly once (no retry)', async () => {
  let calls = 0;
  await executeOrder('c2lnbmVkLXR4', 'req-123', {
    fetchFn: (async () => {
      calls++;
      return okJson({ signature: 'sigABC' });
    }) as unknown as typeof fetch,
  });
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(
    executeOrder('c2lnbmVkLXR4', 'req-123', {
      fetchFn: (async () => {
        calls++;
        return { json: async () => ({}), ok: false, status: 500, text: async () => 'boom' };
      }) as unknown as typeof fetch,
    }),
  );
  assert.equal(calls, 1, 'even on HTTP 500 there is no retry');
});

// ---------------------------------------------------------------------------
// executeTrade — Stage hooks + flows
// ---------------------------------------------------------------------------

class FakeIntentStore implements IntentStore {
  /** Ordered hook names: 'B' | 'C' | 'D' | 'E'. */
  order: string[] = [];
  orders: OrderStageData[] = [];
  signatures: string[] = [];
  attempts: string[] = [];
  results: { outcome: string; signature?: string }[] = [];

  updateOrder(_intentId: string, order: OrderStageData): void {
    this.order.push('B');
    this.orders.push(order);
  }
  updateSignature(_intentId: string, signature: string): void {
    this.order.push('C');
    this.signatures.push(signature);
  }
  markAttempt(_intentId: string, attemptId: string): void {
    this.order.push('D');
    this.attempts.push(attemptId);
  }
  updateResult(_intentId: string, result: { outcome: 'confirmed' | 'failed' | 'unknown' | 'expired_unresolved'; signature?: string }): void {
    this.order.push('E');
    this.results.push(result);
  }
}

/** Fake RPC connection that confirms on the first Item 6 reconciliation check. */
function confirmingConnection() {
  return {
    getBlockHeight: async () => 123460,
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: 'confirmed', err: null, slot: 123459 }] }),
    getTransaction: async () => ({ meta: { err: null }, slot: 123459 }),
  } as unknown as Connection;
}

function jupiterV2Fetch(kp: Keypair, opts: { executeThrows?: boolean; orderOverrides?: Partial<OrderResponse> } = {}) {
  return (async (url: string, init?: Record<string, unknown>) => {
    if (url.includes('/order') && (init as { method?: string })?.method === 'GET') {
      const taker = new URL(url).searchParams.get('taker') ?? kp.publicKey.toBase58();
      const order = makeOrder(taker, { lastValidBlockHeight: 123456, ...(opts.orderOverrides ?? {}) });
      return okJson(order);
    }
    if (url.endsWith('/execute') && (init as { method?: string })?.method === 'POST') {
      if (opts.executeThrows) throw new Error('simulated /execute network failure');
      return okJson({ signature: 'sigEXEC', status: 'ok' });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
}

test('executeTrade dry-run + mockQuotes: dry-run-planned, no fetch, Stage B dryRun:true without unsignedTxBase64', async () => {
  const store = new FakeIntentStore();
  const r = await executeTrade(TRADE, {
    cluster: 'devnet',
    executionMode: 'dry-run',
    fetchFn: (async () => {
      throw new Error('fetch must not be called in dry-run');
    }) as unknown as typeof fetch,
    intentId: 'intent-1',
    intentStore: store,
    keypair: Keypair.generate(),
    maxSlippageBps: 50,
    driftThresholdPct: 5,
    holdings: HOLDINGS,
    kind: 'rebalance',
    minTradeUsd: 1,
    mockQuotes: true,
    prices: PRICES,
  });
  assert.equal(r.status, 'dry-run-planned');
  assert.equal(r.txSignature, undefined);
  assert.deepEqual(store.order, ['B']);
  assert.equal(store.orders.length, 1);
  assert.equal(store.orders[0].dryRun, true);
  assert.equal(store.orders[0].unsignedTxBase64, undefined, 'mock tx bytes must never be persisted');
  assert.equal(store.orders[0].router, 'metis');
});

test('executeTrade live + mock fetch + mock keypair: Stage order B → C → D → E, reconciled to confirmed', async () => {
  const kp = Keypair.generate();
  const store = new FakeIntentStore();
  const r = await executeTrade(TRADE, {
    cluster: 'mainnet-beta',
    connection: confirmingConnection(),
    executionMode: 'live',
    fetchFn: jupiterV2Fetch(kp),
    intentId: 'intent-2',
    intentStore: store,
    keypair: kp,
    maxSlippageBps: 50,
    driftThresholdPct: 5,
    holdings: HOLDINGS,
    kind: 'rebalance',
    minTradeUsd: 1,
    prices: PRICES,
  });
  // Item 6: the live path now reconciles inline — the fake RPC confirms
  // on the first check, so the status is 'confirmed' (never from
  // /execute alone) and Stage E carries the reconciled outcome.
  assert.equal(r.status, 'confirmed');
  assert.equal(r.reconciliation?.outcome, 'confirmed');
  assert.ok(r.txSignature, 'pre-send signature returned');
  assert.equal(r.requestId, 'req-123');
  assert.equal(r.lastValidBlockHeight, 123456);
  assert.deepEqual(store.order, ['B', 'C', 'D', 'E'], 'Stage hooks fire in order B → C → D → E');
  assert.equal(store.orders[0].dryRun, undefined);
  assert.ok(store.orders[0].unsignedTxBase64, 'Stage B persists the unsigned tx');
  assert.equal(store.signatures[0], r.txSignature, 'Stage C signature matches the returned signature');
  assert.equal(store.attempts[0], 'attempt-req-123', 'Stage D marker uses the requestId');
  assert.equal(store.results[0].outcome, 'confirmed');
  assert.equal(store.results[0].signature, r.txSignature);
});

test('executeTrade live: validation failure → quote-failed, NO Stage C/D/E and no /execute call', async () => {
  const kp = Keypair.generate();
  const store = new FakeIntentStore();
  let executeCalls = 0;
  const fetchFn = (async (url: string, init?: Record<string, unknown>) => {
    if (url.endsWith('/execute')) executeCalls++;
    return jupiterV2Fetch(kp, { orderOverrides: { gasless: true } })(url, init);
  }) as unknown as typeof fetch;
  const r = await executeTrade(TRADE, {
    cluster: 'mainnet-beta',
    connection: confirmingConnection(),
    executionMode: 'live',
    fetchFn,
    intentId: 'intent-3',
    intentStore: store,
    keypair: kp,
    maxSlippageBps: 50,
    driftThresholdPct: 5,
    holdings: HOLDINGS,
    kind: 'rebalance',
    minTradeUsd: 1,
    prices: PRICES,
  });
  assert.equal(r.status, 'quote-failed');
  assert.match(r.error ?? '', /gasless/);
  assert.deepEqual(store.order, [], 'no Stage hook fires when validation fails');
  assert.equal(executeCalls, 0, '/execute never called after a failed validation');
});

test('executeTrade live: /execute throws → reconciled (confirmed here), Stage D marker WAS persisted before the call', async () => {
  const kp = Keypair.generate();
  const store = new FakeIntentStore();
  const r = await executeTrade(TRADE, {
    cluster: 'mainnet-beta',
    connection: confirmingConnection(),
    executionMode: 'live',
    fetchFn: jupiterV2Fetch(kp, { executeThrows: true }),
    intentId: 'intent-4',
    intentStore: store,
    keypair: kp,
    maxSlippageBps: 50,
    driftThresholdPct: 5,
    holdings: HOLDINGS,
    kind: 'rebalance',
    minTradeUsd: 1,
    prices: PRICES,
  });
  // Item 6 correction of Item 1's gap: a throw does not prove the tx
  // never landed — the fake RPC confirms it, so Stage E IS persisted
  // with the reconciled outcome instead of a bare 'failed'.
  assert.equal(r.status, 'confirmed');
  assert.equal(r.reconciliation?.outcome, 'confirmed');
  assert.match(r.error ?? '', /Execute failed/);
  assert.ok(r.txSignature, 'pre-send signature returned for reconciliation');
  assert.deepEqual(store.order, ['B', 'C', 'D', 'E'], 'marker (D) persisted before /execute; result (E) reconciled after the throw');
  assert.equal(store.results[0].outcome, 'confirmed');
});

test('executeTrade live: price impact over max slippage -> quote-failed BEFORE signing (no Stage C/D, no /execute)', async () => {
  const kp = Keypair.generate();
  const store = new FakeIntentStore();
  let executeCalls = 0;
  // outAmount 9,000,000 vs the priced expectation 10,000,000 = 10%
  // impact, far over the 50 bps (0.5%) budget.
  const fetchFn = (async (url: string, init?: Record<string, unknown>) => {
    if (url.endsWith('/execute')) executeCalls++;
    return jupiterV2Fetch(kp, { orderOverrides: { outAmount: '9000000' } })(url, init);
  }) as unknown as typeof fetch;
  const r = await executeTrade(TRADE, {
    cluster: 'mainnet-beta',
    connection: confirmingConnection(),
    driftThresholdPct: 5,
    executionMode: 'live',
    fetchFn,
    holdings: HOLDINGS,
    intentId: 'intent-5',
    intentStore: store,
    keypair: kp,
    kind: 'rebalance',
    maxSlippageBps: 50,
    minTradeUsd: 1,
    prices: PRICES,
  });
  assert.equal(r.status, 'quote-failed');
  assert.match(r.error ?? '', /exceeds max slippage/);
  assert.deepEqual(store.order, [], 'no Stage hook fires when the quote fails revalidation');
  assert.equal(executeCalls, 0, '/execute never called after a failed slippage check');
  assert.equal(r.txSignature, undefined, 'nothing was signed');
});
