/**
 * Guardian AI v2 — Stage C quote tests (Q1–Q19, P1–P16).
 *
 * Baseline: P0 Stage C Implementation Plan v1.2 §5.1, §5.1a.
 * All Jupiter traffic goes through the fake fetch in
 * tests/fake-jupiter.ts — no network is touched. Every test that
 * expects a validation failure also asserts 0 recorded /order
 * calls: validation happens BEFORE any request.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  quoteOnly,
  parseUsdcToRaw,
  deriveSellInput,
  parseDecimalRational,
  type QuoteOnlyParams,
} from '../src/analysis/quote';
import { USDC_MINT_MAINNET, USDC_MINT_DEVNET } from '../src/solana/wallet';
import {
  PLACEHOLDER_TAKER,
  GUARDIAN_WALLET_ADDRESS,
  TEST_FORBIDDEN_TAKERS,
  makeTxBase64,
  makeV1TxBase64,
  makeQuoteOrder,
  makeOrderFetch,
} from './fake-jupiter';
import { TEST_MINT } from './fake-coingecko';
import { AnalysisError } from '../src/analysis/types';

/** Predicate: the thrown error is an AnalysisError with the given code. */
function isCode(code: string) {
  return (err: unknown) => err instanceof AnalysisError && err.code === code;
}

const TAKER = PLACEHOLDER_TAKER.publicKey.toBase58();
const MAX_RAW_5_USDC = 5_000_000n;

function baseParams(over: Partial<QuoteOnlyParams> = {}): QuoteOnlyParams {
  const { fetchFn } = makeOrderFetch(makeQuoteOrder(TAKER));
  return {
    inputMint: USDC_MINT_MAINNET,
    outputMint: TEST_MINT,
    amountUsdc: '100',
    cluster: 'mainnet-beta',
    direction: 'buy',
    taker: TAKER,
    forbiddenTakers: TEST_FORBIDDEN_TAKERS,
    tokenDecimals: 9,
    fetchFn,
    ...over,
  };
}

/** Run quoteOnly with a fresh fake fetch and return the recorded calls. */
async function runWithFake(
  over: Partial<QuoteOnlyParams> = {},
  orderOverrides: Parameters<typeof makeQuoteOrder>[1] = {},
  fetchOpts: Parameters<typeof makeOrderFetch>[1] = {},
) {
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER, orderOverrides), fetchOpts);
  const params = baseParams({ fetchFn, ...over });
  return { params, calls };
}

// --- Q1: happy path buy ---

test('quote Q1: buy quote returns metadata, effective price 0.5, no tx/requestId', async () => {
  const { fetchFn, calls } = makeOrderFetch(
    makeQuoteOrder(TAKER, { priceImpactPct: 0.12 }),
  );
  const q = await quoteOnly(baseParams({ fetchFn }));
  assert.equal(q.inputMint, USDC_MINT_MAINNET);
  assert.equal(q.outputMint, TEST_MINT);
  assert.equal(q.inAmountRaw, '100000000');
  assert.equal(q.outAmountRaw, '200000000000');
  assert.equal(q.effectivePriceUsd, 0.5);
  assert.equal(q.priceImpactPct, 0.12);
  assert.equal(q.router, 'metis');
  assert.equal(q.quoteAvailable, true);
  assert.ok(!Number.isNaN(Date.parse(q.quotedAt)));
  // The result carries no unsigned transaction and no requestId.
  assert.ok(!('transaction' in q));
  assert.ok(!('requestId' in q));
  assert.ok(!('signedTransaction' in q));
  assert.ok(!('routePlan' in q));
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/swap/v2/order');
});

// --- Q2: every validateOrderResponse violation is rejected ---

