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

export const PORTFOLIO_CONFIG_PATH = 'config/portfolio.json';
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
    guardian: { preset: string; minConfidence: number; skipExitStatus: string[] };
    trending: { trendingOnly: boolean };
  };
  exit: { stopLossPct: number; takeProfitPct: number; poolDropPct: number; maxHoldHours: number; maxStaleHours: number };
}

export function loadPortfolioConfig(filePath: string): { cfg: PortfolioConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as PortfolioConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

export interface TradeRow {
  ts: string;
  book: BookName;
  kind: 'buy' | 'sell';
  mint: string;
  symbol: string | null;
  /** Market price read (before costs). */
  priceUsd: number;
  /** Tokens bought, or sold (the whole position). */
  qty: number;
  /** Cash out for a buy (the stake), cash in for a sell (after costs). */
  usd: number;
  /** Pool money at the read, when known. */
  poolUsd: number | null;
  reason: string;
  /** On a sell: profit after costs against the stake. */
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
      b.open.push({ mint: r.mint, symbol: r.symbol, entryAt: r.ts, entryPrice: r.priceUsd, qty: r.qty, stake: r.usd, entryPool: r.poolUsd });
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
}

const sellUsd = (qty: number, price: number, costPct: number) => qty * price * (1 - costPct / 100);

/** Exit reason for an open position, or null to keep it. First match wins. */
export function exitReason(p: Position, q: Quote | undefined, inp: RunInputs, cfg: PortfolioConfig): { reason: string; stale?: boolean } | null {
  const x = cfg.exit;
  const heldH = (inp.nowMs - Date.parse(p.entryAt)) / 3_600_000;
  const alerts = (inp.watchExits[p.mint] ?? []).filter((t) => Date.parse(t) > Date.parse(p.entryAt));
  if (alerts.length) return { reason: 'Guardian Watch said get out' };
  if (inp.exitStatus[p.mint] === 'NO_ROUTE') return { reason: 'Sell test found no route' };
  if (!q || q.priceUsd === null) {
    const last = inp.lastPriceAt[p.mint] ?? p.entryAt;
    if ((inp.nowMs - Date.parse(last)) / 3_600_000 >= x.maxStaleHours || heldH >= x.maxHoldHours) return { reason: 'No price read for too long', stale: true };
    return null;
  }
  const chg = (q.priceUsd / p.entryPrice - 1) * 100;
  if (chg <= x.stopLossPct) return { reason: `Stop loss: price ${Math.round(chg)}% since the buy` };
  if (p.entryPool && q.poolUsd !== null && (q.poolUsd / p.entryPool - 1) * 100 <= x.poolDropPct) {
    return { reason: `Pool money fell ${Math.round((q.poolUsd / p.entryPool - 1) * 100)}% since the buy` };
  }
  if (chg >= x.takeProfitPct) return { reason: `Take profit: price +${Math.round(chg)}% since the buy` };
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
      const ex = exitReason(p, q, inp, cfg);
      if (!ex) continue;
      const price = q?.priceUsd ?? null;
      // Stale: sold at the last price the log knows (the entry, if none since).
      const at = price ?? p.entryPrice;
      const usd = sellUsd(p.qty, at, cfg.costPctPerSide);
      out.push({ ts, book, kind: 'sell', mint: p.mint, symbol: p.symbol, priceUsd: at, qty: p.qty, usd, poolUsd: q?.poolUsd ?? null, reason: ex.reason, pnlUsd: usd - p.stake, ...(ex.stale ? { stale: true } : {}) });
      b.cash += usd;
      b.open = b.open.filter((o) => o.mint !== p.mint);
    }
    const cands = inp.radar
      .map((t) => ({ t, why: entryReason(book, t, inp, cfg) }))
      .filter((c) => c.why !== null && !b.bought.has(c.t.mint) && c.t.priceUsd !== null && c.t.priceUsd > 0)
      .sort((a, b2) => (a.t.trendingRank ?? 999) - (b2.t.trendingRank ?? 999));
    for (const { t, why } of cands) {
      if (b.open.length >= cfg.maxOpen || b.cash < cfg.stakeUsd) break;
      const price = t.priceUsd as number;
      const qty = (cfg.stakeUsd * (1 - cfg.costPctPerSide / 100)) / price;
      out.push({ ts, book, kind: 'buy', mint: t.mint, symbol: t.symbol, priceUsd: price, qty, usd: cfg.stakeUsd, poolUsd: t.liquidityUsd, reason: why as string });
      b.cash -= cfg.stakeUsd;
      b.bought.add(t.mint);
      b.open.push({ mint: t.mint, symbol: t.symbol, entryAt: ts, entryPrice: price, qty, stake: cfg.stakeUsd, entryPool: t.liquidityUsd });
    }
  }
  return out;
}

export interface BookView {
  cashUsd: number;
  equityUsd: number;
  changePct: number;
  open: { mint: string; symbol: string | null; entryAt: string; entryPrice: number; priceUsd: number | null; valueUsd: number; pnlPct: number | null }[];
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
      return { mint: p.mint, symbol: p.symbol, entryAt: p.entryAt, entryPrice: p.entryPrice, priceUsd: price, valueUsd, pnlPct: price === null ? null : (valueUsd / p.stake - 1) * 100 };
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
