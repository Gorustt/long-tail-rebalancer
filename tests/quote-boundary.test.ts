/**
 * Guardian AI v2 — Stage C boundary tests (N1–N14).
 *
 * Baseline: P0 Stage C Implementation Plan v1.2 §6.2.
 * These tests prove the quote-only boundary: no unsigned
 * transaction escapes the quote path (return value, filesystem,
 * logs, errors), no execution import is reachable from the
 * Analysis Engine, and the mandatory forbidden-takers list fails
 * closed. All Jupiter traffic goes through the fake fetch in
 * tests/fake-jupiter.ts — no network is touched.
 *
 * Scope note (G-C3): N2/N3/N10 prove the RETURN-VALUE, STORAGE,
 * and LOG boundaries — not the absence of byte copies in process
 * memory, which no test can prove.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { VersionedTransaction } from '@solana/web3.js';
import { quoteOnly, type QuoteOnlyParams } from '../src/analysis/quote';
import { loadForbiddenTakers } from '../src/analysis/forbidden-takers';
import { analyzeToken } from '../src/analysis/analyze';
import { USDC_MINT_MAINNET } from '../src/solana/wallet';
import { AnalysisError } from '../src/analysis/types';
import { TEST_MINT, defaultHandler, fakeClient, fakeMintReader } from './fake-coingecko';
import {
  PLACEHOLDER_TAKER,
  GUARDIAN_WALLET_ADDRESS,
  TEST_FORBIDDEN_TAKERS,
  makeTxBase64,
  makeQuoteOrder,
  makeOrderFetch,
} from './fake-jupiter';

const TAKER = PLACEHOLDER_TAKER.publicKey.toBase58();
const NOW = new Date('2026-12-03T13:00:00.000Z');

/** Predicate: the thrown error is an AnalysisError with the given code. */
function isCode(code: string) {
  return (err: unknown) => err instanceof AnalysisError && err.code === code;
}

function baseParams(over: Partial<QuoteOnlyParams> = {}): QuoteOnlyParams {
  const { fetchFn } = makeOrderFetch(makeQuoteOrder(TAKER));
  return {
    inputMint: USDC_MINT_MAINNET,
    outputMint: TEST_MINT,
    amountUsdc: '1',
    cluster: 'mainnet-beta',
    direction: 'buy',
    taker: TAKER,
    forbiddenTakers: TEST_FORBIDDEN_TAKERS,
    tokenDecimals: 9,
    fetchFn,
    ...over,
  };
}

/** Repo-root path for a source file (tests run compiled from dist/tests). */
function srcFile(name: string): string {
  return path.join(__dirname, '..', '..', 'src', 'analysis', name);
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-quote-boundary-'));
}

/** Recursively read every file under a dir as text. */
function readAllFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...readAllFiles(full));
    else out.push(fs.readFileSync(full, 'utf-8'));
  }
  return out;
}

// --- N1: no /execute anywhere ---

test('boundary N1: no /execute call in any quote scenario (success, failure, retry)', async () => {
  // Success.
  const ok = makeOrderFetch(makeQuoteOrder(TAKER));
  await quoteOnly(baseParams({ fetchFn: ok.fetchFn }));
  // Failure (invalid order → validateOrderResponse throws).
  const bad = makeOrderFetch(makeQuoteOrder(TAKER, { router: 'jupiterz' }));
  await assert.rejects(() => quoteOnly(baseParams({ fetchFn: bad.fetchFn })), /router/);
  // Retry (429 then success).
  const retry = makeOrderFetch(makeQuoteOrder(TAKER), { failStatuses: [429] });
  await quoteOnly(baseParams({ fetchFn: retry.fetchFn }));
  for (const { calls } of [ok, bad, retry]) {
    assert.ok(calls.length >= 1);
    assert.ok(calls.every((c) => new URL(c.url).pathname === '/swap/v2/order'));
    assert.ok(!calls.some((c) => c.url.includes('/execute')));
  }
});

// --- N2: return-value boundary ---

test('boundary N2: QuoteResult carries no transaction, requestId, or deserializable tx bytes', async () => {
  const order = makeQuoteOrder(TAKER);
  const txB64 = order.transaction as string;
  const { fetchFn } = makeOrderFetch(order);
  const q = await quoteOnly(baseParams({ fetchFn }));
  const json = JSON.stringify(q);
  assert.ok(!('transaction' in q));
  assert.ok(!('requestId' in q));
  assert.ok(!('signedTransaction' in q));
  assert.ok(!json.includes(txB64));
  assert.ok(!/transaction|requestId|signedTransaction/.test(json));
  // No long base64 token in the result that deserializes as a
  // VersionedTransaction (the mints are 44-char base58, far below
  // the 100-char floor).
  const tokens = json.match(/[A-Za-z0-9+/=]{100,}/g) ?? [];
  assert.equal(tokens.length, 0);
  for (const t of tokens) {
    assert.throws(() => VersionedTransaction.deserialize(Buffer.from(t, 'base64')));
  }
});

