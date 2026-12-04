/**
 * Guardian AI v2 — Jupiter quote-only (P0 Stage C1).
 *
 * Baseline: Technical Specification v1.4 §7, §3.11 and P0 Stage C
 * Implementation Plan v1.2 (§1.2–1.3, §1.3a–1.3c).
 *
 * quoteOnly is a READ-ONLY path: it requests an unsigned order from
 * Jupiter, validates it with the same fail-closed checks as the
 * execution path, extracts quote metadata, and releases the unsigned
 * transaction reference as soon as the metadata is extracted. It
 * never signs, never submits anything, never stores the transaction,
 * and never returns it to the caller. The returned QuoteResult is a
 * distinct type from the execution type — the two can never be
 * confused by a caller.
 *
 * Money rules (G-C2): every nominal is a decimal string; conversion
 * to raw units uses integer/BigInt arithmetic only. No
 * floating-point multiplication is used anywhere on the money path.
 * The maximum nominal bound comes from config (maxQuoteNominalUsdc,
 * raw units) and is passed in as maxRaw; it is enforced for buy
 * AND sell by the same parse function (G-C5).
 *
 * Network rules (G-C6): quotes are mainnet-only. The cluster must
 * be 'mainnet-beta' and the USDC side must be the mainnet USDC mint;
 * anything else throws before any request, with no silent fallback
 * to another network or mint.
 *
 * Taker rules (G-C7): WHEN a taker is given, the forbidden-takers
 * list is a REQUIRED, non-empty parameter. A missing, empty, or
 * invalid list throws before any request; a taker that appears in
 * the list throws before any request. The list itself is built by
 * loadForbiddenTakers() from a read-only public-address source.
 * The taker itself is OPTIONAL since 2026-12-04 (live evidence):
 * Jupiter's documented quote-only mode is GET /order WITHOUT a
 * taker (transaction: null, quote data still returned). A taker-less
 * quote is strictly safer — no transaction exists at all to misuse.
 * A with-taker live quote additionally requires the taker to HOLD
 * the input token: Jupiter answers an unfunded taker with
 * errorCode 1 "Insufficient funds" (verified live 2026-12-04),
 * which this path rejects fail-closed.
 *
 * Live-shape note (verified 2026-12-04 against api.jup.ag):
 * /order is a GET endpoint with query parameters (the old
 * POST-with-JSON-body form returns HTTP 404), and live responses
 * do NOT carry `transactionVersion` or a non-null
 * `signatureFeePayer`. The quote validator below therefore does
 * NOT check those two response fields — the same protections are
 * provided by deserializing the transaction itself (version 0,
 * exactly one required signer, signer == taker, fee payer ==
 * taker) whenever a transaction is present. The execution-path
 * validator (validateOrderResponse in jupiter.ts) is deliberately
 * NOT changed: it still requires those fields, so a live execution
 * would fail closed until that path is separately aligned — live
 * execution is out of scope (dry-run only).
 */
import {
  ALLOWED_ROUTERS,
  deserializeTx,
  getOrder,
  getRequiredSigners,
  type OrderRequest,
  type OrderResponse,
} from '../solana/jupiter';
import { USDC_MINT_DEVNET, USDC_MINT_MAINNET } from '../solana/wallet';
import { AnalysisError } from './types';
import bs58 from 'bs58';

/** Fetch function type (injectable so tests never touch the network). */
export type FetchFn = typeof fetch;

/** USDC decimal places (6). */
export const USDC_DECIMALS = 6;

/** Swap direction. 'buy' = USDC → token; 'sell' = token → USDC. */
export type QuoteDirection = 'buy' | 'sell';

/**
 * Quote metadata (C1). Deliberately NOT the execution type: it has
 * no transaction, no requestId, and no signed-transaction field.
 * requestId is not stored because it is only meaningful together
 * with the unsigned transaction for the /execute endpoint, and this
 * path has no such endpoint — storing it would only open a reuse
 * path for another caller.
 */
