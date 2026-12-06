/**
 * Rug alarm ra1 (config/rug-alarm-ra1.json).
 *
 * Each collector run reads the pool of every open paper position and raises
 * an alarm when liquidity is being pulled: liquidity-removal events since the
 * last read at or over minRemoveSharePct of the pool (pumpswap only, the one
 * DEX CoinGecko tracks events for), or the locked liquidity share down at
 * least minLockedDropPts points since the last read. Books sell a position on
 * an alarm raised after its buy, before their other exit rules, once ra1 is
 * locked on devnet. Pure functions here; scripts/rug-alarm.ts does the reads.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const RUG_ALARM_PATH = 'config/rug-alarm-ra1.json';

export interface RugAlarmConfig {
  version: string;
  eventDexes: string[];
  minRemoveSharePct: number;
  minLockedDropPts: number;
  maxEventReads: number;
  maxPoolBatches: number;
  spacingMs: number;
  alarmKeepHours: number;
  bookOrder: string[];
}

export function loadRugAlarmConfig(filePath: string): { cfg: RugAlarmConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as RugAlarmConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

/** ra1 when its exact config hash is locked on devnet, else null. */
export function lockedRugAlarm(lockedAtFn: (version: string, hash: string) => string | null, cwd = process.cwd()): RugAlarmConfig | null {
  const { cfg, sha256 } = loadRugAlarmConfig(path.join(cwd, RUG_ALARM_PATH));
  return lockedAtFn(cfg.version, sha256) ? cfg : null;
}

/** One alarm. Books sell a position when an alarm on its mint is later than its buy. */
export interface Alarm {
  ts: string;
  mint: string;
  symbol: string | null;
  pool: string;
  dex: string | null;
  why: string;
}

/** mint -> alarms (alarms.json, kept alarmKeepHours). */
export type Alarms = Record<string, { ts: string; why: string }[]>;

/** The alarm reason for a position bought at entryAt, or null. */
export function alarmFor(alarms: Alarms | null | undefined, mint: string, entryAt: string): string | null {
  const hit = (alarms?.[mint] ?? []).filter((a) => Date.parse(a.ts) > Date.parse(entryAt));
  return hit.length ? `Rug alarm: ${hit[hit.length - 1].why}` : null;
}

/* ---------------- open positions from the book logs ---------------- */

export interface LogRowLike {
  ts: string;
  book: string;
  kind: string;
  mint: string;
  symbol?: string | null;
  pool?: string | null;
  part?: 'half' | 'close';
}

export interface OpenPosition {
  source: 'portfolio' | 'books' | 'books-s';
  book: string;
  mint: string;
  symbol: string | null;
  pool: string | null;
  entryAt: string;
}

/**
 * Open positions in one log, in log order: a buy opens; a sell closes, except
 * a 'half' (part half in the books logs, kind half in the portfolio log).
 */
export function openPositions(source: OpenPosition['source'], rows: LogRowLike[]): OpenPosition[] {
  const open = new Map<string, OpenPosition>();
  for (const r of rows) {
    const key = `${r.book}|${r.mint}`;
    if (r.kind === 'buy') open.set(key, { source, book: r.book, mint: r.mint, symbol: r.symbol ?? null, pool: r.pool ?? null, entryAt: r.ts });
    else if (r.kind === 'sell' && r.part !== 'half') open.delete(key);
  }
  return [...open.values()];
}

/** Pools to watch, real books first (cfg.bookOrder), each pool once, with its earliest open buy. */
export function poolsToWatch(positions: OpenPosition[], radarPool: Record<string, string>, cfg: RugAlarmConfig): { pool: string; mint: string; symbol: string | null; since: string }[] {
  const rank = (b: string) => {
    const i = cfg.bookOrder.indexOf(b);
    return i < 0 ? cfg.bookOrder.length : i;
  };
  const sorted = [...positions].sort((a, b) => rank(a.book) - rank(b.book) || Date.parse(a.entryAt) - Date.parse(b.entryAt));
  const out = new Map<string, { pool: string; mint: string; symbol: string | null; since: string }>();
  for (const p of sorted) {
    const pool = p.pool ?? radarPool[p.mint] ?? null;
    if (!pool) continue;
    const had = out.get(pool);
    if (!had) out.set(pool, { pool, mint: p.mint, symbol: p.symbol, since: p.entryAt });
    else if (Date.parse(p.entryAt) < Date.parse(had.since)) had.since = p.entryAt;
  }
  return [...out.values()];
}

