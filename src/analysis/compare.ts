/**
 * Guardian AI v2 — Compare two tokens (Stage E1, E-P1-1).
 *
 * Baseline: Technical Specification v1.4 §6.1, P0 Implementation
 * Plan v1.1 (Stage E1, §4 + §9, AD-13, AD-17, AD-21), and Stage E
 * Implementation Plan §5.2 E-P1-1.
 *
 * QUALIFIES RULE (pinned from the sources above — not invented):
 * a token "qualifies" ("lolos", layak dipantau) iff its analysis
 * status is LAYAK DIPANTAU. The status is inherited verbatim from
 * analyzeToken / decideStatus (AD-17 first-match precedence:
 * DATA BELUM CUKUP → SKIP → TUNGGU → LAYAK DIPANTAU); compare()
 * never recomputes, re-ranks, or fabricates a status.
 * Consequence under the CURRENT config (AD-21 guard): RO-01
 * (absolute liquidity threshold) is undecided and RO-02 (per-pool
 * momentum evidence standard) is undecided, so LAYAK DIPANTAU is
 * unreachable by design — every honest compare() today returns
 * qualified: [] and the verdict "Belum ada satu pun yang layak
 * dipantau". If RO-01/RO-02 are decided later and a token reaches
 * LAYAK DIPANTAU, compare() lists EVERY qualifying token (0, 1,
 * or 2) — never a forced single winner.
 *
 * FAIRNESS (AD-13): both analyses receive the IDENTICAL options
 * (one client, one origin, one cluster, one amountUsdc, one quote
 * assumption, one config, one `now` = one time window, one cache,
 * one quota guard, one state dir, one RPC reader). The only
 * difference between the two calls is the mint. The amountUsdc
 * default when omitted is NO nominal for either side (amountUsdc:
 * null in the result; no quote attempted) — documented here because
 * the alternative (a default nominal without quote opts) would
 * force both sides to DATA BELUM CUKUP via AD-20 and hide the real
 * evidence differences.
 *
 * QUOTE: compare() reports quote + price impact ONLY when a quote
 * was actually taken. Whether a quote was attempted is known from
 * the inputs; whether one was obtained comes from the analysis
 * itself (liquidity.quoteLayer); the numbers (deviationBps,
 * quotePrice, inputAmount) are read back from the stored history
 * record analyzeToken just wrote — never assumed, never fabricated.
 * When no quote was taken, deviationBps/quotePrice/inputAmount are
 * null and the reason says so.
 *
 * Never signs, never executes, never stores keys. Never calls
 * analyzeToken with different parameters per side.
 */
import { analyzeToken, type AnalysisResult, type AnalyzeOptions } from './analyze';
import { DEFAULT_ANALYSIS_CONFIG, type AnalysisConfig } from './config';
import { defaultStateDir, findAnalysisByRunId, type AnalysisQuote } from './history';
import type { AnalysisStatus } from './strategies';
import type { Cluster } from './types';
import type { Cache } from './cache';
import type { QuotaGuard } from './quota';
import type { AccountInfoReader } from './validate';
import type { Advice, ConfidenceBand } from '../intelligence/types';
import type { CoinGeckoClient } from '../intelligence/coingecko';

/** Verdict when no token qualifies (P0 plan §4, E-P1-1). Exact text. */
export const NO_QUALIFIED_VERDICT = 'Belum ada satu pun yang layak dipantau';

/** Options for compare(). Every field except the mints is shared by both sides. */
export interface CompareOptions {
  client: CoinGeckoClient;
  /**
   * Explicit record provenance (P0-5b). REQUIRED, no default:
   * 'live' for genuinely live analysis paths, 'fixture' for
   * test/fake paths. Never inferred from injection, source,
   * endpoint, or server mode.
   */
  origin: 'live' | 'fixture';
  /** Cluster both mints are validated on (default 'mainnet-beta'). */
  cluster?: Cluster;
  /**
   * ONE USDC nominal for both sides, as a DECIMAL STRING (e.g.
   * "5"). Omitted = NO nominal for either side (documented
   * default): no quote is attempted for either token. A nominal
   * WITHOUT quote opts makes both sides DATA BELUM CUKUP (AD-20)
   * — that rule is inherited from analyzeToken, not worked around.
   */
  amountUsdc?: string;
  /**
   * Quote options, IDENTICAL for both sides (same shape as
   * AnalyzeOptions.quote). Passed only when a taker is configured
   * (RO-08); without it there is no quote attempt.
   */
  quote?: AnalyzeOptions['quote'];
  /** Shared cache for both analyses (optional; same instance). */
  cache?: Cache;
  /** Shared quota guard for both analyses (optional; same instance). */
  quotaGuard?: QuotaGuard;
  /** Analysis config (default DEFAULT_ANALYSIS_CONFIG). Same for both. */
  config?: AnalysisConfig;
  /** Analysis History dir (default <cwd>/state/analysis). Same for both. */
  stateDir?: string;
  /**
   * ONE timestamp = the shared time window for both analyses
   * (default: now). Both results carry this generatedAt; the
   * momentum window (config.momentumWindowH) is the same for both.
   */
  now?: Date;
  /** RPC reader for mint validation (tests inject a fake). Same for both. */
  connection?: AccountInfoReader;
  /** Record both analyses in history (default true). */
  recordHistory?: boolean;
}

