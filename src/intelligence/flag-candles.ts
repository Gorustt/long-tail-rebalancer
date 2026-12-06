/**
 * Flag candles: a 5-minute OHLCV record for every pool the radar has
 * ever flagged or blocked (coordinator 2026-12-05: "make sure the
 * collector stores OHLCV for every flag, since any backtest needs it").
 *
 * Data collection only. It reads the hash-chained flag log, never writes
 * it, and it does not touch the locked Scoreboard (sb2), whose own
 * candle cache keeps only the pools that board still needs.
 *
 * fc1 also stores the pools a paper book bought (main practice book and
 * the strategy books bk1, owner 2026-12-06: "simpan candle 5 menit untuk
 * SEMUA pool yang di-flag atau dibeli"); a buy counts like a flag for the
 * window. Same version: the stored candles are data, not a rule.
 *
 * Per pool the stored window runs from one hour before its first flag to
 * 24 hours after its last flag, so a backtest can see the run-up, the
 * entry and the full exit horizon of every preset (timeout 24 h). The
 * collector fetches a pool once soon after it is flagged, refreshes it
 * at most every few hours while its window is open, and fetches it one
 * last time after the window closes, then marks it final.
 *
 * Source: GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5
 * (GeckoTerminal data via the CoinGecko API).
 */
import { num } from './fetch';

/** [unix seconds, open, high, low, close, volume USD] */
export type FlagCandle = [number, number, number, number, number, number];

export const FLAG_CANDLES = {
  version: 'fc1',
  aggregateMin: 5,
  preFlagSec: 3600,
  postFlagSec: 24 * 3600,
  /** Refresh an open window at most this often; more often while the last flag is young (the Strategy chart reads these). */
  refreshSec: 3 * 3600,
  youngRefreshSec: 3600,
  youngSec: 6 * 3600,
  /** Wait this long after the window closes before the final fetch (the last candle settles). */
  finalGraceSec: 15 * 60,
  /** CoinGecko calls per collector run (each call returns up to 1000 candles = 83 h at 5 min). 45 since bought pools were added (2026-12-06). */
  maxCallsPerRun: 45,
  maxPagesPerPool: 3,
  pageLimit: 1000,
} as const;

export interface FlagLike {
  kind: string;
  ts: string;
  pool: string | null;
  mint: string;
  symbol: string | null;
}

export interface PoolFlags {
  pool: string;
  mint: string;
  symbol: string | null;
  firstFlagSec: number;
  lastFlagSec: number;
  flags: number;
  blocks: number;
  /** Paper buys of the token in any book (2026-12-06). */
  buys?: number;
}

export interface FlagCandleFile {
  version: string;
  pool: string;
  mint: string;
  symbol: string | null;
  firstFlagAt: string;
  lastFlagAt: string;
  flags: number;
  blocks: number;
  buys?: number;
  /** Window this file is meant to cover (unix seconds). */
  fromSec: number;
  toSec: number;
  fetchedAt: string;
  /** True once a fetch ran after the window closed. A later flag on the pool reopens it. */
  final: boolean;
  source: string;
  candles: FlagCandle[];
}

/** Group every flag/block row by pool. Rows without a pool cannot have candles and are counted apart. */
export function groupFlagsByPool(rows: FlagLike[]): { pools: PoolFlags[]; withoutPool: number } {
  const map = new Map<string, PoolFlags>();
  let withoutPool = 0;
  for (const r of rows) {
    const t = Date.parse(r.ts);
    if (!Number.isFinite(t)) continue;
    if (!r.pool) {
      withoutPool += 1;
      continue;
    }
    const sec = Math.floor(t / 1000);
    const prev = map.get(r.pool);
    if (!prev) {
      map.set(r.pool, {
        pool: r.pool,
        mint: r.mint,
        symbol: r.symbol,
        firstFlagSec: sec,
        lastFlagSec: sec,
        flags: r.kind === 'flag' ? 1 : 0,
        blocks: r.kind === 'block' ? 1 : 0,
        ...(r.kind === 'buy' ? { buys: 1 } : {}),
      });
      continue;
    }
    prev.firstFlagSec = Math.min(prev.firstFlagSec, sec);
    prev.lastFlagSec = Math.max(prev.lastFlagSec, sec);
    if (r.kind === 'flag') prev.flags += 1;
    if (r.kind === 'block') prev.blocks += 1;
    if (r.kind === 'buy') prev.buys = (prev.buys ?? 0) + 1;
    if (!prev.symbol && r.symbol) prev.symbol = r.symbol;
  }
  return { pools: [...map.values()].sort((a, b) => a.firstFlagSec - b.firstFlagSec), withoutPool };
}

