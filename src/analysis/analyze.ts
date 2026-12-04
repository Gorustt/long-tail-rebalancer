/**
 * Guardian AI v2 — analyze_token orchestration (P0 Stage B1–B4).
 *
 * Baseline: Technical Specification v1.4 §5, §5.1, §5.2, §6.1
 * and P0 Implementation Plan v1.1 (Stage B1–B4).
 *
 * Pipeline (fail-closed at every step):
 *  1. Validate the mint (A1). Anything but VALID_MINT → DATA
 *     BELUM CUKUP, before any CoinGecko call (B1 acceptance: 0
 *     calls for an invalid mint).
 *  2. Fetch the five CoinGecko datasets (B1 wrapper: cache + quota
 *     guard). Per-source failures are recorded, never fatal.
 *  3. Critical data (token, pools) missing or stale → DATA BELUM
 *     CUKUP. Market cap null → DATA BELUM CUKUP (AD-01; FDV never
 *     substitutes). A reference price that is null, non-finite, or
 *     ≤ 0 → DATA BELUM CUKUP (G-C4). A nominal supplied without a
 *     quote → DATA BELUM CUKUP (AD-20); with a quote the Jupiter
 *     deviation is evaluated (Stage C).
 *  4. Pool table (B2), Radar evidence (B4), momentum (B3),
 *     two-layer liquidity (B2), status (B3, first-match precedence).
 *  5. Record the analysis in Analysis History (A4) with runId and
 *     the three version fields. A history-write failure is reported
 *     on the result (historyError) instead of losing the analysis.
 *
 * Never uses a Radar snapshot as a substitute for live analysis
 * (§5.3): every run fetches live (or valid cache) and records
 * fetchedAt per source. Never signs, never executes, never stores
 * keys.
 */
import { randomBytes } from 'crypto';
import type { CoinGeckoClient } from '../intelligence/coingecko';
import { SCORER_VERSION } from '../intelligence/history';
import type { Advice, ComponentResult, ConfidenceBand } from '../intelligence/types';
import { USDC_MINT_MAINNET } from '../solana/wallet';
import { validateMint, getMintDecimals, type AccountInfoReader } from './validate';
import type { Cluster } from './types';
import { fetchAnalysisData, type AnalysisDatasets } from './fetch';
import { Cache } from './cache';
import { QuotaGuard } from './quota';
import { DEFAULT_ANALYSIS_CONFIG, type AnalysisConfig } from './config';
import { buildPoolTable, type PoolTable } from './pools';
import { evaluateLiquidity, type LiquidityEvaluation } from './liquidity';
import { evaluateMomentum, type MomentumEvaluation } from './momentum';
import { decideStatus, type AnalysisStatus } from './strategies';
import { buildRadarEvidence, type RadarEvidence } from './radar-evidence';
import { appendAnalysis, defaultStateDir, type AnalysisQuote } from './history';
import { quoteOnly, type FetchFn } from './quote';
import { loadForbiddenTakers } from './forbidden-takers';
import { computeDeviation } from './deviation';
import type { Freshness } from '../intelligence/types';

export interface AnalyzeOptions {
  client: CoinGeckoClient;
  /**
   * Explicit record provenance (P0-5b). REQUIRED, no default:
   * 'live' for genuinely live analysis paths, 'fixture' for
   * test/fake paths. Never inferred from injection, source,
   * endpoint, or server mode.
   */
  origin: 'live' | 'fixture';
  /** Cluster the mint is validated on (default 'mainnet-beta'). */
  cluster?: Cluster;
  /**
   * USDC nominal for the quote, as a DECIMAL STRING (e.g. "100",
   * "1.5"). The string is passed unchanged to the quote path; the
   * conversion to raw units happens inside quoteOnly (§1.3a).
   * Supplied without quote opts → no quote is attempted and the
   * analysis is DATA BELUM CUKUP (AD-20).
   */
  amountUsdc?: string;
  /**
   * Quote options (TEST ONLY + CLI wiring). The taker must be a
   * valid address; fetchFn lets tests use a fake transport.
   * forbiddenTakers is NOT an option — analyzeToken builds it via
   * loadForbiddenTakers() (G-C7).
   */
  quote?: {
    taker: string;
    apiKey?: string;
    fetchFn?: FetchFn;
  };
  cache?: Cache;
  quotaGuard?: QuotaGuard;
  config?: AnalysisConfig;
  /** Analysis History dir (default <cwd>/state/analysis). */
  stateDir?: string;
  now?: Date;
  /** RPC reader for validateMint (tests inject a fake). */
  connection?: AccountInfoReader;
  /** Record the analysis in history (default true). */
  recordHistory?: boolean;
}