test('quote Q2: all 12 validateQuoteResponse violations throw', async () => {
  // 12 cases, not the old 15: the quote validator no longer checks
  // the `transactionVersion` / `signatureFeePayer` RESPONSE fields
  // (see validateQuoteResponse) — the live API never sends them, so
  // those three old cases cannot fail live. The same attacks are
  // still caught by deserializing the transaction (version 0,
  // signer == taker, fee payer == taker); the removed cases are
  // covered by Q18 instead (a live-shaped response passes).
  const cases: { name: string; order: ReturnType<typeof makeQuoteOrder>; pattern: RegExp }[] = [
    {
      name: 'errorCode',
      order: makeQuoteOrder(TAKER, { errorCode: 'INSUFFICIENT_LIQUIDITY' }),
      pattern: /errorCode/,
    },
    {
      name: 'tx null',
      order: makeQuoteOrder(TAKER, { transaction: null }),
      pattern: /null or empty/,
    },
    {
      name: 'tx empty',
      order: makeQuoteOrder(TAKER, { transaction: '' }),
      pattern: /null or empty/,
    },
    {
      name: 'tx not deserializable',
      order: makeQuoteOrder(TAKER, { transaction: 'not-base64!!!' }),
      pattern: /not deserializable/,
    },
    {
      name: 'deserialized version 1',
      order: makeQuoteOrder(TAKER, { transaction: makeV1TxBase64(TAKER) }),
      pattern: /deserialized transaction version is 1/,
    },
    {
      name: 'gasless true',
      order: makeQuoteOrder(TAKER, { gasless: true }),
      pattern: /gasless is true/,
    },
    {
      name: 'gasless missing',
      order: makeQuoteOrder(TAKER, { gasless: undefined }),
      pattern: /gasless is undefined/,
    },
    {
      name: 'router jupiterz',
      order: makeQuoteOrder(TAKER, { router: 'jupiterz' }),
      pattern: /router 'jupiterz' not in/,
    },
    {
      name: 'router outside allowlist',
      order: makeQuoteOrder(TAKER, { router: 'unknown-router' }),
      pattern: /router 'unknown-router' not in/,
    },
    {
      name: '2 required signers',
      order: makeQuoteOrder(TAKER, {
        transaction: makeTxBase64(TAKER, [GUARDIAN_WALLET_ADDRESS]),
      }),
      pattern: /required signers is 2/,
    },
    {
      name: 'signer != taker',
      order: makeQuoteOrder(TAKER, {
        transaction: makeTxBase64(GUARDIAN_WALLET_ADDRESS),
        signatureFeePayer: TAKER,
      }),
      pattern: /required signer is/,
    },
    {
      name: 'fee payer != taker (shares the signer check)',
      order: makeQuoteOrder(TAKER, {
        transaction: makeTxBase64(GUARDIAN_WALLET_ADDRESS),
        signatureFeePayer: TAKER,
      }),
      pattern: /signer|fee payer/,
    },
  ];
  for (const c of cases) {
    const { fetchFn, calls } = makeOrderFetch(c.order);
    await assert.rejects(
      () => quoteOnly(baseParams({ fetchFn })),
      c.pattern,
      `Q2 case ${c.name} must throw`,
    );
    assert.equal(calls.length, 1, `Q2 case ${c.name}: exactly one /order call`);
  }
});

// --- Q3–Q4: retries ---

test('quote Q3: 429 then success → 2 calls, quote returned', async () => {
  const { params, calls } = await runWithFake({}, {}, { failStatuses: [429] });
  const q = await quoteOnly(params);
  assert.equal(q.quoteAvailable, true);
  assert.equal(calls.length, 2);
});

test('quote Q4: 400 → no retry, 1 call, error thrown', async () => {
  const { params, calls } = await runWithFake({}, {}, { failStatuses: [400] });
  await assert.rejects(() => quoteOnly(params), /Jupiter \/order 400/);
  assert.equal(calls.length, 1);
});

// --- Q5–Q7: taker / amount validation before any request ---

test('quote Q5: invalid taker → INVALID_TAKER, 0 calls', async () => {
  for (const badTaker of ['not-base58!!!', '1111111111111111111111111111111']) {
    const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
    await assert.rejects(
      () => quoteOnly(baseParams({ fetchFn, taker: badTaker })),
      isCode('INVALID_TAKER'),
      `taker ${badTaker} must throw INVALID_TAKER`,
    );
    assert.equal(calls.length, 0);
  }
});

test('quote Q6: taker in the forbidden list → INVALID_TAKER, 0 calls', async () => {
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  await assert.rejects(
    () => quoteOnly(baseParams({ fetchFn, taker: GUARDIAN_WALLET_ADDRESS })),
    isCode('INVALID_TAKER'),
  );
  assert.equal(calls.length, 0);
});