export interface QuoteResult {
  /** Mint input (USDC for buy; token for sell). */
  inputMint: string;
  /** Mint output (token for buy; USDC for sell). */
  outputMint: string;
  /** Input amount, raw units, decimal string (no float). */
  inAmountRaw: string;
  /** Estimated output amount, raw units, decimal string. */
  outAmountRaw: string;
  /** Effective price, USD per token (buy: N / tokens out;
      sell: USDC out / tokens in). Null when it cannot be computed
      (token decimals unknown). */
  effectivePriceUsd: number | null;
  /** Price impact, ONLY when the /order response carries a valid
      numeric value. Never a mock value. */
  priceImpactPct?: number;
  /** Router used by the Meta-Aggregator (metis/dflow/okx). */
  router: string;
  /** When the quote was received (receipt time, ISO). */
  quotedAt: string;
  /** Last valid block height, when provided. */
  lastValidBlockHeight?: number;
  /** Quote available (always true for a successful result). */
  quoteAvailable: true;
}

/** Parameters for quoteOnly — the single final contract (G-C1). */
export interface QuoteOnlyParams {
  /** Mint input (USDC for buy; token for sell). */
  inputMint: string;
  /** Mint output (token for buy; USDC for sell). */
  outputMint: string;
  /** Nominal in USDC, as a DECIMAL STRING (e.g. "100", "1.5",
      "0.000001"). The only amount input. Conversion to raw units
      happens internally (§1.3a). */
  amountUsdc: string;
  /** Solana cluster the mint was validated on and the quote runs
      on. Must be 'mainnet-beta' (G-C6); anything else throws
      INVALID_CLUSTER before any request. */
  cluster: string;
  /** Swap direction. 'buy' = USDC → token (the analysis path);
      'sell' = token → USDC (function-level support, unit-tested,
      NOT wired to analyzeToken in Stage C). */
  direction: QuoteDirection;
  /** Dedicated taker address (RO-08). When given, must be a valid
      address (base58, exactly 32 bytes); otherwise throws before
      any request. Optional since 2026-12-04: omit it for Jupiter's
      documented quote-only mode (GET /order without taker returns
      transaction: null). The analysis path always passes a taker. */
  taker?: string;
  /** Addresses that must never be used as the taker (G-C7).
      REQUIRED whenever a taker is given — must not be empty, every
      entry must be a valid address (base58, exactly 32 bytes).
      Built by loadForbiddenTakers(); a missing, empty, or invalid
      list throws INVALID_TAKER_LIST before any request. Ignored
      when no taker is given (there is nothing to forbid). */
  forbiddenTakers?: string[];
  /** Jupiter API key (D-P0-2). Optional at the HTTP level (the
      header is only sent when present). Tests use a fake fetchFn
      and never need a key. */
  apiKey?: string;
  /** Fetch injection (TEST ONLY + live override). Default:
      globalThis.fetch. Tests use a fake fetchFn; no network is
      touched in tests. */
  fetchFn?: FetchFn;
  /** Token decimals (from the mint account, §1.5). Needed to
      compute effectivePriceUsd; null → effectivePriceUsd null
      (the quote is still valid, the effective price cannot be
      computed). */
  tokenDecimals: number | null;
  /** CoinGecko reference price (USD per token). Required for
      direction 'sell' (used to derive the token input amount
      from the USDC nominal, §1.3a); ignored for 'buy'. */
  referencePriceUsd?: number;
  /** Maximum nominal, in raw units (from config
      maxQuoteNominalUsdc); null/undefined = no bound enforced.
      This parameter is the channel from config into quoteOnly:
      the plan (§1.3 step 2) applies the bound inside the
      conversion, and the bound can only reach the pure function
      as an explicit argument. */
  maxRaw?: bigint | null;
}

/** True when the value is a valid base58 address (exactly 32 bytes). */
export function isValidAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    return bs58.decode(value).length === 32;
  } catch {
    return false;
  }
}

/** Decimal-string shape for a USDC nominal: no sign, no spaces, no exponent, no thousands separator. */
const USDC_NOMINAL_RE = /^(0|[1-9]\d*)(\.\d+)?$/;

