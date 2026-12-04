/**
 * Outcome evaluator + checker (P2-4) — honest metrics for "Caught early".
 *
 * Locked definitions (config/radar.json `outcomes`, docs/flags-and-outcomes.md):
 *  - RUN  = price reaches 2x the flag price within 24h, with pool
 *    liquidity staying >= minLiquidityUsd.
 *  - LEAD TIME = first time price reaches 1.5x the flag price, minus
 *    the flag time. "late" = the token already rose >= 50% in the
 *    hour before the flag.
 *  - RUG  = within 6h after a flag/block, price falls >= 80% OR
 *    liquidity falls >= 70%.
 *  - Source: CoinGecko pool OHLCV, 15-min candles (minute candles
 *    cannot cover 24h in one call — probed live 2026-12-05), only for
 *    flagged/blocked tokens, checked every 15 min for 24h. For a
 *    bonding-curve token the checker follows the migrated pool after
 *    graduation.
 *
 * No-lookahead rule (enforced by construction + a unit test): the
 * evaluator only ever sees candles AT/AFTER the flag time for the
 * outcome, and candles BEFORE it only for the "late" check. Features
 * are never computed from post-flag data.
 */
import { OhlcvCandle, fetchToken, fetchTokenPools, fetchPoolOhlcv } from './fetch';
import { FlagRow, readFlagRows } from './flags';
import { RadarConfig } from './radar-scores';
import { UniverseRow } from './universe';
import * as fs from 'fs';
import * as path from 'path';
import { CoinGeckoClient } from './coingecko';

export type OutcomeStatus = 'RUN' | 'RUG' | 'PENDING' | 'EXPIRED';