/** Structured analysis result (§5.1). */
export interface AnalysisResult {
  runId: string;
  mint: string;
  name: string | null;
  symbol: string | null;
  referencePrice: number | null;
  marketCap: number | null;
  reserveUsd: number | null;
  volumeH24: number | null;
  holderData: {
    top10SumPct: number | null;
    top1Pct: number | null;
    holderCount: number | null;
    holderTrend7dPct: number | null;
  };
  components: ComponentResult[];
  composite: number | null;
  coveragePct: number;
  confidencePct: number;
  confidenceBand: ConfidenceBand;
  /** Radar advice — evidence only, never the decision. */
  radarAdvice: Advice | null;
  status: AnalysisStatus;
  reasons: string[];
  poolTable: PoolTable;
  momentum: MomentumEvaluation;
  liquidity: LiquidityEvaluation;
  provenance: Array<{ endpoint: string; fetchedAt: string; timeSource: 'receipt'; freshness: Freshness }>;
  generatedAt: string;
  scorerVersion: string;
  analysisRuleVersion: string;
  policyVersion: string;
  flags: string[];
  missing: string[];
  /** History write failure, if the record could not be stored. */
  historyError: string | null;
  historyFile: string | null;
}

function generateRunId(generatedAt: string): string {
  return `analysis-${generatedAt}-${randomBytes(3).toString('hex')}`;
}

function emptyPoolTable(): PoolTable {
  return {
    rows: [],
    validPoolCount: 0,
    totalPoolsSeen: 0,
    combinedLiquidityUsd: null,
    sampleSizeLimitation: null,
    thinPoolCount: 0,
  };
}

/**
 * Analyze one mint. Returns the structured §5.1 result; never
 * throws for an analysis outcome (only for unexpected internal
 * errors). The status is always a Strategies decision (§6.1).
 */
