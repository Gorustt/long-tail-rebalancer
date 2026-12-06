/**
 * Book S (Scout), rules bk2 (2026-12-06): a paper book that buys only on a
 * Guardian Scout sc1 "Looks good" signal and exits with the main book's pf3
 * exits (the same exit code as the strategy books, which stay untouched).
 *
 * Buy size = the smaller of the book size ($100) and the amount that sells
 * back with under 5% loss: $100, else $50, else $25 by quote-only Jupiter
 * sell tests, else no buy. Pure functions; the collector step is
 * scripts/book-s.ts. Paper only: no swap is ever built, signed or sent.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { exitFor, newTrack, nextTrack, rugOf, type SellTest, type Track } from './strategy-books';
import type { ScoutRow, SignalType } from '../scout/scout';
import { splitBadPrices, type Excluded, type ReportRules } from '../report/data-check';
import { cantFillWhy, type FillRule } from './fill-rule';
import type { Alarms } from './rug-alarm';

export const BOOK_S_CONFIG_PATH = 'config/books-bk2.1.json';
/** bk2 stays in use until bk2.1 is locked on devnet. */
export const BOOK_S_PREV_CONFIG_PATH = 'config/books-bk2.json';
const GENESIS = '0'.repeat(64);

export interface BookSConfig {
  version: string;
  startUsd: number;
  maxOpen: number;
  costPctPerSide: number;
  /** bk2.1 adds maxNewPerRun and minCashAfterBuyUsd. */
  entry: { signalTypes: SignalType[]; maxSignalAgeMin: number; maxNewPerRun?: number; minCashAfterBuyUsd?: number };
  size: { stakeUsd: number; sellTestSizesUsd: number[]; maxLossPct: number; maxTestAgeMin: number };
  exit: { stopLossPct: number; takeHalfPct: number; halfShare: number; trailingPct: number; poolDropPct: number; maxHoldHours: number; maxStaleHours: number };
  report: { rugHours: number; rugPriceShare: number; rugPoolShare: number; minClosed: number };
}

export function loadBookSConfig(filePath: string): { cfg: BookSConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as BookSConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

export interface SRow {
  ts: string;
  book: 'S';
  kind: 'buy' | 'sell';
  mint: string;
  symbol: string | null;
  pool: string | null;
  priceUsd: number;
  qty: number;
  usd: number;
  poolUsd: number | null;
  reason: string;
  /** Buys: the signal bought on, and the sell test that set the size. */
  signalType?: SignalType;
  signalHash?: string;
  sizeLossPct?: number;
  part?: 'half' | 'close';
  pnlUsd?: number;
  returnPct?: number;
  peakUsd?: number;
  entryAt?: string;
  rug?: boolean | null;
  stale?: boolean;
  rulesVersion: string;
  rulesHash: string;
  prevHash: string;
  hash: string;
}

export type NewSRow = Omit<SRow, 'prevHash' | 'hash' | 'rulesVersion' | 'rulesHash'>;

const rowHash = (row: Omit<SRow, 'hash'>): string => crypto.createHash('sha256').update(JSON.stringify(row), 'utf8').digest('hex');

export function readSLog(dir: string): SRow[] {
  const d = path.join(dir, 'log');
  if (!fs.existsSync(d)) return [];
  const out: SRow[] = [];
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) if (line.trim()) out.push(JSON.parse(line) as SRow);
  }
  return out;
}

export function verifySLog(rows: SRow[]): boolean {
  let prev = GENESIS;
  for (const r of rows) {
    const { hash, ...rest } = r;
    if (r.prevHash !== prev || rowHash(rest) !== hash) return false;
    prev = hash;
  }
  return true;
}

export const sTip = (rows: SRow[]): string => (rows.length ? rows[rows.length - 1].hash : GENESIS);

export function chainSRows(existing: SRow[], rows: NewSRow[], rules: { version: string; hash: string }): SRow[] {
  let prev = sTip(existing);
  return rows.map((r) => {
    const base = { ...r, rulesVersion: rules.version, rulesHash: rules.hash, prevHash: prev };
    const row = { ...base, hash: rowHash(base) };
    prev = row.hash;
    return row;
  });
}

