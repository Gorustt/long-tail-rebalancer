/**
 * Guardian AI v2 — versioned analysis configuration (P0 Stage B2).
 *
 * Baseline: Technical Specification v1.4 (§3.4, §3.5, §5.2, §6.1)
 * and P0 Implementation Plan v1.1 (Stage B2, B3).
 *
 * The configuration file (config/analysis.json) holds the B-stage
 * decisions as versioned data, not hidden numbers in code:
 *  - minPools / maxPools: pool-count rules (AD-18: min 3, max 5).
 *  - thinPoolPct: THIN_POOL relative threshold (§3.5: 10%).
 *  - momentumWindowH: momentum analysis window (§3.7: 24h).
 *  - quoteDeviationBps: quote-deviation red flag (§3.6: 300 bps = 3%).
 *  - absoluteLiquidityThresholdUsd: RO-01 — null until the owner
 *    sets the evidence-based absolute threshold. Null is not a
 *    zero; it means "undecided" and the AD-21 guard blocks
 *    LAYAK DIPANTAU while it is null.
 *  - momentum.poolScope / momentum.minChangePct: RO-02 — null until
 *    the owner decides the per-pool evidence standard. Null means
 *    "undecided" and the momentum predicate fails closed while
 *    either is null.
 *
 * Note on scope: the plan's B2 config list also named the freshness
 * limits, cache TTLs, quota ceiling, and history retention. Those
 * were already implemented in Stage A as named, exported,
 * spec-cited constants (MAX_AGE_MS, CACHE_TTL_MS,
 * QUOTA_CEILING_PCT, ANALYSIS_HISTORY_RETENTION_DAYS). Duplicating
 * them here would create two sources of truth, so this file carries
 * only the B-stage decisions. The Stage A constants remain the
 * single source for those values.
 */
import * as fs from 'fs';
import bs58 from 'bs58';
import { AnalysisError } from './types';

/** Per-pool momentum evidence standard (RO-02). Null = undecided. */
export interface MomentumConfig {
  /** Minimum valid pools for confirmed momentum (AD-18: 3). */
  minPools: number;
  /** Momentum analysis window, in hours (§3.7: 24). */
  windowH: number;
  /**
   * Which pools count toward confirmation: 'top3' = the 3 largest
   * by liquidity, 'all-valid' = every valid pool. Null until RO-02.
   */
  poolScope: 'top3' | 'all-valid' | null;
  /**
   * Minimum h24 price change (percent) for one pool to count as
   * rising. Null until RO-02.
   */
  minChangePct: number | null;
}

/** Versioned analysis configuration (config/analysis.json). */
export interface AnalysisConfig {
  /** Config file version (also written as policyVersion in history). */
  version: string;
  /** Spec version whose rules are implemented (§6.1: v1.4). */
  analysisRuleVersion: string;
  /** Minimum valid pools for confirmed momentum (AD-18: 3). */
  minPools: number;
  /** Maximum pools analyzed, ranked by liquidity (§3.4: 5). */
  maxPools: number;
  /** THIN_POOL threshold, percent of combined liquidity (§3.5: 10). */
  thinPoolPct: number;
  /** Momentum analysis window, in hours (§3.7: 24). */
  momentumWindowH: number;
  /** Quote-deviation red flag, in basis points (§3.6: 300 = 3%). */
  quoteDeviationBps: number;
  /**
   * Dedicated quote-only taker address (AD-25, RO-08). Null until
   * the owner creates the address and supplies only its public
   * address. Never used for signing or execution.
   */
  jupiterTaker: string | null;
  /**
   * Deviation mode (RO-03, decided "absolute" by the owner):
   * 'absolute' flags |deviation| > threshold in either direction;
   * 'signed' flags only a worse-than-reference quote. Null means
   * undecided — a quote deviation then cannot be evaluated.
   */
  deviationMode: 'absolute' | 'signed' | null;
  /**
   * Maximum quote nominal in USDC raw units, as a canonical
   * integer string (owner decision: "5000000" = 5 USDC). Enforced
   * for buy AND sell by the nominal parser (G-C5). Null means
   * undecided — no upper bound enforced.
   */
  maxQuoteNominalUsdc: string | null;
  /**
   * Absolute minimum liquidity in USD (AD-21, RO-01). Null until
   * the owner sets the evidence-based value; null blocks
   * LAYAK DIPANTAU by design.
   */
  absoluteLiquidityThresholdUsd: number | null;
  /** Momentum predicate parameters (RO-02). */
  momentum: MomentumConfig;
}

/** Default config path, relative to the repository root. */
export const DEFAULT_CONFIG_PATH = 'config/analysis.json';

/**
 * The in-code default. It mirrors config/analysis.json exactly;
 * tests and the CLI fall back to it when no file is given. The
 * file is the versioned record; this constant is the same data in
 * code form so tests never depend on the working directory.
 */
