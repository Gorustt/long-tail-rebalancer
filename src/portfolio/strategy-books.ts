/**
 * Strategy books bk1 (2026-12-06): forward tests of strategies A Real
 * Volume, B Confirmed Momentum and C Early Runner, plus two control books
 * (buy every radar token, buy every trending token) with the same exits.
 *
 * Paper trades only: nothing is ever built, signed or sent. The
 * hash-chained log (state/books/log) is the record of every buy and sell;
 * cash and positions are rebuilt from it. The highest price, lowest price
 * and lowest pool read while a position is open live in a small tracker
 * file, because they come from reads between trades; each closing sell
 * row copies the peak and the rug result so the log stays self-contained.
 *
 * The main practice book (pf2, src/portfolio/paper.ts) is not touched.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { splitBadPrices, type Excluded, type ReportRules } from '../report/data-check';
import { cantFillWhy, type FillRule } from './fill-rule';
import { alarmFor, type Alarms } from './rug-alarm';

export const BOOKS_CONFIG_PATH = 'config/books-bk1.json';
export const GENESIS = '0'.repeat(64);

export type StrategyBook = 'A' | 'B' | 'C';
export type ControlBook = 'all' | 'trending';
export type BookId = StrategyBook | ControlBook;
export const STRATEGY_BOOKS: StrategyBook[] = ['A', 'B', 'C'];
export const CONTROL_BOOKS: ControlBook[] = ['all', 'trending'];
export const ALL_BOOKS: BookId[] = [...STRATEGY_BOOKS, ...CONTROL_BOOKS];

export interface BooksConfig {
  version: string;
  startUsd: number;
  maxOpen: number;
  costPctPerSide: number;
  common: {
    minConfidence: number;
    minSafety: number;
    realVolumeMaxAgeMin: number;
    realVolumeLabels: string[];
    skipExitStatus: string[];
  };
  books: {
    A: { name: string; stakeUsd: number; realVolumeLabels: string[]; minAgeHours: number; sellTest: { sizeUsd: number; maxLossPct: number; maxAgeMin: number } };
    B: { name: string; stakeUsd: number; strategyVerdict: string };
    C: { name: string; stakeUsd: number; realVolumeLabels: string[]; maxAgeHours: number; buysRising: { maxGapMin: number } };
  };
  controls: { stakeUsd: number; buyAll: boolean; trending: boolean };
  exit: {
    stopLossPct: number;
    takeHalfPct: number;
    halfShare: number;
    trailingPct: number;
    poolDropPct: number;
    maxHoldHours: number;
    maxStaleHours: number;
  };
  report: { rugHours: number; rugPriceShare: number; rugPoolShare: number; minClosed: number };
}

export function loadBooksConfig(filePath: string): { cfg: BooksConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as BooksConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

export const bookName = (b: BookId, cfg: BooksConfig): string =>
  b === 'all' ? 'Buy all (control)' : b === 'trending' ? 'Trending (control)' : `${b} · ${cfg.books[b].name}`;

/* ---------------- log ---------------- */

export interface BookRow {
  ts: string;
  book: BookId;
  kind: 'buy' | 'sell';
  mint: string;
  symbol: string | null;
  pool: string | null;
  /** Market price read (before costs). */
  priceUsd: number;
  /** Tokens bought, or sold in this row. */
  qty: number;
  /** Cash out for a buy (the stake), cash in for a sell (after costs). */
  usd: number;
  /** Pool money at the read, when known. */
  poolUsd: number | null;
  reason: string;
  /** Sells: 'half' keeps the position open; 'close' ends it. */
  part?: 'half' | 'close';
  /** Closing sell: profit after costs against the stake, over the whole position. */
  pnlUsd?: number;
  returnPct?: number;
  /** Closing sell: highest price read while open. */
  peakUsd?: number;
  /** Closing sell: when the position was bought (with book and mint, the key of its reads). */
  entryAt?: string;
  /** Closing sell: rug seen so far in the first report.rugHours; null when not decided yet (reads go on after the sale until that window ends). */
  rug?: boolean | null;
  stale?: boolean;
  rulesVersion: string;
  rulesHash: string;
  prevHash: string;
  hash: string;
}