export function appendSLog(dir: string, existing: SRow[], rows: NewSRow[], rules: { version: string; hash: string }): SRow[] {
  const add = chainSRows(existing, rows, rules);
  if (!add.length) return add;
  const byDay = new Map<string, SRow[]>();
  for (const r of add) byDay.set(r.ts.slice(0, 10), [...(byDay.get(r.ts.slice(0, 10)) ?? []), r]);
  fs.mkdirSync(path.join(dir, 'log'), { recursive: true });
  for (const [day, rs] of byDay) fs.appendFileSync(path.join(dir, 'log', `${day}.jsonl`), rs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return add;
}

export interface SPosition {
  mint: string;
  symbol: string | null;
  pool: string | null;
  entryAt: string;
  entryPrice: number;
  entryPool: number | null;
  stake: number;
  qty: number;
  halfDone: boolean;
  backUsd: number;
}

export interface SState {
  cash: number;
  open: SPosition[];
  bought: Set<string>;
}

export const sKey = (p: { mint: string; entryAt: string }): string => `S|${p.mint}|${p.entryAt}`;

export function replaySLog(rows: SRow[], cfg: BookSConfig): SState {
  const s: SState = { cash: cfg.startUsd, open: [], bought: new Set() };
  for (const r of rows) {
    if (r.kind === 'buy') {
      s.cash -= r.usd;
      s.bought.add(r.mint);
      s.open.push({ mint: r.mint, symbol: r.symbol, pool: r.pool, entryAt: r.ts, entryPrice: r.priceUsd, entryPool: r.poolUsd, stake: r.usd, qty: r.qty, halfDone: false, backUsd: 0 });
      continue;
    }
    s.cash += r.usd;
    const p = s.open.find((o) => o.mint === r.mint);
    if (!p) continue;
    if (r.part === 'half') {
      p.qty -= r.qty;
      p.halfDone = true;
      p.backUsd += r.usd;
    } else s.open = s.open.filter((o) => o !== p);
  }
  return s;
}

/** One sell-test size: quote-only, token -> SOL. */
export interface SizeTest {
  usd: number;
  route: boolean | null;
  lossPct: number | null;
}

/**
 * The buy size: the largest tested size (never above the book size) whose
 * sell has a route and loses under maxLossPct. Sizes are taken largest first;
 * a size with no result yet stops the pick (the caller quotes it first).
 */
export function pickSize(tests: SizeTest[], cfg: BookSConfig): { usd: number; lossPct: number } | { usd: null; why: string; next?: number } {
  const sizes = [...cfg.size.sellTestSizesUsd].filter((u) => u <= cfg.size.stakeUsd).sort((a, b) => b - a);
  const parts: string[] = [];
  for (const usd of sizes) {
    const t = tests.find((x) => x.usd === usd);
    if (!t) return { usd: null, why: `no $${usd} sell test yet`, next: usd };
    if (t.route === null) return { usd: null, why: `$${usd} sell test could not run` };
    if (t.route === false) {
      parts.push(`$${usd} no route`);
      continue;
    }
    if (t.lossPct === null) return { usd: null, why: `$${usd} sell test could not run` };
    if (t.lossPct < cfg.size.maxLossPct) return { usd, lossPct: t.lossPct };
    parts.push(`$${usd} loses ${t.lossPct.toFixed(1)}%`);
  }
  return { usd: null, why: `sell test: ${parts.join(', ')}` };
}

export interface SInputs {
  nowMs: number;
  /** Scout signal rows at most entry.maxSignalAgeMin old. */
  signals: ScoutRow[];
  /** Fresh price and pool money (tokens/multi, CoinGecko API). */
  quotes: Record<string, { priceUsd: number | null; poolUsd: number | null }>;
  watchExits: Record<string, string[]>;
  sellTests: Record<string, SellTest>;
  /** Sell tests for buy sizing by mint. */
  sizeTests: Record<string, SizeTest[]>;
  /** Fill rule fl1, once locked: buys in a pool under 20x the buy are skipped. */
  fill?: FillRule | null;
  /** Rug alarm ra1, once locked: mint -> alarms; a position sells on an alarm after its buy. */
  rugAlarms?: Alarms;
}

export interface SPlan {
  rows: NewSRow[];
  track: Record<string, Track>;
  closedRugs: Record<string, boolean>;
  /** Signals not bought this run, with the reason. */
  passed: { mint: string; symbol: string | null; type: SignalType; why: string }[];
}

const sellUsd = (qty: number, price: number, costPct: number): number => qty * price * (1 - costPct / 100);

/** Signals book S could buy now: right type, fresh, not bought before (one per token, first signal wins). */
export function buyableSignals(rows: SRow[], signals: ScoutRow[], cfg: BookSConfig, nowMs: number): ScoutRow[] {
  const bought = new Set(rows.filter((r) => r.kind === 'buy').map((r) => r.mint));
  const seen = new Set<string>();
  const out: ScoutRow[] = [];
  for (const s of [...signals].sort((a, b) => a.ts.localeCompare(b.ts))) {
    if (s.kind !== 'signal' || !cfg.entry.signalTypes.includes(s.type) || bought.has(s.mint) || seen.has(s.mint)) continue;
    if ((nowMs - Date.parse(s.ts)) / 60_000 > cfg.entry.maxSignalAgeMin) continue;
    seen.add(s.mint);
    out.push(s);
  }
  return out;
}

/** One run: exits first (pf3, the strategy books' exit code), then buys on fresh signals. Pure. */
export function planBookS(rows: SRow[], trackIn: Record<string, Track>, inp: SInputs, cfg: BookSConfig): SPlan {
  const state = replaySLog(rows, cfg);
  const ts = new Date(inp.nowMs).toISOString();
  const cost = cfg.costPctPerSide;
  const out: NewSRow[] = [];
  const track: Record<string, Track> = {};
  const closedRugs: Record<string, boolean> = {};
  const read = (mint: string) => {
    const q = inp.quotes[mint];
    return q && q.priceUsd !== null && q.priceUsd > 0 ? { price: q.priceUsd, pool: q.poolUsd } : { price: null, pool: q?.poolUsd ?? null };
  };

  for (const [k, prev] of Object.entries(trackIn)) {
    if (!prev.closed) continue;
    const { price, pool } = read(k.split('|')[1]);
    const t = nextTrack(prev, price, pool, inp.nowMs, cfg);
    if (t.rug === null || t.rug === undefined) track[k] = t;
    else closedRugs[k] = t.rug;
  }

  for (const p of [...state.open]) {
    const k = sKey(p);
    const { price, pool } = read(p.mint);
    const tr = nextTrack(trackIn[k] ?? newTrack(p), price, pool, inp.nowMs, cfg);
    const ex = exitFor(p, price, pool, tr, inp, cfg);
    if (!ex) {
      track[k] = tr;
      continue;
    }
    const at = price ?? p.entryPrice;
    if (ex.part === 'half') {
      const q = p.qty * cfg.exit.halfShare;
      const usd = sellUsd(q, at, cost);
      out.push({ ts, book: 'S', kind: 'sell', mint: p.mint, symbol: p.symbol, pool: p.pool, priceUsd: at, qty: q, usd, poolUsd: pool, reason: ex.reason, part: 'half' });
      state.cash += usd;
      p.qty -= q;
      p.halfDone = true;
      p.backUsd += usd;
      track[k] = tr;
      continue;
    }
    const usd = sellUsd(p.qty, at, cost);
    const back = p.backUsd + usd;
    const rug = rugOf(tr, inp.nowMs, cfg);
    out.push({
      ts, book: 'S', kind: 'sell', mint: p.mint, symbol: p.symbol, pool: p.pool, priceUsd: at, qty: p.qty, usd, poolUsd: pool, reason: ex.reason, part: 'close',
      pnlUsd: back - p.stake, returnPct: (back / p.stake - 1) * 100, peakUsd: tr.peak, entryAt: p.entryAt, rug, ...(ex.stale ? { stale: true } : {}),
    });
    if (rug === null) track[k] = { ...tr, closed: true, rug };
    else closedRugs[k] = rug;
    state.cash += usd;
    state.open = state.open.filter((o) => o !== p);
  }

  const passed: SPlan['passed'] = [];
  const perRun = cfg.entry.maxNewPerRun;
  const cashFloor = cfg.entry.minCashAfterBuyUsd ?? 0;
  const cands = buyableSignals(rows, inp.signals, cfg, inp.nowMs).map((s) => ({ s, size: pickSize(inp.sizeTests[s.mint] ?? [], cfg) }));
  // bk2.1: larger size first, then lower sell-test loss, then the older signal.
  if (typeof perRun === 'number') {
    const usd = (c: (typeof cands)[number]) => c.size.usd ?? -1;
    const loss = (c: (typeof cands)[number]) => (c.size.usd !== null ? c.size.lossPct : Infinity);
    cands.sort((a, b) => usd(b) - usd(a) || loss(a) - loss(b) || a.s.ts.localeCompare(b.s.ts));
  }
  let newBuys = 0;
  for (const { s, size } of cands) {
    const skip = (why: string) => passed.push({ mint: s.mint, symbol: s.symbol, type: s.type, why });
    if (state.bought.has(s.mint)) continue;
    if (size.usd === null) {
      skip(size.why);
      continue;
    }
    if (state.open.length >= cfg.maxOpen) {
      skip(`would buy, but ${cfg.maxOpen} positions are open`);
      continue;
    }
    if (typeof perRun === 'number' && newBuys >= perRun) {
      skip(`would buy, but ${perRun} new buys this run already`);
      continue;
    }
    if (state.cash - size.usd < cashFloor) {
      skip(cashFloor > 0 ? `would buy, but less than $${cashFloor} cash would be left` : 'would buy, but cash is too low');
      continue;
    }
    const q = inp.quotes[s.mint];
    const price = q && q.priceUsd !== null && q.priceUsd > 0 ? q.priceUsd : (s.priceUsd as number);
    const poolUsd = q?.poolUsd ?? s.liquidityUsd;
    const noFill = cantFillWhy(size.usd, poolUsd, inp.fill);
    if (noFill) {
      skip(noFill);
      continue;
    }
    const qty = (size.usd * (1 - cost / 100)) / price;
    const reason = `Scout ${s.type === 'realTraders' ? 'Real traders' : s.type === 'retest' ? 'Retest' : 'New pair'} Looks good; $${size.usd} sells back with ${size.lossPct.toFixed(1)}% loss`;
    out.push({ ts, book: 'S', kind: 'buy', mint: s.mint, symbol: s.symbol, pool: s.pool, priceUsd: price, qty, usd: size.usd, poolUsd, reason, signalType: s.type, signalHash: s.hash, sizeLossPct: Math.round(size.lossPct * 100) / 100 });
    state.cash -= size.usd;
    state.bought.add(s.mint);
    const p: SPosition = { mint: s.mint, symbol: s.symbol, pool: s.pool, entryAt: ts, entryPrice: price, entryPool: poolUsd, stake: size.usd, qty, halfDone: false, backUsd: 0 };
    state.open.push(p);
    track[sKey(p)] = newTrack(p);
    newBuys += 1;
  }
  return { rows: out, track, closedRugs, passed };
}

export interface SStats {
  /** Closed trades left out by the report data checks (rp1); absent when no check ran. */
  excluded?: Excluded[];
  excludedCount?: number;
  /** Of those, trades whose buy fails the fill rule fl1. */
  cantFillCount?: number;
  book: 'S';
  name: string;
  closed: number;
  open: number;
  meanPct: number | null;
  medianPct: number | null;
  /** Median with its trade count, e.g. "-48.5% (n=11)". */
  median: string | null;
  winPct: number | null;
  rugs: number;
  rugKnown: number;
  tooEarly: boolean;
  cashUsd: number;
}

const r1 = (x: number): number => Math.round(x * 10) / 10;

/** Book S numbers for trades closed in [fromMs, toMs), the same measures as the strategy books' summary. */
export function summarizeS(rows: SRow[], cfg: BookSConfig, fromMs: number, toMs: number, rugs: Record<string, boolean> = {}, checks: ReportRules | null = null, fill: FillRule | null = null): SStats {
  const state = replaySLog(rows, cfg);
  const buys = new Map(rows.filter((r) => r.kind === 'buy').map((r) => [`${r.mint}|${r.ts}`, r]));
  const all = rows.filter((r) => r.kind === 'sell' && r.part === 'close' && Date.parse(r.ts) >= fromMs && Date.parse(r.ts) < toMs);
  const { kept: closes, excluded } = splitBadPrices(all, (c) => buys.get(`${c.mint}|${c.entryAt}`), checks, fill);
  const rugAt = (r: SRow): boolean | null => (r.rug === true ? true : r.entryAt ? (rugs[sKey({ mint: r.mint, entryAt: r.entryAt })] ?? r.rug ?? null) : (r.rug ?? null));
  const xs = closes.map((r) => r.returnPct ?? 0);
  const sorted = [...xs].sort((a, b) => a - b);
  const median = sorted.length === 0 ? null : sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return {
    book: 'S',
    name: 'S · Scout',
    closed: closes.length,
    open: state.open.length,
    meanPct: xs.length ? r1(xs.reduce((s, x) => s + x, 0) / xs.length) : null,
    medianPct: median === null ? null : r1(median),
    median: median === null ? null : `${r1(median)}% (n=${xs.length})`,
    winPct: xs.length ? r1((xs.filter((x) => x > 0).length / xs.length) * 100) : null,
    rugs: closes.filter((r) => rugAt(r) === true).length,
    rugKnown: closes.filter((r) => rugAt(r) !== null).length,
    tooEarly: closes.length < cfg.report.minClosed,
    cashUsd: r1(state.cash),
    ...(checks || fill ? { excluded, excludedCount: excluded.length, cantFillCount: excluded.filter((e) => e.why.startsWith("can't fill")).length } : {}),
  };
}

export function bookSMemoText(version: string, hash: string, tip: string, rows: number): string {
  return `guardian-book-s|rules=${version}:${hash}|tip=${tip}|rows=${rows}`;
}
