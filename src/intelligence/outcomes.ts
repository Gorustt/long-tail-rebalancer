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
 *    flagged/blocked tokens. Each flag is checked at +1/+3/+6/+12/+24h
 *    (owner 2026-12-05) — NOT every 15 min: one 15-min OHLCV call
 *    already covers 25h, so each checkpoint costs 2-3 calls. A
 *    confirmed RUG stops further checks; a RUN keeps being checked
 *    until +24h so the peak is final. For a bonding-curve token the
 *    checker follows the migrated pool after graduation.
 *  - Above 70% of the monthly quota (the slow ceiling), the outcome
 *    check is skipped for that cycle (the CLI decides, from the
 *    quota-guard check of the same run).
 *
 * No-lookahead rule (enforced by construction + a unit test): the
 * evaluator only ever sees candles AT/AFTER the flag time for the
 * outcome, and candles BEFORE it only for the "late" check. Features
 * are never computed from post-flag data.
 */
import { OhlcvCandle, fetchToken, fetchTokenPools, fetchPoolOhlcv, PoolData } from './fetch';
import { FlagRow, readFlagRows } from './flags';
import { RadarConfig } from './radar-scores';
import { UniverseRow } from './universe';
import * as fs from 'fs';
import * as path from 'path';
import { CoinGeckoClient } from './coingecko';

/**
 * Outcome checker version, written into every outcome row
 * (`checkerVersion`). v2 (owner 2026-12-05, RUG audit) fixes three
 * v1 bugs that made 5 of the first 12 RUGs artifacts:
 *  - v1 followed a migration even when the flag pool was still the
 *    live market (P=NIS: the DBC pool still held $16k at the flag
 *    price while the checker judged a $0.68 dust pool).
 *  - v1 compared prices across a pool switch without checking the
 *    series is continuous (Jesus, Organic: the migrated pool never
 *    traded near the flag price — its first candle was already
 *    99.99% below it, so the "drop" was a pool change, not a crash).
 *  - v1 evaluated the liquidity RUG inside the candle loop, using
 *    the running min-liquidity for every candle, so a drop observed
 *    at the +3h check was backdated to the first candle (+5 min)
 *    (QEPE: reserve 58,198 at +1h, 2,334 at +3h, stamped +5 min).
 * v2 also skips non-positive-price candles (a missing price must
 * never count as a -80% drop) and stamps a liquidity RUG at the
 * checkpoint that first confirmed it. The RUG definition itself
 * (config p2-v2) is unchanged.
 *
 * v3 (owner 2026-12-05, RUN audit): the flag price must be continuous
 * with the check pool's price at the flag time — SYMMETRICALLY, whether
 * or not the pool switched. VIDA was a bonding-curve flag price
 * ($0.00000606) paired with the post-migration Raydium pool ($0.0272
 * before the flag): the checker divided a Raydium price by a curve
 * price and reported a 4611x "run" in the first candle. The v2 guard
 * never fired — it only runs on a pool switch, and only on a drop.
 * v3 checks the flag price against the pool's traded range in the
 * bucket containing the flag (more than 2x outside it means the flag
 * price came from a different pool), and on a switch also checks the
 * new pool's first candle does not open far above the flag price
 * (more than 10x). A real flag price sits inside the flag bucket's
 * range, so a 2x band is an order of magnitude of slack.
 */
export const OUTCOME_CHECKER_VERSION = 'v3';

/**
 * Whether the checker should follow a migration to the destination
 * pool (v2). Follow only when the destination pool is the deeper
 * market now. If the flag pool is still deeper, it is still the
 * live market — stay on it. A null reserve means "unknown": the
 * flag pool is followed only when its reserve is unknown (it may
 * be gone), and the destination is never followed on an unknown
 * reserve (it may be dust).
 */
export function shouldFollowMigration(
  flagPoolReserveUsd: number | null,
  migratedPoolReserveUsd: number | null,
): boolean {
  if (migratedPoolReserveUsd === null) return false;
  if (flagPoolReserveUsd === null) return true;
  return migratedPoolReserveUsd > flagPoolReserveUsd;
}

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