export interface OutcomeResult {
  status: OutcomeStatus;
  /** Minutes from the flag to the first price >= 1.5x (null when never reached). */
  leadTimeMin: number | null;
  /** Highest price reached within the window, as a multiple of the flag price. */
  peakMultiple: number | null;
  /** True when the token already rose >= 50% in the hour before the flag. */
  late: boolean;
  /** Minutes from the flag to the first RUN crossing (null when never). */
  runAtMin: number | null;
  /** Minutes from the flag to the first RUG crossing (null when never). */
  rugAtMin: number | null;
  reason: string;
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

/**
 * Pure outcome evaluation. `candles` must be 15-min candles sorted by
 * ts ascending and may cover before AND after the flag; the function
 * splits them at the flag time itself (no lookahead: the outcome only
 * uses candles at/after the flag; "late" only uses the hour before).
 */
export function evaluateOutcome(
  flag: FlagRow,
  candles: OhlcvCandle[],
  liquidityMinUsd: number | null,
  cfg: RadarConfig,
  nowMs: number,
): OutcomeResult {
  const o = cfg.outcomes;
  const flagPrice = flag.priceUsd;
  const flagTs = Date.parse(flag.ts);
  if (flagPrice === null || flagPrice <= 0 || !Number.isFinite(flagTs)) {
    return { status: 'PENDING', leadTimeMin: null, peakMultiple: null, late: false, runAtMin: null, rugAtMin: null, reason: 'flag price missing' };
  }
  const after = candles.filter((c) => c.ts * 1000 >= flagTs).sort((a, b) => a.ts - b.ts);
  const before = candles.filter((c) => c.ts * 1000 < flagTs).sort((a, b) => a.ts - b.ts);
  // "late": the price 1h before the flag vs the flag price.
  let late = false;
  const oneHourBefore = flagTs - o.latePreRiseHours * 3_600_000;
  const ref = [...before].reverse().find((c) => c.ts * 1000 <= oneHourBefore + 900_000);
  if (ref && ref.close > 0 && flagPrice / ref.close >= 1 + o.latePreRisePct / 100) late = true;

  const runWindowMs = o.runWindowHours * 3_600_000;
  const rugWindowMs = o.rugWindowHours * 3_600_000;
  let peakMultiple: number | null = null;
  let leadTimeMin: number | null = null;
  let runAtMin: number | null = null;
  let rugAtMin: number | null = null;
  for (const c of after) {
    const tMin = (c.ts * 1000 - flagTs) / 60000;
    if (tMin > o.runWindowHours * 60) break;
    const mult = c.high / flagPrice;
    if (peakMultiple === null || mult > peakMultiple) peakMultiple = round1(mult);
    if (leadTimeMin === null && c.high >= flagPrice * o.leadMultiple) leadTimeMin = Math.round(tMin);
    if (runAtMin === null && c.high >= flagPrice * o.runMultiple) {
      const liqOk =
        liquidityMinUsd === null || liquidityMinUsd >= o.minLiquidityUsd;
      if (liqOk) runAtMin = Math.round(tMin);
    }
    if (rugAtMin === null && tMin <= o.rugWindowHours * 60) {
      const priceRug = c.close <= flagPrice * (1 - o.rugPriceDropPct / 100);
      const liqRug =
        flag.liquidityUsd !== null &&
        liquidityMinUsd !== null &&
        liquidityMinUsd <= flag.liquidityUsd * (1 - o.rugLiquidityDropPct / 100);
      if (priceRug || liqRug) rugAtMin = Math.round(tMin);
    }
  }
  void runWindowMs;
  void rugWindowMs;
  // The first event wins (a pump-then-rug is a RUN — the trader could exit at take-profit).
  if (runAtMin !== null && (rugAtMin === null || runAtMin <= rugAtMin)) {
    return { status: 'RUN', leadTimeMin, peakMultiple, late, runAtMin, rugAtMin, reason: `price reached ${o.runMultiple}x at +${runAtMin} min` };
  }
  if (rugAtMin !== null) {
    return { status: 'RUG', leadTimeMin, peakMultiple, late, runAtMin, rugAtMin, reason: `rug within ${o.rugWindowHours}h at +${rugAtMin} min` };
  }
  const windowOver = nowMs - flagTs > runWindowMs;
  return {
    status: windowOver ? 'EXPIRED' : 'PENDING',
    leadTimeMin,
    peakMultiple,
    late,
    runAtMin,
    rugAtMin,
    reason: windowOver ? '24h window passed without a 2x' : 'still inside the 24h window',
  };
}

// ---------------------------------------------------------------------------
// Outcome checker (live, async) — runs after each radar cycle, only for
// open flags/blocks (no outcome row yet, inside the 24h window, older
// than one check interval). Costs 2-3 CoinGecko calls per open flag:
// token (migration follow) + 15-min OHLCV + pools (fresh reserve).
// Zero calls when no flag is open.
// ---------------------------------------------------------------------------

export interface OutcomeRow {
  flagId: string;
  ts: string;
  status: OutcomeStatus;
  leadTimeMin: number | null;
  peakMultiple: number | null;
  late: boolean;
  runAtMin: number | null;
  rugAtMin: number | null;
  reason: string;
  pool: string | null;
  liquidityMinUsd: number | null;
  candlesChecked: number;
}

export function outcomesRowsPath(stateDir: string, ts: string): string {
  const day = new Date(ts).toISOString().slice(0, 10);
  return path.join(stateDir, 'outcomes', `${day}.jsonl`);
}

function readOutcomeRows(stateDir: string, fromMs: number, toMs: number): OutcomeRow[] {
  const rows: OutcomeRow[] = [];
  const startDay = new Date(fromMs).toISOString().slice(0, 10);
  const endDay = new Date(toMs).toISOString().slice(0, 10);
  const days: string[] = [startDay];
  if (endDay !== startDay) days.push(endDay);
  for (const day of days) {
    const filePath = path.join(stateDir, 'outcomes', `${day}.jsonl`);
    if (!fs.existsSync(filePath)) continue;
    for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as OutcomeRow;
        const t = Date.parse(row.ts);
        if (Number.isFinite(t) && t >= fromMs && t <= toMs) rows.push(row);
      } catch {
        // Skip a malformed line.
      }
    }
  }
  return rows;
}