export function wantedWindow(p: PoolFlags): { fromSec: number; toSec: number } {
  return { fromSec: p.firstFlagSec - FLAG_CANDLES.preFlagSec, toSec: p.lastFlagSec + FLAG_CANDLES.postFlagSec };
}

export type DueKind = 'first' | 'final' | 'refresh';

/**
 * Whether a pool needs a fetch now, and of which kind. A final file stays
 * final unless a newer flag widened the window past what it covers.
 */
export function dueKind(p: PoolFlags, file: FlagCandleFile | null, nowSec: number): DueKind | null {
  const want = wantedWindow(p);
  const closed = nowSec >= want.toSec + FLAG_CANDLES.finalGraceSec;
  if (!file) return closed ? 'final' : 'first';
  const covers = file.fromSec <= want.fromSec && file.toSec >= want.toSec;
  if (file.final && covers) return null;
  if (closed) return 'final';
  const fetchedSec = Math.floor(Date.parse(file.fetchedAt) / 1000);
  const every = nowSec - p.lastFlagSec < FLAG_CANDLES.youngSec ? FLAG_CANDLES.youngRefreshSec : FLAG_CANDLES.refreshSec;
  if (!Number.isFinite(fetchedSec) || nowSec - fetchedSec >= every) return 'refresh';
  return null;
}

/** Fetch order: never-fetched pools first, then closed windows, then refreshes; oldest flag first in each group. */
export function planFetches(
  pools: PoolFlags[],
  files: Map<string, FlagCandleFile>,
  nowSec: number,
): { pool: PoolFlags; kind: DueKind }[] {
  const rank: Record<DueKind, number> = { first: 0, final: 1, refresh: 2 };
  return pools
    .map((pool) => ({ pool, kind: dueKind(pool, files.get(pool.pool) ?? null, nowSec) }))
    .filter((x): x is { pool: PoolFlags; kind: DueKind } => x.kind !== null)
    .sort((a, b) => rank[a.kind] - rank[b.kind] || a.pool.firstFlagSec - b.pool.firstFlagSec);
}

export function parseOhlcv(body: unknown): FlagCandle[] {
  const list = (body as { data?: { attributes?: { ohlcv_list?: unknown } } })?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list)) return [];
  const out: FlagCandle[] = [];
  for (const c of list) {
    if (!Array.isArray(c) || c.length < 5) continue;
    const v = [num(c[0]), num(c[1]), num(c[2]), num(c[3]), num(c[4])];
    if (v.some((x) => x === null)) continue;
    out.push([v[0] as number, v[1] as number, v[2] as number, v[3] as number, v[4] as number, num(c[5]) ?? 0]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

/** Union by candle time; a newer fetch replaces an older candle of the same time (it may have been still forming). */
export function mergeCandles(older: FlagCandle[], newer: FlagCandle[], fromSec: number, toSec: number): FlagCandle[] {
  const byTs = new Map<number, FlagCandle>();
  for (const c of older) byTs.set(c[0], c);
  for (const c of newer) byTs.set(c[0], c);
  const step = FLAG_CANDLES.aggregateMin * 60;
  return [...byTs.values()].filter((c) => c[0] >= fromSec - step && c[0] <= toSec).sort((a, b) => a[0] - b[0]);
}

/**
 * Whether a flag time is covered: the file has a candle at or before the
 * flag (within 30 min) and at least one after it. A pool with no trades
 * in a stretch has no candles there, so this is about data on hand, not
 * a full grid.
 */
export function flagCovered(file: FlagCandleFile | undefined, flagSec: number): boolean {
  if (!file || file.candles.length === 0) return false;
  const before = file.candles.some((c) => c[0] <= flagSec && flagSec - c[0] <= 1800);
  const after = file.candles.some((c) => c[0] > flagSec);
  return before && after;
}

/** Pool addresses are base58; keep file names to that alphabet. */
export function safePoolFileName(pool: string): string | null {
  return /^[1-9A-HJ-NP-Za-km-z]{32,48}$/.test(pool) ? `${pool}.json` : null;
}
