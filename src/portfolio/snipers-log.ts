/**
 * Snipers log sn1: Snipers % at the time of every paper buy, in every
 * book and both baselines. A measurement only: no rule and no book reads
 * it. Reassessed after 30 rugs (owner, 6 Dec 15:57 UTC).
 *
 * Snipers % uses the radar pill's definition (holder-pills.ts): the share
 * of supply that the wallets which bought in the first blocks of the
 * oldest pool still hold among the top 40 holders. A floor, and null
 * when the launch could not be measured.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { LaunchRules } from '../intelligence/launch-trades';

export const SNIPERS_CONFIG_PATH = 'config/snipers-sn1.json';

export interface SnipersConfig {
  version: string;
  launch: LaunchRules;
  holders: number;
  maxMintsPerRun: number;
  lateAfterMinutes: number;
  giveUpHours: number;
  fearGreedEveryMinutes: number;
  books: string[];
}

export function loadSnipersConfig(filePath: string): { cfg: SnipersConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as SnipersConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

/** One paper buy, from any book log. */
export interface BuyRef {
  ts: string;
  /** 'main:<preset>' for the main book, else the book id (A, B, C, S, all, trending). */
  book: string;
  mint: string;
  symbol: string | null;
  pool: string | null;
  /** The buy row's own hash when its log is chained. */
  buyHash: string | null;
}

export const buyKey = (b: Pick<BuyRef, 'book' | 'ts' | 'mint'>): string => `${b.book}|${b.ts}|${b.mint}`;

/** Buy rows of one book log (rows of other kinds are skipped). */
export function buysFrom(rows: unknown[], bookPrefix = ''): BuyRef[] {
  const out: BuyRef[] = [];
  for (const r of rows) {
    const x = r as { ts?: unknown; kind?: unknown; book?: unknown; mint?: unknown; symbol?: unknown; pool?: unknown; hash?: unknown };
    if (x?.kind !== 'buy' || typeof x.ts !== 'string' || typeof x.mint !== 'string') continue;
    out.push({
      ts: x.ts,
      book: `${bookPrefix}${typeof x.book === 'string' ? x.book : '?'}`,
      mint: x.mint,
      symbol: typeof x.symbol === 'string' ? x.symbol : null,
      pool: typeof x.pool === 'string' ? x.pool : null,
      buyHash: typeof x.hash === 'string' ? x.hash : null,
    });
  }
  return out;
}

export interface ReadPlan {
  /** Mints to read this run, each with the buys it serves (oldest buy first). */
  reads: { mint: string; buys: BuyRef[] }[];
  /** Buys older than giveUpHours with no row yet: logged with no value. */
  expired: BuyRef[];
}

/** Buys with no row yet, grouped by mint; the mint with the oldest waiting buy goes first. */
export function planReads(buys: BuyRef[], done: ReadonlySet<string>, nowMs: number, cfg: Pick<SnipersConfig, 'giveUpHours' | 'maxMintsPerRun'>): ReadPlan {
  const waiting = buys.filter((b) => !done.has(buyKey(b))).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const cutoff = nowMs - cfg.giveUpHours * 3_600_000;
  const expired = waiting.filter((b) => Date.parse(b.ts) < cutoff);
  const byMint = new Map<string, BuyRef[]>();
  for (const b of waiting) {
    if (Date.parse(b.ts) < cutoff) continue;
    const l = byMint.get(b.mint) ?? [];
    l.push(b);
    byMint.set(b.mint, l);
  }
  const reads = [...byMint.entries()].slice(0, cfg.maxMintsPerRun).map(([mint, l]) => ({ mint, buys: l }));
  return { reads, expired };
}

/** Oldest pool of a token from its tokens/{mint}/pools page, plus every pool address (left out of holders). */
export function poolsFrom(raw: unknown): { oldest: { address: string; createdAt: string } | null; addresses: string[] } {
  const data = (raw as { data?: unknown[] })?.data ?? [];
  const pools: { address: string; createdAt: string | null }[] = [];
  for (const d of data) {
    const a = (d as { attributes?: { address?: unknown; pool_created_at?: unknown } })?.attributes;
    if (typeof a?.address !== 'string') continue;
    pools.push({ address: a.address, createdAt: typeof a.pool_created_at === 'string' && Number.isFinite(Date.parse(a.pool_created_at)) ? a.pool_created_at : null });
  }
  const dated = pools.filter((p): p is { address: string; createdAt: string } => p.createdAt !== null).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return { oldest: dated[0] ?? null, addresses: pools.map((p) => p.address) };
}