/**
 * Check the open flags/blocks and append one outcome row per checked
 * flag. Returns what was checked. Never throws for a single flag's
 * fetch failure (that flag is skipped and retried next cycle).
 */
export async function checkOpenOutcomes(
  client: CoinGeckoClient,
  stateDir: string,
  cfg: RadarConfig,
  nowMs: number,
): Promise<{ checked: number; outcomes: OutcomeRow[] }> {
  const nowIso = new Date(nowMs).toISOString();
  const windowMs = cfg.outcomes.runWindowHours * 3_600_000;
  const intervalMs = cfg.outcomes.checkIntervalMinutes * 60_000;
  const flags = readFlagRows(stateDir, nowMs - windowMs - 3_600_000, nowMs);
  const existing = readOutcomeRows(stateDir, nowMs - windowMs - 3_600_000, nowMs);
  const decided = new Map<string, OutcomeRow>();
  for (const r of existing) {
    const prev = decided.get(r.flagId);
    if (!prev || r.ts > prev.ts) decided.set(r.flagId, r);
  }
  const open = flags.filter((f) => {
    const flagTs = Date.parse(f.ts);
    if (!Number.isFinite(flagTs)) return false;
    if (nowMs - flagTs < intervalMs) return false; // too young to judge
    if (nowMs - flagTs > windowMs) return false; // window passed
    const last = decided.get(f.flagId);
    if (last && (last.status === 'RUN' || last.status === 'RUG' || last.status === 'EXPIRED')) return false;
    return true;
  });
  const outcomes: OutcomeRow[] = [];
  for (const flag of open) {
    try {
      const outcome = await checkOneOutcome(client, stateDir, flag, cfg, nowMs);
      if (outcome) outcomes.push(outcome);
    } catch {
      // One flag's failure never fails the cycle — retried next cycle.
    }
  }
  if (outcomes.length > 0) {
    const filePath = outcomesRowsPath(stateDir, nowIso);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, outcomes.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  }
  return { checked: outcomes.length, outcomes };
}

async function checkOneOutcome(
  client: CoinGeckoClient,
  stateDir: string,
  flag: FlagRow,
  cfg: RadarConfig,
  nowMs: number,
): Promise<OutcomeRow | null> {
  const nowIso = new Date(nowMs).toISOString();
  // Follow the migrated pool: a bonding-curve token that graduated
  // has its price on the destination pool, not the curve pool.
  let pool = flag.pool;
  if (flag.phase === 'bonding-curve') {
    try {
      const token = await fetchToken(client, flag.mint);
      const migrated = token.data.launchpad?.migratedPoolAddress ?? null;
      if (token.data.launchpad?.completed === true && migrated) pool = migrated;
    } catch {
      // Keep the flag's pool on a fetch failure.
    }
  }
  if (!pool) return null;
  const ohlcv = await fetchPoolOhlcv(client, pool, {
    timeframe: 'minute',
    aggregate: cfg.outcomes.ohlcvAggregateMinutes,
    limit: cfg.outcomes.ohlcvLimit,
  });
  // Fresh reserve for the RUG liquidity check (minimum observed is
  // tracked across checks by the evaluator reading the outcome rows).
  let liquidityMinUsd: number | null = null;
  try {
    const pools = await fetchTokenPools(client, flag.mint);
    const p = pools.data.find((x) => x.address === pool) ?? pools.data[0];
    liquidityMinUsd = p?.reserveUsd ?? null;
  } catch {
    liquidityMinUsd = null;
  }
  // The minimum liquidity across all checks so far (for the RUN
  // liquidity rule): the previous outcome rows carry it.
  const previous = readOutcomeRows(stateDir, Date.parse(flag.ts), nowMs);
  const prevMin = previous
    .filter((r) => r.flagId === flag.flagId && r.liquidityMinUsd !== null)
    .map((r) => r.liquidityMinUsd as number);
  if (liquidityMinUsd !== null) prevMin.push(liquidityMinUsd);
  const minLiquidity = prevMin.length > 0 ? Math.min(...prevMin) : null;
  const result = evaluateOutcome(flag, ohlcv.data.candles, minLiquidity, cfg, nowMs);
  return {
    flagId: flag.flagId,
    ts: nowIso,
    status: result.status,
    leadTimeMin: result.leadTimeMin,
    peakMultiple: result.peakMultiple,
    late: result.late,
    runAtMin: result.runAtMin,
    rugAtMin: result.rugAtMin,
    reason: result.reason,
    pool,
    liquidityMinUsd: minLiquidity,
    candlesChecked: ohlcv.data.candles.length,
  };
}