/**
 * Parse a USDC nominal (decimal string) into raw units (integer
 * string). USDC = 6 decimal places. Pure, no floating-point.
 * maxRaw (optional) = maximum nominal in raw units, from config
 * maxQuoteNominalUsdc; null = undecided → no upper bound enforced.
 * Throws AnalysisError('INVALID_AMOUNT') on any invalid input.
 */
export function parseUsdcToRaw(amountUsdc: string, maxRaw?: bigint | null): string {
  if (typeof amountUsdc !== 'string' || !USDC_NOMINAL_RE.test(amountUsdc)) {
    throw new AnalysisError('INVALID_AMOUNT', `invalid USDC nominal: "${amountUsdc}"`);
  }
  const dot = amountUsdc.indexOf('.');
  const intPart = dot === -1 ? amountUsdc : amountUsdc.slice(0, dot);
  const fracPart = dot === -1 ? '' : amountUsdc.slice(dot + 1);
  if (fracPart.length > 6) {
    throw new AnalysisError(
      'INVALID_AMOUNT',
      `USDC nominal has more than 6 decimal places: "${amountUsdc}"`,
    );
  }
  const raw = BigInt(intPart) * 10n ** 6n + BigInt(fracPart.padEnd(6, '0'));
  if (raw === 0n) {
    throw new AnalysisError('INVALID_AMOUNT', `USDC nominal must be greater than zero: "${amountUsdc}"`);
  }
  if (maxRaw !== undefined && maxRaw !== null && raw > maxRaw) {
    throw new AnalysisError(
      'INVALID_AMOUNT',
      `USDC nominal exceeds the maximum quote nominal: "${amountUsdc}"`,
    );
  }
  return raw.toString();
}

/**
 * Parse a decimal number — from String(double), which may use
 * exponent notation (e.g. "1.23e-7" for a very small token price)
 * — into an exact BigInt rational { num, den } with value = num/den.
 * No floating-point is used; the only remaining uncertainty is the
 * price itself as a double, not the arithmetic above it.
 */
export function parseDecimalRational(value: number): { num: bigint; den: bigint } {
  const s = String(value);
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (m === null) {
    throw new AnalysisError('INVALID_AMOUNT', `cannot parse decimal value: "${s}"`);
  }
  const sign = m[1] === '-' ? -1n : 1n;
  const digits = BigInt(m[2] + (m[3] ?? ''));
  const fracLen = (m[3] ?? '').length;
  const exp = m[4] !== undefined ? Number(m[4]) : 0;
  const shift = exp - fracLen;
  if (shift >= 0) {
    return { num: sign * digits * 10n ** BigInt(shift), den: 1n };
  }
  return { num: sign * digits, den: 10n ** BigInt(-shift) };
}

/**
 * Derive the token input amount (raw units) from a USDC nominal
 * for direction 'sell'. Internal use by quoteOnly only.
 * maxRaw is the SAME nominal bound as buy (G-C5) — one config
 * source (maxQuoteNominalUsdc), one validation rule in
 * parseUsdcToRaw; no sell path bypasses the nominal-bound check.
 *
 * CORRECTED FORMULA (deviation from plan v1.2 §1.3a step 3,
 * documented here and in the Stage C final report — see the
 * "plan defect" finding): the plan's printed formula
 * `tokenRaw = floor(rawUsdc × 10^dec × den / num)` omits the
 * USDC-decimals divisor and is wrong by 10^6. Dimensional check:
 * rawUsdc is in micro-USDC (10^6 per USDC), so the whole-USDC
 * amount is rawUsdc / 10^6; tokens = (rawUsdc / 10^6) / price,
 * hence tokenRaw = rawUsdc × 10^dec × den / (10^6 × num).
 * With the plan's formula, deriveSellInput("100", 0.5, 9) =
 * 2×10^17 raw = 2×10^8 tokens ≈ $100,000,000 for a $100 nominal
 * — violating the very invariant step 3 states ("jumlah token
 * input tidak pernah melebihi nilai nominal"). The corrected
 * formula gives 2×10^11 raw = 200 tokens, and the Q9
 * effective-price cross-check (99 USDC out / 200 tokens in =
 * 0.495) confirms it. Plan P11's expected value
 * "200000000000000000" encodes the same 10^6 error and is
 * corrected to "200000000000" in tests/quote.test.ts.
 */