/** Quote evidence for one compared side. Numbers only when a quote was taken. */
export interface CompareQuote {
  /** A quote was attempted (nominal + quote opts were supplied). */
  attempted: boolean;
  /** A quote was actually obtained (liquidity.quoteLayer passed). */
  available: boolean;
  /** Deviation of the quote from the CoinGecko reference, in bps (null when no quote). */
  deviationBps: number | null;
  /** Quoted price from Jupiter (null when no quote). */
  quotePrice: number | null;
  /** Input amount the quote was taken for (null when no quote). */
  inputAmount: number | null;
  /** Quote-layer reason, verbatim from the analysis. */
  reason: string;
}

/** One compared side: the full analysis result + its quote evidence. */
export interface CompareSide {
  mint: string;
  result: AnalysisResult;
  quote: CompareQuote;
}

/** Evidence differences between the two sides, from actual data. Null = not available. */
export interface CompareDifferences {
  liquidity: {
    aCombinedUsd: number | null;
    bCombinedUsd: number | null;
    deltaUsd: number | null;
    aValidPools: number;
    bValidPools: number;
    aThinPools: number;
    bThinPools: number;
    aBlocked: boolean;
    bBlocked: boolean;
  };
  volume: {
    aVolumeH24: number | null;
    bVolumeH24: number | null;
    delta: number | null;
  };
  market: {
    aReferencePrice: number | null;
    bReferencePrice: number | null;
    aMarketCap: number | null;
    bMarketCap: number | null;
  };
  momentum: {
    aConfirmed: boolean;
    bConfirmed: boolean;
    aPoolsCounted: number;
    bPoolsCounted: number;
    aPoolsRising: number;
    bPoolsRising: number;
    aReason: string;
    bReason: string;
  };
  risk: {
    aAdvice: Advice | null;
    bAdvice: Advice | null;
    aConfidenceBand: ConfidenceBand;
    bConfidenceBand: ConfidenceBand;
    aFlags: string[];
    bFlags: string[];
  };
  scoring: {
    aComposite: number | null;
    bComposite: number | null;
    delta: number | null;
    aCoveragePct: number;
    bCoveragePct: number;
  };
  status: {
    aStatus: AnalysisStatus;
    bStatus: AnalysisStatus;
    aReasons: string[];
    bReasons: string[];
  };
}

/** Structured comparison result. */
export interface CompareResult {
  mintA: string;
  mintB: string;
  /** Provenance of both analyses (P0-5b): 'live' or 'fixture'. */
  origin: 'live' | 'fixture';
  /** The single USDC nominal used for both sides (null = none). */
  amountUsdc: string | null;
  /** Cluster both mints were validated on. */
  cluster: Cluster;
  /** The shared time window: one `now` for both analyses. */
  window: {
    now: string;
    momentumWindowH: number;
  };
  a: CompareSide;
  b: CompareSide;
  /** Mints whose status is LAYAK DIPANTAU (0, 1, or 2 — never forced). */
  qualified: string[];
  /**
   * Verdict: NO_QUALIFIED_VERDICT when qualified is empty, else
   * "Layak dipantau: <mint>[, <mint>]" listing every qualifier.
   */
  verdict: string;
  differences: CompareDifferences;
}

/**
 * The qualifies rule (AD-17 + AD-21): a token qualifies iff its
 * analysis status is LAYAK DIPANTAU. Pure — unit-tested across all
 * four statuses, including LAYAK DIPANTAU, which the live pipeline
 * cannot reach today (RO-01/RO-02 undecided).
 */
export function qualifies(status: AnalysisStatus): boolean {
  return status === 'LAYAK DIPANTAU';
}

/**
 * Verdict from the qualified list. Empty → the exact pinned
 * string; non-empty → every qualifier listed, never a forced
 * single winner.
 */
export function compareVerdict(qualified: string[]): string {
  if (qualified.length === 0) return NO_QUALIFIED_VERDICT;
  return `Layak dipantau: ${qualified.join(', ')}`;
}

function numDelta(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return null;
  return a - b;
}