export interface PresetMetrics {
  preset: string;
  nFlags: number;
  nResolved: number;
  precision: number | null;
  medianLeadMin: number | null;
  pctLate: number | null;
  rugsAvoided: number;
  falseBlocks: number;
  /** precision split by safety-confidence bucket (high >=80, mid 50-80, low <50). */
  byConfidence: { bucket: string; n: number; precision: number | null }[];
}

export interface RecallMetrics {
  universeRuns: number;
  flaggedFirst: number;
  recall: number | null;
}

export interface BaselineMetrics {
  randomPrecision: number | null;
  randomN: number;
  trendingPrecision: number | null;
  trendingN: number;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : Math.round(((s[mid - 1] + s[mid]) / 2) * 10) / 10;
}

function precisionOf(outcomes: OutcomeResult[]): number | null {
  const resolved = outcomes.filter((o) => o.status === 'RUN' || o.status === 'EXPIRED' || o.status === 'RUG');
  if (resolved.length === 0) return null;
  const runs = resolved.filter((o) => o.status === 'RUN').length;
  return Math.round((runs / resolved.length) * 1000) / 10;
}

export function computePresetMetrics(
  preset: string,
  flags: FlagRow[],
  outcomesByFlagId: Map<string, OutcomeResult>,
): PresetMetrics {
  const presetFlags = flags.filter((f) => f.preset === preset && f.kind === 'flag');
  const presetBlocks = flags.filter((f) => f.preset === preset && f.kind === 'block');
  const outcomes = presetFlags.map((f) => outcomesByFlagId.get(f.flagId)).filter((o): o is OutcomeResult => o !== undefined);
  const resolved = outcomes.filter((o) => o.status !== 'PENDING');
  const leads = outcomes.filter((o) => o.status === 'RUN' && o.leadTimeMin !== null).map((o) => o.leadTimeMin as number);
  const lateCount = presetFlags.filter((f) => outcomesByFlagId.get(f.flagId)?.late === true).length;
  const rugsAvoided = presetBlocks.filter((b) => outcomesByFlagId.get(b.flagId)?.status === 'RUG').length;
  const falseBlocks = presetBlocks.filter((b) => outcomesByFlagId.get(b.flagId)?.status === 'RUN').length;
  const bucket = (conf: number | null): string => {
    if (conf === null) return 'unknown';
    if (conf >= 80) return 'high';
    if (conf >= 50) return 'mid';
    return 'low';
  };
  const byConfidence = ['high', 'mid', 'low', 'unknown'].map((b) => {
    const subset = presetFlags.filter((f) => bucket(f.safetyConfidence) === b);
    const subOutcomes = subset.map((f) => outcomesByFlagId.get(f.flagId)).filter((o): o is OutcomeResult => o !== undefined);
    return { bucket: b, n: subset.length, precision: precisionOf(subOutcomes) };
  });
  return {
    preset,
    nFlags: presetFlags.length,
    nResolved: resolved.length,
    precision: precisionOf(outcomes),
    medianLeadMin: median(leads),
    pctLate: presetFlags.length > 0 ? Math.round((lateCount / presetFlags.length) * 1000) / 10 : null,
    rugsAvoided,
    falseBlocks,
    byConfidence,
  };
}

/**
 * Recall from the universe log: a universe RUN is a mint whose pool
 * price reached 2x its first-seen price within 24h (15-min polls).
 * Recalled = a flag exists for that mint at or before the 2x crossing.
 */