/* ---------------- reads ---------------- */

/** One pool read from pools/multi. */
export interface PoolLiq {
  dex: string | null;
  reserveUsd: number | null;
  lockedPct: number | null;
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : null;
};

export function parsePoolLiq(item: unknown): { address: string; read: PoolLiq } | null {
  const d = item as { attributes?: Record<string, unknown>; relationships?: { dex?: { data?: { id?: unknown } } } };
  const a = d?.attributes;
  if (!a || typeof a.address !== 'string') return null;
  const dex = d.relationships?.dex?.data?.id;
  return { address: a.address, read: { dex: typeof dex === 'string' ? dex : null, reserveUsd: num(a.reserve_in_usd), lockedPct: num(a.locked_liquidity_percentage) } };
}

/** Removed USD from liquidity_events (kind remove) after `sinceIso`, and the newest event time seen. */
export function removedSince(body: unknown, sinceIso: string): { usd: number; events: number; newest: string | null } {
  const list = (body as { data?: unknown[] })?.data;
  let usd = 0;
  let events = 0;
  let newest: string | null = null;
  for (const e of Array.isArray(list) ? list : []) {
    const a = (e as { attributes?: { kind?: unknown; block_timestamp?: unknown; volume_in_usd?: unknown } })?.attributes;
    if (!a || a.kind !== 'remove' || typeof a.block_timestamp !== 'string') continue;
    if (Date.parse(a.block_timestamp) <= Date.parse(sinceIso)) continue;
    const v = num(a.volume_in_usd);
    if (v === null) continue;
    usd += v;
    events += 1;
    if (!newest || Date.parse(a.block_timestamp) > Date.parse(newest)) newest = a.block_timestamp;
  }
  return { usd, events, newest };
}

/** Last read per pool (state/rug-alarm/state.json). */
export interface PoolState {
  at: string;
  lockedPct: number | null;
  reserveUsd: number | null;
  /** Removes are counted after this time (the last read, or the earliest open buy on the first read). */
  eventsSince: string;
}

/** Alarm reason for one pool read, or null. Pure. */
export function checkPool(prev: PoolState | undefined, now: PoolLiq, removed: { usd: number; events: number } | null, cfg: RugAlarmConfig): string | null {
  if (removed && removed.events > 0 && now.reserveUsd !== null) {
    const base = now.reserveUsd + removed.usd;
    const share = base > 0 ? (removed.usd / base) * 100 : 0;
    if (share >= cfg.minRemoveSharePct) {
      return `${Math.round(share)}% of the liquidity removed since the last read ($${Math.round(removed.usd).toLocaleString('en-US')} in ${removed.events} remove${removed.events === 1 ? '' : 's'})`;
    }
  }
  if (prev && prev.lockedPct !== null && now.lockedPct !== null) {
    const drop = prev.lockedPct - now.lockedPct;
    if (drop >= cfg.minLockedDropPts) return `locked liquidity fell ${Math.round(drop)} points (${Math.round(prev.lockedPct)}% to ${Math.round(now.lockedPct)}%)`;
  }
  return null;
}

/** Alarms kept for alarmKeepHours, new ones added. */
export function mergeAlarms(prev: Alarms, added: Alarm[], nowMs: number, cfg: RugAlarmConfig): Alarms {
  const out: Alarms = {};
  const keep = (ts: string) => nowMs - Date.parse(ts) <= cfg.alarmKeepHours * 3_600_000;
  for (const [m, list] of Object.entries(prev)) {
    const k = list.filter((a) => keep(a.ts));
    if (k.length) out[m] = k;
  }
  for (const a of added) (out[a.mint] ??= []).push({ ts: a.ts, why: a.why });
  return out;
}

/** Alarms file as books read it, or {} when ra1 is not locked. */
export function readAlarms(stateDir: string, rule: RugAlarmConfig | null): Alarms {
  if (!rule) return {};
  try {
    const j = JSON.parse(fs.readFileSync(path.join(stateDir, 'rug-alarm', 'alarms.json'), 'utf8')) as { alarms?: Alarms };
    return j.alarms ?? {};
  } catch {
    return {};
  }
}
