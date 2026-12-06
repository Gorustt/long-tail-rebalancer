/**
 * Practice portfolio pf1 (P0-5, 2026-12-05).
 *
 * $1,000 of play money that Guardian trades on its own by locked rules,
 * beside a second book that buys every CoinGecko trending token by the
 * same exit rules. Paper trades only: nothing is ever built, signed or
 * sent. The hash-chained log is the only record; balances and positions
 * are rebuilt from it, so the numbers can't drift from the log.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { cantFillWhy, type FillRule } from './fill-rule';
import { alarmFor, type Alarms } from './rug-alarm';

/** pf3 (2026-12-06): half sold at +50%, the rest on a 25% trailing stop; no +100% take profit. */
export const PORTFOLIO_CONFIG_PATH = 'config/portfolio-pf3.json';
/** pf2 stays as written; it keeps running until pf3 is locked on devnet. */
export const PORTFOLIO_PREV_CONFIG_PATH = 'config/portfolio-pf2.json';
export const GENESIS = '0'.repeat(64);

export type BookName = 'guardian' | 'trending';
export const BOOKS: BookName[] = ['guardian', 'trending'];

export interface PortfolioConfig {
  version: string;
  startUsd: number;
  stakeUsd: number;
  maxOpen: number;
  costPctPerSide: number;
  entry: {
    guardian: {
      preset: string;
      minConfidence: number;
      skipExitStatus: string[];
      /** pf2: no entry when Guardian Watch said get out within these hours. */
      skipWatchExitHours?: number;
      /** pf2: no entry when the Guardian book sold the token within these hours. */
      skipAfterExitHours?: number;
    };
    trending: { trendingOnly: boolean };
  };
  exit: {
    stopLossPct: number;
    /** pf1, pf2: sell everything at this gain. pf3 has none. */
    takeProfitPct?: number;
    /** pf3: sell halfShare of the position once, at this gain. */
    takeHalfPct?: number;
    halfShare?: number;
    /** pf3: after the half sale, sell the rest when the price falls this much from its high since the buy. */
    trailingPct?: number;
    poolDropPct: number;
    maxHoldHours: number;
    maxStaleHours: number;
  };
}

export function loadPortfolioConfig(filePath: string): { cfg: PortfolioConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as PortfolioConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

export interface TradeRow {
  ts: string;
  book: BookName;
  /** 'half' (pf3): part of a position sold, the rest stays open. A 'sell' closes the position. */
  kind: 'buy' | 'half' | 'sell';
  mint: string;
  symbol: string | null;
  /** Market price read (before costs). */
  priceUsd: number;
  /** Tokens bought, or sold (the half, or all that is left). */
  qty: number;
  /** Cash out for a buy (the stake), cash in for a sell (after costs). */
  usd: number;
  /** Pool money at the read, when known. */
  poolUsd: number | null;
  reason: string;
  /** On a sell: profit after costs against the stake, the half sale included. */
  pnlUsd?: number;
  stale?: boolean;
  rulesVersion: string;
  rulesHash: string;
  prevHash: string;
  hash: string;
}

export type NewRow = Omit<TradeRow, 'prevHash' | 'hash' | 'rulesVersion' | 'rulesHash'>;

export function rowHash(row: Omit<TradeRow, 'hash'>): string {
  return crypto.createHash('sha256').update(JSON.stringify(row), 'utf8').digest('hex');
}

const logDir = (dir: string) => path.join(dir, 'log');

export function readTradeLog(dir: string): TradeRow[] {
  const d = logDir(dir);
  if (!fs.existsSync(d)) return [];
  const rows: TradeRow[] = [];
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line) as TradeRow);
      } catch {
        // a torn last line is ignored; verifyTradeLog reports the chain
      }
    }
  }
  return rows;
}

export function verifyTradeLog(rows: TradeRow[]): boolean {
  let prev = GENESIS;
  for (const r of rows) {
    const { hash, ...rest } = r;
    if (r.prevHash !== prev || rowHash(rest) !== hash) return false;
    prev = hash;
  }
  return true;
}

export const tipHash = (rows: TradeRow[]): string => (rows.length ? rows[rows.length - 1].hash : GENESIS);

