/**
 * Fix 2 (live execution wiring) + Fix 3 (transaction confirmation).
 *
 * Proves, with mocked fetch/RPC and NO real transaction:
 *  - dry-run never sends (no /swap POST, no sendTransaction call),
 *  - the live path reaches "ready to send" with a valid built tx and
 *    confirms it (confirmed / failed / timeout each recorded distinctly),
 *  - the binary refuses a non-mock run without a keypair or public key,
 *    and mock runs stay hermetic (no state.json written).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { confirmSwap } from '../src/solana/jupiter';
import { executeTrade } from '../src/actions/rebalance';

const REPO = path.join(__dirname, '..', '..');
const PRICES = { JUP: 0.5, SOL: 100, USDC: 1 };

function makeSwapTxBase64(payer: Keypair): string {
  const msg = new TransactionMessage({
    instructions: [
      SystemProgram.transfer({ fromPubkey: payer.publicKey, lamports: 1, toPubkey: payer.publicKey }),
    ],
    payerKey: payer.publicKey,
    recentBlockhash: '11111111111111111111111111111111',
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64');
}

interface FetchCall {
  url: string;
  init?: unknown;
}

function stubFetch(handler: (url: string, init?: Record<string, unknown>) => unknown) {
  const prev = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (url: unknown, init?: Record<string, unknown>) => {
    calls.push({ init, url: String(url) });
    return handler(String(url), init);
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = prev) };
}

function okJson(body: unknown) {
  return { json: async () => body, ok: true, status: 200, text: async () => '' };
}

function stubConnection(overrides: Record<string, unknown> = {}) {
  const calls: { method: string; args: unknown[] } = { method: '', args: [] };
  const sent: unknown[] = [];
  const conn = {
    getSignatureStatus: async (_sig: string) => ({
      value: { confirmationStatus: 'confirmed', err: null, slot: 999 },
    }),
    getTransaction: async (_sig: string, _opts: unknown) => ({ meta: { err: null } }),
    sendTransaction: async (tx: unknown) => {
      sent.push(tx);
      return 'sigLIVE123';
    },
    ...overrides,
  };
  return { calls, conn: conn as unknown as Connection, sent };
}

function jupiterFetch(swapB64: string) {
  return stubFetch((url, init) => {
    if (url.includes('/swap') && (init as { method?: string })?.method === 'POST') {
      return okJson({ swapTransaction: swapB64 });
    }
    if (url.includes('/quote')) {
      return okJson({ inAmount: '100000000', outAmount: '9950000', priceImpactPct: '0.1', routePlan: [] });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

const TRADE = { amountUsd: 10, from: 'SOL', reason: 'test', to: 'USDC' };

test('dry-run + mockQuotes: planned only — no fetch, no send', async () => {
  const { conn, sent } = stubConnection();
  const { calls, restore } = stubFetch(() => {
    throw new Error('fetch must not be called with mockQuotes');
  });
  try {
    const r = await executeTrade(TRADE, {
      cluster: 'devnet',
      connection: conn,
      executionMode: 'dry-run',
      keypair: Keypair.generate(),
      maxSlippageBps: 50,
      mockQuotes: true,
      prices: PRICES,
    });
    assert.equal(r.status, 'dry-run-planned');
    assert.equal(r.txSignature, undefined);
    assert.equal(sent.length, 0, 'sendTransaction must never be called in dry-run');
    assert.equal(calls.length, 0, 'no network at all with mockQuotes');
  } finally {
    restore();
  }
});

test('dry-run + real quote fetch: GETs the quote, never POSTs /swap, never sends', async () => {
  const { conn, sent } = stubConnection();
  const { calls, restore } = jupiterFetch(makeSwapTxBase64(Keypair.generate()));
  try {
    const r = await executeTrade(TRADE, {
      cluster: 'devnet',
      connection: conn,
      executionMode: 'dry-run',
      keypair: Keypair.generate(),
      maxSlippageBps: 50,
      mockQuotes: false,
      prices: PRICES,
    });
    assert.equal(r.status, 'dry-run-planned');
    assert.ok(calls.some((c) => c.url.includes('/quote')), 'quote GET happened');
    assert.equal(calls.some((c) => c.url.includes('/swap')), false, 'no /swap POST in dry-run');
    assert.equal(sent.length, 0, 'sendTransaction must never be called in dry-run');
  } finally {
    restore();
  }
});

test('live path: builds a valid tx, sends once, confirms via receipt', async () => {
  const kp = Keypair.generate();
  const { conn, sent } = stubConnection();
  const { restore } = jupiterFetch(makeSwapTxBase64(kp));
  try {
    const r = await executeTrade(TRADE, {
      cluster: 'mainnet-beta',
      confirmTimeoutMs: 5000,
      connection: conn,
      executionMode: 'live',
      keypair: kp,
      maxSlippageBps: 50,
      mockQuotes: false,
      prices: PRICES,
    });
    assert.equal(r.status, 'confirmed');
    assert.equal(r.txSignature, 'sigLIVE123');
    assert.equal(r.confirmation?.status, 'confirmed');
    assert.equal(sent.length, 1, 'exactly one send');
    assert.ok(sent[0] instanceof VersionedTransaction, 'sent value is a built VersionedTransaction');
  } finally {
    restore();
  }
});

test('confirmSwap: timeout -> "timeout", never recorded as success', async () => {
  const { conn } = stubConnection({
    getSignatureStatus: async () => ({ value: null }),
  });
  const out = await confirmSwap(conn, 'sigTIMEOUT', 120, 10);
  assert.equal(out.status, 'timeout');
  assert.match(out.error, /No confirmation within 120ms/);
});

test('confirmSwap: on-chain error -> "failed"', async () => {
  const { conn } = stubConnection({
    getSignatureStatus: async () => ({
      value: { confirmationStatus: 'confirmed', err: { InstructionError: [0, { Custom: 1 }] }, slot: 7 },
    }),
  });
  const out = await confirmSwap(conn, 'sigFAIL', 5000, 10);
  assert.equal(out.status, 'failed');
  assert.match(out.error, /failed on-chain/);
});

test('executeTrade live: send throws -> "failed", no signature recorded', async () => {
  const kp = Keypair.generate();
  const { conn } = stubConnection({
    sendTransaction: async () => {
      throw new Error('simulated send failure');
    },
  });
  const { restore } = jupiterFetch(makeSwapTxBase64(kp));
  try {
    const r = await executeTrade(TRADE, {
      cluster: 'mainnet-beta',
      connection: conn,
      executionMode: 'live',
      keypair: kp,
      maxSlippageBps: 50,
      mockQuotes: false,
      prices: PRICES,
    });
    assert.equal(r.status, 'failed');
    assert.equal(r.txSignature, undefined);
    assert.match(r.error ?? '', /Send failed/);
  } finally {
    restore();
  }
});

test('executeTrade live: confirmation timeout -> "unknown" with signature (never a success)', async () => {
  const kp = Keypair.generate();
  const { conn } = stubConnection({
    getSignatureStatus: async () => ({ value: null }),
  });
  const { restore } = jupiterFetch(makeSwapTxBase64(kp));
  try {
    const r = await executeTrade(TRADE, {
      cluster: 'mainnet-beta',
      confirmTimeoutMs: 120,
      connection: conn,
      executionMode: 'live',
      keypair: kp,
      maxSlippageBps: 50,
      mockQuotes: false,
      prices: PRICES,
    });
    assert.equal(r.status, 'unknown');
    assert.equal(r.txSignature, 'sigLIVE123');
    assert.equal(r.confirmation?.status, 'timeout');
  } finally {
    restore();
  }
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

test('binary: --mock run succeeds, logs a breaker trip, no DCA on first run, no state.json written', () => {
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
  };
  assert.equal(entry.decision, 'circuit-breaker');
  assert.ok(entry.trades.some((t) => t.trade.from === 'JUP' && t.trade.to === 'USDC'), 'breaker exit trade present');
  assert.equal(entry.trades.some((t) => t.trade.from === 'USDC' && t.trade.to === 'SOL'), false, 'no DCA trade on first run (anchored, not fired)');
  assert.deepEqual(entry.txConfirmed, []);
  assert.deepEqual(entry.txOutcomes, []);
});
