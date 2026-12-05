/**
 * Guardian Watch — replay of the w1 PRICE rules on tokens Guardian's
 * radar already flagged (pure; no I/O).
 *
 * Question it answers: "If you had bought each flagged token at the
 * first minute after the flag, and sold when Guardian Watch said EXIT,
 * how much would you have kept, compared to just holding?"
 *
 * Honest limits, written into the output:
 *  - Only the price rules can be replayed: the past has price history
 *    (minute OHLCV) but no liquidity, holder or dev-wallet history.
 *    The live watch uses all seven signals; this replay uses one.
 *  - No lookahead: at a check time t only candles that CLOSED by t are
 *    used. The sell price is the close at t (no slippage modelled; the
 *    live alert carries a real Jupiter quote instead).
 *  - Checks run every `cadenceMin` minutes after the flag (15 = the
 *    GitHub Actions collector, 1 = the local `--loop 60` mode). A rug
 *    that is over before the first check can't be warned by any
 *    polling agent; those are counted, not hidden.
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
  candles: MinuteCandle[];
}

export interface ReplayRow {
  mint: string;
  symbol: string | null;
  flagTs: string;
  outcome: string | null;
  /** First close at/after the flag (the buy). */
  entryPriceUsd: number | null;
  /** Price fell to <= 20% of entry within the window (a price rug). */
  priceRug: boolean;
  rugAtMin: number | null;
  firstWarnMin: number | null;
  exitAtMin: number | null;
  /** Value kept when selling at the EXIT check, % of entry (null = no exit). */
  keptPct: number | null;
  /** Value at the end of the window if held, % of entry. */
  heldPct: number | null;
  /** Lowest point in the window, % of entry. */
  bottomPct: number | null;
  /** EXIT came before the -80% point. */
  exitBeforeRug: boolean | null;
  /** Rug finished before the first check could run. */
  rugBeforeFirstCheck: boolean;
  /** Price reached 2x entry after the EXIT (the exit cost a run). */
  ranAfterExit: boolean | null;
  note: string | null;
}

/** k of n, with a Wilson 95% interval (in %). */
export interface Rate {
  k: number;
  n: number;
  pct: number | null;
  lo: number | null;
  hi: number | null;
}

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
  /** Rugs a polling agent could warn on (not over before the first check) where EXIT came first. */
  caught: Rate;
  /** Non-rug tokens where EXIT fired anyway. */
  falseAlarm: Rate;
}

export interface ReplaySummary {
  cadenceMin: number;
  caught: Rate;
  falseAlarm: Rate;
  /** Same rates on the earlier and later half of the flags, by flag time. */
  earlierHalf: ReplayRates;
  laterHalf: ReplayRates;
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

export function replayOne(input: ReplayInput, cfg: WatchConfig, cadenceMin: number, windowMin = 360): ReplayRow {
  const flagMs = Date.parse(input.flagTs);
  const candles = input.candles
    .filter((c) => c.close > 0 && c.low > 0 && c.high > 0)
    .sort((a, b) => a.ts - b.ts);
  const endMs = flagMs + windowMin * 60_000;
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
    if (rugMs === null && c.low <= entry * 0.2) rugMs = c.ts * 1000 + 60_000;
  }
  const last = after[after.length - 1].close;
  const r = cfg.rules.priceCrash;
  let warnMs: number | null = null;
  let exitMs: number | null = null;
  let exitPrice: number | null = null;
  for (let t = entryMs + cadenceMin * 60_000; t <= endMs; t += cadenceMin * 60_000) {
    // Price history before the entry is allowed for the change windows
    // (the live watch sees the pool's own 5m/15m/1h change too).
    const pNow = priceAt(candles, t, flagMs - 90 * 60_000);
    if (pNow === null) continue;
    const change = (mins: number): number | null => {
      const p = priceAt(candles, t - mins * 60_000, flagMs - 90 * 60_000);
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
      break;
    }
  }
  const mins = (ms: number | null): number | null => (ms === null ? null : Math.round((ms - flagMs) / 60_000));
  const firstCheckMs = entryMs + cadenceMin * 60_000;
  let ranAfterExit: boolean | null = null;
  if (exitMs !== null) {
    ranAfterExit = after.some((c) => c.ts * 1000 >= exitMs! && c.high >= entry * 2);
  }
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
  return {
    cadenceMin,
    caught: all.caught,
    falseAlarm: all.falseAlarm,
    earlierHalf: rates(byTime.slice(0, half)),
    laterHalf: rates(byTime.slice(half)),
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
