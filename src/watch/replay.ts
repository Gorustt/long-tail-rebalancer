/**
 * Guardian Watch — replay of the w1 PRICE rules on tokens Guardian's
 * radar already flagged (pure; no I/O).
 *
 * Question it answers: "If you had bought $100 of each flagged token
 * at the first minute after the flag, and sold when Guardian Watch said
 * EXIT, what would you have kept, compared to holding 24 h or to a
 * plain stop-loss?"
 *
 * Shared methodology with Find and Entry (docs/guardian-watch.md):
 *  - Ground truth: a price rug = the pool's low reaches 20% of the buy
 *    price within 6 h of the flag (the price leg of the radar's RUG rule).
 *  - Caught = EXIT at a check before that point; false alarm = EXIT on
 *    a token that never rugged. Wilson 95% intervals, real N; under 30
 *    rugs the result is labelled "too early to call".
 *  - Costs on every simulated trade, each way: price impact
 *    size/(liquidity/2 + size), 0.25% pool fee, 0.1% network allowance.
 *    Liquidity at a later price is estimated from the flag's liquidity
 *    as a constant-product pool (x sqrt(price ratio)); a rug that pulls
 *    liquidity makes the real exit worse than this estimate.
 *  - Baselines with the same costs and cadence: hold 24 h, and a plain
 *    stop-loss at -30% from the buy.
 *
 * Honest limits:
 *  - Only the price rules can be replayed: the past has minute prices
 *    but no liquidity, holder or dev-wallet history.
 *  - No lookahead: at a check time t only candles that CLOSED by t are
 *    used; the sell price is the close at t.
 *  - A rug that is over before the first check can't be warned by any
 *    agent that checks on a timer; those are counted, not hidden.
 */
import { WatchConfig } from './rules';