/** Chains new rows onto `existing` (pure). */
export function chainRows(existing: TradeRow[], rows: NewRow[], rules: { version: string; hash: string }): TradeRow[] {
  let prev = tipHash(existing);
  return rows.map((r) => {
    const withPrev = { ...r, rulesVersion: rules.version, rulesHash: rules.hash, prevHash: prev };
    const hash = rowHash(withPrev);
    prev = hash;
    return { ...withPrev, hash };
  });
}

export function appendTradeLog(dir: string, existing: TradeRow[], rows: NewRow[], rules: { version: string; hash: string }): TradeRow[] {
  if (!rows.length) return [];
  if (!verifyTradeLog(existing)) throw new Error('portfolio log chain is broken — refusing to append');
  const out = chainRows(existing, rows, rules);
  fs.mkdirSync(logDir(dir), { recursive: true });
  const byDay = new Map<string, TradeRow[]>();
  for (const r of out) byDay.set(r.ts.slice(0, 10), [...(byDay.get(r.ts.slice(0, 10)) ?? []), r]);
  for (const [day, list] of byDay) fs.appendFileSync(path.join(logDir(dir), `${day}.jsonl`), list.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return out;
}

export interface Position {
  mint: string;
  symbol: string | null;
  entryAt: string;
  entryPrice: number;
  qty: number;
  stake: number;
  entryPool: number | null;
  /** pf3: cash already taken out by the half sale (0 before it). */
  soldUsd: number;
  halfSold: boolean;
}

export interface BookState {
  cash: number;
  open: Position[];
  closed: TradeRow[];
  bought: Set<string>;
}

/** Rebuilds each book's cash and positions from the log. */
export function replayBooks(rows: TradeRow[], cfg: PortfolioConfig): Record<BookName, BookState> {
  const books = {} as Record<BookName, BookState>;
  for (const b of BOOKS) books[b] = { cash: cfg.startUsd, open: [], closed: [], bought: new Set() };
  for (const r of rows) {
    const b = books[r.book];
    if (!b) continue;
    if (r.kind === 'buy') {
      b.cash -= r.usd;
      b.bought.add(r.mint);
      b.open.push({ mint: r.mint, symbol: r.symbol, entryAt: r.ts, entryPrice: r.priceUsd, qty: r.qty, stake: r.usd, entryPool: r.poolUsd, soldUsd: 0, halfSold: false });
    } else if (r.kind === 'half') {
      b.cash += r.usd;
      b.open = b.open.map((p) => (p.mint === r.mint ? { ...p, qty: p.qty - r.qty, soldUsd: p.soldUsd + r.usd, halfSold: true } : p));
    } else {
      b.cash += r.usd;
      b.open = b.open.filter((p) => p.mint !== r.mint);
      b.closed.push(r);
    }
  }
  return books;
}

/** What the run reads for one token (radar snapshot or a fresh price read). */
export interface Quote {
  mint: string;
  symbol: string | null;
  priceUsd: number | null;
  poolUsd: number | null;
}

export interface RadarLike {
  mint: string;
  symbol: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  trendingRank: number | null;
  safetyConfidence: number | null;
  opportunityConfidence: number | null;
  presets?: Record<string, { verdict?: string }> | null;
}

export interface RunInputs {
  nowMs: number;
  radar: RadarLike[];
  /** Fresh reads for open positions (and any token without a radar price). */
  quotes: Record<string, Quote>;
  /** Guardian Watch EXIT alerts: mint -> alert times. */
  watchExits: Record<string, string[]>;
  /** Exit check xc1 status by mint. */
  exitStatus: Record<string, string>;
  /** Last time each open position had a price (from the previous snapshot). */
  lastPriceAt: Record<string, string>;
  /** pf3: highest price read since the buy, by peakKey (book|mint|entryAt). */
  peaks?: Record<string, number>;
  /** Fill rule fl1, once locked: buys in a pool under 20x the buy are skipped. */
  fill?: FillRule | null;
  /** Rug alarm ra1, once locked: mint -> alarms; a position sells on an alarm after its buy. */
  rugAlarms?: Alarms;
}

export const peakKey = (book: BookName, p: { mint: string; entryAt: string }): string => `${book}|${p.mint}|${p.entryAt}`;

const sellUsd = (qty: number, price: number, costPct: number) => qty * price * (1 - costPct / 100);

/** Exit reason for an open position, or null to keep it. First match wins. */
export function exitReason(p: Position, q: Quote | undefined, inp: RunInputs, cfg: PortfolioConfig, peak?: number): { reason: string; stale?: boolean; half?: boolean } | null {
  const x = cfg.exit;
  const heldH = (inp.nowMs - Date.parse(p.entryAt)) / 3_600_000;
  const alerts = (inp.watchExits[p.mint] ?? []).filter((t) => Date.parse(t) > Date.parse(p.entryAt));
  if (alerts.length) return { reason: 'Guardian Watch said get out' };
  const ra = alarmFor(inp.rugAlarms, p.mint, p.entryAt);
  if (ra) return { reason: ra };
  if (inp.exitStatus[p.mint] === 'NO_ROUTE') return { reason: 'Honeypot check found no sell route' };
  if (!q || q.priceUsd === null) {
    const last = inp.lastPriceAt[p.mint] ?? p.entryAt;
    if ((inp.nowMs - Date.parse(last)) / 3_600_000 >= x.maxStaleHours || heldH >= x.maxHoldHours) return { reason: 'No price read for too long', stale: true };
    return null;
  }
  const chg = (q.priceUsd / p.entryPrice - 1) * 100;
  if (chg <= x.stopLossPct) return { reason: `Stop loss: price ${Math.round(chg)}% since the buy` };
  if (p.entryPool && q.poolUsd !== null && (q.poolUsd / p.entryPool - 1) * 100 <= x.poolDropPct) {
    return { reason: `Liquidity fell ${Math.round((q.poolUsd / p.entryPool - 1) * 100)}% since the buy` };
  }
  if (typeof x.takeProfitPct === 'number' && chg >= x.takeProfitPct) return { reason: `Take profit: price +${Math.round(chg)}% since the buy` };
  if (typeof x.takeHalfPct === 'number' && !p.halfSold && chg >= x.takeHalfPct) return { reason: `Sold half: price +${Math.round(chg)}% since the buy`, half: true };
  if (typeof x.trailingPct === 'number' && p.halfSold) {
    const high = Math.max(peak ?? p.entryPrice, p.entryPrice);
    if (q.priceUsd <= high * (1 - x.trailingPct / 100)) {
      return { reason: `Trailing stop: price fell ${Math.round((1 - q.priceUsd / high) * 100)}% from its high (${chg >= 0 ? '+' : ''}${Math.round(chg)}% since the buy)` };
    }
  }
  if (heldH >= x.maxHoldHours) return { reason: `Time limit: held ${x.maxHoldHours} hours` };
  return null;
}

/** Why a radar token is a buy for a book, or null. */
export function entryReason(book: BookName, t: RadarLike, inp: RunInputs, cfg: PortfolioConfig): string | null {
  if (book === 'trending') return typeof t.trendingRank === 'number' ? `On CoinGecko trending (#${t.trendingRank})` : null;
  const e = cfg.entry.guardian;
  const pass = t.presets?.[e.preset]?.verdict === 'pass';
  const conf = (t.safetyConfidence ?? 0) >= e.minConfidence && (t.opportunityConfidence ?? 0) >= e.minConfidence;
  if (!pass || !conf) return null;
  if (e.skipExitStatus.includes(inp.exitStatus[t.mint] ?? '')) return null;
  return `Passes the ${e.preset[0].toUpperCase()}${e.preset.slice(1)} preset with enough data`;
}

/** Why the Guardian book must not enter a token it would otherwise buy (pf2), or null. */
export function entryBlock(t: { mint: string }, rows: TradeRow[], inp: RunInputs, cfg: PortfolioConfig): string | null {
  const e = cfg.entry.guardian;
  const within = (ts: string, h: number | undefined) => typeof h === 'number' && Date.parse(ts) <= inp.nowMs && inp.nowMs - Date.parse(ts) <= h * 3_600_000;
  if ((inp.watchExits[t.mint] ?? []).some((ts) => within(ts, e.skipWatchExitHours))) return 'Watch says get out';
  if (rows.some((r) => r.book === 'guardian' && r.kind === 'sell' && r.mint === t.mint && within(r.ts, e.skipAfterExitHours))) {
    return `Guardian exited it in the last ${e.skipAfterExitHours} hours`;
  }
  return null;
}

/** Tokens the Guardian book would have bought this run but its pf2 guard blocked. */
export function planSkips(rows: TradeRow[], inp: RunInputs, cfg: PortfolioConfig): { mint: string; symbol: string | null; reason: string }[] {
  const bought = replayBooks(rows, cfg).guardian.bought;
  const out: { mint: string; symbol: string | null; reason: string }[] = [];
  for (const t of inp.radar) {
    if (bought.has(t.mint) || t.priceUsd === null || !(t.priceUsd > 0) || entryReason('guardian', t, inp, cfg) === null) continue;
    const why = entryBlock(t, rows, inp, cfg);
    if (why) out.push({ mint: t.mint, symbol: t.symbol, reason: why });
  }
  return out;
}

/** One run: sells first (so freed cash can be reused), then buys. Pure: returns the new rows. */
export function planRun(rows: TradeRow[], inp: RunInputs, cfg: PortfolioConfig): NewRow[] {
  const books = replayBooks(rows, cfg);
  const ts = new Date(inp.nowMs).toISOString();
  const radarBy = new Map(inp.radar.map((t) => [t.mint, t]));
  const quoteFor = (mint: string): Quote | undefined => {
    const q = inp.quotes[mint];
    if (q && q.priceUsd !== null) return q;
    const r = radarBy.get(mint);
    return r && r.priceUsd !== null && r.priceUsd > 0 ? { mint, symbol: r.symbol, priceUsd: r.priceUsd, poolUsd: r.liquidityUsd } : q;
  };
  const out: NewRow[] = [];
  for (const book of BOOKS) {
    const b = books[book];
    for (const p of b.open) {
      const q = quoteFor(p.mint);
      const price = q?.priceUsd ?? null;
      const stored = inp.peaks?.[peakKey(book, p)];
      const peak = Math.max(stored ?? p.entryPrice, price ?? 0);
      const ex = exitReason(p, q, inp, cfg, peak);
      if (!ex) continue;
      // Stale: sold at the last price the log knows (the entry, if none since).
      const at = price ?? p.entryPrice;
      if (ex.half) {
        const qty = p.qty * (cfg.exit.halfShare ?? 0.5);
        const usd = sellUsd(qty, at, cfg.costPctPerSide);
        out.push({ ts, book, kind: 'half', mint: p.mint, symbol: p.symbol, priceUsd: at, qty, usd, poolUsd: q?.poolUsd ?? null, reason: ex.reason });
        b.cash += usd;
        b.open = b.open.map((o) => (o.mint === p.mint ? { ...o, qty: o.qty - qty, soldUsd: o.soldUsd + usd, halfSold: true } : o));
        continue;
      }
      const usd = sellUsd(p.qty, at, cfg.costPctPerSide);
      out.push({ ts, book, kind: 'sell', mint: p.mint, symbol: p.symbol, priceUsd: at, qty: p.qty, usd, poolUsd: q?.poolUsd ?? null, reason: ex.reason, pnlUsd: usd + p.soldUsd - p.stake, ...(ex.stale ? { stale: true } : {}) });
      b.cash += usd;
      b.open = b.open.filter((o) => o.mint !== p.mint);
    }
    const cands = inp.radar
      .map((t) => ({ t, why: entryReason(book, t, inp, cfg) }))
      .filter((c) => c.why !== null && !b.bought.has(c.t.mint) && c.t.priceUsd !== null && c.t.priceUsd > 0)
      .filter((c) => book !== 'guardian' || entryBlock(c.t, rows, inp, cfg) === null)
      .filter((c) => cantFillWhy(cfg.stakeUsd, c.t.liquidityUsd, inp.fill) === null)
      .sort((a, b2) => (a.t.trendingRank ?? 999) - (b2.t.trendingRank ?? 999));
    for (const { t, why } of cands) {
      if (b.open.length >= cfg.maxOpen || b.cash < cfg.stakeUsd) break;
      const price = t.priceUsd as number;
      const qty = (cfg.stakeUsd * (1 - cfg.costPctPerSide / 100)) / price;
      out.push({ ts, book, kind: 'buy', mint: t.mint, symbol: t.symbol, priceUsd: price, qty, usd: cfg.stakeUsd, poolUsd: t.liquidityUsd, reason: why as string });
      b.cash -= cfg.stakeUsd;
      b.bought.add(t.mint);
      b.open.push({ mint: t.mint, symbol: t.symbol, entryAt: ts, entryPrice: price, qty, stake: cfg.stakeUsd, entryPool: t.liquidityUsd, soldUsd: 0, halfSold: false });
    }
  }
  return out;
}

export interface BookView {
  cashUsd: number;
  equityUsd: number;
  changePct: number;
  /** valueUsd is what is left (after the selling cost); soldUsd the cash a half sale already took out; pnlPct counts both. */
  open: { mint: string; symbol: string | null; entryAt: string; entryPrice: number; priceUsd: number | null; valueUsd: number; soldUsd: number; qty: number; pnlPct: number | null }[];
  closed: { mint: string; symbol: string | null; at: string; reason: string; pnlUsd: number; pnlPct: number; stale?: boolean }[];
  closedCount: number;
  buys: number;
}

/** The public view of each book: cash, open positions at today's price (after the selling cost), closed trades. */
export function viewBooks(rows: TradeRow[], cfg: PortfolioConfig, priceOf: (mint: string) => number | null): Record<BookName, BookView> {
  const books = replayBooks(rows, cfg);
  const out = {} as Record<BookName, BookView>;
  for (const name of BOOKS) {
    const b = books[name];
    const open = b.open.map((p) => {
      const price = priceOf(p.mint);
      const valueUsd = sellUsd(p.qty, price ?? p.entryPrice, cfg.costPctPerSide);
      return { mint: p.mint, symbol: p.symbol, entryAt: p.entryAt, entryPrice: p.entryPrice, priceUsd: price, valueUsd, soldUsd: p.soldUsd, qty: p.qty, pnlPct: price === null ? null : ((valueUsd + p.soldUsd) / p.stake - 1) * 100 };
    });
    const equityUsd = b.cash + open.reduce((s, o) => s + o.valueUsd, 0);
    const closed = b.closed
      .slice()
      .reverse()
      .slice(0, 20)
      .map((r) => ({ mint: r.mint, symbol: r.symbol, at: r.ts, reason: r.reason, pnlUsd: r.pnlUsd ?? 0, pnlPct: ((r.pnlUsd ?? 0) / cfg.stakeUsd) * 100, ...(r.stale ? { stale: true } : {}) }));
    out[name] = {
      cashUsd: b.cash,
      equityUsd,
      changePct: (equityUsd / cfg.startUsd - 1) * 100,
      open,
      closed,
      closedCount: b.closed.length,
      buys: rows.filter((r) => r.book === name && r.kind === 'buy').length,
    };
  }
  return out;
}

export function portfolioMemoText(version: string, hash: string, tip: string, rows: number): string {
  return `guardian-portfolio|rules=${version}:${hash}|tip=${tip}|rows=${rows}`;
}

/**
 * After an exit: did the token rug within `hours` of Guardian's sell?
 * Report only (it never changes a trade). Uses the same RUG line as the
 * Scoreboard: the price falls to 20% of the price Guardian sold at, or
 * the pool loses 70% of the money it had at the sell. Prices are sampled
 * once a collector run (about 15 minutes), so a fast wick can be missed.
 */
export interface AfterExit {
  mint: string;
  symbol: string | null;
  exitAt: string;
  exitPrice: number;
  exitPool: number | null;
  low: number;
  poolLow: number | null;
  rugged: boolean;
  ruggedAt?: string;
  done: boolean;
}

export const AFTER_EXIT_HOURS = 6;

export function afterExitKey(r: { mint: string; ts: string }): string {
  return `${r.mint}|${r.ts}`;
}

/** Guardian-book sells still inside the watch window (whose later price is still read). */
export function afterExitMints(rows: TradeRow[], nowMs: number, hours = AFTER_EXIT_HOURS): string[] {
  const since = nowMs - hours * 3_600_000;
  return [...new Set(rows.filter((r) => r.book === 'guardian' && r.kind === 'sell' && r.priceUsd > 0 && Date.parse(r.ts) >= since).map((r) => r.mint))];
}

export function updateAfterExit(
  prev: Record<string, AfterExit>,
  rows: TradeRow[],
  quotes: Record<string, Quote>,
  nowMs: number,
  hours = AFTER_EXIT_HOURS,
): Record<string, AfterExit> {
  const out: Record<string, AfterExit> = { ...prev };
  const nowIso = new Date(nowMs).toISOString();
  for (const r of rows) {
    if (r.book !== 'guardian' || r.kind !== 'sell' || !(r.priceUsd > 0)) continue;
    const k = afterExitKey(r);
    // A sell first seen after its window closed was never checked: leave it out.
    if (!out[k] && nowMs - Date.parse(r.ts) > hours * 3_600_000) continue;
    if (!out[k]) out[k] = { mint: r.mint, symbol: r.symbol, exitAt: r.ts, exitPrice: r.priceUsd, exitPool: r.poolUsd, low: r.priceUsd, poolLow: r.poolUsd, rugged: false, done: false };
    const a = { ...out[k] };
    if (a.done) continue;
    const inWindow = nowMs - Date.parse(a.exitAt) <= hours * 3_600_000;
    const q = quotes[a.mint];
    if (inWindow && q && Date.parse(a.exitAt) < nowMs) {
      if (q.priceUsd !== null && q.priceUsd > 0) a.low = Math.min(a.low, q.priceUsd);
      if (q.poolUsd !== null && q.poolUsd > 0) a.poolLow = a.poolLow === null ? q.poolUsd : Math.min(a.poolLow, q.poolUsd);
      const priceRug = a.low <= a.exitPrice * 0.2;
      const poolRug = a.exitPool !== null && a.exitPool > 0 && a.poolLow !== null && a.poolLow <= a.exitPool * 0.3;
      if (!a.rugged && (priceRug || poolRug)) {
        a.rugged = true;
        a.ruggedAt = nowIso;
      }
    }
    if (!inWindow) a.done = true;
    out[k] = a;
  }
  return out;
}

/** Raw counts for the front page: exits checked for 6 hours, and how many rugged after Guardian sold. */
export function afterExitSummary(state: Record<string, AfterExit>): {
  finished: number;
  watching: number;
  rugged: number;
  list: { symbol: string | null; mint: string; exitAt: string; ruggedAt?: string }[];
} {
  const all = Object.values(state);
  const rugged = all.filter((a) => a.rugged).sort((x, y) => y.exitAt.localeCompare(x.exitAt));
  return {
    finished: all.filter((a) => a.done).length,
    watching: all.filter((a) => !a.done).length,
    rugged: rugged.length,
    list: rugged.slice(0, 10).map((a) => ({ symbol: a.symbol, mint: a.mint, exitAt: a.exitAt, ...(a.ruggedAt ? { ruggedAt: a.ruggedAt } : {}) })),
  };
}

/** One Telegram message for this run's Guardian exits; `esc` makes names safe for Telegram HTML. */
export function exitAlertText(rows: NewRow[], esc: (s: string | null) => string): string | null {
  const g = rows.filter((r) => r.book === 'guardian' && (r.kind === 'sell' || r.kind === 'half'));
  if (!g.length) return null;
  const lines = g.map((r) => {
    if (r.kind === 'half') return `• Guardian sold half of <b>${esc(r.symbol ?? r.mint.slice(0, 4))}</b>: ${esc(r.reason)}`;
    const pnl = r.pnlUsd !== undefined ? ` (${r.pnlUsd >= 0 ? '+' : '-'}$${Math.abs(r.pnlUsd).toFixed(0)})` : '';
    return `• Guardian exited <b>${esc(r.symbol ?? r.mint.slice(0, 4))}</b>${pnl}: ${esc(r.reason)}`;
  });
  return ['<b>Guardian practice portfolio</b>', ...lines, 'Paper trade only: nothing was signed or sent.'].join('\n');
}