/** Latest daily value from /global/fear_and_greed_chart. */
export function fearGreedFrom(raw: unknown): { day: string; value: number; label: string } | null {
  const pts = (raw as { fear_and_greed?: unknown[] })?.fear_and_greed;
  if (!Array.isArray(pts) || pts.length === 0) return null;
  const last = pts[pts.length - 1] as unknown[];
  if (!Array.isArray(last) || typeof last[0] !== 'number' || typeof last[1] !== 'number') return null;
  return { day: new Date(last[0]).toISOString().slice(0, 10), value: last[1], label: typeof last[2] === 'string' ? last[2].replace(/_/g, ' ') : '' };
}

export interface SnRow {
  ts: string;
  rulesVersion: string;
  book: string;
  buyTs: string;
  buyHash: string | null;
  mint: string;
  symbol: string | null;
  /** null = not measured (see why). A floor: snipers outside the top 40 count as 0. */
  snipersPct: number | null;
  /** Launch snipers found, and how many of them are in the top 40 now. */
  sniperWallets: number | null;
  snipersHolding: number | null;
  bundlersPct: number | null;
  launchPool: string | null;
  lagMinutes: number | null;
  late: boolean;
  why: string;
  /** Market context only: the day's fear and greed value when the row was written. */
  fearGreed: { day: string; value: number; label: string } | null;
  prevHash: string;
  hash: string;
}

export const GENESIS = '0'.repeat(64);

const rowHash = (r: Omit<SnRow, 'hash'>): string => crypto.createHash('sha256').update(JSON.stringify(r), 'utf8').digest('hex');

/** Chain new rows on top of the log tip. */
export function chainRows(tip: string, rows: Omit<SnRow, 'prevHash' | 'hash'>[]): SnRow[] {
  const out: SnRow[] = [];
  let prev = tip;
  for (const r of rows) {
    const base = { ...r, prevHash: prev };
    const row = { ...base, hash: rowHash(base) };
    out.push(row);
    prev = row.hash;
  }
  return out;
}

export function verifyChain(rows: SnRow[]): boolean {
  let prev = GENESIS;
  for (const r of rows) {
    const { hash, ...base } = r;
    if (r.prevHash !== prev || rowHash(base) !== hash) return false;
    prev = hash;
  }
  return true;
}

export function readSnLog(dir: string): SnRow[] {
  const d = path.join(dir, 'log');
  if (!fs.existsSync(d)) return [];
  return fs
    .readdirSync(d)
    .filter((f) => f.endsWith('.jsonl'))
    .sort()
    .flatMap((f) => fs.readFileSync(path.join(d, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as SnRow));
}

export function appendSnLog(dir: string, rows: SnRow[]): void {
  if (rows.length === 0) return;
  fs.mkdirSync(path.join(dir, 'log'), { recursive: true });
  const byDay = new Map<string, SnRow[]>();
  for (const r of rows) byDay.set(r.ts.slice(0, 10), [...(byDay.get(r.ts.slice(0, 10)) ?? []), r]);
  for (const [day, rs] of byDay) fs.appendFileSync(path.join(dir, 'log', `${day}.jsonl`), rs.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

export function snMemoText(version: string, sha256: string, tip: string, rows: number): string {
  return `guardian-snipers-log|${version}:${sha256.slice(0, 16)}|tip:${tip}|rows:${rows}`;
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round(((s[m - 1] + s[m]) / 2) * 10) / 10;
};

/** Per book: buys logged, buys measured, median Snipers % (median + n, report rule rp1). */
export function snSummary(rows: SnRow[]): Record<string, { buys: number; measured: number; medianSnipersPct: number | null }> {
  const out: Record<string, { buys: number; measured: number; medianSnipersPct: number | null }> = {};
  const books = [...new Set(rows.map((r) => r.book))].sort();
  for (const b of books) {
    const rs = rows.filter((r) => r.book === b);
    const v = rs.map((r) => r.snipersPct).filter((x): x is number => typeof x === 'number');
    out[b] = { buys: rs.length, measured: v.length, medianSnipersPct: median(v) };
  }
  return out;
}
