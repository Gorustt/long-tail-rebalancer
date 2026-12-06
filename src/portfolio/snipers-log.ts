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

/** sn1 (first version, locked 6 Dec) and sn2 (current, owner approved 6 Dec 16:52 UTC). */
export const SNIPERS_SN1_PATH = 'config/snipers-sn1.json';
export const SNIPERS_SN2_PATH = 'config/snipers-sn2.json';
export const SNIPERS_CONFIG_PATH = 'config/snipers-sn2.1.json';

export interface SnipersConfig {
  version: string;
  /** sn1 only. */
  launch?: LaunchRules;
  /** sn2: the launch window, paging and graduation look-back. */
  windowSeconds?: number;
  perPage?: number;
  maxPages?: number;
  graduationLookbackSeconds?: number;
  /** sn2.1: bought at launch is counted net per wallet (buys minus sells in the window, floored at 0). sn2: gross buys. */
  boughtNetPerWallet?: boolean;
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

const rowHash = (r: object): string => crypto.createHash('sha256').update(JSON.stringify(r), 'utf8').digest('hex');

/** Any row of the log: sn1 rows (SnRow) and sn2 rows (Sn2Row) share one chain. */
export type Chained = { prevHash: string; hash: string };

/** Chain new rows on top of the log tip. */
export function chainRows<T extends object>(tip: string, rows: T[]): (T & Chained)[] {
  const out: (T & Chained)[] = [];
  let prev = tip;
  for (const r of rows) {
    const base = { ...r, prevHash: prev };
    const row = { ...base, hash: rowHash(base) };
    out.push(row);
    prev = row.hash;
  }
  return out;
}

export function verifyChain(rows: Chained[]): boolean {
  let prev = GENESIS;
  for (const r of rows) {
    const { hash, ...base } = r;
    if (r.prevHash !== prev || rowHash(base) !== hash) return false;
    prev = hash;
  }
  return true;
}

export function readSnLog(dir: string): ((SnRow | Sn2Row) & Chained)[] {
  const d = path.join(dir, 'log');
  if (!fs.existsSync(d)) return [];
  return fs
    .readdirSync(d)
    .filter((f) => f.endsWith('.jsonl'))
    .sort()
    .flatMap((f) => fs.readFileSync(path.join(d, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as (SnRow | Sn2Row) & Chained));
}

export function appendSnLog(dir: string, rows: { ts: string }[]): void {
  if (rows.length === 0) return;
  fs.mkdirSync(path.join(dir, 'log'), { recursive: true });
  const byDay = new Map<string, { ts: string }[]>();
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

// ---------------------------------------------------------------- sn2

/** One token's launch reading under sn2, kept forever (the launch never changes). */
export interface SnLaunch {
  /** The launch pool: the pump.fun bonding curve for a graduated pump.fun token, else the token's earliest pool. */
  launchPool: string | null;
  launchDex: string | null;
  launchAt: string | null;
  /** The pool the token graduated to, when it did. */
  migratedPool: string | null;
  /** true only when every trade of the window was read. */
  complete: boolean;
  pages: number;
  trades: number;
  /** Token amount each wallet bought in the window (token units): gross buys under sn2, net of the window's sells under sn2.1. */
  bought: Record<string, number>;
  /** sn2.1: total gross buys in the window (token units), kept for comparison. */
  boughtGross?: number;
  /** Total supply implied by the first holder read with amounts (kept for reads that carry shares only). */
  supply?: number | null;
  why: string;
  checkedAt: string;
}

export interface TokenTrade {
  wallet: string | null;
  kind: string | null;
  toToken: string | null;
  toAmount: number | null;
  fromToken?: string | null;
  fromAmount?: number | null;
  pool: string | null;
  ts: string | null;
}

/** One page of token trades/range: trades and the cursor for the next page (null when none). */
export function parseTokenTradesPage(raw: unknown): { trades: TokenTrade[]; cursor: string | null } {
  const body = raw as { data?: unknown[]; meta?: { next_cursor?: unknown } };
  const trades: TokenTrade[] = (body?.data ?? []).map((d) => {
    const a = (d as { attributes?: Record<string, unknown> })?.attributes ?? {};
    const amt = Number(a.to_token_amount);
    const famt = Number(a.from_token_amount);
    return {
      wallet: typeof a.tx_from_address === 'string' ? a.tx_from_address : null,
      kind: typeof a.kind === 'string' ? a.kind : null,
      toToken: typeof a.to_token_address === 'string' ? a.to_token_address : null,
      toAmount: Number.isFinite(amt) ? amt : null,
      fromToken: typeof a.from_token_address === 'string' ? a.from_token_address : null,
      fromAmount: Number.isFinite(famt) ? famt : null,
      pool: typeof a.pool_address === 'string' ? a.pool_address : null,
      ts: typeof a.block_timestamp === 'string' ? a.block_timestamp : null,
    };
  });
  const c = body?.meta?.next_cursor;
  return { trades, cursor: typeof c === 'string' && c ? c : null };
}

/** Launchpad facts from tokens/{mint}/info: graduation time and the pool it moved to. */
export function launchpadFrom(raw: unknown): { completed: boolean; completedAt: string | null; migratedPool: string | null } | null {
  const lp = (raw as { data?: { attributes?: { launchpad_details?: Record<string, unknown> | null } } })?.data?.attributes?.launchpad_details;
  if (!lp) return null;
  return {
    completed: lp.completed === true,
    completedAt: typeof lp.completed_at === 'string' && Number.isFinite(Date.parse(lp.completed_at)) ? lp.completed_at : null,
    migratedPool: typeof lp.migrated_destination_pool_address === 'string' ? lp.migrated_destination_pool_address : null,
  };
}

/** The bonding curve of a graduated token: the pool its last pre-graduation trades ran on (not the pool it moved to). */
export function bondingPoolFrom(trades: TokenTrade[], migratedPool: string | null): string | null {
  const counts = new Map<string, number>();
  for (const t of trades) if (t.pool && t.pool !== migratedPool) counts.set(t.pool, (counts.get(t.pool) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** Earliest pool where the token is the base token (tokens/{mint}/pools); pairs where it is only the quote are other tokens' pools. */
export function earliestBasePool(raw: unknown, mint: string): { address: string; createdAt: string; dex: string | null } | null {
  const data = (raw as { data?: unknown[] })?.data ?? [];
  const out: { address: string; createdAt: string; dex: string | null }[] = [];
  for (const d of data) {
    const x = d as { attributes?: { address?: unknown; pool_created_at?: unknown }; relationships?: { base_token?: { data?: { id?: unknown } }; dex?: { data?: { id?: unknown } } } };
    const a = x?.attributes;
    if (typeof a?.address !== 'string' || typeof a.pool_created_at !== 'string' || !Number.isFinite(Date.parse(a.pool_created_at))) continue;
    if (x.relationships?.base_token?.data?.id !== `solana_${mint}`) continue;
    out.push({ address: a.address, createdAt: a.pool_created_at, dex: typeof x.relationships?.dex?.data?.id === 'string' ? (x.relationships.dex.data.id as string) : null });
  }
  return out.sort((p, q) => Date.parse(p.createdAt) - Date.parse(q.createdAt))[0] ?? null;
}

/** Token amount each wallet bought in [launchAt, launchAt + windowSeconds]. */
export function boughtInWindow(trades: TokenTrade[], mint: string, launchAt: string, windowSeconds: number, net = false): Record<string, number> {
  const t0 = Date.parse(launchAt);
  const out: Record<string, number> = {};
  for (const t of trades) {
    const ts = t.ts ? Date.parse(t.ts) : NaN;
    if (!t.wallet || !(ts >= t0 - 1000 && ts <= t0 + windowSeconds * 1000)) continue;
    if (t.toToken === mint && t.toAmount !== null) out[t.wallet] = (out[t.wallet] ?? 0) + t.toAmount;
    else if (net && t.fromToken === mint && t.fromAmount != null) out[t.wallet] = (out[t.wallet] ?? 0) - t.fromAmount;
  }
  if (net) for (const w of Object.keys(out)) if (!(out[w] > 0)) delete out[w];
  return out;
}

export interface HolderAmt {
  address: string;
  pct: number;
  amount: number | null;
  label: string | null;
}

/** top_holders with amounts, before any exclusion. */
export function holdersWithAmounts(raw: unknown): HolderAmt[] {
  const list = (raw as { data?: { attributes?: { holders?: unknown[] } } })?.data?.attributes?.holders ?? [];
  const out: HolderAmt[] = [];
  for (const h of list) {
    const r = h as { address?: unknown; percentage?: unknown; amount?: unknown; label?: unknown };
    const pct = Number(r.percentage);
    const amt = Number(r.amount);
    if (typeof r.address !== 'string' || !Number.isFinite(pct)) continue;
    out.push({ address: r.address, pct, amount: Number.isFinite(amt) ? amt : null, label: typeof r.label === 'string' ? r.label : null });
  }
  return out;
}

/** Total supply implied by the holder list (amount / share), from the largest holder with both. */
export function supplyFrom(holders: HolderAmt[]): number | null {
  const h = holders.find((x) => x.pct > 0 && x.amount !== null && x.amount > 0);
  return h ? (h.amount as number) / (h.pct / 100) : null;
}

const POOL_LABEL_SN = /\b(lp|pool|liquidity|bonding|curve|vault|burn)\b/i;
const r1 = (x: number): number => Math.round(x * 10) / 10;

export interface SnipersMeasure {
  /** Share of supply bought by launch snipers in the window, sold since or not. */
  boughtPct: number | null;
  /** Share they still hold now: per wallet min(bought, held now), summed. A floor (top 40 only). */
  heldPct: number | null;
  sniperWallets: number;
  snipersHolding: number;
}

/** sn2 Snipers numbers from a complete launch reading and a top-40 holder read. */
export function measureSnipers(launch: Pick<SnLaunch, 'complete' | 'bought'>, holders: HolderAmt[], exclude: ReadonlySet<string>, knownSupply: number | null = null): SnipersMeasure {
  const wallets = Object.keys(launch.bought);
  const supply = supplyFrom(holders) ?? knownSupply;
  if (!launch.complete || supply === null) return { boughtPct: null, heldPct: null, sniperWallets: wallets.length, snipersHolding: 0 };
  const boughtPct = (w: string) => (launch.bought[w] / supply) * 100;
  let held = 0;
  let holding = 0;
  for (const h of holders) {
    if (exclude.has(h.address) || (h.label && POOL_LABEL_SN.test(h.label)) || !(h.address in launch.bought)) continue;
    held += Math.min(boughtPct(h.address), h.pct);
    holding += 1;
  }
  return { boughtPct: r1(wallets.reduce((s, w) => s + boughtPct(w), 0)), heldPct: r1(held), sniperWallets: wallets.length, snipersHolding: holding };
}

export interface Sn2Row {
  ts: string;
  rulesVersion: string;
  book: string;
  buyTs: string;
  buyHash: string | null;
  mint: string;
  symbol: string | null;
  /** Snipers bought at launch %: supply bought in the first 15 seconds, sold since or not. null = not measured. */
  snipersBoughtPct: number | null;
  /** Snipers still held %: of that, what the same wallets still hold at the read. A floor. null = not measured. */
  snipersHeldPct: number | null;
  sniperWallets: number | null;
  snipersHolding: number | null;
  launchPool: string | null;
  launchAt: string | null;
  lagMinutes: number | null;
  late: boolean;
  why: string;
  fearGreed: { day: string; value: number; label: string } | null;
}

/** Per book under sn2: buys logged, measured, median of both numbers (median + n). */
export function sn2Summary(rows: (Sn2Row & Chained)[]): Record<string, { buys: number; measured: number; medianBoughtPct: number | null; medianHeldPct: number | null }> {
  const out: Record<string, { buys: number; measured: number; medianBoughtPct: number | null; medianHeldPct: number | null }> = {};
  for (const b of [...new Set(rows.map((r) => r.book))].sort()) {
    const rs = rows.filter((r) => r.book === b);
    const held = rs.map((r) => r.snipersHeldPct).filter((x): x is number => typeof x === 'number');
    const bought = rs.map((r) => r.snipersBoughtPct).filter((x): x is number => typeof x === 'number');
    out[b] = { buys: rs.length, measured: held.length, medianBoughtPct: median(bought), medianHeldPct: median(held) };
  }
  return out;
}