export type NewBookRow = Omit<BookRow, 'prevHash' | 'hash' | 'rulesVersion' | 'rulesHash'>;

export function rowHash(row: Omit<BookRow, 'hash'>): string {
  return crypto.createHash('sha256').update(JSON.stringify(row), 'utf8').digest('hex');
}

export function readBookLog(dir: string): BookRow[] {
  const d = path.join(dir, 'log');
  if (!fs.existsSync(d)) return [];
  const rows: BookRow[] = [];
  for (const f of fs.readdirSync(d).filter((x) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(x)).sort()) {
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line) as BookRow);
      } catch {
        /* a torn last line is ignored; verifyBookLog reports the chain */
      }
    }
  }
  return rows;
}

export function verifyBookLog(rows: BookRow[]): boolean {
  let prev = GENESIS;
  for (const r of rows) {
    const { hash, ...rest } = r;
    if (r.prevHash !== prev || rowHash(rest) !== hash) return false;
    prev = hash;
  }
  return true;
}

export const bookTip = (rows: BookRow[]): string => (rows.length ? rows[rows.length - 1].hash : GENESIS);

export function chainBookRows(existing: BookRow[], rows: NewBookRow[], rules: { version: string; hash: string }): BookRow[] {
  let prev = bookTip(existing);
  return rows.map((r) => {
    const withPrev = { ...r, rulesVersion: rules.version, rulesHash: rules.hash, prevHash: prev };
    const hash = rowHash(withPrev);
    prev = hash;
    return { ...withPrev, hash };
  });
}