/** Build the evidence differences from the two analysis results. Pure. */
export function buildDifferences(a: AnalysisResult, b: AnalysisResult): CompareDifferences {
  return {
    liquidity: {
      aCombinedUsd: a.liquidity.combinedLiquidityUsd,
      bCombinedUsd: b.liquidity.combinedLiquidityUsd,
      deltaUsd: numDelta(a.liquidity.combinedLiquidityUsd, b.liquidity.combinedLiquidityUsd),
      aValidPools: a.poolTable.validPoolCount,
      bValidPools: b.poolTable.validPoolCount,
      aThinPools: a.poolTable.thinPoolCount,
      bThinPools: b.poolTable.thinPoolCount,
      aBlocked: a.liquidity.layakDipantauBlocked,
      bBlocked: b.liquidity.layakDipantauBlocked,
    },
    volume: {
      aVolumeH24: a.volumeH24,
      bVolumeH24: b.volumeH24,
      delta: numDelta(a.volumeH24, b.volumeH24),
    },
    market: {
      aReferencePrice: a.referencePrice,
      bReferencePrice: b.referencePrice,
      aMarketCap: a.marketCap,
      bMarketCap: b.marketCap,
    },
    momentum: {
      aConfirmed: a.momentum.confirmed,
      bConfirmed: b.momentum.confirmed,
      aPoolsCounted: a.momentum.poolsCounted,
      bPoolsCounted: b.momentum.poolsCounted,
      aPoolsRising: a.momentum.poolsRising,
      bPoolsRising: b.momentum.poolsRising,
      aReason: a.momentum.reason,
      bReason: b.momentum.reason,
    },
    risk: {
      aAdvice: a.radarAdvice,
      bAdvice: b.radarAdvice,
      aConfidenceBand: a.confidenceBand,
      bConfidenceBand: b.confidenceBand,
      aFlags: [...a.flags],
      bFlags: [...b.flags],
    },
    scoring: {
      aComposite: a.composite,
      bComposite: b.composite,
      delta: numDelta(a.composite, b.composite),
      aCoveragePct: a.coveragePct,
      bCoveragePct: b.coveragePct,
    },
    status: {
      aStatus: a.status,
      bStatus: b.status,
      aReasons: [...a.reasons],
      bReasons: [...b.reasons],
    },
  };
}

/**
 * Read the quote metadata analyzeToken recorded for one run, or
 * null when history is disabled, the record is missing, or no
 * quote was taken. Never throws for a quote lookup.
 */
function storedQuote(analysisDir: string, runId: string): AnalysisQuote | null {
  try {
    return findAnalysisByRunId(analysisDir, runId)?.quote ?? null;
  } catch {
    return null;
  }
}

function buildQuote(
  result: AnalysisResult,
  attempted: boolean,
  analysisDir: string,
  recordHistory: boolean,
): CompareQuote {
  const stored = recordHistory ? storedQuote(analysisDir, result.runId) : null;
  return {
    attempted,
    available: result.liquidity.quoteLayer.status === 'pass',
    deviationBps: stored?.deviationBps ?? null,
    quotePrice: stored?.quotePrice ?? null,
    inputAmount: stored?.inputAmount ?? null,
    reason: result.liquidity.quoteLayer.reason,
  };
}

/**
 * Compare two tokens fairly: both are analyzed with the IDENTICAL
 * options (one client, one origin, one cluster, one amountUsdc,
 * one quote assumption, one config, one `now`, one cache, one
 * quota guard, one state dir, one RPC reader). The two analyses
 * run SEQUENTIALLY (A then B) so history appends and quota
 * counting stay deterministic. Statuses are inherited from
 * analyzeToken — never recomputed, never ranked, never forced.
 * Insufficient data and analysis failures stay explicit on their
 * side (DATA BELUM CUKUP + failure reason), never converted into
 * a success.
 */
export async function compare(
  mintA: string,
  mintB: string,
  opts: CompareOptions,
): Promise<CompareResult> {
  const config = opts.config ?? DEFAULT_ANALYSIS_CONFIG;
  const cluster = opts.cluster ?? 'mainnet-beta';
  // ONE timestamp for both analyses = the shared time window.
  const now = opts.now ?? new Date();
  const stateDir = opts.stateDir ?? defaultStateDir();
  const recordHistory = opts.recordHistory ?? true;
  const amountUsdc = opts.amountUsdc ?? undefined;
  const quoteAttempted = amountUsdc !== undefined && opts.quote !== undefined;

  // Identical options for both calls — only the mint differs.
  const shared = {
    client: opts.client,
    origin: opts.origin,
    cluster,
    amountUsdc,
    quote: opts.quote,
    cache: opts.cache,
    quotaGuard: opts.quotaGuard,
    config,
    stateDir,
    now,
    connection: opts.connection,
    recordHistory,
  };
  const resultA = await analyzeToken(mintA, shared);
  const resultB = await analyzeToken(mintB, shared);

  const qualified: string[] = [];
  if (qualifies(resultA.status)) qualified.push(mintA);
  if (qualifies(resultB.status)) qualified.push(mintB);

  return {
    mintA,
    mintB,
    origin: opts.origin,
    amountUsdc: amountUsdc ?? null,
    cluster,
    window: {
      now: now.toISOString(),
      momentumWindowH: config.momentumWindowH,
    },
    a: {
      mint: mintA,
      result: resultA,
      quote: buildQuote(resultA, quoteAttempted, stateDir, recordHistory),
    },
    b: {
      mint: mintB,
      result: resultB,
      quote: buildQuote(resultB, quoteAttempted, stateDir, recordHistory),
    },
    qualified,
    verdict: compareVerdict(qualified),
    differences: buildDifferences(resultA, resultB),
  };
}