test('quote Q7: invalid or over-bound nominal → INVALID_AMOUNT, 0 calls', async () => {
  for (const badAmount of ['abc', '1.0000001', '-5', '0', '']) {
    const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
    await assert.rejects(
      () => quoteOnly(baseParams({ fetchFn, amountUsdc: badAmount })),
      isCode('INVALID_AMOUNT'),
      `amount ${badAmount} must throw INVALID_AMOUNT`,
    );
    assert.equal(calls.length, 0);
  }
  // Over the 5 USDC bound (maxRaw 5000000): '6' = 6,000,000 raw.
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  await assert.rejects(
    () => quoteOnly(baseParams({ fetchFn, amountUsdc: '6', maxRaw: MAX_RAW_5_USDC })),
    isCode('INVALID_AMOUNT'),
  );
  assert.equal(calls.length, 0);
});

// --- Q8: apiKey header ---

test('quote Q8: x-api-key header only when apiKey is given', async () => {
  const withKey = makeOrderFetch(makeQuoteOrder(TAKER));
  await quoteOnly(baseParams({ fetchFn: withKey.fetchFn, apiKey: 'test-key-123' }));
  assert.equal(withKey.calls[0].headers['x-api-key'], 'test-key-123');
  const withoutKey = makeOrderFetch(makeQuoteOrder(TAKER));
  await quoteOnly(baseParams({ fetchFn: withoutKey.fetchFn }));
  assert.ok(!('x-api-key' in withoutKey.calls[0].headers));
});

// --- Q9–Q10: sell + null decimals ---

test('quote Q9: sell quote derives the token input, effective price 0.495', async () => {
  const { fetchFn } = makeOrderFetch(makeQuoteOrder(TAKER, { outAmount: '99000000' }));
  const q = await quoteOnly(
    baseParams({
      fetchFn,
      direction: 'sell',
      inputMint: TEST_MINT,
      outputMint: USDC_MINT_MAINNET,
      amountUsdc: '100',
      referencePriceUsd: 0.5,
    }),
  );
  // 100 USDC at $0.50/token, 9 decimals → 200 tokens raw.
  assert.equal(q.inAmountRaw, '200000000000');
  assert.equal(q.outAmountRaw, '99000000');
  assert.equal(q.effectivePriceUsd, 0.495);
});

test('quote Q10: tokenDecimals null → quote valid, effective price null', async () => {
  const { fetchFn } = makeOrderFetch(makeQuoteOrder(TAKER));
  const q = await quoteOnly(baseParams({ fetchFn, tokenDecimals: null }));
  assert.equal(q.quoteAvailable, true);
  assert.equal(q.effectivePriceUsd, null);
});

// --- Q11: exactly one /order call ---

test('quote Q11: exactly one /order call, never /execute', async () => {
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  await quoteOnly(baseParams({ fetchFn }));
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/swap/v2/order');
  assert.ok(!calls.some((c) => c.url.includes('/execute')));
});

// --- Q12–Q15: cluster / mint validation before any request ---

test('quote Q12: devnet cluster → INVALID_CLUSTER, 0 calls', async () => {
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  await assert.rejects(
    () => quoteOnly(baseParams({ fetchFn, cluster: 'devnet' })),
    isCode('INVALID_CLUSTER'),
  );
  assert.equal(calls.length, 0);
});

test('quote Q13: buy with devnet USDC as input → INVALID_MINT, 0 calls', async () => {
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  await assert.rejects(
    () => quoteOnly(baseParams({ fetchFn, inputMint: USDC_MINT_DEVNET })),
    isCode('INVALID_MINT'),
  );
  assert.equal(calls.length, 0);
});

test('quote Q14: sell with devnet USDC as output → INVALID_MINT, 0 calls', async () => {
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  await assert.rejects(
    () =>
      quoteOnly(
        baseParams({
          fetchFn,
          direction: 'sell',
          inputMint: TEST_MINT,
          outputMint: USDC_MINT_DEVNET,
          referencePriceUsd: 0.5,
        }),
      ),
    isCode('INVALID_MINT'),
  );
  assert.equal(calls.length, 0);
});

test('quote Q15: buy with a non-USDC input mint → INVALID_MINT, 0 calls', async () => {
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  await assert.rejects(
    () => quoteOnly(baseParams({ fetchFn, inputMint: TEST_MINT })),
    isCode('INVALID_MINT'),
  );
  assert.equal(calls.length, 0);
});

// --- P1–P16: nominal parsing (exact BigInt arithmetic) ---