export function computeRecall(
  universeRows: UniverseRow[],
  flags: FlagRow[],
  cfg: RadarConfig,
): RecallMetrics {
  const byMint = new Map<string, UniverseRow[]>();
  for (const r of universeRows) {
    if (!byMint.has(r.mint)) byMint.set(r.mint, []);
    byMint.get(r.mint)?.push(r);
  }
  let universeRuns = 0;
  let flaggedFirst = 0;
  for (const [mint, rows] of byMint) {
    const sorted = [...rows].sort((a, b) => a.ts.localeCompare(b.ts));
    const first = sorted[0];
    if (!first || first.priceUsd === null || first.priceUsd <= 0) continue;
    const firstTs = Date.parse(first.ts);
    let crossedAt: number | null = null;
    for (const r of sorted) {
      const t = Date.parse(r.ts);
      if (t - firstTs > cfg.outcomes.runWindowHours * 3_600_000) break;
      if (r.priceUsd !== null && r.priceUsd >= first.priceUsd * cfg.outcomes.runMultiple) {
        crossedAt = t;
        break;
      }
    }
    if (crossedAt === null) continue;
    universeRuns += 1;
    const flaggedBefore = flags.some((f) => f.mint === mint && f.kind === 'flag' && Date.parse(f.ts) <= crossedAt);
    if (flaggedBefore) flaggedFirst += 1;
  }
  return {
    universeRuns,
    flaggedFirst,
    recall: universeRuns > 0 ? Math.round((flaggedFirst / universeRuns) * 1000) / 10 : null,
  };
}

/** Deterministic seeded PRNG (mulberry32) for the random baseline — same seed, same picks. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Baselines, same universe and same time window as the Guardian flags:
 * (a) random: N universe mints picked with a fixed seed, RUN rate;
 * (b) trending: mints that were in trending_pools at their first
 * appearance, RUN rate. A universe RUN is the same 2x-in-24h rule.
 */
export function computeBaselines(
  universeRows: UniverseRow[],
  n: number,
  cfg: RadarConfig,
): BaselineMetrics {
  const byMint = new Map<string, UniverseRow[]>();
  for (const r of universeRows) {
    if (!byMint.has(r.mint)) byMint.set(r.mint, []);
    byMint.get(r.mint)?.push(r);
  }
  const isRun = (rows: UniverseRow[]): boolean => {
    const sorted = [...rows].sort((a, b) => a.ts.localeCompare(b.ts));
    const first = sorted[0];
    if (!first || first.priceUsd === null || first.priceUsd <= 0) return false;
    const firstTs = Date.parse(first.ts);
    for (const r of sorted) {
      if (Date.parse(r.ts) - firstTs > cfg.outcomes.runWindowHours * 3_600_000) break;
      if (r.priceUsd !== null && r.priceUsd >= first.priceUsd * cfg.outcomes.runMultiple) return true;
    }
    return false;
  };
  const mints = [...byMint.keys()];
  const rand = seededRandom(20261205);
  const picked = new Set<number>();
  const randomRuns = (() => {
    if (mints.length === 0 || n === 0) return { runs: 0, total: 0 };
    let runs = 0;
    let total = 0;
    while (total < Math.min(n, mints.length)) {
      const i = Math.floor(rand() * mints.length);
      if (picked.has(i)) continue;
      picked.add(i);
      total += 1;
      if (isRun(byMint.get(mints[i]) ?? [])) runs += 1;
    }
    return { runs, total };
  })();
  const trendingRows = [...byMint.entries()].filter(([, rows]) =>
    rows.some((r) => r.source === 'trending_pools'),
  );
  const trendingRuns = trendingRows.filter(([, rows]) => isRun(rows)).length;
  return {
    randomPrecision:
      randomRuns.total > 0 ? Math.round((randomRuns.runs / randomRuns.total) * 1000) / 10 : null,
    randomN: randomRuns.total,
    trendingPrecision:
      trendingRows.length > 0 ? Math.round((trendingRuns / trendingRows.length) * 1000) / 10 : null,
    trendingN: trendingRows.length,
  };
}
