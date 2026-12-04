/**
 * Fix 2 (live execution wiring) + Item 1 (Jupiter V2 Meta-Aggregator)
 * + Item 6 (RPC reconciliation wired into the live path).
 *
 * Proves, with mocked fetch/RPC and NO real transaction:
 *  - dry-run never sends (no /order or /execute call, no sendTransaction),
 *  - the live path requests an /order, validates it, signs locally,
 *    calls /execute exactly once, reconciles via the fake RPC, and
 *    returns the RECONCILED outcome ('confirmed' here — never
 *    'confirmed' from the /execute response alone),
 *  - an /execute throw or error-code return is reconciled on the
 *    pre-send signature instead of declared failed (Item 6 correction
 *    of Item 1's gap),
 *  - live mode without a connection refuses BEFORE any /order call
 *    ('quote-failed' — never send a tx that cannot be reconciled),
 *  - a failed validation never reaches /execute,
 *  - the binary refuses a non-mock run without a keypair or public key,
 *    and mock runs stay hermetic (no state.json written).
 *
 * Intentional behavior changes vs the v6 version of this file:
 *  - Time-based confirmation is DELETED (replaced by Item 6
 *    RPC reconciliation), so its two tests are removed.
 *  - nothing is ever sent via connection.sendTransaction — Jupiter
 *    /execute broadcasts; sendTransaction must never be called.
 *  - on an /execute throw the pre-send signature IS returned (the tx
 *    may have been received despite the throw, so the signature is
 *    needed for Item 6 reconciliation).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import bs58 from 'bs58';
import {
  Connection,
  Keypair,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { buildMockOrderResponse, executeTrade } from '../src/actions/rebalance';
import type { HoldingValue } from '../src/agent/policy';

const REPO = path.join(__dirname, '..', '..');
const PRICES = { JUP: 0.5, SOL: 100, USDC: 1 };

/** Item 4 (MVP) revalidation fixture: SOL $620 (drift +12pp) covers the $10 test trade. */
const HOLDINGS: HoldingValue[] = [
  { amount: 6.2, coinId: 'solana', currentPct: 62, driftPct: 12, priceUsd: 100, symbol: 'SOL', targetPct: 50, valueUsd: 620 },
  { amount: 100, coinId: 'usd-coin', currentPct: 10, driftPct: -20, priceUsd: 1, symbol: 'USDC', targetPct: 30, valueUsd: 100 },
  { amount: 45, coinId: 'jupiter-exchange-solana', currentPct: 28, driftPct: 8, priceUsd: 0.5, symbol: 'JUP', targetPct: 20, valueUsd: 22.5 },
];

function okJson(body: unknown) {
  return { json: async () => body, ok: true, status: 200, text: async () => '' };
}

function stubConnection(overrides: Record<string, unknown> = {}) {
  const sent: unknown[] = [];
  const conn = {
    // Fake RPC for Item 6 reconciliation: confirms on the first check.
    getBlockHeight: async () => 123460,
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: 'confirmed', err: null, slot: 123459 }] }),
    getTransaction: async () => ({ meta: { err: null }, slot: 123459 }),
    sendTransaction: async (tx: unknown) => {
      sent.push(tx);
      return 'sigLIVE123';
    },
    ...overrides,
  };
  return { conn: conn as unknown as Connection, sent };
}

/**
 * Mock Jupiter V2 fetch: GET /order returns a valid order for the
 * request's taker (taker from the query string); POST /execute
 * returns a broadcast receipt. Counts calls per endpoint. No other
 * fetch is ever made.
 */