export function deriveSellInput(
  amountUsdc: string,
  referencePriceUsd: number,
  tokenDecimals: number,
  maxRaw?: bigint | null,
): string {
  const rawUsdc = parseUsdcToRaw(amountUsdc, maxRaw);
  if (!Number.isFinite(referencePriceUsd) || referencePriceUsd <= 0) {
    throw new AnalysisError(
      'REFERENCE_UNAVAILABLE',
      'sell direction requires a finite reference price greater than zero',
    );
  }
  if (!Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > 255) {
    throw new AnalysisError('INVALID_AMOUNT', `invalid token decimals: ${String(tokenDecimals)}`);
  }
  const price = parseDecimalRational(referencePriceUsd);
  // tokenRaw = floor(rawUsdc × 10^tokenDecimals × den / (10^6 × num))
  // — integer division floors, so the token input never exceeds
  // the nominal. The 10^6 divisor converts rawUsdc (micro-USDC)
  // back to whole USDC before dividing by the USD-per-token price.
  const tokenRaw =
    (BigInt(rawUsdc) * 10n ** BigInt(tokenDecimals) * price.den) / (10n ** 6n * price.num);
  if (tokenRaw === 0n) {
    throw new AnalysisError(
      'INVALID_AMOUNT',
      'USDC nominal is too small for 1 raw unit of token at the reference price',
    );
  }
  return tokenRaw.toString();
}

/**
 * Fail-closed validation of a /order response FOR THE QUOTE PATH
 * ONLY. It deliberately differs from validateOrderResponse
 * (execution path, jupiter.ts) in exactly two ways, both forced by
 * the live API shape verified 2026-12-04:
 *  - It does NOT check `transactionVersion` or `signatureFeePayer`:
 *    the live API sends neither (no transactionVersion key,
 *    signatureFeePayer null). The protections those fields gave
 *    are preserved by deserializing the transaction itself
 *    (version 0, exactly one required signer, signer == taker,
 *    fee payer == taker) whenever a transaction is present.
 *  - It accepts `transaction: null` when NO taker was given: that
 *    is Jupiter's documented quote-only mode (no transaction
 *    exists). With a taker given, a null transaction is rejected —
 *    the order cannot be validated without it.
 * Everything else is as strict as the execution checks: any
 * errorCode (including errorCode 1 "Insufficient funds" for an
 * unfunded taker), a missing/non-numeric outAmount, a router
 * outside {metis, dflow, okx}, or gasless !== false all throw.
 * Never returns a partial pass.
 */
export function validateQuoteResponse(resp: OrderResponse, taker?: string): void {
  if (resp.errorCode) {
    throw new Error(
      `Quote validation failed: errorCode present (${resp.errorCode}${resp.errorMessage ? `: ${resp.errorMessage}` : ''})`,
    );
  }
  if (
    typeof resp.outAmount !== 'string' ||
    resp.outAmount.trim() === '' ||
    !/^\d+$/.test(resp.outAmount)
  ) {
    throw new Error('Quote validation failed: outAmount is missing or not a non-negative integer string');
  }
  if (!(ALLOWED_ROUTERS as readonly string[]).includes(resp.router)) {
    throw new Error(
      `Quote validation failed: router '${resp.router}' not in {${ALLOWED_ROUTERS.join(', ')}}`,
    );
  }
  if (resp.gasless !== false) {
    throw new Error(`Quote validation failed: gasless is ${String(resp.gasless)}, expected false`);
  }
  if (resp.transaction === null || resp.transaction === undefined) {
    if (taker !== undefined) {
      throw new Error(
        'Quote validation failed: transaction is null or empty but a taker was given (the order cannot be validated without it)',
      );
    }
    return; // Taker-less quote-only mode: no transaction exists by API construction.
  }
  if (resp.transaction.trim() === '') {
    throw new Error('Quote validation failed: transaction is null or empty');
  }
  if (taker === undefined) {
    throw new Error(
      'Quote validation failed: transaction present but no taker given (the signer cannot be verified)',
    );
  }
  let tx: ReturnType<typeof deserializeTx>;
  try {
    tx = deserializeTx(resp.transaction);
  } catch (err) {
    throw new Error(`Quote validation failed: transaction not deserializable (${String(err)})`);
  }
  if (tx.version !== 0) {
    throw new Error(`Quote validation failed: deserialized transaction version is ${tx.version}, expected 0`);
  }
  const signers = getRequiredSigners(resp.transaction);
  if (signers.length !== 1) {
    throw new Error(
      `Quote validation failed: required signers is ${signers.length}, expected exactly 1`,
    );
  }
  if (signers[0] !== taker) {
    throw new Error(
      `Quote validation failed: required signer is ${signers[0]}, expected taker ${taker}`,
    );
  }
  const feePayer = tx.message.staticAccountKeys[0]?.toBase58();
  if (feePayer !== taker) {
    throw new Error(`Quote validation failed: fee payer is ${feePayer}, expected taker ${taker}`);
  }
}