export interface MinuteCandle {
  /** Candle start, unix seconds. */
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface ReplayInput {
  mint: string;
  symbol: string | null;
  flagTs: string;
  pool: string;
  /** Outcome checker's verdict for this flag (RUN / RUG / PENDING / EXPIRED), for labelling only. */
  outcome: string | null;
  /** Pool liquidity at the flag (USD), for the cost model. */
  liquidityUsd?: number | null;
  candles: MinuteCandle[];
}

export interface ReplayOptions {
  /** How long the position is followed (and "hold" sells at the end). */
  windowMin: number;
  /** Rugs count only inside this many minutes after the flag. */
  rugWindowMin: number;
  sizeUsd: number;
  /** Plain stop-loss baseline, % from the buy (negative). */
  stopLossPct: number;
  /** Fee + network allowance per side, as a fraction. */
  feePerSide: number;
}

export const DEFAULT_REPLAY: ReplayOptions = {
  windowMin: 1440,
  rugWindowMin: 360,
  sizeUsd: 100,
  stopLossPct: -30,
  feePerSide: 0.0035,
};

export interface ReplayRow {
  mint: string;
  symbol: string | null;
  flagTs: string;
  outcome: string | null;
  /** First close at/after the flag (the buy). */
  entryPriceUsd: number | null;
  /** Price fell to <= 20% of entry within the rug window (a price rug). */
  priceRug: boolean;
  rugAtMin: number | null;
  firstWarnMin: number | null;
  exitAtMin: number | null;
  /** Gross value kept when selling at the EXIT check, % of entry (null = no exit). */
  keptPct: number | null;
  /** Gross value at the end of the window if held, % of entry. */
  heldPct: number | null;
  /** Lowest point in the window, % of entry. */
  bottomPct: number | null;
  /** EXIT came before the -80% point. */
  exitBeforeRug: boolean | null;
  /** Rug finished before the first check could run (and no EXIT came first). */
  rugBeforeFirstCheck: boolean;
  /** Price reached 2x entry after the EXIT (the exit cost a run). */
  ranAfterExit: boolean | null;
  /** Net USD back from $size after costs: sell on Watch's EXIT (else at the end), hold to the end, plain stop-loss. */
  netWatchUsd: number | null;
  netHoldUsd: number | null;
  netStopUsd: number | null;
  stopAtMin: number | null;
  /** Minutes of price history after the flag (under 24 h for recent flags: hold = the latest price). */
  followedMin: number | null;
  note: string | null;
}

export interface Rate {
  k: number;
  n: number;
  pct: number | null;
  lo: number | null;
  hi: number | null;
}

/** k of n, with a Wilson 95% interval (in %). */
export function wilson(k: number, n: number, z = 1.96): Rate {
  if (n <= 0) return { k, n, pct: null, lo: null, hi: null };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  const r = (x: number): number => Math.round(x * 1000) / 10;
  return { k, n, pct: r(p), lo: r(Math.max(0, c - h)), hi: r(Math.min(1, c + h)) };
}

export interface ReplayRates {
  /** Rugs a timed check could warn on (not over before the first check) where EXIT came first. */
  caught: Rate;
  /** Non-rug tokens where EXIT fired anyway. */
  falseAlarm: Rate;
}

export interface Returns {
  n: number;
  meanUsd: number | null;
  medianUsd: number | null;
  totalUsd: number;
}

export interface ReplaySummary {
  cadenceMin: number;
  /** "too early to call" when fewer than 30 rugs a timed check could warn on. */
  status: 'too early to call' | 'reportable';
  caught: Rate;
  falseAlarm: Rate;
  /** Same rates on the earlier and later half of the flags, by flag time. No parameter was tuned on either half. */
  earlierHalf: ReplayRates;
  laterHalf: ReplayRates;
  /** Net USD back per $size, all judged tokens: sell on Watch's EXIT vs hold vs plain stop-loss. */
  returns: { watch: Returns; hold: Returns; stopLoss: Returns };
  /** When the price rugs happened, minutes after the flag. */
  rugTiming: { within5: number; within15: number; within60: number; later: number };
  /** Rows the outcome checker labelled RUG (its rule also counts -70% liquidity). */
  checkerRugs: number;
  /** Of those, rows the price replay also saw as a price rug. */
  checkerRugsWithPriceRug: number;
  tokens: number;
  judged: number;
  priceRugs: number;
  rugsExitedBefore: number;
  rugsBeforeFirstCheck: number;
  rugsMissed: number;
  medianKeptOnRugsPct: number | null;
  medianHeldOnRugsPct: number | null;
  medianLeadMin: number | null;
  nonRugs: number;
  nonRugExits: number;
  exitsThatCostARun: number;
  rows: ReplayRow[];
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Close of the last candle that has CLOSED by time `ms` (and started at/after `notBeforeMs`). */
function priceAt(candles: MinuteCandle[], ms: number, notBeforeMs: number): number | null {
  let p: number | null = null;
  for (const c of candles) {
    const start = c.ts * 1000;
    if (start < notBeforeMs) continue;
    if (start + 60_000 > ms) break;
    p = c.close;
  }
  return p;
}

/** One-side cost as a fraction: constant-product price impact + fees. Unknown liquidity → fees only. */
export function sideCost(sizeUsd: number, liquidityUsd: number | null, feePerSide: number): number {
  const impact = liquidityUsd !== null && liquidityUsd > 0 ? sizeUsd / (liquidityUsd / 2 + sizeUsd) : 0;
  return Math.min(1, impact + feePerSide);
}

/** Net USD back after buying `size` at `entry` and selling at `exit`, with costs both ways. */
export function netUsd(size: number, entry: number, exit: number, liqAtEntry: number | null, fee: number): number {
  const bought = size * (1 - sideCost(size, liqAtEntry, fee));
  const gross = bought * (exit / entry);
  const liqAtExit = liqAtEntry === null ? null : liqAtEntry * Math.sqrt(exit / entry);
  return gross * (1 - sideCost(gross, liqAtExit, fee));
}

export function replayOne(
  input: ReplayInput,
  cfg: WatchConfig,
  cadenceMin: number,
  options: Partial<ReplayOptions> = {},
): ReplayRow {
  const o = { ...DEFAULT_REPLAY, ...options };
  const flagMs = Date.parse(input.flagTs);
  const candles = input.candles.filter((c) => c.close > 0 && c.low > 0 && c.high > 0).sort((a, b) => a.ts - b.ts);
  const endMs = flagMs + o.windowMin * 60_000;
  const rugEndMs = flagMs + o.rugWindowMin * 60_000;
  const after = candles.filter((c) => c.ts * 1000 >= flagMs && c.ts * 1000 < endMs);
  const base: ReplayRow = {
    mint: input.mint,
    symbol: input.symbol,
    flagTs: input.flagTs,
    outcome: input.outcome,
    entryPriceUsd: null,
    priceRug: false,
    rugAtMin: null,
    firstWarnMin: null,
    exitAtMin: null,
    keptPct: null,
    heldPct: null,
    bottomPct: null,
    exitBeforeRug: null,
    rugBeforeFirstCheck: false,
    ranAfterExit: null,
    netWatchUsd: null,
    netHoldUsd: null,
    netStopUsd: null,
    stopAtMin: null,
    followedMin: null,
    note: null,
  };
  if (after.length === 0) return { ...base, note: 'no trades in the pool after the flag' };
  const entry = after[0].close;
  const entryMs = after[0].ts * 1000 + 60_000;
  let bottom = Infinity;
  let rugMs: number | null = null;
  for (const c of after) {
    if (c.ts * 1000 + 60_000 <= entryMs) continue; // the entry candle itself
    if (c.low < bottom) bottom = c.low;
    if (rugMs === null && c.low <= entry * 0.2 && c.ts * 1000 < rugEndMs) rugMs = c.ts * 1000 + 60_000;
  }
  const last = after[after.length - 1].close;
  const r = cfg.rules.priceCrash;
  const stopPrice = entry * (1 + o.stopLossPct / 100);
  let warnMs: number | null = null;
  let exitMs: number | null = null;
  let exitPrice: number | null = null;
  let stopMs: number | null = null;
  let stopFill: number | null = null;
  const lookFrom = flagMs - 90 * 60_000; // the live watch sees the pool's own 5m/15m/1h change too
  for (let t = entryMs + cadenceMin * 60_000; t <= endMs; t += cadenceMin * 60_000) {
    const pNow = priceAt(candles, t, lookFrom);
    if (pNow === null) continue;
    if (stopMs === null && pNow <= stopPrice) {
      stopMs = t;
      stopFill = pNow;
    }
    if (exitMs === null) {
      const change = (mins: number): number | null => {
        const p = priceAt(candles, t - mins * 60_000, lookFrom);
        return p === null || p <= 0 ? null : (pNow / p - 1) * 100;
      };
      const c5 = change(5);
      const c15 = change(15);
      const c60 = change(60);
      const exit = (c5 !== null && c5 <= r.exit5mPct) || (c60 !== null && c60 <= r.exit1hPct);
      const warn = c15 !== null && c15 <= r.warn15mPct;
      if (warnMs === null && (warn || exit)) warnMs = t;
      if (exit) {
        exitMs = t;
        exitPrice = pNow;
      }
    }
    if (exitMs !== null && stopMs !== null) break;
  }
  const mins = (ms: number | null): number | null => (ms === null ? null : Math.round((ms - flagMs) / 60_000));
  const firstCheckMs = entryMs + cadenceMin * 60_000;
  const ranAfterExit = exitMs === null ? null : after.some((c) => c.ts * 1000 >= exitMs! && c.high >= entry * 2);
  const liq = input.liquidityUsd ?? null;
  const net = (p: number): number => Math.round(netUsd(o.sizeUsd, entry, p, liq, o.feePerSide) * 100) / 100;
  return {
    ...base,
    entryPriceUsd: entry,
    priceRug: rugMs !== null,
    rugAtMin: mins(rugMs),
    firstWarnMin: mins(warnMs),
    exitAtMin: mins(exitMs),
    keptPct: exitPrice === null ? null : (exitPrice / entry) * 100,
    heldPct: (last / entry) * 100,
    bottomPct: Number.isFinite(bottom) ? (bottom / entry) * 100 : null,
    exitBeforeRug: rugMs === null ? null : exitMs !== null && exitMs <= rugMs,
    rugBeforeFirstCheck: rugMs !== null && rugMs < firstCheckMs && !(exitMs !== null && exitMs <= rugMs),
    ranAfterExit,
    netWatchUsd: net(exitPrice ?? last),
    netHoldUsd: net(last),
    netStopUsd: net(stopFill ?? last),
    stopAtMin: mins(stopMs),
    followedMin: mins(after[after.length - 1].ts * 1000 + 60_000),
    note: liq === null ? 'liquidity at the flag unknown: fees only, no price impact' : null,
  };
}

function rates(rows: ReplayRow[]): ReplayRates {
  const judged = rows.filter((r) => r.entryPriceUsd !== null);
  const warnable = judged.filter((r) => r.priceRug && !r.rugBeforeFirstCheck);
  const nonRugs = judged.filter((r) => !r.priceRug);
  return {
    caught: wilson(warnable.filter((r) => r.exitBeforeRug === true).length, warnable.length),
    falseAlarm: wilson(nonRugs.filter((r) => r.exitAtMin !== null).length, nonRugs.length),
  };
}

function returns(xs: number[]): Returns {
  const total = xs.reduce((s, x) => s + x, 0);
  const r2 = (x: number | null): number | null => (x === null ? null : Math.round(x * 100) / 100);
  return { n: xs.length, meanUsd: r2(xs.length ? total / xs.length : null), medianUsd: r2(median(xs)), totalUsd: Math.round(total * 100) / 100 };
}

export function summarize(rows: ReplayRow[], cadenceMin: number): ReplaySummary {
  const byTime = [...rows].sort((a, b) => a.flagTs.localeCompare(b.flagTs));
  const half = Math.ceil(byTime.length / 2);
  const all = rates(rows);
  const judged = rows.filter((r) => r.entryPriceUsd !== null);
  const rugs = judged.filter((r) => r.priceRug);
  const nonRugs = judged.filter((r) => !r.priceRug);
  const exitedBefore = rugs.filter((r) => r.exitBeforeRug === true);
  const leads = exitedBefore
    .map((r) => (r.rugAtMin !== null && r.exitAtMin !== null ? r.rugAtMin - r.exitAtMin : null))
    .filter((x): x is number => x !== null);
  const checkerRugs = judged.filter((r) => r.outcome === 'RUG');
  const at = rugs.map((r) => r.rugAtMin ?? 0);
  return {
    cadenceMin,
    status: all.caught.n < 30 ? 'too early to call' : 'reportable',
    caught: all.caught,
    falseAlarm: all.falseAlarm,
    earlierHalf: rates(byTime.slice(0, half)),
    laterHalf: rates(byTime.slice(half)),
    returns: {
      watch: returns(judged.map((r) => r.netWatchUsd ?? 0)),
      hold: returns(judged.map((r) => r.netHoldUsd ?? 0)),
      stopLoss: returns(judged.map((r) => r.netStopUsd ?? 0)),
    },
    rugTiming: {
      within5: at.filter((m) => m <= 5).length,
      within15: at.filter((m) => m > 5 && m <= 15).length,
      within60: at.filter((m) => m > 15 && m <= 60).length,
      later: at.filter((m) => m > 60).length,
    },
    checkerRugs: checkerRugs.length,
    checkerRugsWithPriceRug: checkerRugs.filter((r) => r.priceRug).length,
    tokens: rows.length,
    judged: judged.length,
    priceRugs: rugs.length,
    rugsExitedBefore: exitedBefore.length,
    rugsBeforeFirstCheck: rugs.filter((r) => r.rugBeforeFirstCheck).length,
    rugsMissed: rugs.filter((r) => r.exitBeforeRug !== true && !r.rugBeforeFirstCheck).length,
    medianKeptOnRugsPct: median(rugs.map((r) => r.keptPct ?? r.heldPct ?? 0)),
    medianHeldOnRugsPct: median(rugs.map((r) => r.heldPct ?? 0)),
    medianLeadMin: median(leads),
    nonRugs: nonRugs.length,
    nonRugExits: nonRugs.filter((r) => r.exitAtMin !== null).length,
    exitsThatCostARun: judged.filter((r) => r.ranAfterExit === true).length,
    rows,
  };
}