test('quote P1–P4: valid nominals parse to exact raw units', () => {
  assert.equal(parseUsdcToRaw('1'), '1000000');
  assert.equal(parseUsdcToRaw('1.5'), '1500000');
  assert.equal(parseUsdcToRaw('0.000001'), '1');
  assert.equal(parseUsdcToRaw('100'), '100000000');
});

test('quote P5–P8: invalid nominals throw INVALID_AMOUNT', () => {
  assert.throws(() => parseUsdcToRaw('1.0000001'), isCode('INVALID_AMOUNT'));
  assert.throws(() => parseUsdcToRaw('-5'), isCode('INVALID_AMOUNT'));
  assert.throws(() => parseUsdcToRaw('-0.000001'), isCode('INVALID_AMOUNT'));
  assert.throws(() => parseUsdcToRaw('0'), isCode('INVALID_AMOUNT'));
  assert.throws(() => parseUsdcToRaw('0.000000'), isCode('INVALID_AMOUNT'));
  for (const bad of ['abc', '1,000', ' 100', '100 ', '1e3', '0x10', '.', '1.', '.5', 'NaN', 'Infinity']) {
    assert.throws(() => parseUsdcToRaw(bad), isCode('INVALID_AMOUNT'), `nominal ${bad} must throw`);
  }
});

test('quote P9–P10: large nominal + maxRaw bound', () => {
  assert.equal(parseUsdcToRaw('1000000000'), '1000000000000000');
  assert.throws(() => parseUsdcToRaw('1.000001', 1_000_000n), isCode('INVALID_AMOUNT'));
  assert.equal(parseUsdcToRaw('1', 1_000_000n), '1000000');
});

test('quote P11: deriveSellInput exact, exponent price parsed exactly', () => {
  // 100 USDC / $0.50 per token = 200 tokens = 200 × 10^9 raw.
  // NOTE: plan v1.2 P11 states "200000000000000000" — that value
  // follows the plan §1.3a formula, which omits the 10^6
  // USDC-decimals divisor and is wrong by 10^6 (it would sell
  // 2×10^8 tokens ≈ $100M for a $100 nominal). The corrected
  // formula is documented in deriveSellInput (src/analysis/quote.ts).
  assert.equal(deriveSellInput('100', 0.5, 9), '200000000000');
  assert.deepEqual(parseDecimalRational(1.23e-7), { num: 123n, den: 1_000_000_000n });
});

test('quote P12: sell nominal too small for 1 raw unit throws', () => {
  assert.throws(() => deriveSellInput('0.000001', 1e9, 0), isCode('INVALID_AMOUNT'));
});

test('quote P13: buy at the 5 USDC max exactly succeeds', async () => {
  assert.equal(parseUsdcToRaw('5', MAX_RAW_5_USDC), '5000000');
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  const q = await quoteOnly(baseParams({ fetchFn, amountUsdc: '5', maxRaw: MAX_RAW_5_USDC }));
  assert.equal(q.inAmountRaw, '5000000');
  assert.equal(calls.length, 1);
});

test('quote P14: buy over the 5 USDC max throws before any request', async () => {
  assert.throws(() => parseUsdcToRaw('5.000001', MAX_RAW_5_USDC), isCode('INVALID_AMOUNT'));
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  await assert.rejects(
    () => quoteOnly(baseParams({ fetchFn, amountUsdc: '6', maxRaw: MAX_RAW_5_USDC })),
    isCode('INVALID_AMOUNT'),
  );
  assert.equal(calls.length, 0);
});

test('quote P15: sell at the 5 USDC max exactly succeeds', async () => {
  // 5 USDC / $0.50 per token = 10 tokens = 10 × 10^9 raw.
  assert.equal(deriveSellInput('5', 0.5, 9, MAX_RAW_5_USDC), '10000000000');
  const { fetchFn } = makeOrderFetch(makeQuoteOrder(TAKER, { outAmount: '4950000' }));
  const q = await quoteOnly(
    baseParams({
      fetchFn,
      direction: 'sell',
      inputMint: TEST_MINT,
      outputMint: USDC_MINT_MAINNET,
      amountUsdc: '5',
      referencePriceUsd: 0.5,
      maxRaw: MAX_RAW_5_USDC,
    }),
  );
  assert.equal(q.inAmountRaw, '10000000000');
  assert.equal(q.effectivePriceUsd, 0.495);
});