export async function analyzeToken(mint: string, opts: AnalyzeOptions): Promise<AnalysisResult> {
  const now = opts.now ?? new Date();
  const generatedAt = now.toISOString();
  const runId = generateRunId(generatedAt);
  const config = opts.config ?? DEFAULT_ANALYSIS_CONFIG;
  const cluster = opts.cluster ?? 'mainnet-beta';
  const stateDir = opts.stateDir ?? defaultStateDir();
  const recordHistory = opts.recordHistory ?? true;

  const emptyMomentum: MomentumEvaluation = {
    confirmed: false,
    reason: 'not evaluated',
    poolsCounted: 0,
    poolsRising: 0,
    thinRisingExcluded: 0,
  };
  const emptyLiquidity: LiquidityEvaluation = {
    absoluteLayer: {
      status: 'undecided',
      reason: 'absolute liquidity threshold not set (RO-01) — LAYAK DIPANTAU blocked by design (AD-21)',
    },
    quoteLayer: {
      status: 'not-available',
      reason: 'Jupiter quote not attempted (mint not validated) — quote layer cannot pass',
    },
    combinedLiquidityUsd: null,
    layakDipantauBlocked: true,
    reasons: [
      'absolute liquidity threshold not set (RO-01) — LAYAK DIPANTAU blocked by design (AD-21)',
      'Jupiter quote not attempted (mint not validated) — quote layer cannot pass',
    ],
  };

  // Base result (filled in as the pipeline progresses).
  const base = {
    runId,
    mint,
    name: null as string | null,
    symbol: null as string | null,
    referencePrice: null as number | null,
    marketCap: null as number | null,
    reserveUsd: null as number | null,
    volumeH24: null as number | null,
    holderData: {
      top10SumPct: null as number | null,
      top1Pct: null as number | null,
      holderCount: null as number | null,
      holderTrend7dPct: null as number | null,
    },
    components: [] as ComponentResult[],
    composite: null as number | null,
    coveragePct: 0,
    confidencePct: 0,
    confidenceBand: 'INSUFFICIENT_DATA' as ConfidenceBand,
    radarAdvice: null as Advice | null,
    poolTable: emptyPoolTable(),
    momentum: emptyMomentum,
    liquidity: emptyLiquidity,
    provenance: [] as AnalysisResult['provenance'],
    generatedAt,
    scorerVersion: SCORER_VERSION,
    analysisRuleVersion: config.analysisRuleVersion,
    policyVersion: config.version,
    flags: [] as string[],
    missing: [] as string[],
    historyError: null as string | null,
    historyFile: null as string | null,
  };

  async function record(
    status: AnalysisStatus,
    reasons: string[],
    datasets: AnalysisDatasets | null,
    validPoolCount: number,
    failureReason?: string,
    quote?: AnalysisQuote,
  ): Promise<void> {
    if (!recordHistory) return;
    const fetchedAt = datasets?.token?.fetchedAt ?? generatedAt;
    const freshness = datasets === null ? 'missing' : datasets.freshness.token;
    try {
      const res = await appendAnalysis(
        {
          runId,
          mint,
          timestamp: generatedAt,
          source: 'coingecko-pro',
          endpoint: `/onchain/networks/solana/tokens/${mint}`,
          fetchedAt,
          freshness,
          validPoolCount,
          status,
          reasons,
          origin: opts.origin,
          scorerVersion: SCORER_VERSION,
          analysisRuleVersion: config.analysisRuleVersion,
          policyVersion: config.version,
          ...(failureReason ? { failureReason } : {}),
          ...(quote ? { quote } : {}),
        },
        { stateDir, now },
      );
      base.historyFile = res.file;
    } catch (err) {
      base.historyError = (err as Error).message;
    }
  }

  // 1. Validate first — no fetch for an invalid mint.
  const outcome = await validateMint(mint, cluster, opts.connection);
  if (outcome !== 'VALID_MINT') {
    const reasons = [`mint not validated (${outcome}) — no analysis`];
    await record('DATA BELUM CUKUP', reasons, null, 0, `mint validation: ${outcome}`);
    return {
      ...base,
      status: 'DATA BELUM CUKUP',
      reasons,
      missing: reasons,
    };
  }

  // 2. Fetch (cache + quota guard inside the wrapper).
  const datasets = await fetchAnalysisData(opts.client, mint, {
    cache: opts.cache,
    quotaGuard: opts.quotaGuard,
    now,
  });

  const token = datasets.token?.data ?? null;
  const mcapNull = token === null || token.marketCapUsd === null;
  const referencePrice = token?.priceUsd ?? null;

  // 3. Critical data: token + pools must be present and fresh.
  const criticalMissing: string[] = [];
  const criticalStale: string[] = [];
  if (datasets.token === null) criticalMissing.push('token detail (tokens/{mint})');
  else if (datasets.freshness.token !== 'fresh') criticalStale.push(`token detail (${datasets.freshness.token})`);
  if (datasets.pools === null) criticalMissing.push('token pools (tokens/{mint}/pools)');
  else if (datasets.freshness.pools !== 'fresh') criticalStale.push(`token pools (${datasets.freshness.pools})`);
  // G-C4: a present token whose reference price is null, non-finite,
  // or ≤ 0 is critical data missing — the quote deviation cannot be
  // evaluated, so the analysis is DATA BELUM CUKUP, not TUNGGU.
  if (
    token !== null &&
    (referencePrice === null || !Number.isFinite(referencePrice) || referencePrice <= 0)
  ) {
    criticalMissing.push('reference price (price_usd)');
  }

  // 4–5. Pool table, Radar evidence, momentum, liquidity, status.
  const ohlcvByPool = new Map<string, { source: string; fetchedAt: string }>();
  if (datasets.ohlcv !== null && datasets.ohlcvPoolAddress !== null) {
    ohlcvByPool.set(datasets.ohlcvPoolAddress, {
      source: `/onchain/networks/solana/pools/${datasets.ohlcvPoolAddress}/ohlcv/day`,
      fetchedAt: datasets.ohlcv.fetchedAt,
    });
  }
  const poolTable = buildPoolTable(datasets.pools?.data ?? [], config, ohlcvByPool);
  const radar: RadarEvidence = buildRadarEvidence(datasets, now.getTime());
  const momentum = evaluateMomentum({
    pools: poolTable.rows.map((r) => ({
      address: r.address,
      priceChangeH1: r.priceChangeH1,
      priceChangeH24: r.priceChangeH24,
      thin: r.thin,
    })),
    config,
  });
  // Stage C (C1b): quote attempt, buy direction only. A supplied
  // nominal without quote opts → no attempt (Stage B behavior,
  // AD-20). A failed or unavailable quote → DATA BELUM CUKUP
  // (AD-20). The forbidden-takers list is built via
  // loadForbiddenTakers() (G-C7): a throw there means the quote is
  // unavailable. The quote is attempted only when the reference
  // price is valid AND fresh — otherwise the deviation cannot be
  // evaluated and the DATA BELUM CUKUP branch (G-C4) applies.
  let quoteAvailable = false;
  let quoteDeviationBps: number | null = null;
  let deviationModeUndecided = false;
  let historyQuote: AnalysisQuote | undefined;
  const referenceValidAndFresh =
    referencePrice !== null &&
    Number.isFinite(referencePrice) &&
    referencePrice > 0 &&
    datasets.freshness.token === 'fresh';
  if (
    opts.amountUsdc !== undefined &&
    opts.quote !== undefined &&
    referenceValidAndFresh
  ) {
    try {
      const forbiddenTakers = loadForbiddenTakers();
      const tokenDecimals = await getMintDecimals(mint, cluster, opts.connection);
      const maxRaw =
        config.maxQuoteNominalUsdc !== null ? BigInt(config.maxQuoteNominalUsdc) : null;
      const quote = await quoteOnly({
        inputMint: USDC_MINT_MAINNET,
        outputMint: mint,
        amountUsdc: opts.amountUsdc,
        cluster,
        direction: 'buy',
        taker: opts.quote.taker,
        forbiddenTakers,
        apiKey: opts.quote.apiKey,
        fetchFn: opts.quote.fetchFn,
        tokenDecimals,
        maxRaw,
      });
      quoteAvailable = true;
      if (tokenDecimals !== null) {
        // Mode null → compute with the absolute fallback for the
        // arithmetic, but ignore isRedFlag: the mode is undecided,
        // so no red flag can be evaluated (TUNGGU, §2.4).
        const dev = computeDeviation({
          quote,
          referencePriceUsd: referencePrice,
          amountUsdc: opts.amountUsdc,
          direction: 'buy',
          tokenDecimals,
          mode: config.deviationMode ?? 'absolute',
          thresholdBps: config.quoteDeviationBps,
        });
        quoteDeviationBps = dev.signedBps;
        deviationModeUndecided = config.deviationMode === null;
        historyQuote = {
          deviationBps: dev.signedBps,
          referencePrice: referencePrice ?? undefined,
          quotePrice: quote.effectivePriceUsd ?? undefined,
          inputAmount: Number(opts.amountUsdc),
          deviationMode: config.deviationMode,
        };
      } else {
        // Decimals unknown → the effective price and the deviation
        // cannot be computed; the quote metadata is still recorded.
        historyQuote = {
          referencePrice: referencePrice ?? undefined,
          quotePrice: quote.effectivePriceUsd ?? undefined,
          inputAmount: Number(opts.amountUsdc),
          deviationMode: config.deviationMode,
        };
      }
    } catch {
      // Quote unavailable (forbidden takers, invalid nominal,
      // Jupiter failure, …) → DATA BELUM CUKUP via AD-20 below.
      quoteAvailable = false;
    }
  }
  const quoteUnavailableWithAmount = opts.amountUsdc !== undefined && !quoteAvailable;
  const liquidity = evaluateLiquidity({
    combinedLiquidityUsd: poolTable.combinedLiquidityUsd,
    quoteAvailable,
    config,
  });
  const thinPoolOnlyMomentum =
    momentum.thinRisingExcluded > 0 && momentum.poolsRising === 0;

  const decision = decideStatus(
    {
      mintValid: true,
      mintOutcome: outcome,
      mcapNull,
      criticalDataMissing: criticalMissing,
      criticalDataStale: criticalStale,
      quoteUnavailableWithAmount,
      quoteDeviationBps,
      deviationMode: config.deviationMode,
      deviationModeUndecided,
      momentumConfirmed: momentum.confirmed,
      momentumReason: momentum.reason,
      validPoolCount: poolTable.validPoolCount,
      thinPoolOnlyMomentum,
      liquidityAdequate: !liquidity.layakDipantauBlocked,
      liquidityReasons: liquidity.reasons,
      radarAdvice: radar.advice,
      dataConflicts: [],
    },
    config,
  );

  // Provenance: only sources whose fetch succeeded and whose data
  // was used, with their receipt times (never the cycle start).
  const provenance: AnalysisResult['provenance'] = [];
  const prov = (
    endpoint: string,
    fetched: { fetchedAt: string } | null,
    freshness: Freshness,
  ): void => {
    if (fetched !== null) {
      provenance.push({ endpoint, fetchedAt: fetched.fetchedAt, timeSource: 'receipt', freshness });
    }
  };
  prov(`/onchain/networks/solana/tokens/${mint}`, datasets.token, datasets.freshness.token);
  prov(`/onchain/networks/solana/tokens/${mint}/pools`, datasets.pools, datasets.freshness.pools);
  prov(`/onchain/networks/solana/tokens/${mint}/top_holders`, datasets.holders, datasets.freshness.holders);
  prov(`/onchain/networks/solana/tokens/${mint}/holders_chart`, datasets.chart, datasets.freshness.holders);
  if (datasets.ohlcv !== null && datasets.ohlcvPoolAddress !== null) {
    prov(
      `/onchain/networks/solana/pools/${datasets.ohlcvPoolAddress}/ohlcv/day`,
      datasets.ohlcv,
      datasets.freshness.ohlcv,
    );
  }

  const failureReason =
    decision.status === 'DATA BELUM CUKUP'
      ? decision.reasons.join('; ')
      : undefined;
  await record(
    decision.status,
    decision.reasons,
    datasets,
    poolTable.validPoolCount,
    failureReason,
    historyQuote,
  );

  return {
    ...base,
    name: token?.name ?? null,
    symbol: token?.symbol ?? null,
    referencePrice: token?.priceUsd ?? null,
    marketCap: token?.marketCapUsd ?? null,
    reserveUsd: token?.totalReserveUsd ?? null,
    volumeH24: token?.volumeH24 ?? null,
    holderData: {
      top10SumPct: radar.facts.top10SumPct,
      top1Pct: radar.facts.top1Pct,
      holderCount: radar.facts.holderCount,
      holderTrend7dPct: radar.facts.holderTrend7dPct,
    },
    components: radar.components,
    composite: radar.composite,
    coveragePct: radar.coveragePct,
    confidencePct: radar.confidencePct,
    confidenceBand: radar.confidenceBand,
    radarAdvice: radar.advice,
    status: decision.status,
    reasons: decision.reasons,
    poolTable,
    momentum,
    liquidity,
    provenance,
    flags: radar.flags,
    missing: [...radar.missing, ...datasets.errors],
  };
}