export function appendBookLog(dir: string, existing: BookRow[], rows: NewBookRow[], rules: { version: string; hash: string }): BookRow[] {
  if (!rows.length) return [];
  if (!verifyBookLog(existing)) throw new Error('books log chain is broken — refusing to append');
  const out = chainBookRows(existing, rows, rules);
  fs.mkdirSync(path.join(dir, 'log'), { recursive: true });
  const byDay = new Map<string, BookRow[]>();
  for (const r of out) byDay.set(r.ts.slice(0, 10), [...(byDay.get(r.ts.slice(0, 10)) ?? []), r]);
  for (const [day, list] of byDay) fs.appendFileSync(path.join(dir, 'log', `${day}.jsonl`), list.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return out;
}

/* ---------------- positions ---------------- */

export interface BookPosition {
  book: BookId;
  mint: string;
  symbol: string | null;
  pool: string | null;
  entryAt: string;
  entryPrice: number;
  entryPool: number | null;
  stake: number;
  /** Tokens still held. */
  qty: number;
  halfDone: boolean;
  /** Cash already back from a half sale. */
  backUsd: number;
}

export interface BookState {
  cash: number;
  open: BookPosition[];
  bought: Set<string>;
}

export const posKey = (p: { book: BookId; mint: string; entryAt: string }): string => `${p.book}|${p.mint}|${p.entryAt}`;

export function replayBookLog(rows: BookRow[], cfg: BooksConfig): Record<BookId, BookState> {
  const out = {} as Record<BookId, BookState>;
  for (const b of ALL_BOOKS) out[b] = { cash: cfg.startUsd, open: [], bought: new Set() };
  for (const r of rows) {
    const b = out[r.book];
    if (!b) continue;
    if (r.kind === 'buy') {
      b.cash -= r.usd;
      b.bought.add(r.mint);
      b.open.push({ book: r.book, mint: r.mint, symbol: r.symbol, pool: r.pool, entryAt: r.ts, entryPrice: r.priceUsd, entryPool: r.poolUsd, stake: r.usd, qty: r.qty, halfDone: false, backUsd: 0 });
      continue;
    }
    b.cash += r.usd;
    const p = b.open.find((o) => o.mint === r.mint);
    if (!p) continue;
    if (r.part === 'half') {
      p.qty -= r.qty;
      p.halfDone = true;
      p.backUsd += r.usd;
    } else {
      b.open = b.open.filter((o) => o !== p);
    }
  }
  return out;
}

/** Reads between trades for an open position (kept outside the log). */
export interface Track {
  entryAt: string;
  entryPrice: number;
  entryPool: number | null;
  peak: number;
  low: number;
  poolLow: number | null;
  /** Last time a price was read for it. */
  lastPriceAt: string;
  /** Set once sold: reads go on until the rug window ends, then rug is final. */
  closed?: boolean;
  rug?: boolean | null;
}

/* ---------------- inputs ---------------- */

export interface BookRadarRow {
  mint: string;
  symbol: string | null;
  pool: string | null;
  ts?: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  trendingRank: number | null;
  safety: number | null;
  safetyConfidence: number | null;
  opportunityConfidence: number | null;
  dangers?: string[] | null;
  ageHours?: number | null;
  market?: { buysH1?: number | null } | null;
}

export interface Quote {
  mint: string;
  priceUsd: number | null;
  poolUsd: number | null;
}

export interface SellTest {
  status: string;
  at: string;
  sizes?: { usd: number; route: boolean; lossPct: number | null }[];
}

export interface BookInputs {
  nowMs: number;
  radar: BookRadarRow[];
  /** Fresh reads for open positions and B buys off the radar. */
  quotes: Record<string, Quote>;
  /** Watch EXIT alert times by mint. */
  watchExits: Record<string, string[]>;
  sellTests: Record<string, SellTest>;
  realVolume: Record<string, { ts: string; label: string }>;
  /** Buys in the last hour at the token's previous radar read: mint -> { ts, buysH1 }. */
  prevBuysH1: Record<string, { ts: string; buysH1: number | null }>;
  /** Strategy s1-v2 BUY NOW verdicts still valid now. */
  strategyBuys: { mint: string; checkAt: string; validUntil: string }[];
  /** Fill rule fl1, once locked: buys in a pool under 20x the buy are skipped. */
  fill?: FillRule | null;
  /** Rug alarm ra1, once locked: mint -> alarms; a position sells on an alarm after its buy. */
  rugAlarms?: Alarms;
}

/* ---------------- entry ---------------- */

const minutesAgo = (iso: string | undefined, nowMs: number): number => (iso ? (nowMs - Date.parse(iso)) / 60_000 : Infinity);

/** Why the common rules turn a radar row down this run, or null when it passes. */
export function commonBlock(t: BookRadarRow, inp: BookInputs, cfg: BooksConfig, labels: string[] = cfg.common.realVolumeLabels): string | null {
  const c = cfg.common;
  if (!(t.priceUsd !== null && t.priceUsd > 0)) return 'no price';
  if ((t.safetyConfidence ?? -1) < c.minConfidence || (t.opportunityConfidence ?? -1) < c.minConfidence) return 'Not enough data';
  if (t.dangers === undefined || t.dangers === null) return 'dangers not recorded';
  if (t.dangers.length > 0) return `danger: ${t.dangers[0]}`;
  if (t.safety === null || t.safety < c.minSafety) return `Safety ${t.safety ?? 'n/a'} under ${c.minSafety}`;
  const rv = inp.realVolume[t.mint];
  if (!rv || minutesAgo(rv.ts, inp.nowMs) > c.realVolumeMaxAgeMin) return 'no fresh Real Volume read';
  if (!labels.includes(rv.label)) return `volume: ${rv.label}`;
  if (c.skipExitStatus.includes(inp.sellTests[t.mint]?.status ?? '')) return 'no sell route';
  return null;
}

/** 'buy: <reason>' or the reason a strategy book passes on a radar row. */
export function entryCheck(book: StrategyBook, t: BookRadarRow, inp: BookInputs, cfg: BooksConfig): { buy: boolean; why: string } {
  if (book === 'A') {
    const a = cfg.books.A;
    const no = commonBlock(t, inp, cfg, a.realVolumeLabels);
    if (no) return { buy: false, why: no };
    if (typeof t.ageHours !== 'number') return { buy: false, why: 'age unknown' };
    if (t.ageHours <= a.minAgeHours) return { buy: false, why: `age ${t.ageHours.toFixed(1)}h, needs over ${a.minAgeHours}h` };
    const st = inp.sellTests[t.mint];
    if (!st || minutesAgo(st.at, inp.nowMs) > a.sellTest.maxAgeMin) return { buy: false, why: `no $${a.sellTest.sizeUsd} sell test in the last ${a.sellTest.maxAgeMin} min` };
    const s = st.sizes?.find((x) => x.usd === a.sellTest.sizeUsd);
    if (!s || !s.route || s.lossPct === null) return { buy: false, why: `no route for a $${a.sellTest.sizeUsd} sell` };
    if (s.lossPct >= a.sellTest.maxLossPct) return { buy: false, why: `$${a.sellTest.sizeUsd} sell loses ${s.lossPct.toFixed(1)}%` };
    return { buy: true, why: `Mostly real volume, ${t.ageHours.toFixed(0)}h old, $${a.sellTest.sizeUsd} sells back with ${s.lossPct.toFixed(1)}% loss` };
  }
  if (book === 'B') {
    const v = inp.strategyBuys.find((x) => x.mint === t.mint && Date.parse(x.checkAt) <= inp.nowMs && Date.parse(x.validUntil) >= inp.nowMs);
    if (!v) return { buy: false, why: 'no valid BUY NOW from the 30-minute check' };
    const no = commonBlock(t, inp, cfg);
    if (no) return { buy: false, why: no };
    return { buy: true, why: '30-minute check passed: price held, liquidity held, buys at least sells' };
  }
  const c = cfg.books.C;
  const no = commonBlock(t, inp, cfg, c.realVolumeLabels);
  if (no) return { buy: false, why: no };
  if (typeof t.ageHours !== 'number') return { buy: false, why: 'age unknown' };
  if (t.ageHours >= c.maxAgeHours) return { buy: false, why: `age ${t.ageHours.toFixed(1)}h, needs under ${c.maxAgeHours}h` };
  const now = t.market?.buysH1;
  const prev = inp.prevBuysH1[t.mint];
  if (typeof now !== 'number') return { buy: false, why: 'buys 1h not read' };
  if (!prev || typeof prev.buysH1 !== 'number' || minutesAgo(prev.ts, Date.parse(t.ts ?? new Date(inp.nowMs).toISOString())) > c.buysRising.maxGapMin) {
    return { buy: false, why: 'no earlier buys read to compare' };
  }
  if (!(now > prev.buysH1)) return { buy: false, why: `buys 1h ${now}, not above ${prev.buysH1}` };
  return { buy: true, why: `Young (${t.ageHours.toFixed(1)}h), Mostly real volume, buys 1h rising ${prev.buysH1} → ${now}` };
}

/* ---------------- one run ---------------- */

const sellUsd = (qty: number, price: number, costPct: number): number => qty * price * (1 - costPct / 100);

export function exitFor(
  p: Pick<BookPosition, 'mint' | 'entryAt' | 'entryPrice' | 'entryPool' | 'halfDone'>,
  price: number | null,
  pool: number | null,
  tr: Track,
  inp: Pick<BookInputs, 'nowMs' | 'watchExits' | 'sellTests' | 'rugAlarms'>,
  cfg: Pick<BooksConfig, 'exit'>,
): { part: 'half' | 'close'; reason: string; stale?: boolean } | null {
  const x = cfg.exit;
  const heldH = (inp.nowMs - Date.parse(p.entryAt)) / 3_600_000;
  if ((inp.watchExits[p.mint] ?? []).some((t) => Date.parse(t) > Date.parse(p.entryAt))) return { part: 'close', reason: 'Watch says get out' };
  const ra = alarmFor(inp.rugAlarms, p.mint, p.entryAt);
  if (ra) return { part: 'close', reason: ra };
  if (inp.sellTests[p.mint]?.status === 'NO_ROUTE' && Date.parse(inp.sellTests[p.mint].at) > Date.parse(p.entryAt)) {
    return { part: 'close', reason: 'Honeypot check found no sell route' };
  }
  if (price === null) {
    if ((inp.nowMs - Date.parse(tr.lastPriceAt)) / 3_600_000 >= x.maxStaleHours || heldH >= x.maxHoldHours) return { part: 'close', reason: 'No price read for too long', stale: true };
    return null;
  }
  const chg = (price / p.entryPrice - 1) * 100;
  if (chg <= x.stopLossPct) return { part: 'close', reason: `Stop loss: price ${Math.round(chg)}% since the buy` };
  if (p.entryPool && pool !== null && (pool / p.entryPool - 1) * 100 <= x.poolDropPct) {
    return { part: 'close', reason: `Liquidity fell ${Math.round((pool / p.entryPool - 1) * 100)}% since the buy` };
  }
  if (!p.halfDone && chg >= x.takeHalfPct) return { part: 'half', reason: `Sold half at +${Math.round(chg)}%` };
  if (p.halfDone && price <= tr.peak * (1 - x.trailingPct / 100)) {
    return { part: 'close', reason: `Trailing stop: ${Math.round((price / tr.peak - 1) * 100)}% from the high` };
  }
  if (heldH >= x.maxHoldHours) return { part: 'close', reason: `Time limit: held ${x.maxHoldHours} hours` };
  return null;
}

/** Rug in the first rugHours, from the tracked lows; null while that window is still open. */
export function rugOf(tr: Track | undefined, nowMs: number, cfg: Pick<BooksConfig, 'report'>): boolean | null {
  const r = cfg.report;
  if (!tr) return null;
  const hit = tr.low <= tr.entryPrice * r.rugPriceShare || (tr.entryPool !== null && tr.entryPool > 0 && tr.poolLow !== null && tr.poolLow <= tr.entryPool * r.rugPoolShare);
  if (hit) return true;
  return nowMs - Date.parse(tr.entryAt) >= r.rugHours * 3_600_000 ? false : null;
}

/** Next reads for one position (open, or sold and still inside its rug window). */
export function nextTrack(prev: Track, price: number | null, pool: number | null, nowMs: number, cfg: Pick<BooksConfig, 'report'>): Track {
  const inRugWindow = nowMs - Date.parse(prev.entryAt) <= cfg.report.rugHours * 3_600_000;
  const t: Track = {
    ...prev,
    peak: price !== null && !prev.closed ? Math.max(prev.peak, price) : prev.peak,
    low: price !== null && inRugWindow ? Math.min(prev.low, price) : prev.low,
    poolLow: pool !== null && pool > 0 && inRugWindow ? (prev.poolLow === null ? pool : Math.min(prev.poolLow, pool)) : prev.poolLow,
    lastPriceAt: price !== null ? new Date(nowMs).toISOString() : prev.lastPriceAt,
  };
  if (t.closed) t.rug = rugOf(t, nowMs, cfg);
  return t;
}

export interface CheckRow {
  ts: string;
  mint: string;
  symbol: string | null;
  pool: string | null;
  priceUsd: number | null;
  safety: number | null;
  safetyConfidence: number | null;
  opportunityConfidence: number | null;
  dangers: string[] | null;
  realVolume: string | null;
  ageHours: number | null;
  buysH1: number | null;
  prevBuysH1: number | null;
  sell1kLossPct: number | null;
  A: string;
  B: string;
  C: string;
}

export interface RunPlan {
  rows: NewBookRow[];
  /** Reads for open positions and for sold ones still inside their rug window. */
  track: Record<string, Track>;
  checks: CheckRow[];
  /** Rug results that became final this run (position key -> rug). */
  closedRugs: Record<string, boolean>;
}

export const newTrack = (p: Pick<BookPosition, 'entryAt' | 'entryPrice' | 'entryPool'>): Track => ({
  entryAt: p.entryAt, entryPrice: p.entryPrice, entryPool: p.entryPool, peak: p.entryPrice, low: p.entryPrice, poolLow: p.entryPool, lastPriceAt: p.entryAt,
});

/**
 * One run: update the reads of open positions, sell (half or close), then
 * buy. Pure: returns the new rows, the next tracker and one check row per
 * radar token (why each strategy book bought it or passed).
 */
export function planBooks(rows: BookRow[], trackIn: Record<string, Track>, inp: BookInputs, cfg: BooksConfig): RunPlan {
  const state = replayBookLog(rows, cfg);
  const ts = new Date(inp.nowMs).toISOString();
  const radarBy = new Map(inp.radar.map((t) => [t.mint, t]));
  const read = (mint: string): { price: number | null; pool: number | null } => {
    const q = inp.quotes[mint];
    if (q && q.priceUsd !== null && q.priceUsd > 0) return { price: q.priceUsd, pool: q.poolUsd };
    const r = radarBy.get(mint);
    if (r && r.priceUsd !== null && r.priceUsd > 0) return { price: r.priceUsd, pool: r.liquidityUsd };
    return { price: null, pool: q?.poolUsd ?? null };
  };
  const track: Record<string, Track> = {};
  const closedRugs: Record<string, boolean> = {};
  const out: NewBookRow[] = [];
  const cost = cfg.costPctPerSide;

  // Positions sold inside their rug window: keep reading until it ends.
  for (const [k, prev] of Object.entries(trackIn)) {
    if (!prev.closed) continue;
    const mint = k.split('|')[1];
    const { price, pool } = read(mint);
    const t = nextTrack(prev, price, pool, inp.nowMs, cfg);
    if (t.rug === null || t.rug === undefined) track[k] = t;
    else closedRugs[k] = t.rug;
  }

  for (const book of ALL_BOOKS) {
    const b = state[book];
    for (const p of [...b.open]) {
      const k = posKey(p);
      const { price, pool } = read(p.mint);
      const tr = nextTrack(trackIn[k] ?? newTrack(p), price, pool, inp.nowMs, cfg);
      const ex = exitFor(p, price, pool, tr, inp, cfg);
      if (!ex) {
        track[k] = tr;
        continue;
      }
      const at = price ?? (inp.quotes[p.mint]?.priceUsd || null) ?? p.entryPrice;
      if (ex.part === 'half') {
        const q = p.qty * cfg.exit.halfShare;
        const usd = sellUsd(q, at, cost);
        out.push({ ts, book, kind: 'sell', mint: p.mint, symbol: p.symbol, pool: p.pool, priceUsd: at, qty: q, usd, poolUsd: pool, reason: ex.reason, part: 'half' });
        b.cash += usd;
        p.qty -= q;
        p.halfDone = true;
        p.backUsd += usd;
        track[k] = tr;
        continue;
      }
      const usd = sellUsd(p.qty, at, cost);
      const back = p.backUsd + usd;
      out.push({
        ts, book, kind: 'sell', mint: p.mint, symbol: p.symbol, pool: p.pool, priceUsd: at, qty: p.qty, usd, poolUsd: pool, reason: ex.reason, part: 'close',
        pnlUsd: back - p.stake, returnPct: (back / p.stake - 1) * 100, peakUsd: tr.peak, entryAt: p.entryAt, rug: rugOf(tr, inp.nowMs, cfg),
        ...(ex.stale ? { stale: true } : {}),
      });
      const done = { ...tr, closed: true, rug: rugOf(tr, inp.nowMs, cfg) };
      if (done.rug === null) track[k] = done;
      else closedRugs[k] = done.rug;
      b.cash += usd;
      b.open = b.open.filter((o) => o !== p);
    }
  }

  // Buys. One check row per radar token; B needs this run's radar row too, for the common rules.
  const checks: CheckRow[] = [];
  const order = [...inp.radar].sort((a, c) => (a.trendingRank ?? 999) - (c.trendingRank ?? 999));
  for (const t of order) {
    const st = inp.sellTests[t.mint];
    const s1k = st && minutesAgo(st.at, inp.nowMs) <= cfg.books.A.sellTest.maxAgeMin ? st.sizes?.find((x) => x.usd === cfg.books.A.sellTest.sizeUsd) : undefined;
    const row: CheckRow = {
      ts, mint: t.mint, symbol: t.symbol, pool: t.pool, priceUsd: t.priceUsd, safety: t.safety, safetyConfidence: t.safetyConfidence, opportunityConfidence: t.opportunityConfidence,
      dangers: t.dangers ?? null, realVolume: inp.realVolume[t.mint] && minutesAgo(inp.realVolume[t.mint].ts, inp.nowMs) <= cfg.common.realVolumeMaxAgeMin ? inp.realVolume[t.mint].label : null,
      ageHours: typeof t.ageHours === 'number' ? Math.round(t.ageHours * 10) / 10 : null, buysH1: typeof t.market?.buysH1 === 'number' ? t.market.buysH1 : null,
      prevBuysH1: inp.prevBuysH1[t.mint]?.buysH1 ?? null, sell1kLossPct: s1k && s1k.route && s1k.lossPct !== null ? Math.round(s1k.lossPct * 10) / 10 : null,
      A: '', B: '', C: '',
    };
    for (const book of STRATEGY_BOOKS) {
      const b = state[book];
      if (b.bought.has(t.mint)) {
        row[book] = 'already bought';
        continue;
      }
      const e = entryCheck(book, t, inp, cfg);
      if (!e.buy) {
        row[book] = e.why;
        continue;
      }
      const stake = cfg.books[book].stakeUsd;
      if (b.open.length >= cfg.maxOpen) {
        row[book] = `would buy, but ${cfg.maxOpen} positions are open`;
        continue;
      }
      if (b.cash < stake) {
        row[book] = 'would buy, but cash is too low';
        continue;
      }
      const noFill = cantFillWhy(stake, t.liquidityUsd, inp.fill);
      if (noFill) {
        row[book] = noFill;
        continue;
      }
      const price = t.priceUsd as number;
      const qty = (stake * (1 - cost / 100)) / price;
      out.push({ ts, book, kind: 'buy', mint: t.mint, symbol: t.symbol, pool: t.pool, priceUsd: price, qty, usd: stake, poolUsd: t.liquidityUsd, reason: e.why });
      b.cash -= stake;
      b.bought.add(t.mint);
      const p: BookPosition = { book, mint: t.mint, symbol: t.symbol, pool: t.pool, entryAt: ts, entryPrice: price, entryPool: t.liquidityUsd, stake, qty, halfDone: false, backUsd: 0 };
      b.open.push(p);
      track[posKey(p)] = newTrack(p);
      row[book] = 'BUY';
    }
    checks.push(row);
    for (const book of CONTROL_BOOKS) {
      const b = state[book];
      if (b.bought.has(t.mint) || !(t.priceUsd !== null && t.priceUsd > 0)) continue;
      if (book === 'all' && !cfg.controls.buyAll) continue;
      if (book === 'trending' && (!cfg.controls.trending || typeof t.trendingRank !== 'number')) continue;
      const stake = cfg.controls.stakeUsd;
      if (cantFillWhy(stake, t.liquidityUsd, inp.fill)) continue;
      const price = t.priceUsd;
      const qty = (stake * (1 - cost / 100)) / price;
      const why = book === 'all' ? 'Control: first time on the radar' : `Control: on CoinGecko trending (#${t.trendingRank})`;
      out.push({ ts, book, kind: 'buy', mint: t.mint, symbol: t.symbol, pool: t.pool, priceUsd: price, qty, usd: stake, poolUsd: t.liquidityUsd, reason: why });
      b.cash -= stake;
      b.bought.add(t.mint);
      const p: BookPosition = { book, mint: t.mint, symbol: t.symbol, pool: t.pool, entryAt: ts, entryPrice: price, entryPool: t.liquidityUsd, stake, qty, halfDone: false, backUsd: 0 };
      b.open.push(p);
      track[posKey(p)] = newTrack(p);
    }
  }
  return { rows: out, track, checks, closedRugs };
}

/* ---------------- report ---------------- */

export interface BookStats {
  book: BookId;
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
  best: { symbol: string | null; mint: string; returnPct: number; reason: string } | null;
  worst: { symbol: string | null; mint: string; returnPct: number; reason: string } | null;
  tooEarly: boolean;
  cashUsd?: number;
  /** Closed trades left out by the report data checks (rp1), with the reason; absent when no check ran. */
  excluded?: Excluded[];
  excludedCount?: number;
  /** Of those, trades whose buy fails the fill rule fl1. */
  cantFillCount?: number;
}

const r1 = (x: number): number => Math.round(x * 10) / 10;

export function statsFor(book: BookId, closes: BookRow[], openCount: number, cfg: BooksConfig, rugs: Record<string, boolean> = {}): BookStats {
  const rugAt = (r: BookRow): boolean | null => (r.rug === true ? true : r.entryAt ? (rugs[`${r.book}|${r.mint}|${r.entryAt}`] ?? r.rug ?? null) : (r.rug ?? null));
  const xs = closes.map((r) => r.returnPct ?? 0);
  const sorted = [...xs].sort((a, b) => a - b);
  const median = sorted.length === 0 ? null : sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const by = [...closes].sort((a, b) => (b.returnPct ?? 0) - (a.returnPct ?? 0));
  const pick = (r: BookRow | undefined) => (r ? { symbol: r.symbol, mint: r.mint, returnPct: r1(r.returnPct ?? 0), reason: r.reason } : null);
  return {
    book,
    name: bookName(book, cfg),
    closed: closes.length,
    open: openCount,
    meanPct: xs.length ? r1(xs.reduce((s, x) => s + x, 0) / xs.length) : null,
    medianPct: median === null ? null : r1(median),
    median: median === null ? null : `${r1(median)}% (n=${xs.length})`,
    winPct: xs.length ? r1((xs.filter((x) => x > 0).length / xs.length) * 100) : null,
    rugs: closes.filter((r) => rugAt(r) === true).length,
    rugKnown: closes.filter((r) => rugAt(r) !== null).length,
    best: pick(by[0]),
    worst: pick(by[by.length - 1]),
    tooEarly: closes.length < cfg.report.minClosed,
  };
}

/** Per-book numbers for trades closed in [fromMs, toMs). */
export function summarizeBooks(rows: BookRow[], cfg: BooksConfig, fromMs: number, toMs: number, rugs: Record<string, boolean> = {}, checks: ReportRules | null = null, fill: FillRule | null = null): BookStats[] {
  const state = replayBookLog(rows, cfg);
  const buys = new Map(rows.filter((r) => r.kind === 'buy').map((r) => [`${r.book}|${r.mint}|${r.ts}`, r]));
  return ALL_BOOKS.map((book) => {
    const all = rows.filter((r) => r.book === book && r.kind === 'sell' && r.part === 'close' && Date.parse(r.ts) >= fromMs && Date.parse(r.ts) < toMs);
    const { kept, excluded } = splitBadPrices(all, (c) => buys.get(`${c.book}|${c.mint}|${c.entryAt}`), checks, fill);
    const base = statsFor(book, kept, state[book].open.length, cfg, rugs);
    const s = checks || fill ? { ...base, excluded, excludedCount: excluded.length, cantFillCount: excluded.filter((e) => e.why.startsWith("can't fill")).length } : base;
    return STRATEGY_BOOKS.includes(book as StrategyBook) ? { ...s, cashUsd: r1(state[book].cash) } : s;
  });
}

export function booksMemoText(version: string, hash: string, tip: string, rows: number): string {
  return `guardian-books|rules=${version}:${hash}|tip=${tip}|rows=${rows}`;
}
