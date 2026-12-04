/**
 * Guardian — Jupiter live quote CLI tests (C1–C7, Prioritas 2 item 2B).
 *
 * The quote core (quoteOnly) is already covered by Q1–Q15 in
 * tests/quote.test.ts. These tests cover only the new CLI surface:
 * argument/env parsing, fail-closed behaviour before any request,
 * and the proof that a CLI quote makes exactly one /order call,
 * never /execute, and prints no transaction bytes.
 * All Jupiter traffic goes through the fake fetch in
 * tests/fake-jupiter.ts — no network is touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseQuoteArgs,
  runQuote,
  formatQuote,
  QuoteCliError,
  SOL_MINT_MAINNET,
  DEFAULT_AMOUNT_USDC,
} from '../src/analysis/quote-cli';
import { USDC_MINT_MAINNET } from '../src/solana/wallet';
import {
  PLACEHOLDER_TAKER,
  TEST_FORBIDDEN_TAKERS,
  makeQuoteOrder,
  makeOrderFetch,
} from './fake-jupiter';
import { TEST_MINT } from './fake-coingecko';

const TAKER = PLACEHOLDER_TAKER.publicKey.toBase58();
/** Env for a valid CLI run: taker + forbidden address differ. */
const ENV_OK: NodeJS.ProcessEnv = {
  QUOTE_TAKER: TAKER,
  WALLET_PUBLIC_KEY: TEST_FORBIDDEN_TAKERS[0],
};

test('quote-cli C1: defaults — $1 USDC to SOL, taker from env', () => {
  const opts = parseQuoteArgs([], ENV_OK);
  assert.equal(opts.amountUsdc, DEFAULT_AMOUNT_USDC);
  assert.equal(opts.amountUsdc, '1');
  assert.equal(opts.outputMint, SOL_MINT_MAINNET);
  assert.equal(opts.taker, TAKER);
  assert.equal(opts.apiKey, undefined);
});

test('quote-cli C2: custom amount + output mint, api key from env', () => {
  const opts = parseQuoteArgs(['2.5', TEST_MINT], {
    ...ENV_OK,
    JUPITER_API_KEY: 'key-for-test-only',
  });
  assert.equal(opts.amountUsdc, '2.5');
  assert.equal(opts.outputMint, TEST_MINT);
  assert.equal(opts.apiKey, 'key-for-test-only');
});

test('quote-cli C3: more than 2 arguments → QuoteCliError, no fetch', () => {
  assert.throws(() => parseQuoteArgs(['1', SOL_MINT_MAINNET, 'extra'], ENV_OK), QuoteCliError);
});

test('quote-cli C4: missing QUOTE_TAKER → taker-less parse (taker undefined)', () => {
  const opts = parseQuoteArgs([], { WALLET_PUBLIC_KEY: TEST_FORBIDDEN_TAKERS[0] });
  assert.equal(opts.taker, undefined);
  assert.equal(opts.amountUsdc, '1');
  assert.equal(opts.outputMint, SOL_MINT_MAINNET);
});

test('quote-cli C5: taker == forbidden address → throws, 0 calls', async () => {
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  const opts = parseQuoteArgs([], {
    QUOTE_TAKER: TEST_FORBIDDEN_TAKERS[0],
    WALLET_PUBLIC_KEY: TEST_FORBIDDEN_TAKERS[0],
  });
  await assert.rejects(
    runQuote(opts, fetchFn, {
      QUOTE_TAKER: TEST_FORBIDDEN_TAKERS[0],
      WALLET_PUBLIC_KEY: TEST_FORBIDDEN_TAKERS[0],
    }),
    /taker is in the forbidden-takers list/,
  );
  assert.equal(calls.length, 0);
});

test('quote-cli C6: stubbed quote — exactly one /order, never /execute, no tx bytes printed', async () => {
  const order = makeQuoteOrder(TAKER, { priceImpactPct: 0.12 });
  const { fetchFn, calls } = makeOrderFetch(order);
  const opts = parseQuoteArgs(['1', SOL_MINT_MAINNET], ENV_OK);
  const text = await runQuote(opts, fetchFn, ENV_OK);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/swap/v2/order');
  assert.ok(text.includes('LIVE (quote-only, read-only)'));
  assert.ok(text.includes('USDC'));
  assert.ok(text.includes('SOL'));
  assert.ok(text.includes('1000000 raw'));
  assert.ok(text.includes(order.outAmount));
  assert.ok(text.includes('router: metis'));
  assert.ok(text.includes('ESTIMATE'));
  assert.ok(text.includes('No signing, no transaction sent'));
  // The unsigned transaction bytes never reach the output.
  assert.ok(!text.includes(order.transaction as string));
  assert.ok(!text.includes('requestId'));
  assert.ok(!text.includes('signedTransaction'));
});

test('quote-cli C7: non-SOL output — decimals unknown, effective price unknown, still valid', async () => {
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  const opts = parseQuoteArgs(['1', TEST_MINT], ENV_OK);
  const text = await runQuote(opts, fetchFn, ENV_OK);
  assert.equal(calls.length, 1);
  assert.ok(text.includes('effective price: unknown'));
  assert.ok(text.includes('LIVE (quote-only, read-only)'));
});

test('quote-cli C8: formatQuote on a fixed result — exact human amounts', () => {
  const text = formatQuote({
    inputMint: USDC_MINT_MAINNET,
    outputMint: SOL_MINT_MAINNET,
    inAmountRaw: '1000000',
    outAmountRaw: '6900000',
    effectivePriceUsd: 144.92753623188406,
    router: 'metis',
    quotedAt: '2026-12-04T16:00:00.000Z',
    lastValidBlockHeight: 300000000,
    quoteAvailable: true,
  });
  assert.ok(text.includes('1 USDC (1000000 raw)'));
  assert.ok(text.includes('~0.0069 SOL (6900000 raw)'));
  assert.ok(text.includes('last valid block height: 300000000'));
});

test('quote-cli C9: taker-less run — live-shaped stub, 1 /order call, no taker param, no env needed', async () => {
  const live = { ...makeQuoteOrder(TAKER), transaction: null, signatureFeePayer: null };
  delete (live as Partial<typeof live>).transactionVersion;
  const { fetchFn, calls } = makeOrderFetch(live);
  const opts = parseQuoteArgs(['1', SOL_MINT_MAINNET], {});
  assert.equal(opts.taker, undefined);
  const text = await runQuote(opts, fetchFn, {});
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.includes('/order?'));
  assert.ok(!calls[0].url.includes('taker='), 'no taker query param in taker-less mode');
  assert.ok(text.includes('LIVE (quote-only, read-only)'));
  assert.ok(text.includes('1000000 raw'));
  assert.ok(!text.includes('requestId'));
});

test('quote-cli C10: with-taker + errorCode 1 Insufficient funds — rejects, 1 call, no quote text', async () => {
  const live = {
    ...makeQuoteOrder(TAKER),
    signatureFeePayer: null,
    errorCode: '1',
    errorMessage: 'Insufficient funds',
  };
  delete (live as Partial<typeof live>).transactionVersion;
  const { fetchFn, calls } = makeOrderFetch(live);
  const opts = parseQuoteArgs(['1', SOL_MINT_MAINNET], ENV_OK);
  await assert.rejects(runQuote(opts, fetchFn, ENV_OK), /errorCode.*Insufficient funds/);
  assert.equal(calls.length, 1);
});