// --- N3: storage boundary ---

test('boundary N3: no unsigned tx in files, history, or captured logs after a quoted analysis', async () => {
  const dir = tmpDir();
  // TEST_MINT decimals are 6: the fake quotes 10.3 tokens for 5
  // USDC (+300 bps, not a red flag) so the analysis is TUNGGU.
  const order = makeQuoteOrder(TAKER, { outAmount: '10300000' });
  const txB64 = order.transaction as string;
  const { client } = fakeClient(defaultHandler);
  const { reader } = fakeMintReader();
  const prev = process.env.WALLET_PUBLIC_KEY;
  process.env.WALLET_PUBLIC_KEY = GUARDIAN_WALLET_ADDRESS;
  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => {
    logs.push(a.map(String).join(' '));
  };
  console.error = (...a: unknown[]) => {
    logs.push(a.map(String).join(' '));
  };
  try {
    const { fetchFn } = makeOrderFetch(order);
    const result = await analyzeToken(TEST_MINT, {
      client,
      origin: 'fixture',
      connection: reader,
      amountUsdc: '5',
      quote: { taker: TAKER, fetchFn },
      stateDir: dir,
      now: NOW,
    });
    assert.equal(result.status, 'TUNGGU');
    console.log(JSON.stringify(result));
  } finally {
    console.log = origLog;
    console.error = origErr;
    if (prev === undefined) delete process.env.WALLET_PUBLIC_KEY;
    else process.env.WALLET_PUBLIC_KEY = prev;
  }
  for (const content of readAllFiles(dir)) {
    assert.ok(!content.includes(txB64));
  }
  assert.ok(!logs.join('\n').includes(txB64));
});

// --- N4: forbidden taker ---

test('boundary N4: taker in the forbidden list → INVALID_TAKER, 0 calls', async () => {
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  await assert.rejects(
    () => quoteOnly(baseParams({ fetchFn, taker: GUARDIAN_WALLET_ADDRESS })),
    isCode('INVALID_TAKER'),
  );
  assert.equal(calls.length, 0);
});

// --- N5/N6/N14: static source audits ---

test('boundary N5: quote.ts / deviation.ts contain no execution imports or signing names', () => {
  const forbidden = ['executeOrder', 'PlannedSwap', 'src/actions/', 'src/agent/', 'Keypair', 'loadKeypair'];
  for (const file of ['quote.ts', 'deviation.ts']) {
    const src = fs.readFileSync(srcFile(file), 'utf-8');
    for (const s of forbidden) {
      assert.ok(!src.includes(s), `${file} must not contain ${s}`);
    }
  }
});

test('boundary N6: analyze.ts has no import into the execution or agent layers', () => {
  const src = fs.readFileSync(srcFile('analyze.ts'), 'utf-8');
  assert.ok(!src.includes('src/actions/'), 'analyze.ts must not import src/actions/*');
  assert.ok(!src.includes('src/agent/'), 'analyze.ts must not import src/agent/*');
  assert.ok(!src.includes('executeOrder'), 'analyze.ts must not reference executeOrder');
});

test('boundary N14: forbidden-takers.ts reads no private key material', () => {
  const src = fs.readFileSync(srcFile('forbidden-takers.ts'), 'utf-8');
  for (const s of ['WALLET_SECRET_KEY', 'loadKeypair', 'src/agent/', 'src/solana/wallet']) {
    assert.ok(!src.includes(s), `forbidden-takers.ts must not contain ${s}`);
  }
});

// --- N7/N8: invalid orders rejected ---

test('boundary N7: router jupiterz → throw, no QuoteResult', async () => {
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER, { router: 'jupiterz' }));
  await assert.rejects(() => quoteOnly(baseParams({ fetchFn })), /router 'jupiterz' not in/);
  assert.equal(calls.length, 1);
});

test('boundary N8: 2-signer tx → throw (regression guard)', async () => {
  const { fetchFn } = makeOrderFetch(
    makeQuoteOrder(TAKER, { transaction: makeTxBase64(TAKER, [GUARDIAN_WALLET_ADDRESS]) }),
  );
  await assert.rejects(() => quoteOnly(baseParams({ fetchFn })), /required signers is 2/);
});

