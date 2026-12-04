/**
 * Guardian — Jupiter live quote CLI (Prioritas 2, item 2B).
 *
 * Read-only by construction: this command calls quoteOnly
 * (src/analysis/quote.ts) exactly once. quoteOnly requests one
 * unsigned order from Jupiter Swap API v2 (/order), validates it
 * fail-closed, extracts the quote metadata, and DISCARDS the
 * unsigned transaction — it never signs, never calls /execute, never
 * stores or returns the transaction. This CLI adds no execution
 * path: it takes no keypair, no secret, and no --execute flag.
 *
 * Usage:
 *   [QUOTE_TAKER=<address>] WALLET_PUBLIC_KEY=<address> \
 *     npm run quote -- [amountUsdc] [outputMint]
 *   - amountUsdc: default '1' (USDC). Max 5 (config
 *     maxQuoteNominalUsdc = 5000000 raw = $5).
 *   - outputMint: default wrapped SOL mainnet mint.
 *   - QUOTE_TAKER: optional. When set, the route is computed for
 *     that address and the forbidden-takers list (WALLET_PUBLIC_KEY)
 *     is required; a with-taker live quote additionally requires
 *     the taker to HOLD the input token (Jupiter answers an
 *     unfunded taker with errorCode 1 "Insufficient funds").
 *     When unset, Jupiter's documented quote-only mode is used
 *     (GET /order without taker, transaction: null) — no wallet
 *     of any kind is involved. WALLET_PUBLIC_KEY is then not
 *     needed either.
 *   - JUPITER_API_KEY: optional, sent only as x-api-key (D-P0-2).
 *
 * Output labels the quote LIVE (real /order response) and ESTIMATE
 * (not a guaranteed execution price). On any failure it prints
 * QUOTE_FAILED and exits 1 with no partial quote.
 */
import { quoteOnly, type QuoteResult } from './quote';
import { loadForbiddenTakers } from './forbidden-takers';
import { USDC_MINT_MAINNET } from '../solana/wallet';
import { AnalysisError } from './types';

/** Wrapped SOL mint (mainnet). The /order output for a SOL quote. */
export const SOL_MINT_MAINNET = 'So11111111111111111111111111111111111111112';
export const SOL_DECIMALS = 9;
/** Default nominal: $1 USDC. */
export const DEFAULT_AMOUNT_USDC = '1';
/** Maximum nominal, raw USDC units (config maxQuoteNominalUsdc). */
export const DEFAULT_MAX_RAW = 5_000_000n;

export interface QuoteCliOptions {
  amountUsdc: string;
  outputMint: string;
  /** Optional: when absent, the taker-less quote-only mode is used. */
  taker?: string;
  apiKey?: string;
  fetchFn?: typeof fetch;
}

export class QuoteCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuoteCliError';
  }
}

/**
 * Parse argv + env into options. Pure (no I/O, no network) so tests
 * can exercise it directly. Throws QuoteCliError on extra input;
 * deeper validation (address shape, taker list, nominal bound)
 * happens in runQuote/quoteOnly before any request.
 */
export function parseQuoteArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): QuoteCliOptions {
  if (argv.length > 2) {
    throw new QuoteCliError(
      `usage: npm run quote -- [amountUsdc] [outputMint] (got ${argv.length} arguments)`,
    );
  }
  const taker = env.QUOTE_TAKER;
  return {
    amountUsdc: argv[0] ?? DEFAULT_AMOUNT_USDC,
    outputMint: argv[1] ?? SOL_MINT_MAINNET,
    ...(taker !== undefined && taker.trim() !== '' ? { taker: taker.trim() } : {}),
    ...(env.JUPITER_API_KEY ? { apiKey: env.JUPITER_API_KEY } : {}),
  };
}

/** Human-readable amount from raw units + decimals (display only). */
function formatHuman(raw: string, decimals: number): string {
  const negative = raw.startsWith('-');
  const digits = (negative ? raw.slice(1) : raw).padStart(decimals + 1, '0');
  const intPart = digits.slice(0, -decimals);
  const fracPart = digits.slice(-decimals).replace(/0+$/, '');
  return `${negative ? '-' : ''}${intPart}${fracPart === '' ? '' : `.${fracPart}`}`;
}

/** Render a QuoteResult as labelled text. Never includes a transaction. */
export function formatQuote(q: QuoteResult): string {
  const isSol = q.outputMint === SOL_MINT_MAINNET;
  const lines: string[] = [
    'Jupiter quote — LIVE (quote-only, read-only)',
    'source: Jupiter Swap API v2 /order (one call, never /execute)',
    `input:  USDC (${q.inputMint}) ${formatHuman(q.inAmountRaw, 6)} USDC (${q.inAmountRaw} raw)`,
    isSol
      ? `output: SOL (${q.outputMint}) ~${formatHuman(q.outAmountRaw, SOL_DECIMALS)} SOL (${q.outAmountRaw} raw)`
      : `output: ${q.outputMint} (${q.outAmountRaw} raw; human amount unknown — token decimals not provided)`,
    q.effectivePriceUsd !== null
      ? `effective price: $${q.effectivePriceUsd} per token`
      : 'effective price: unknown (token decimals unknown)',
    ...(q.priceImpactPct !== undefined ? [`price impact: ${q.priceImpactPct}%`] : []),
    `router: ${q.router}`,
    `quoted at: ${q.quotedAt}`,
    ...(q.lastValidBlockHeight !== undefined
      ? [`last valid block height: ${q.lastValidBlockHeight}`]
      : []),
    'ESTIMATE — not a guaranteed execution price.',
    'No signing, no transaction sent; the unsigned transaction was discarded.',
  ];
  return lines.join('\n');
}

/**
 * Run one live quote and return its formatted text. Throws
 * AnalysisError/QuoteCliError on any failure (no partial quote).
 * The fetchFn override exists for tests only; env defaults to
 * process.env (tests pass an explicit env).
 */
export async function runQuote(
  opts: QuoteCliOptions,
  fetchFn?: typeof fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  // The forbidden-takers list is required only when a taker is
  // given (G-C7); a taker-less quote needs no wallet of any kind.
  const forbiddenTakers =
    opts.taker !== undefined ? loadForbiddenTakers(env) : undefined;
  const tokenDecimals = opts.outputMint === SOL_MINT_MAINNET ? SOL_DECIMALS : null;
  const quote = await quoteOnly({
    amountUsdc: opts.amountUsdc,
    cluster: 'mainnet-beta',
    direction: 'buy',
    inputMint: USDC_MINT_MAINNET,
    outputMint: opts.outputMint,
    ...(opts.taker !== undefined ? { taker: opts.taker } : {}),
    ...(forbiddenTakers !== undefined ? { forbiddenTakers } : {}),
    ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
    ...(fetchFn !== undefined ? { fetchFn } : {}),
    tokenDecimals,
    maxRaw: DEFAULT_MAX_RAW,
  });
  return formatQuote(quote);
}

async function main(): Promise<void> {
  try {
    const opts = parseQuoteArgs(process.argv.slice(2), process.env);
    console.log(await runQuote(opts));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = err instanceof AnalysisError ? ` (${err.code})` : '';
    console.error(`QUOTE_FAILED${code}: ${msg}`);
    process.exitCode = 1;
  }
}

/** Run as a CLI only when executed directly (importing this module from tests must not run main). */
if (require.main === module) {
  void main();
}