test('quote P16: sell over the 5 USDC max throws before any request', async () => {
  assert.throws(() => deriveSellInput('6', 0.5, 9, MAX_RAW_5_USDC), isCode('INVALID_AMOUNT'));
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  await assert.rejects(
    () =>
      quoteOnly(
        baseParams({
          fetchFn,
          direction: 'sell',
          inputMint: TEST_MINT,
          outputMint: USDC_MINT_MAINNET,
          amountUsdc: '6',
          referencePriceUsd: 0.5,
          maxRaw: MAX_RAW_5_USDC,
        }),
      ),
    isCode('INVALID_AMOUNT'),
  );
  assert.equal(calls.length, 0);
});

// --- Q16–Q18: live-shaped responses + taker-less mode (2026-12-04) ---

/**
 * Strip the fields the live API never sends (transactionVersion,
 * signatureFeePayer) from a mock order, so the fixture has exactly
 * the live shape verified 2026-12-04 against api.jup.ag.
 */
function asLiveShaped(order: ReturnType<typeof makeQuoteOrder>) {
  const { transactionVersion: _tv, signatureFeePayer: _sfp, ...rest } = order;
  return rest;
}

test('quote Q16: taker-less live-shaped response — quote returned, no tx, 1 call', async () => {
  // Live no-taker shape: transaction null, no transactionVersion,
  // signatureFeePayer null, router metis, gasless false.
  const live = { ...asLiveShaped(makeQuoteOrder(TAKER)), transaction: null, signatureFeePayer: null };
  const { fetchFn, calls } = makeOrderFetch(live);
  const q = await quoteOnly({
    inputMint: USDC_MINT_MAINNET,
    outputMint: TEST_MINT,
    amountUsdc: '100',
    cluster: 'mainnet-beta',
    direction: 'buy',
    tokenDecimals: 9,
    fetchFn,
  });
  assert.equal(q.outAmountRaw, '200000000000');
  assert.equal(q.effectivePriceUsd, 0.5);
  assert.equal(q.router, 'metis');
  assert.ok(!('transaction' in q));
  assert.ok(!('requestId' in q));
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/swap/v2/order');
  assert.ok(!calls[0].url.includes('taker='), 'no taker query param in taker-less mode');
});

test('quote Q17: taker-less response with errorCode — throws, no metadata', async () => {
  const live = {
    ...asLiveShaped(makeQuoteOrder(TAKER)),
    transaction: null,
    signatureFeePayer: null,
    errorCode: 'INSUFFICIENT_LIQUIDITY',
    errorMessage: 'no route',
  };
  const { fetchFn, calls } = makeOrderFetch(live);
  await assert.rejects(
    () =>
      quoteOnly({
        inputMint: USDC_MINT_MAINNET,
        outputMint: TEST_MINT,
        amountUsdc: '100',
        cluster: 'mainnet-beta',
        direction: 'buy',
        tokenDecimals: 9,
        fetchFn,
      }),
    /errorCode/,
  );
  assert.equal(calls.length, 1);
});

test('quote Q18: with-taker live-shaped response (no transactionVersion, fee payer null) — quote returned', async () => {
  // The live with-taker response carries a valid tx but no
  // transactionVersion key and signatureFeePayer null. The quote
  // validator must accept it: the tx itself is deserialized and
  // checked (version 0, single signer == taker, fee payer == taker).
  const live = { ...asLiveShaped(makeQuoteOrder(TAKER)), signatureFeePayer: null };
  const { fetchFn, calls } = makeOrderFetch(live);
  const q = await quoteOnly(baseParams({ fetchFn }));
  assert.equal(q.outAmountRaw, '200000000000');
  assert.equal(q.router, 'metis');
  assert.equal(calls.length, 1);
});

test('quote Q19: with-taker live response + errorCode 1 Insufficient funds — throws (unfunded taker)', async () => {
  const live = {
    ...asLiveShaped(makeQuoteOrder(TAKER)),
    signatureFeePayer: null,
    errorCode: '1',
    errorMessage: 'Insufficient funds',
  };
  const { fetchFn, calls } = makeOrderFetch(live);
  await assert.rejects(() => quoteOnly(baseParams({ fetchFn })), /errorCode/);
  assert.equal(calls.length, 1);
});