export const DEFAULT_ANALYSIS_CONFIG: AnalysisConfig = {
  version: '1.0.0',
  analysisRuleVersion: 'v1.4',
  minPools: 3,
  maxPools: 5,
  thinPoolPct: 10,
  momentumWindowH: 24,
  quoteDeviationBps: 300,
  jupiterTaker: null,
  deviationMode: 'absolute',
  maxQuoteNominalUsdc: '5000000',
  absoluteLiquidityThresholdUsd: null,
  momentum: {
    minPools: 3,
    windowH: 24,
    poolScope: null,
    minChangePct: null,
  },
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPositiveNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isNonNegativeNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/** True when the value is a valid base58 address (exactly 32 bytes). */
function isValidAddress32(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  try {
    return bs58.decode(v).length === 32;
  } catch {
    return false;
  }
}

/**
 * True when the value is a canonical integer string greater than
 * zero (no sign, no leading zero unless the value is "0" — which
 * is then rejected by the > 0 check).
 */
function isValidMaxQuoteNominal(v: unknown): v is string {
  return typeof v === 'string' && /^(0|[1-9][0-9]*)$/.test(v) && BigInt(v) > 0n;
}

/**
 * Validate a parsed config object. Throws AnalysisError
 * (INVALID_CONFIG) naming the bad field — never silently accepts
 * a broken threshold. Used by loadAnalysisConfig and by tests.
 */
export function parseAnalysisConfig(value: unknown): AnalysisConfig {
  const fail = (field: string, why: string): never => {
    throw new AnalysisError('INVALID_CONFIG', `invalid analysis config: ${field} ${why}`);
  };
  if (!isRecord(value)) {
    throw new AnalysisError('INVALID_CONFIG', 'invalid analysis config: config must be an object');
  }
  const cfg: Record<string, unknown> = value;
  if (!isNonEmptyString(cfg.version)) fail('version', 'must be a non-empty string');
  if (!isNonEmptyString(cfg.analysisRuleVersion)) fail('analysisRuleVersion', 'must be a non-empty string');
  if (!Number.isInteger(cfg.minPools) || (cfg.minPools as number) < 1) fail('minPools', 'must be an integer >= 1');
  if (!Number.isInteger(cfg.maxPools) || (cfg.maxPools as number) < (cfg.minPools as number)) {
    fail('maxPools', 'must be an integer >= minPools');
  }
  if (!isPositiveNumber(cfg.thinPoolPct) || (cfg.thinPoolPct as number) > 100) {
    fail('thinPoolPct', 'must be a number in (0, 100]');
  }
  if (!isPositiveNumber(cfg.momentumWindowH)) fail('momentumWindowH', 'must be a number > 0');
  if (!isPositiveNumber(cfg.quoteDeviationBps)) fail('quoteDeviationBps', 'must be a number > 0');
  if (cfg.jupiterTaker !== null && !isValidAddress32(cfg.jupiterTaker)) {
    fail('jupiterTaker', 'must be null (RO-08 undecided) or a valid base58 address (32 bytes)');
  }
  if (
    cfg.deviationMode !== null &&
    cfg.deviationMode !== 'absolute' &&
    cfg.deviationMode !== 'signed'
  ) {
    fail('deviationMode', 'must be null (RO-03 undecided), "absolute", or "signed"');
  }
  if (cfg.maxQuoteNominalUsdc !== null && !isValidMaxQuoteNominal(cfg.maxQuoteNominalUsdc)) {
    fail('maxQuoteNominalUsdc', 'must be null or a canonical integer string greater than zero');
  }
  if (
    cfg.absoluteLiquidityThresholdUsd !== null &&
    !isPositiveNumber(cfg.absoluteLiquidityThresholdUsd)
  ) {
    fail('absoluteLiquidityThresholdUsd', 'must be null (RO-01 undecided) or a number > 0');
  }
  if (!isRecord(cfg.momentum)) {
    throw new AnalysisError('INVALID_CONFIG', 'invalid analysis config: momentum must be an object');
  }
  const m: Record<string, unknown> = cfg.momentum;
  if (!Number.isInteger(m.minPools) || (m.minPools as number) < 1) fail('momentum.minPools', 'must be an integer >= 1');
  if (!isPositiveNumber(m.windowH)) fail('momentum.windowH', 'must be a number > 0');
  if (m.poolScope !== null && m.poolScope !== 'top3' && m.poolScope !== 'all-valid') {
    fail('momentum.poolScope', 'must be null (RO-02 undecided), "top3", or "all-valid"');
  }
  if (m.minChangePct !== null && !isNonNegativeNumber(m.minChangePct)) {
    fail('momentum.minChangePct', 'must be null (RO-02 undecided) or a number >= 0');
  }
  return cfg as unknown as AnalysisConfig;
}

/**
 * Load and validate the analysis config from disk. Throws
 * AnalysisError (INVALID_CONFIG) when the file is missing,
 * unparseable, or fails validation. The caller decides the path;
 * the default is config/analysis.json under the working directory.
 */
export function loadAnalysisConfig(filePath: string = DEFAULT_CONFIG_PATH): AnalysisConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch {
    throw new AnalysisError('INVALID_CONFIG', `cannot read analysis config at ${filePath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AnalysisError('INVALID_CONFIG', `analysis config at ${filePath} is not valid JSON`);
  }
  return parseAnalysisConfig(parsed);
}
