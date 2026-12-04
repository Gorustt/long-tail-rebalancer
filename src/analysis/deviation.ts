/**
 * Guardian AI v2 — quote deviation (P0 Stage C2).
 *
 * Baseline: Technical Specification v1.4 §7 (AD-19) and P0 Stage C
 * Implementation Plan v1.2 §2.1–2.3.
 *
 * computeDeviation compares the Jupiter-quoted output against the
 * CoinGecko-reference output, in basis points, with exact BigInt
 * rational arithmetic — no floating-point anywhere on this path.
 * The threshold is an explicit parameter (from config
 * quoteDeviationBps): the function never hardcodes 300.
 *
 * Definitions (§2.2) — deviation is defined on OUTPUT VALUE, not
 * on price, so negative always means "worse for the user" in both
 * directions:
 * - Buy (USDC → token): reference output (token) = N / P_ref;
 *   quoted output (token) = outAmountRaw / 10^tokenDecimals.
 * - Sell (token → USDC): the reference output is computed from
 *   the tokens ACTUALLY SENT (quote.inAmountRaw), not from the
 *   nominal: referenceOutput = (inAmountRaw / 10^dec) × P_ref;
 *   quoted output (USDC) = outAmountRaw / 10^6.
 *
 * Deviation modes (RO-03, decided "absolute" by the owner):
 * - 'absolute': a red flag when |signedBps| > threshold (a move in
 *   EITHER direction beyond the threshold is a critical red flag).
 * - 'signed': a red flag only when signedBps < -threshold (the
 *   quote is worse than the reference by more than the threshold).
 * The caller decides what a null mode means (analyzeToken treats
 * it as "cannot be evaluated" → TUNGGU, never SKIP).
 */
import { AnalysisError } from './types';
import {
  deriveSellInput,
  parseDecimalRational,
  USDC_DECIMALS,
  type QuoteDirection,
  type QuoteResult,
} from './quote';

/** Deviation mode (RO-03). Null in config means undecided. */
export type DeviationMode = 'absolute' | 'signed';

/** Input for computeDeviation (plan §2.3, plus thresholdBps). */
export interface DeviationInput {
  /** Result of a successful quoteOnly (C1). */
  quote: QuoteResult;
  /** CoinGecko reference price (USD per token). Null, zero,
      negative, or non-finite → REFERENCE_UNAVAILABLE. */
  referencePriceUsd: number | null;
  /** Nominal, USDC — decimal string (same contract as §1.3). */
  amountUsdc: string;
  /** Swap direction the quote was taken for. */
  direction: QuoteDirection;
  /** Token decimals. A required input (not optional): when the
      caller does not know the decimals, it must not call this
      function (deviation unevaluable, §2.4). */
  tokenDecimals: number;
  /** Deviation mode the red flag is evaluated under. */
  mode: DeviationMode;
  /** Red-flag threshold in basis points, from config
      quoteDeviationBps (300 = 3%). An explicit parameter — never
      hardcoded inside this function. */
  thresholdBps: number;
}

/** Result of computeDeviation (plan §2.3). */
export interface DeviationResult {
  /** Signed deviation in basis points (quoted − reference) /
      reference × 10000, rounded half-up. Negative = the quote is
      worse than the reference (fewer tokens out on buy, fewer USDC
      out on sell). */
  signedBps: number;
  /** Absolute deviation in basis points. */
  absoluteBps: number;
  /** The mode the red flag was evaluated under. */
  mode: DeviationMode;
  /** True when the deviation is a critical red flag under the
      given mode and threshold. */
  isRedFlag: boolean;
  /** Reference output, human units (tokens on buy, USDC on sell),
      for audit only. */
  referenceOutput: number;
  /** Quoted output, human units (tokens on buy, USDC on sell),
      for audit only. */
  quotedOutput: number;
}

/**
 * Floor division for BigInt (the `/` operator truncates toward
 * zero; floor division rounds toward −∞). The divisor must be
 * positive.
 */
function divFloor(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  if (r !== 0n && ((r < 0n) !== (b < 0n))) return q - 1n;
  return q;
}