// --- N9: no carried state ---

test('boundary N9: two quoteOnly calls, different nominals and requestIds → no carried state', async () => {
  const first = makeOrderFetch(makeQuoteOrder(TAKER, { requestId: 'req-first', outAmount: '100000000' }));
  const q1 = await quoteOnly(baseParams({ fetchFn: first.fetchFn, amountUsdc: '1' }));
  assert.equal(q1.inAmountRaw, '1000000');
  assert.equal(q1.outAmountRaw, '100000000');
  const second = makeOrderFetch(makeQuoteOrder(TAKER, { requestId: 'req-second', outAmount: '400000000' }));
  const q2 = await quoteOnly(baseParams({ fetchFn: second.fetchFn, amountUsdc: '2' }));
  assert.equal(q2.inAmountRaw, '2000000');
  assert.equal(q2.outAmountRaw, '400000000');
  assert.equal(new URL(first.calls[0].url).searchParams.get('amount'), '1000000');
  assert.equal(new URL(second.calls[0].url).searchParams.get('amount'), '2000000');
});

// --- N10: error/log boundary ---

test('boundary N10: failed quote error carries no tx base64 and no long base64 token', async () => {
  const order = makeQuoteOrder(TAKER, { router: 'jupiterz' });
  const txB64 = order.transaction as string;
  const { fetchFn } = makeOrderFetch(order);
  let message = '';
  try {
    await quoteOnly(baseParams({ fetchFn }));
    assert.fail('quoteOnly must throw for router jupiterz');
  } catch (err) {
    message = (err as Error).message;
  }
  assert.ok(!message.includes(txB64));
  assert.ok(!message.includes('transaction:'));
  assert.equal((message.match(/[A-Za-z0-9+/=]{100,}/g) ?? []).length, 0);
});

// --- N11: missing/empty forbidden list ---

test('boundary N11: forbiddenTakers undefined or [] → INVALID_TAKER_LIST, 0 calls', async () => {
  for (const list of [undefined, []] as unknown as string[][]) {
    const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
    await assert.rejects(
      () => quoteOnly(baseParams({ fetchFn, forbiddenTakers: list })),
      isCode('INVALID_TAKER_LIST'),
    );
    assert.equal(calls.length, 0);
  }
});

// --- N12: forbidden takers unavailable ---

test('boundary N12: WALLET_PUBLIC_KEY unset/invalid → FORBIDDEN_TAKERS_UNAVAILABLE; analysis → DATA BELUM CUKUP', async () => {
  const prev = process.env.WALLET_PUBLIC_KEY;
  try {
    delete process.env.WALLET_PUBLIC_KEY;
    assert.throws(() => loadForbiddenTakers(), isCode('FORBIDDEN_TAKERS_UNAVAILABLE'));
    process.env.WALLET_PUBLIC_KEY = 'not-base58!!!';
    assert.throws(() => loadForbiddenTakers(), isCode('FORBIDDEN_TAKERS_UNAVAILABLE'));
    process.env.WALLET_PUBLIC_KEY = '1111111111111111111111111111111'; // 31 bytes
    assert.throws(() => loadForbiddenTakers(), isCode('FORBIDDEN_TAKERS_UNAVAILABLE'));

    // With the variable unset, analyzeToken maps the throw to a
    // missing quote → DATA BELUM CUKUP (AD-20), 0 /order calls.
    delete process.env.WALLET_PUBLIC_KEY;
    const dir = tmpDir();
    const { client } = fakeClient(defaultHandler);
    const { reader } = fakeMintReader();
    const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
    const result = await analyzeToken(TEST_MINT, {
      client,
      origin: 'fixture',
      connection: reader,
      amountUsdc: '5',
      quote: { taker: TAKER, fetchFn },
      stateDir: dir,
      now: NOW,
    });
    assert.equal(result.status, 'DATA BELUM CUKUP');
    assert.match(result.reasons[0], /AD-20/);
    assert.equal(calls.length, 0);
  } finally {
    if (prev === undefined) delete process.env.WALLET_PUBLIC_KEY;
    else process.env.WALLET_PUBLIC_KEY = prev;
  }
});

// --- N13: valid taker different from every forbidden entry ---

test('boundary N13: valid taker outside the forbidden list succeeds', async () => {
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  const q = await quoteOnly(baseParams({ fetchFn }));
  assert.equal(q.quoteAvailable, true);
  assert.equal(calls.length, 1);
});