export interface OutcomeEvalOpts {
  /**
   * True when the candles come from a different pool than the flag's
   * (the checker followed a migration). A price RUG is then only
   * valid when the new pool's price is continuous with the flag
   * price — otherwise the "drop" is a pool change, not a crash.
   */
  poolSwitched?: boolean;
  /**
   * Age in minutes at which the running min-liquidity was first
   * observed below the RUG threshold (the checkpoint that confirmed
   * it). A liquidity RUG is stamped at this observation, never
   * backdated to the first candle (v1 bug). Null when the liquidity
   * never went below the threshold.
   */
  liquidityObservedAtMin?: number | null;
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
  opts: OutcomeEvalOpts = {},
): OutcomeResult {
  const o = cfg.outcomes;
  const flagPrice = flag.priceUsd;
  const flagTs = Date.parse(flag.ts);
  if (flagPrice === null || flagPrice <= 0 || !Number.isFinite(flagTs)) {
    return { status: 'PENDING', leadTimeMin: null, peakMultiple: null, late: false, runAtMin: null, rugAtMin: null, reason: 'flag price missing' };
  }
  // A candle with a non-positive price is missing data, not a price:
  // it must never count as a -80% drop (or as a peak / a run).
  const usable = (c: OhlcvCandle): boolean => c.high > 0 && c.close > 0;
  const after = candles.filter((c) => c.ts * 1000 >= flagTs && usable(c)).sort((a, b) => a.ts - b.ts);
  const before = candles.filter((c) => c.ts * 1000 < flagTs && usable(c)).sort((a, b) => a.ts - b.ts);
  // "late": the price 1h before the flag vs the flag price.
  let late = false;
  const oneHourBefore = flagTs - o.latePreRiseHours * 3_600_000;
  const ref = [...before].reverse().find((c) => c.ts * 1000 <= oneHourBefore + 900_000);
  if (ref && ref.close > 0 && flagPrice / ref.close >= 1 + o.latePreRisePct / 100) late = true;

  // Continuity guard (v2): when the pool switched, the new pool must
  // have traded at/near the flag price in its first observed bucket.
  // If even its best price is already below the RUG threshold, the
  // price series is broken — the token did not "drop" 80%, the
  // checker changed pools. No price verdict can be drawn from it.
  let seriesBroken = false;
  let seriesBrokenReason = '';
  if (opts.poolSwitched === true && after.length > 0) {
    const first = after[0];
    if (first.high < flagPrice * (1 - o.rugPriceDropPct / 100)) {
      seriesBroken = true;
      seriesBrokenReason = 'pool changed; price series not continuous — cannot judge price drop';
    }
  }
  // Symmetric switch guard (v3): the same continuity rule in the
  // other direction. When the pool switched, the new pool's first
  // candle must not already be far ABOVE the flag price either —
  // a first candle already 10x above the flag is a pool change
  // (a migration repricing), not a run inside a market. A genuine
  // pump rises within the new pool's candles, from its creation
  // price upward; it does not start 10x above the flag.
  if (!seriesBroken && opts.poolSwitched === true && after.length > 0) {
    const first = after[0];
    const firstLow = first.low > 0 ? first.low : first.close;
    if (firstLow > flagPrice * 10) {
      seriesBroken = true;
      seriesBrokenReason = 'pool changed; new pool opened far above the flag price — cannot judge price run';
    }
  }
  // Flag-price continuity (v3): the flag price must be a price THIS
  // pool traded at near the flag time, whether or not the pool
  // switched. The reference is the bucket containing the flag (the
  // last before-candle, when its start is < 15 min before the flag).
  // The bucket's [low, high] covers every price the pool traded at
  // in that 15 minutes, including the flag moment — so a real flag
  // price sits inside it (or within a few percent). More than 2x
  // outside that range means the flag price came from a different
  // pool: VIDA's flag price ($0.00000606) is 3.9x below the Raydium
  // pool's lowest price in the flag bucket ($0.0000235), while the
  // pool closed the bucket at $0.0272 (4487x the flag price). The
  // "run" would be a pool change, not a price move. No price verdict
  // can be drawn from it, and `late` (computed from the same broken
  // comparison) is cleared with it. Only the before-candle is used
  // here: with no candle before the flag the pool's price at the flag
  // time is unknown, and a first after-candle far from the flag price
  // can also be a genuine fast crash on the same pool (v2 RC1b) —
  // that case is judged by the switch guards above, not by this one.
  if (!seriesBroken) {
    const bucketMs = 15 * 60_000;
    const lastBefore = before.length > 0 ? before[before.length - 1] : null;
    if (lastBefore !== null && flagTs - lastBefore.ts * 1000 < bucketMs) {
      const lo = lastBefore.low > 0 ? lastBefore.low : lastBefore.close;
      const hi = lastBefore.high > 0 ? lastBefore.high : lastBefore.close;
      if (flagPrice < lo / 2 || flagPrice > hi * 2) {
        seriesBroken = true;
        seriesBrokenReason = 'flag price does not match this pool — cannot judge price move';
      }
    }
  }
  if (seriesBroken) late = false;

  const runWindowMs = o.runWindowHours * 3_600_000;
  let peakMultiple: number | null = null;
  let leadTimeMin: number | null = null;
  let runAtMin: number | null = null;
  let priceRugAtMin: number | null = null;
  if (!seriesBroken) {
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
      if (priceRugAtMin === null && tMin <= o.rugWindowHours * 60) {
        if (c.close <= flagPrice * (1 - o.rugPriceDropPct / 100)) priceRugAtMin = Math.round(tMin);
      }
    }
  }
  // Liquidity RUG (v2): judged at the checkpoint that first confirmed
  // the low min-liquidity, NOT inside the candle loop — v1 applied
  // the running minimum to every candle, so a drop observed at +3h
  // was stamped +5 min. The observation must fall inside the RUG
  // window; a drop first seen after 6h is not a within-6h RUG.
  let liqRugAtMin: number | null = null;
  const liqThreshold =
    flag.liquidityUsd !== null ? flag.liquidityUsd * (1 - o.rugLiquidityDropPct / 100) : null;
  if (liqThreshold !== null && liquidityMinUsd !== null && liquidityMinUsd <= liqThreshold) {
    const observedAt = opts.liquidityObservedAtMin ?? Math.round((nowMs - flagTs) / 60000);
    if (observedAt <= o.rugWindowHours * 60) liqRugAtMin = observedAt;
  }
  const rugAtMin =
    priceRugAtMin !== null && liqRugAtMin !== null
      ? Math.min(priceRugAtMin, liqRugAtMin)
      : priceRugAtMin ?? liqRugAtMin;
  // The first event wins (a pump-then-rug is a RUN — the trader could exit at take-profit).
  if (runAtMin !== null && (rugAtMin === null || runAtMin <= rugAtMin)) {
    return { status: 'RUN', leadTimeMin, peakMultiple, late, runAtMin, rugAtMin, reason: `price reached ${o.runMultiple}x at +${runAtMin} min` };
  }
  if (rugAtMin !== null) {
    const why =
      priceRugAtMin !== null && liqRugAtMin !== null
        ? 'price and liquidity'
        : priceRugAtMin !== null
          ? 'price'
          : 'liquidity';
    return { status: 'RUG', leadTimeMin, peakMultiple, late, runAtMin, rugAtMin, reason: `rug (${why}) within ${o.rugWindowHours}h at +${rugAtMin} min` };
  }
  if (seriesBroken) {
    return {
      status: 'PENDING',
      leadTimeMin: null,
      peakMultiple: null,
      late: false,
      runAtMin: null,
      rugAtMin: null,
      reason: seriesBrokenReason,
    };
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
// flags due at a checkpoint (+1/+3/+6/+12/+24h, owner 2026-12-05).
// Costs 2-3 CoinGecko calls per due flag: token (migration follow) +
// 15-min OHLCV + pools (fresh reserve). Zero calls when no flag is due.
// A confirmed RUG stops further checks; a RUN keeps being checked
// until +24h so the peak is final.
// ---------------------------------------------------------------------------

export interface OutcomeRow {
  flagId: string;
  ts: string;
  /** Which checkpoint this row is (+1/+3/+6/+12/+24h after the flag). */
  checkpoint: string | null;
  status: OutcomeStatus;
  leadTimeMin: number | null;
  peakMultiple: number | null;
  late: boolean;
  runAtMin: number | null;
  rugAtMin: number | null;
  reason: string;
  /** Which checker version wrote this row (OUTCOME_CHECKER_VERSION). Absent on v1 rows. */
  checkerVersion?: string;
  pool: string | null;
  liquidityMinUsd: number | null;
  candlesChecked: number;
}

export function checkpointLabel(hours: number): string {
  return `${hours}h`;
}

/** The next checkpoint due for a flag at this age, given its prior checks (null when none is due). */
export function nextCheckpointDue(
  ageMs: number,
  checkpointsHours: number[],
  checkedLabels: Set<string>,
): number | null {
  const sorted = [...checkpointsHours].sort((a, b) => a - b);
  // The LATEST due checkpoint: each check re-evaluates the full candle
  // history, so a late check at the latest due checkpoint covers the
  // earlier ones (a flag the checker missed at +1h is first checked
  // at +3h, not back-labelled +1h — the evaluation is the same).
  let due: number | null = null;
  for (const c of sorted) {
    if (ageMs >= c * 3_600_000 && !checkedLabels.has(checkpointLabel(c))) due = c;
  }
  return due;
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
 * Read-only lookup for the chat tools (P3): the outcome rows for a
 * set of flagIds, from today's and yesterday's day files (a flag
 * lives 24h, so its checks never span more than two day files).
 * Malformed lines are skipped, like readOutcomeRows above.
 */
export function readOutcomesForFlagIds(stateDir: string, flagIds: Set<string>): OutcomeRow[] {
  const rows: OutcomeRow[] = [];
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  for (const day of [yesterday, today]) {
    const filePath = path.join(stateDir, 'outcomes', `${day}.jsonl`);
    if (!fs.existsSync(filePath)) continue;
    for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as OutcomeRow;
        if (flagIds.has(row.flagId)) rows.push(row);
      } catch {
        // Skip a malformed line.
      }
    }
  }
  rows.sort((a, b) => a.ts.localeCompare(b.ts));
  return rows;
}

