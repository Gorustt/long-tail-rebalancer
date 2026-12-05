/**
 * P6 — shared backtest computation (owner 2026-12-05, methodology
 * locked in docs/flags-and-outcomes.md).
 *
 * `computeBacktest` runs the exact computation `npm run backtest`
 * prints, but returns it as structured data instead of text, so
 * the CLI script (scripts/backtest.ts) and the dashboard endpoint
 * (GET /api/backtest) can never drift apart: one function, two
 * presentations. Zero API calls, read-only over the state dir.
 *
 * The "Caught early" list (P6 hero card) is computed here too,
 * under the locked rules: a flag (not a block), full scoring,
 * outcome RUN, and not late. Light flags never enter it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { verifyFlagChain, type FlagRow } from './flags';
import {
  computeBaselines,
  computePresetMetrics,
  computeRecall,
  type BaselineMetrics,
  type OutcomeResult,
  type OutcomeRow,
  type PresetMetrics,
  type RecallMetrics,
} from './outcomes';
import { DEFAULT_RADAR_CONFIG, loadRadarConfig, type RadarConfig } from './radar-scores';
import type { UniverseRow } from './universe';
import { compareSafetyScreen, type SafetyCompare } from './safety-compare';

export const BB84_MINT = 'BB843oCDKgqZyQXiGfF5RAHF1ZYsEBQx8oxGq5dPZqHq';

/** A low-confidence Degen flag that later RUGged (the d1-v2 guard would have refused it). */
export interface LowConfidenceDegenRug {
  symbol: string;
  mint: string;
  flagId: string;
  ts: string;
  safety: number | null;
  safetyConfidence: number | null;
  opportunity: number | null;
  opportunityConfidence: number | null;
  rugAtMin: number | null;
}

/** One BB84 flag row with its outcome and Caught-early status. */
export interface Bb84Row {
  preset: string;
  kind: string;
  ts: string;
  safety: number | null;
  safetyConfidence: number | null;
  opportunity: number | null;
  opportunityConfidence: number | null;
  scoring: string;
  outcome: string;
  peakMultiple: number | null;
  late: boolean | null;
  caughtEarly: boolean;
}

/** One flag that was genuinely caught early: flagged before the 2x run, not late, full scoring. */
export interface CaughtEarlyRow {
  symbol: string;
  mint: string;
  flagId: string;
  preset: string;
  ts: string;
  leadTimeMin: number | null;
  peakMultiple: number | null;
}

/** Per-preset metrics, full (main) and light (separate), plus the RUN and RUG counts the printer shows. */
export interface BacktestPreset {
  full: PresetMetrics;
  light: PresetMetrics;
  runs: number;
  rugs: number;
}

export interface BacktestQuota {
  /** Monthly credits used so far (CoinGecko /key count), null when the counter file is absent. */
  monthUsed: number | null;
  /** True when quota-counter.json exists in the state dir (the printer reports its absence). */
  counterPresent: boolean;
  /** False when the counter file exists but is unreadable (the printer reports that). */
  counterReadable: boolean;
  monthlyLimit: number;
  flagRatePerDay: number;
  discoveryPerDay: number;
  fastTierPerDay: number;
  slowTierPerDay: number;
  checkerPerDay: number;
  projectedDaily: number;
  projectedMonthly: number;
  projectedPct: number;
  underCap: boolean;
  conservativeDaily: number;
  conservativePct: number;
}

export interface BacktestResult {
  flagRows: number;
  outcomeRows: number;
  universeRows: number;
  /** First and last flag timestamps (ISO), null when the log is empty. */
  windowStart: string | null;
  windowEnd: string | null;
  chainOk: boolean;
  latestCounts: { RUN: number; RUG: number; PENDING: number; EXPIRED: number };
  /** Checker versions of the outcome rows actually used (latest per flag). */
  checkerVersions: { version: string; n: number }[];
  presets: Record<'safe' | 'balanced' | 'degen', BacktestPreset>;
  /** p3-v1 screen replayed on the p2-v2 flags (null when the config has no screen). */
  safetyCompare: SafetyCompare | null;
  /** Flag counts per Safety scorer version, oldest first, with their time span. */
  safetyEras: { safetyVersion: string; n: number; from: string; to: string }[];
  recall: RecallMetrics;
  baselines: BaselineMetrics;
  lowConfidenceDegenRugs: LowConfidenceDegenRug[];
  bb84: Bb84Row[];
  caughtEarly: CaughtEarlyRow[];
  quota: BacktestQuota;
}

function readJsonl<T>(dir: string): T[] {
  const rows: T[] = [];
  if (!fs.existsSync(dir)) return rows;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      rows.push(JSON.parse(line) as T);
    }
  }
  return rows;
}

/**
 * Run the P5 backtest over a state dir. Reads flags, outcomes and
 * the universe; verifies the flag hash chain first. Pure: no
 * writes, no API calls. The config path is optional — when the
 * file is unreadable the compiled defaults are used (same as the
 * CLI script).
 */