function jupiterV2Fetch(opts: { executeThrows?: boolean; executeError?: { code: number; error: string } } = {}) {
  const calls: { endpoint: string }[] = [];
  const fetchFn = (async (url: string, init?: Record<string, unknown>) => {
    if (url.includes('/swap/v2/order?') && (init as { method?: string })?.method === 'GET') {
      calls.push({ endpoint: 'order' });
      const taker = new URL(url).searchParams.get('taker') ?? '';
      const order = buildMockOrderResponse(taker, '9950000', 'req-123');
      return okJson({ ...order, lastValidBlockHeight: 123456 });
    }
    if (url.endsWith('/execute') && (init as { method?: string })?.method === 'POST') {
      calls.push({ endpoint: 'execute' });
      if (opts.executeThrows) throw new Error('simulated /execute network failure');
      if (opts.executeError) return okJson(opts.executeError);
      return okJson({ signature: 'sigEXEC', status: 'ok' });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const TRADE = { amountUsd: 10, from: 'SOL', reason: 'test', to: 'USDC' };

test('dry-run + mockQuotes: planned only — no fetch, no send', async () => {
  const { conn, sent } = stubConnection();
  const r = await executeTrade(TRADE, {
    cluster: 'devnet',
    connection: conn,
    executionMode: 'dry-run',
    fetchFn: (async () => {
      throw new Error('fetch must not be called with mockQuotes');
    }) as unknown as typeof fetch,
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
  assert.equal(sent.length, 0, 'sendTransaction must never be called in dry-run');
});

test('dry-run without mockQuotes: still never calls the network (mock order path)', async () => {
  const { conn, sent } = stubConnection();
  const r = await executeTrade(TRADE, {
    cluster: 'devnet',
    connection: conn,
    executionMode: 'dry-run',
    fetchFn: (async () => {
      throw new Error('fetch must not be called in dry-run');
    }) as unknown as typeof fetch,
    keypair: Keypair.generate(),
    maxSlippageBps: 50,
    driftThresholdPct: 5,
    holdings: HOLDINGS,
    kind: 'rebalance',
    minTradeUsd: 1,
    mockQuotes: false,
    prices: PRICES,
  });
  assert.equal(r.status, 'dry-run-planned');
  assert.equal(r.txSignature, undefined);
  assert.equal(sent.length, 0, 'sendTransaction must never be called in dry-run');
  assert.ok(r.quote, 'a mock quote is still planned');
});

test('live path: /order + validate + sign + /execute once, reconciled to confirmed', async () => {
  const kp = Keypair.generate();
  const { conn, sent } = stubConnection();
  const { calls, fetchFn } = jupiterV2Fetch();
  const r = await executeTrade(TRADE, {
    cluster: 'mainnet-beta',
    connection: conn,
    executionMode: 'live',
    fetchFn,
    keypair: kp,
    maxSlippageBps: 50,
    driftThresholdPct: 5,
    holdings: HOLDINGS,
    kind: 'rebalance',
    minTradeUsd: 1,
    mockQuotes: false,
    prices: PRICES,
  });
  assert.equal(r.status, 'confirmed', 'fake RPC confirms on first check — reconciled outcome, never from /execute alone');
  assert.equal(r.reconciliation?.outcome, 'confirmed');
  assert.equal(r.reconciliation?.checks.length, 1);
  assert.ok(r.txSignature, 'pre-send signature returned');
  assert.equal(r.requestId, 'req-123');
  assert.equal(r.lastValidBlockHeight, 123456);
  assert.equal(sent.length, 0, 'Jupiter /execute broadcasts — sendTransaction is never used');
  assert.deepEqual(
    calls.map((c) => c.endpoint),
    ['order', 'execute'],
    'exactly one /order and one /execute',
  );
  // The returned signature is the signature of the signed tx, not a
  // value invented by the mock: re-derive it from the mock order.
  const msg = new TransactionMessage({
    instructions: [
      SystemProgram.transfer({ fromPubkey: kp.publicKey, lamports: 0, toPubkey: kp.publicKey }),
    ],
    payerKey: kp.publicKey,
    recentBlockhash: '11111111111111111111111111111111',
  }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  tx.sign([kp]);
  assert.equal(
    r.txSignature,
    bs58.encode(tx.signatures[0] as Uint8Array),
    'returned signature is the real signature of the signed tx',
  );
});

test('executeTrade live: /execute throws -> reconciled on the pre-send signature (confirmed here, not failed)', async () => {
  const kp = Keypair.generate();
  const { conn } = stubConnection();
  const { calls, fetchFn } = jupiterV2Fetch({ executeThrows: true });
  const r = await executeTrade(TRADE, {
    cluster: 'mainnet-beta',
    connection: conn,
    executionMode: 'live',
    fetchFn,
    keypair: kp,
    maxSlippageBps: 50,
    driftThresholdPct: 5,
    holdings: HOLDINGS,
    kind: 'rebalance',
    minTradeUsd: 1,
    mockQuotes: false,
    prices: PRICES,
  });
  // Item 6 correction of Item 1's gap: a throw does not prove the tx
  // never landed — the fake RPC confirms it, so the outcome is
  // 'confirmed', not 'failed'. No /execute retry either way.
  assert.equal(r.status, 'confirmed');
  assert.equal(r.reconciliation?.outcome, 'confirmed');
  assert.ok(r.txSignature, 'signature is kept: the tx may have been received despite the throw');
  assert.match(r.error ?? '', /Execute failed/);
  assert.match(r.error ?? '', /reconciled outcome: confirmed/);
  assert.equal(calls.filter((c) => c.endpoint === 'execute').length, 1, '/execute is never retried');
});

test('executeTrade live: /execute returns an error code -> reconciled; failed receipt stays failed', async () => {
  const kp = Keypair.generate();
  // Fake RPC: the tx never landed cleanly — receipt carries meta.err.
  const { conn } = stubConnection({
    getSignatureStatuses: async () => ({ value: [null] }),
    getTransaction: async () => ({ meta: { err: 'InstructionError' }, slot: 123459 }),
  });
  const { fetchFn } = jupiterV2Fetch({ executeError: { code: 4001, error: 'SIMULATION_FAILED' } });
  const r = await executeTrade(TRADE, {
    cluster: 'mainnet-beta',
    connection: conn,
    executionMode: 'live',
    fetchFn,
    keypair: kp,
    maxSlippageBps: 50,
    driftThresholdPct: 5,
    holdings: HOLDINGS,
    kind: 'rebalance',
    minTradeUsd: 1,
    mockQuotes: false,
    prices: PRICES,
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.reconciliation?.outcome, 'failed');
  assert.match(r.error ?? '', /SIMULATION_FAILED/);
  assert.match(r.error ?? '', /reconciled outcome: failed/);
  assert.ok(r.txSignature);
});

test('executeTrade live: fake RPC confirms -> Stage E persisted with outcome confirmed', async () => {
  const kp = Keypair.generate();
  const { conn } = stubConnection();
  const { fetchFn } = jupiterV2Fetch();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-exec-stagee-'));
  const { createIntent, createIntentStore, loadIntents, persistIntent } = await import('../src/agent/intent');
  const intent = createIntent({
    amountRaw: '1000000',
    cycleId: 'p0-test',
    fromMint: 'So11111111111111111111111111111111111111112',
    kind: 'rebalance',
    reason: 'test',
    toMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  });
  persistIntent(stateDir, intent);
  const r = await executeTrade(TRADE, {
    cluster: 'mainnet-beta',
    connection: conn,
    executionMode: 'live',
    fetchFn,
    intentId: intent.intentId,
    intentStore: createIntentStore(stateDir),
    keypair: kp,
    maxSlippageBps: 50,
    driftThresholdPct: 5,
    holdings: HOLDINGS,
    kind: 'rebalance',
    minTradeUsd: 1,
    mockQuotes: false,
    prices: PRICES,
  });
  assert.equal(r.status, 'confirmed');
  const stored = loadIntents(stateDir).find((i) => i.intentId === intent.intentId);
  assert.equal(stored?.result?.outcome, 'confirmed');
  assert.equal(stored?.status, 'completed');
  assert.equal(stored?.result?.signature, r.txSignature);
});

test('executeTrade live: null RPC past LVBH+margin -> expired-unresolved + Stage E expired_unresolved', async () => {
  const kp = Keypair.generate();
  // Fake RPC: null statuses + null receipts, heights climbing past
  // LVBH (123456) + 20 on two distinct heights -> expired_unresolved.
  let height = 123500;
  const { conn } = stubConnection({
    getBlockHeight: async () => ++height,
    getSignatureStatuses: async () => ({ value: [null] }),
    getTransaction: async () => null,
  });
  const { fetchFn } = jupiterV2Fetch();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-exec-expired-'));
  const { createIntent, createIntentStore, loadIntents, persistIntent } = await import('../src/agent/intent');
  const intent = createIntent({
    amountRaw: '1000000',
    cycleId: 'p0-test',
    fromMint: 'So11111111111111111111111111111111111111112',
    kind: 'rebalance',
    reason: 'test',
    toMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  });
  persistIntent(stateDir, intent);
  const r = await executeTrade(TRADE, {
    cluster: 'mainnet-beta',
    connection: conn,
    executionMode: 'live',
    fetchFn,
    intentId: intent.intentId,
    intentStore: createIntentStore(stateDir),
    keypair: kp,
    maxSlippageBps: 50,
    driftThresholdPct: 5,
    holdings: HOLDINGS,
    kind: 'rebalance',
    minTradeUsd: 1,
    mockQuotes: false,
    prices: PRICES,
  });
  assert.equal(r.status, 'expired-unresolved');
  assert.equal(r.reconciliation?.outcome, 'expired_unresolved');
  assert.equal(r.reconciliation?.checks.length, 2, 'expired needs checks on >= 2 distinct heights');
  const stored = loadIntents(stateDir).find((i) => i.intentId === intent.intentId);
  assert.equal(stored?.result?.outcome, 'expired_unresolved');
  // Item 5 maps expired_unresolved back to status 'unknown' (fail-closed:
  // the tx may still have landed) — the UNKNOWN lock stays engaged.
  assert.equal(stored?.status, 'unknown');
});

test('executeTrade live without a connection -> quote-failed BEFORE any /order call', async () => {
  const kp = Keypair.generate();
  const { calls, fetchFn } = jupiterV2Fetch();
  const r = await executeTrade(TRADE, {
    cluster: 'mainnet-beta',
    connection: undefined,
    executionMode: 'live',
    fetchFn,
    keypair: kp,
    maxSlippageBps: 50,
    driftThresholdPct: 5,
    holdings: HOLDINGS,
    kind: 'rebalance',
    minTradeUsd: 1,
    mockQuotes: false,
    prices: PRICES,
  });
  assert.equal(r.status, 'quote-failed');
  assert.match(r.error ?? '', /needs a connection for reconciliation/);
  assert.equal(r.txSignature, undefined);
  assert.deepEqual(calls, [], 'no /order call without a reconciliation path');
});

test('executeTrade live: insufficient balance -> quote-failed, NO fetch call', async () => {
  const kp = Keypair.generate();
  const { conn } = stubConnection();
  let fetchCalls = 0;
  const fetchFn = (async () => {
    fetchCalls++;
    throw new Error('fetch must not be called after a failed revalidation');
  }) as unknown as typeof fetch;
  // SOL holding is only $5 — the $10 trade cannot be covered.
  const poorHoldings: HoldingValue[] = [
    { amount: 0.05, coinId: 'solana', currentPct: 62, driftPct: 12, priceUsd: 100, symbol: 'SOL', targetPct: 50, valueUsd: 5 },
  ];
  const r = await executeTrade(TRADE, {
    cluster: 'mainnet-beta',
    connection: conn,
    driftThresholdPct: 5,
    executionMode: 'live',
    fetchFn,
    holdings: poorHoldings,
    keypair: kp,
    kind: 'rebalance',
    maxSlippageBps: 50,
    minTradeUsd: 1,
    mockQuotes: false,
    prices: PRICES,
  });
  assert.equal(r.status, 'quote-failed');
  assert.match(r.error ?? '', /insufficient balance/);
  assert.equal(fetchCalls, 0, 'no /order call after a failed pre-order revalidation');
  assert.equal(r.txSignature, undefined);
});

test('executeTrade live: missing revalidation inputs -> quote-failed BEFORE any /order call', async () => {
  const kp = Keypair.generate();
  const { conn } = stubConnection();
  const { calls, fetchFn } = jupiterV2Fetch();
  const r = await executeTrade(TRADE, {
    cluster: 'mainnet-beta',
    connection: conn,
    executionMode: 'live',
    fetchFn,
    keypair: kp,
    maxSlippageBps: 50,
    mockQuotes: false,
    prices: PRICES,
    // holdings / minTradeUsd / driftThresholdPct deliberately omitted:
    // fail-closed — refuse to trade without a balance check.
  });
  assert.equal(r.status, 'quote-failed');
  assert.match(r.error ?? '', /revalidation inputs missing \(holdings, minTradeUsd, driftThresholdPct\)/);
  assert.deepEqual(calls, [], 'no /order call without revalidation inputs');
  assert.equal(r.txSignature, undefined);
});

function runBinary(args: string[], extraEnv: Record<string, string | undefined>): { code: number | null; out: string } {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const res = spawnSync('node', ['dist/src/agent/index.js', ...args], {
    cwd: REPO,
    encoding: 'utf-8',
    env,
    timeout: 60_000,
  });
  return { code: res.status, out: `${res.stdout ?? ''}\n${res.stderr ?? ''}` };
}

test('binary: non-mock dry-run without a keypair or public key FAILS LOUDLY (no silent mock fallback)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-nokey-'));
  const { code, out } = runBinary(['--dry-run'], { STATE_DIR: tmp, WALLET_SECRET_KEY: undefined, WALLET_PUBLIC_KEY: undefined });
  assert.notEqual(code, 0, 'must exit non-zero');
  assert.match(out, /refusing to fall back to mock/i);
});

test('binary: --mock run succeeds, logs a breaker trip as recommendedExit (no auto-exit without EXIT_APPROVED), no DCA on first run, no state.json written', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-mock-'));
  const { code, out } = runBinary(['--dry-run', '--mock'], { STATE_DIR: tmp, WALLET_SECRET_KEY: undefined });
  assert.equal(code, 0, `mock run must exit 0, got: ${out.slice(-500)}`);
  const logPath = path.join(tmp, 'decisions.jsonl');
  assert.ok(fs.existsSync(logPath), 'decision log written to STATE_DIR');
  assert.equal(fs.existsSync(path.join(tmp, 'state.json')), false, 'mock runs keep state in memory only');
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf-8').trim().split('\n').pop() as string) as {
    decision: string;
    trades: { trade: { from: string; to: string } }[];
    txConfirmed: string[];
    txOutcomes: unknown[];
    recommendedExit?: { asset: string; amountUsd: number; expiresAt: string; createdAt: string }[];
  };
  assert.equal(entry.decision, 'circuit-breaker');
  // A2/D4: a breaker trip produces a recommendedExit, NEVER an automatic trade.
  // No config/approved-exits.json exists in the mock run, so no exit executes.
  assert.equal(entry.trades.some((t) => t.trade.from === 'JUP' && t.trade.to === 'USDC'), false, 'no auto-exit trade without EXIT_APPROVED (A2/D4)');
  assert.ok(Array.isArray(entry.recommendedExit) && entry.recommendedExit.length === 1, 'one recommendedExit recorded');
  assert.equal(entry.recommendedExit[0].asset, 'JUP');
  assert.equal(entry.recommendedExit[0].amountUsd, 40.5);
  assert.equal(
    new Date(entry.recommendedExit[0].expiresAt).getTime() - new Date(entry.recommendedExit[0].createdAt).getTime(),
    24 * 3600 * 1000,
    'recommendedExit expires 24h after creation (A3)',
  );
  assert.equal(entry.trades.some((t) => t.trade.from === 'USDC' && t.trade.to === 'SOL'), false, 'no DCA trade on first run (anchored, not fired)');
  assert.deepEqual(entry.txConfirmed, []);
  assert.deepEqual(entry.txOutcomes, []);
});