/**
 * Round-half-up of (num / den) × 10000 to an integer, in exact
 * BigInt arithmetic: floor(x × 10000 + 1/2). The denominator must
 * be positive.
 */
function roundHalfUpBps(num: bigint, den: bigint): number {
  return Number(divFloor(2n * num * 10_000n + den, 2n * den));
}

/** Parse a raw-unit amount string into a non-negative BigInt. */
function parseRaw(value: string, field: string): bigint {
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    throw new AnalysisError('INVALID_AMOUNT', `${field} must be an integer string`);
  }
  if (parsed < 0n) {
    throw new AnalysisError('INVALID_AMOUNT', `${field} must not be negative`);
  }
  return parsed;
}

/**
 * Compute the signed and absolute deviation between a quoted
 * output and a reference output, in basis points.
 *
 * The comparison is done on exact BigInt rationals: the quoted
 * output (qn/qd) and the reference output (rn/rd) are combined
 * as signedBps = round-half-up((qn·rd − rn·qd) / (rn·qd) × 10000).
 * A zero reference output throws (division by zero) — an
 * uncomputable deviation is never represented as 0 bps.
 */
export function computeDeviation(input: DeviationInput): DeviationResult {
  if (
    input.referencePriceUsd === null ||
    !Number.isFinite(input.referencePriceUsd) ||
    input.referencePriceUsd <= 0
  ) {
    throw new AnalysisError(
      'REFERENCE_UNAVAILABLE',
      'computeDeviation requires a finite referencePriceUsd greater than zero',
    );
  }
  if (
    !Number.isInteger(input.tokenDecimals) ||
    input.tokenDecimals < 0 ||
    input.tokenDecimals > 255
  ) {
    throw new AnalysisError(
      'INVALID_AMOUNT',
      `tokenDecimals must be an integer in 0..255, got ${String(input.tokenDecimals)}`,
    );
  }
  const price = parseDecimalRational(input.referencePriceUsd);
  const dec = 10n ** BigInt(input.tokenDecimals);
  // Quoted and reference outputs as exact rationals (qn/qd, rn/rd).
  let qn: bigint;
  let qd = 1n;
  let rn: bigint;
  let rd = 1n;
  let referenceOutput: number;
  let quotedOutput: number;
  if (input.direction === 'buy') {
    // Reference output (token raw) = the tokens N USDC buys at the
    // reference price — exactly deriveSellInput's derivation.
    const refRaw = BigInt(
      deriveSellInput(input.amountUsdc, input.referencePriceUsd, input.tokenDecimals),
    );
    qn = parseRaw(input.quote.outAmountRaw, 'quote.outAmountRaw');
    rn = refRaw;
    referenceOutput = Number(rn) / Number(dec);
    quotedOutput = Number(qn) / Number(dec);
  } else {
    // Reference output (USDC) from the tokens actually sent:
    // (inAmountRaw / 10^dec) × P_ref, as the rational
    // (inAmountRaw × num) / (den × 10^dec) — in WHOLE USDC.
    // The quoted output must be in the same units: outAmountRaw
    // is in raw USDC, so its denominator is 10^USDC_DECIMALS.
    const inRaw = parseRaw(input.quote.inAmountRaw, 'quote.inAmountRaw');
    qn = parseRaw(input.quote.outAmountRaw, 'quote.outAmountRaw');
    qd = 10n ** BigInt(USDC_DECIMALS);
    rn = inRaw * price.num;
    rd = price.den * dec;
    referenceOutput = Number(rn) / Number(rd);
    quotedOutput = Number(qn) / Number(qd);
  }
  if (rn <= 0n) {
    throw new AnalysisError('INVALID_AMOUNT', 'reference output must be greater than zero');
  }
  const signedBps = roundHalfUpBps(qn * rd - rn * qd, rn * qd);
  const absoluteBps = Math.abs(signedBps);
  const isRedFlag =
    input.mode === 'absolute'
      ? absoluteBps > input.thresholdBps
      : signedBps < -input.thresholdBps;
  return {
    signedBps,
    absoluteBps,
    mode: input.mode,
    isRedFlag,
    referenceOutput,
    quotedOutput,
  };
}