export function computeBacktest(stateDir: string, configPath?: string): BacktestResult {
  let cfg: RadarConfig = DEFAULT_RADAR_CONFIG;
  const resolvedConfig = configPath ?? path.join(process.cwd(), 'config', 'radar.json');
  if (fs.existsSync(resolvedConfig)) {
    try {
      cfg = loadRadarConfig(resolvedConfig);
    } catch {
      cfg = DEFAULT_RADAR_CONFIG;
    }
  }

  const flags = readJsonl<FlagRow>(path.join(stateDir, 'flags'));
  const outcomes = readJsonl<OutcomeRow>(path.join(stateDir, 'outcomes'));
  const universe = readJsonl<UniverseRow>(path.join(stateDir, 'universe'));

  const chainOk = verifyFlagChain(flags);

  // Latest outcome per flagId (rows are append-only; the newest ts wins).
  const outcomesByFlagId = new Map<string, OutcomeResult>();
  const sortedOutcomes = [...outcomes].sort((a, b) => a.ts.localeCompare(b.ts));
  for (const row of sortedOutcomes) {
    outcomesByFlagId.set(row.flagId, {
      status: row.status,
      leadTimeMin: row.leadTimeMin,
      peakMultiple: row.peakMultiple,
      late: row.late,
      runAtMin: row.runAtMin,
      rugAtMin: row.rugAtMin,
      reason: row.reason,
    });
  }
  const latestCounts = { RUN: 0, RUG: 0, PENDING: 0, EXPIRED: 0 };
  for (const o of outcomesByFlagId.values()) latestCounts[o.status] += 1;

  // Checker version of the rows actually used (latest per flag).
  // v1 rows carry no checkerVersion; v2 rows carry 'v2' (RUG audit);
  // v3 rows carry 'v3' (RUN audit — flag-price continuity).
  const usedVersions = new Map<string, number>();
  const latestByFlag = new Map<string, OutcomeRow>();
  for (const r of sortedOutcomes) latestByFlag.set(r.flagId, r);
  for (const r of latestByFlag.values()) {
    const v = (r as { checkerVersion?: string }).checkerVersion ?? 'v1 (unversioned)';
    usedVersions.set(v, (usedVersions.get(v) ?? 0) + 1);
  }
  const checkerVersions = [...usedVersions.entries()].map(([version, n]) => ({ version, n }));

  // Per-preset metrics, full (main) and light (separate).
  const fullFlags = flags.filter((f) => (f.scoring ?? 'full') === 'full');
  const recall = computeRecall(universe, fullFlags, cfg);
  const baselines = computeBaselines(universe, fullFlags.length, cfg);
  const presets = {} as Record<'safe' | 'balanced' | 'degen', BacktestPreset>;
  for (const preset of ['safe', 'balanced', 'degen'] as const) {
    const full = computePresetMetrics(preset, flags, outcomesByFlagId, { scoring: 'full' });
    const light = computePresetMetrics(preset, flags, outcomesByFlagId, { scoring: 'light' });
    const runs = flags.filter(
      (f) =>
        f.preset === preset &&
        f.kind === 'flag' &&
        (f.scoring ?? 'full') === 'full' &&
        outcomesByFlagId.get(f.flagId)?.status === 'RUN',
    ).length;
    const rugs = flags.filter(
      (f) =>
        f.preset === preset &&
        f.kind === 'flag' &&
        (f.scoring ?? 'full') === 'full' &&
        outcomesByFlagId.get(f.flagId)?.status === 'RUG',
    ).length;
    presets[preset] = { full, light, runs, rugs };
  }

  // Low-confidence flags that passed Degen then RUG.
  const lowConfidenceDegenRugs: LowConfidenceDegenRug[] = flags
    .filter((f) => {
      const o = outcomesByFlagId.get(f.flagId);
      return (
        f.kind === 'flag' &&
        f.preset === 'degen' &&
        o?.status === 'RUG' &&
        ((f.safetyConfidence !== null && f.safetyConfidence < 50) ||
          (f.opportunityConfidence !== null && f.opportunityConfidence < 50))
      );
    })
    .map((f) => ({
      symbol: f.symbol ?? f.mint.slice(0, 8),
      mint: f.mint,
      flagId: f.flagId,
      ts: f.ts,
      safety: f.safety,
      safetyConfidence: f.safetyConfidence,
      opportunity: f.opportunity,
      opportunityConfidence: f.opportunityConfidence,
      rugAtMin: outcomesByFlagId.get(f.flagId)?.rugAtMin ?? null,
    }));

  // BB84.
  const bb84: Bb84Row[] = flags
    .filter((f) => f.mint === BB84_MINT)
    .map((f) => {
      const o = outcomesByFlagId.get(f.flagId);
      const caughtEarly =
        f.kind === 'flag' && (f.scoring ?? 'full') === 'full' && o?.status === 'RUN' && o.late === false;
      return {
        preset: f.preset,
        kind: f.kind,
        ts: f.ts,
        safety: f.safety,
        safetyConfidence: f.safetyConfidence,
        opportunity: f.opportunity,
        opportunityConfidence: f.opportunityConfidence,
        scoring: f.scoring ?? 'full',
        outcome: o?.status ?? 'none',
        peakMultiple: o?.peakMultiple ?? null,
        late: o?.late ?? null,
        caughtEarly,
      };
    });

  // Caught early (P6 hero): flagged before the 2x run, not late,
  // full scoring. Light flags and blocks never enter.
  const caughtEarly: CaughtEarlyRow[] = flags
    .filter((f) => {
      const o = outcomesByFlagId.get(f.flagId);
      return (
        f.kind === 'flag' && (f.scoring ?? 'full') === 'full' && o?.status === 'RUN' && o.late === false
      );
    })
    .map((f) => {
      const o = outcomesByFlagId.get(f.flagId);
      return {
        symbol: f.symbol ?? f.mint.slice(0, 8),
        mint: f.mint,
        flagId: f.flagId,
        preset: f.preset,
        ts: f.ts,
        leadTimeMin: o?.leadTimeMin ?? null,
        peakMultiple: o?.peakMultiple ?? null,
      };
    })
    .sort((a, b) => a.ts.localeCompare(b.ts));

  // Safety scorer eras (p2-v2 rows: 'safety-v1'; p3-v1: 'safety-v1+screen-v1').
  const eraMap = new Map<string, { safetyVersion: string; n: number; from: string; to: string }>();
  for (const f of flags) {
    const v = f.safetyVersion ?? 'safety-v1';
    const e = eraMap.get(v);
    if (!e) eraMap.set(v, { safetyVersion: v, n: 1, from: f.ts, to: f.ts });
    else {
      e.n += 1;
      if (f.ts < e.from) e.from = f.ts;
      if (f.ts > e.to) e.to = f.ts;
    }
  }
  const safetyEras = [...eraMap.values()].sort((a, b) => a.from.localeCompare(b.from));

  // Quota projection (tiered schedule + outcome checker).
  const MONTHLY_LIMIT = 500_000;
  let monthUsed: number | null = null;
  const quotaPath = path.join(stateDir, 'quota-counter.json');
  const counterPresent = fs.existsSync(quotaPath);
  let counterReadable = true;
  if (counterPresent) {
    try {
      const q = JSON.parse(fs.readFileSync(quotaPath, 'utf8')) as {
        lastKeyUsed?: number;
        used?: number;
        monthlyLimit?: number;
      };
      monthUsed = q.lastKeyUsed ?? q.used ?? null;
    } catch {
      counterReadable = false;
      monthUsed = null;
    }
  }
  // Flag rate: actual span of the log (floored at 1 hour so a fresh
  // log does not divide by minutes). The first hours include the
  // initial backlog — the first cycles flag pre-existing tokens —
  // so the measured rate is an upper bound on the steady state
  // (the 24h cooldown per token per preset throttles it later).
  const daysSpanned =
    flags.length > 1
      ? Math.max(1 / 24, (Date.parse(flags[flags.length - 1].ts) - Date.parse(flags[0].ts)) / 86_400_000)
      : 1;
  const flagRatePerDay = flags.length / daysSpanned;
  const discoveryPerDay = 6 * 144; // trending_pools 1 + new_pools 5, every 10 min
  const fastTierPerDay = 6 * 7 * 96; // 6 tokens x 7 calls, every 15 min
  const slowTierPerDay = 4 * 7 * 24; // 4 tokens x 7 calls, every 60 min
  const checkerPerDay = Math.round(flagRatePerDay * 12.5); // ~12.5 calls per flag over its 24h life
  const projectedDaily = discoveryPerDay + fastTierPerDay + slowTierPerDay + checkerPerDay;
  const projectedMonthly = projectedDaily * 30;
  const projectedPct = (projectedMonthly / MONTHLY_LIMIT) * 100;
  const checker160 = 160 * 12.5;
  const conservativeDaily = discoveryPerDay + fastTierPerDay + slowTierPerDay + checker160;
  const conservativePct = ((conservativeDaily * 30) / MONTHLY_LIMIT) * 100;

  return {
    flagRows: flags.length,
    outcomeRows: outcomes.length,
    universeRows: universe.length,
    windowStart: flags.length > 0 ? flags[0].ts : null,
    windowEnd: flags.length > 0 ? flags[flags.length - 1].ts : null,
    chainOk,
    latestCounts,
    checkerVersions,
    presets,
    safetyCompare: compareSafetyScreen(flags, outcomesByFlagId, universe, cfg),
    safetyEras,
    recall,
    baselines,
    lowConfidenceDegenRugs,
    bb84,
    caughtEarly,
    quota: {
      monthUsed,
      counterPresent,
      counterReadable,
      monthlyLimit: MONTHLY_LIMIT,
      flagRatePerDay,
      discoveryPerDay,
      fastTierPerDay,
      slowTierPerDay,
      checkerPerDay,
      projectedDaily,
      projectedMonthly,
      projectedPct,
      underCap: projectedPct < 70,
      conservativeDaily,
      conservativePct,
    },
  };
}