/**
 * Request a quote-only order from Jupiter and extract its metadata.
 * Binding step order (§1.3): validate everything before any
 * request; convert the nominal internally; call getOrder; validate
 * the response; extract metadata; release the unsigned-transaction
 * reference; return only the QuoteResult.
 */
export async function quoteOnly(params: QuoteOnlyParams): Promise<QuoteResult> {
  // (a) Cluster must be mainnet-beta — Jupiter is mainnet-only.
  if (params.cluster !== 'mainnet-beta') {
    throw new AnalysisError(
      'INVALID_CLUSTER',
      `Jupiter quote requires cluster 'mainnet-beta', got "${params.cluster}"`,
    );
  }
  // (b) Mints must be valid addresses and the USDC side must be the
  // mainnet USDC mint. A devnet mint (or any other mint) on the USDC
  // side is rejected — never silently substituted.
  if (!isValidAddress(params.inputMint) || !isValidAddress(params.outputMint)) {
    throw new AnalysisError('INVALID_MINT', 'inputMint/outputMint must be valid base58 addresses');
  }
  const usdcSide = params.direction === 'buy' ? params.inputMint : params.outputMint;
  if (usdcSide !== USDC_MINT_MAINNET) {
    throw new AnalysisError(
      'INVALID_MINT',
      `USDC side must be ${USDC_MINT_MAINNET} for direction '${params.direction}'` +
        (usdcSide === USDC_MINT_DEVNET ? ' (devnet USDC mint is not allowed)' : ''),
    );
  }
  // (c) When a taker is given, the forbidden-takers list is
  // required and must not be empty. Without a taker there is
  // nothing to forbid, so the list is not required.
  if (params.taker !== undefined) {
    if (
      !Array.isArray(params.forbiddenTakers) ||
      params.forbiddenTakers.length === 0 ||
      !params.forbiddenTakers.every(isValidAddress)
    ) {
      throw new AnalysisError(
        'INVALID_TAKER_LIST',
        'forbiddenTakers must be a non-empty list of valid addresses',
      );
    }
    // (d) Taker must be valid and must not be in the forbidden list.
    if (!isValidAddress(params.taker)) {
      throw new AnalysisError('INVALID_TAKER', 'taker must be a valid base58 address (32 bytes)');
    }
    if (params.forbiddenTakers.includes(params.taker)) {
      throw new AnalysisError('INVALID_TAKER', 'taker is in the forbidden-takers list');
    }
  }
  // (f) Token decimals, when provided, must be a single mint-account
  // byte (0..255). For 'sell' the reference price is required and
  // the decimals are required (the input amount cannot be derived
  // without them).
  if (
    params.tokenDecimals !== null &&
    (!Number.isInteger(params.tokenDecimals) || params.tokenDecimals < 0 || params.tokenDecimals > 255)
  ) {
    throw new AnalysisError(
      'INVALID_AMOUNT',
      `tokenDecimals must be an integer in 0..255 when provided, got ${String(params.tokenDecimals)}`,
    );
  }
  if (params.direction === 'sell') {
    if (
      params.referencePriceUsd === undefined ||
      !Number.isFinite(params.referencePriceUsd) ||
      params.referencePriceUsd <= 0
    ) {
      throw new AnalysisError(
        'REFERENCE_UNAVAILABLE',
        "sell direction requires a finite referencePriceUsd greater than zero",
      );
    }
    if (params.tokenDecimals === null) {
      throw new AnalysisError('INVALID_AMOUNT', 'sell direction requires tokenDecimals');
    }
  }
  // (e) Convert the nominal to raw units internally. The same bound
  // (maxRaw) applies to buy and sell (G-C5). An unrepresentable
  // input throws here — it is never rounded or truncated silently.
  const maxRaw = params.maxRaw ?? null;
  const inAmountRaw =
    params.direction === 'buy'
      ? parseUsdcToRaw(params.amountUsdc, maxRaw)
      : deriveSellInput(
          params.amountUsdc,
          params.referencePriceUsd as number,
          params.tokenDecimals as number,
          maxRaw,
        );

  // 3. Request the order (reuse getOrder unchanged: retry 429/5xx
  // 3x, 4xx fails immediately).
  const orderReq: OrderRequest = {
    inputMint: params.inputMint,
    outputMint: params.outputMint,
    amount: inAmountRaw,
    taker: params.taker,
    slippageBps: 50,
  };
  let resp: OrderResponse | undefined = await getOrder(orderReq, {
    apiKey: params.apiKey,
    fetchFn: params.fetchFn,
  });
  // 4. Validate the response before any metadata is used.
  // Quote-path validator (see validateQuoteResponse): same
  // fail-closed checks as the execution path except the two
  // response fields the live API never sends.
  validateQuoteResponse(resp, params.taker);

  // 5. Extract metadata. priceImpactPct is carried only when the
  // response carries a valid numeric value (the typed shape has no
  // such field; the live API sends it as a STRING, e.g.
  // "-0.00024...", so numeric strings are accepted too).
  const rawImpact = (resp as unknown as { priceImpactPct?: unknown }).priceImpactPct;
  const priceImpactPct =
    typeof rawImpact === 'number' && Number.isFinite(rawImpact)
      ? rawImpact
      : typeof rawImpact === 'string' && rawImpact.trim() !== '' && Number.isFinite(Number(rawImpact))
        ? Number(rawImpact)
        : undefined;
  // 6. Effective price (USD per token), when decimals are known.
  // Buy: N / tokens out. Sell: USDC out / tokens in. Display value
  // only — the exact deviation arithmetic lives in computeDeviation.
  let effectivePriceUsd: number | null = null;
  if (params.tokenDecimals !== null) {
    const dec = 10 ** params.tokenDecimals;
    if (params.direction === 'buy') {
      const tokensOut = Number(resp.outAmount) / dec;
      if (tokensOut > 0) effectivePriceUsd = Number(inAmountRaw) / 1e6 / tokensOut;
    } else {
      const tokensIn = Number(inAmountRaw) / dec;
      if (tokensIn > 0) effectivePriceUsd = Number(resp.outAmount) / 1e6 / tokensIn;
    }
  }
  const result: QuoteResult = {
    inputMint: params.inputMint,
    outputMint: params.outputMint,
    inAmountRaw,
    outAmountRaw: resp.outAmount,
    effectivePriceUsd,
    ...(priceImpactPct !== undefined ? { priceImpactPct } : {}),
    router: resp.router,
    quotedAt: new Date().toISOString(),
    ...(resp.lastValidBlockHeight !== undefined
      ? { lastValidBlockHeight: resp.lastValidBlockHeight }
      : {}),
    quoteAvailable: true,
  };
  // 7. Release the raw response (and its unsigned transaction) as
  // soon as the metadata is extracted. This narrows the window in
  // which the bytes are reachable; it does NOT prove no in-memory
  // copy remains (see plan §6.3).
  resp = undefined;
  return result;
}