/**
 * Check the flags due at a checkpoint and append one outcome row per
 * checked flag. Returns what was checked. Never throws for a single
 * flag's fetch failure (that flag is skipped and retried at its next
 * checkpoint).
 *
 * Due rule: a flag is checked at checkpoint C when its age is >= C
 * and no prior outcome row carries checkpoint C. RUG and EXPIRED are
 * terminal (no further checks) — judged on the LATEST row for the
 * flag, so a re-computation that supersedes a RUG with a PENDING
 * re-opens it; a RUN keeps being checked until the +24h checkpoint
 * so the peak is final. A flag older than 25h is skipped — the
 * 100-candle OHLCV window (25h) no longer covers the flag time. At
 * the +24h checkpoint a PENDING is finalised to EXPIRED (the window
 * is done; the evaluator's PENDING at exactly 24h is a boundary
 * artifact).
 *
 * `opts.force` (re-computation only, scripts/recompute-outcomes.ts):
 * re-evaluate every flag in the window even when its latest row is
 * terminal — the fixed checker supersedes the old verdict. The age
 * guards and the +24h completion still apply; only the terminal
 * skip is bypassed.
 */
export async function checkOpenOutcomes(
  client: CoinGeckoClient,
  stateDir: string,
  cfg: RadarConfig,
  nowMs: number,
  opts: { force?: boolean } = {},
): Promise<{ checked: number; outcomes: OutcomeRow[] }> {
  const nowIso = new Date(nowMs).toISOString();
  const windowMs = cfg.outcomes.runWindowHours * 3_600_000;
  const checkpoints = [...cfg.outcomes.checkpointsHours].sort((a, b) => a - b);
  const firstCheckpointMs = checkpoints.length > 0 ? checkpoints[0] * 3_600_000 : windowMs;
  // 25h = the OHLCV coverage (100 × 15-min candles); a flag older
  // than that cannot be judged from one call anymore.
  const maxAgeMs = 25 * 3_600_000;
  const flags = readFlagRows(stateDir, nowMs - windowMs - 3_600_000, nowMs);
  const existing = readOutcomeRows(stateDir, nowMs - windowMs - 3_600_000, nowMs);
  const priorByFlag = new Map<string, OutcomeRow[]>();
  for (const r of existing) {
    const list = priorByFlag.get(r.flagId) ?? [];
    list.push(r);
    priorByFlag.set(r.flagId, list);
  }
  const due: { flag: FlagRow; checkpoint: number | null }[] = [];
  for (const flag of flags) {
    const flagTs = Date.parse(flag.ts);
    if (!Number.isFinite(flagTs)) continue;
    const ageMs = nowMs - flagTs;
    if (ageMs < firstCheckpointMs) continue; // too young — first check at +1h
    if (ageMs > maxAgeMs) continue; // OHLCV window no longer covers the flag
    const prior = priorByFlag.get(flag.flagId) ?? [];
    if (!opts.force) {
      // Terminal is judged on the LATEST row: a superseding PENDING
      // (from a re-computation) re-opens a flag a v1 RUG had closed.
      const latest = [...prior].sort((a, b) => a.ts.localeCompare(b.ts))[prior.length - 1];
      if (latest && (latest.status === 'RUG' || latest.status === 'EXPIRED')) continue;
    }
    if (prior.some((r) => r.checkpoint === checkpointLabel(checkpoints[checkpoints.length - 1]))) continue; // checked through +24h
    const checkedLabels = new Set(prior.map((r) => r.checkpoint).filter((c): c is string => c !== null));
    const checkpoint = nextCheckpointDue(ageMs, checkpoints, checkedLabels);
    // A forced re-computation evaluates every flag in the window even
    // when no checkpoint is due yet (the row is then labelled null —
    // "evaluated early" — and consumes no checkpoint, so the cron
    // still checks the next due one on schedule).
    if (checkpoint === null && !opts.force) continue;
    due.push({ flag, checkpoint });
  }
  const outcomes: OutcomeRow[] = [];
  for (const { flag, checkpoint } of due) {
    try {
      const outcome = await checkOneOutcome(client, stateDir, flag, cfg, nowMs, checkpoint);
      if (outcome) outcomes.push(outcome);
    } catch {
      // One flag's failure never fails the cycle — retried at its next checkpoint.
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
  checkpoint: number | null,
): Promise<OutcomeRow | null> {
  const nowIso = new Date(nowMs).toISOString();
  const flagTs = Date.parse(flag.ts);
  // Fetch the token (migration info) and its pools (reserves) first:
  // the migration is only followed when the destination pool is the
  // deeper market now (v2, RC1a). If the flag pool is still deeper,
  // it is still the live market — stay on it.
  let pool = flag.pool;
  let migrated: string | null = null;
  try {
    const token = await fetchToken(client, flag.mint);
    if (flag.phase === 'bonding-curve' && token.data.launchpad?.completed === true) {
      migrated = token.data.launchpad.migratedPoolAddress ?? null;
    }
  } catch {
    // Keep the flag's pool on a fetch failure.
  }
  let pools: PoolData[] = [];
  try {
    pools = (await fetchTokenPools(client, flag.mint)).data;
  } catch {
    pools = [];
  }
  if (migrated && migrated !== pool) {
    const flagPool = pools.find((x) => x.address === pool);
    const migPool = pools.find((x) => x.address === migrated);
    if (shouldFollowMigration(flagPool?.reserveUsd ?? null, migPool?.reserveUsd ?? null)) pool = migrated;
  }
  if (!pool) return null;
  const ohlcv = await fetchPoolOhlcv(client, pool, {
    timeframe: 'minute',
    aggregate: cfg.outcomes.ohlcvAggregateMinutes,
    limit: cfg.outcomes.ohlcvLimit,
  });
  // Fresh reserve for the check pool (no fallback to another pool's
  // reserve — that would attribute the wrong pool's liquidity here).
  const currentReserve = pools.find((x) => x.address === pool)?.reserveUsd ?? null;
  // The minimum liquidity across all checks so far (for the RUN
  // liquidity rule): the previous outcome rows carry it.
  const previous = readOutcomeRows(stateDir, flagTs, nowMs);
  const prevRows = previous.filter((r) => r.flagId === flag.flagId);
  const prevMin = prevRows
    .filter((r) => r.liquidityMinUsd !== null)
    .map((r) => r.liquidityMinUsd as number);
  if (currentReserve !== null) prevMin.push(currentReserve);
  const minLiquidity = prevMin.length > 0 ? Math.min(...prevMin) : null;
  // Earliest checkpoint that first confirmed a below-threshold
  // min-liquidity (v2, RC2): the liquidity RUG is stamped at this
  // observation, not backdated to the first candle.
  const liqThreshold =
    flag.liquidityUsd !== null ? flag.liquidityUsd * (1 - cfg.outcomes.rugLiquidityDropPct / 100) : null;
  let liqObservedAtMin: number | null = null;
  if (liqThreshold !== null) {
    const below = prevRows
      .filter((r) => r.liquidityMinUsd !== null && (r.liquidityMinUsd as number) <= liqThreshold)
      .sort((a, b) => a.ts.localeCompare(b.ts));
    if (below.length > 0) liqObservedAtMin = Math.round((Date.parse(below[0].ts) - flagTs) / 60000);
    else if (minLiquidity !== null && minLiquidity <= liqThreshold) liqObservedAtMin = Math.round((nowMs - flagTs) / 60000);
  }
  const result = evaluateOutcome(flag, ohlcv.data.candles, minLiquidity, cfg, nowMs, {
    poolSwitched: pool !== flag.pool,
    liquidityObservedAtMin: liqObservedAtMin,
  });
  // Finalisation at the last checkpoint: the +24h check is the end of
  // the window, so a PENDING there means "never ran" — EXPIRED, not
  // an open question (otherwise the flag would sit PENDING forever
  // with no further checkpoint to resolve it).
  const lastCheckpoint = cfg.outcomes.checkpointsHours[cfg.outcomes.checkpointsHours.length - 1];
  const status =
    checkpoint !== null && checkpoint === lastCheckpoint && result.status === 'PENDING' ? 'EXPIRED' : result.status;
  const reason =
    status === 'EXPIRED' && result.status === 'PENDING'
      ? '24h window passed without a 2x'
      : result.reason;
  return {
    flagId: flag.flagId,
    ts: nowIso,
    checkpoint: checkpoint === null ? null : checkpointLabel(checkpoint),
    status,
    leadTimeMin: result.leadTimeMin,
    peakMultiple: result.peakMultiple,
    late: result.late,
    runAtMin: result.runAtMin,
    rugAtMin: result.rugAtMin,
    reason,
    checkerVersion: OUTCOME_CHECKER_VERSION,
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
  byConfidence: { bucket: string; n: number; nResolved: number; runs: number; precision: number | null }[];
  /** Flags that resolved as RUN (the k in "k of nResolved"). Display only. */
  runs: number;
  /** Flags with no outcome yet or still PENDING. Display only. */
  nOpen: number;
  /** When the earliest open flag's 24h window closes (ISO), or null. Display only. */
  nextResolveAt: string | null;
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

/**
 * Preset metrics over one scoring class (owner 2026-12-05,
 * light-scoring fix). The MAIN metrics are the 'full' rows only:
 * a light flag (holder / early-buyer signals missing) never enters
 * the main precision, recall, or the P6 "Caught early" card — it
 * would inflate the Safe preset's precision with Safety 100s that
 * were earned from missing data. Pass { scoring: 'light' } for the
 * separate light metrics, reported alongside the main ones (the
 * Dec 6 24h report splits per preset × full/light × confidence).
 * Rows written before the scoring field existed count as 'full'.
 */
export function computePresetMetrics(
  preset: string,
  flags: FlagRow[],
  outcomesByFlagId: Map<string, OutcomeResult>,
  opts: { scoring?: 'full' | 'light' } = {},
): PresetMetrics {
  const scoring = opts.scoring ?? 'full';
  const inScope = (f: FlagRow): boolean => (f.scoring ?? 'full') === scoring;
  const presetFlags = flags.filter((f) => f.preset === preset && f.kind === 'flag' && inScope(f));
  const presetBlocks = flags.filter((f) => f.preset === preset && f.kind === 'block' && inScope(f));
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
    const subResolved = subOutcomes.filter((o) => o.status !== 'PENDING');
    return {
      bucket: b,
      n: subset.length,
      nResolved: subResolved.length,
      runs: subResolved.filter((o) => o.status === 'RUN').length,
      precision: precisionOf(subOutcomes),
    };
  });
  // Open = no outcome yet, or still PENDING. Its window closes 24h
  // after the flag (the last checkpoint); a RUG can close it sooner.
  const openFlags = presetFlags.filter((f) => {
    const o = outcomesByFlagId.get(f.flagId);
    return o === undefined || o.status === 'PENDING';
  });
  const nextResolveMs = openFlags.reduce((m, f) => {
    const t = Date.parse(f.ts);
    return Number.isFinite(t) && t < m ? t : m;
  }, Number.POSITIVE_INFINITY);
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
    runs: resolved.filter((o) => o.status === 'RUN').length,
    nOpen: openFlags.length,
    nextResolveAt: Number.isFinite(nextResolveMs) ? new Date(nextResolveMs + 24 * 3_600_000).toISOString() : null,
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
