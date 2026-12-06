/**
 * Agent pages ap1 (P0-11, owner 2026-12-07): the data behind the site's
 * Agent menu (Running · Strategies · History).
 *
 * Display only. It reads the books' hash-chained logs, their devnet
 * anchors, the last cycle's checks, the radar, the discovery funnel and
 * the report snapshots, and copies their numbers into one file. It
 * decides nothing, changes no rule and writes no log row. Every number
 * on the three pages comes from here; a part whose source file is
 * missing is null and the site shows "No data yet".
 */
import { displayName } from '../server/display-name';
import { buildScoutRadar } from './scout-radar';

export const AGENT_PAGES_VERSION = 'ap1';
const MIN = 60_000;
/** A collector run (every 15 min) writes its rows within a few minutes of the books step. */
const CYCLE_HALF_WINDOW_MIN = 8;
const CYCLE_MIN = 15;

/* ---------------- inputs ---------------- */

export interface LogRow {
  ts: string;
  book: string;
  kind: string;
  mint: string;
  symbol?: string | null;
  priceUsd?: number | null;
  usd?: number | null;
  reason?: string;
  part?: 'half' | 'close';
  returnPct?: number;
  pnlUsd?: number;
  entryAt?: string;
  rug?: boolean | null;
  rulesVersion?: string;
}

export interface Anchor { anchoredAt: string; memoTx?: string | null; status?: string; rows?: number; proofStatus?: string }

export interface CheckLite { mint: string; symbol: string | null; dangers: string[] | null; A: string; B: string; C: string }

export interface OpenLite {
  book: string;
  mint: string;
  symbol: string | null;
  entryAt: string;
  entryPrice: number;
  stake: number;
  qty: number;
  halfDone?: boolean;
  backUsd?: number;
  priceUsd: number | null;
  peak: number | null;
}

export interface MainOpen { mint: string; symbol: string | null; entryAt: string; entryPrice: number; priceUsd: number | null; valueUsd?: number; soldUsd?: number; pnlPct?: number | null }

export interface Exits { stopLossPct: number; takeHalfPct: number; halfShare: number; trailingPct: number; poolDropPct: number; maxHoldHours: number; maxStaleHours: number }

export interface BookStatLite { book: string; name: string; closed: number; open: number; medianPct: number | null; winPct: number | null; rugs: number; tooEarly: boolean; excludedCount?: number }

export interface Inputs {
  nowIso: string;
  /** state/books/checks-cycle.json */
  checksCycle: { at: string; checks: CheckLite[] } | null;
  /** state/discovery/p4/funnel/latest.json */
  funnel: { at: string; counts?: { listed?: number; universe?: number; alive?: number; safe?: number; organic?: number }; leftOut?: { mint: string; symbol?: string | null; droppedAt?: string | null; reasons?: string[] }[] } | null;
  /** snapshot/radar.json tokens (ts + the balanced preset verdict). */
  radar: { mint: string; symbol: string | null; ts?: string; presets?: { balanced?: { verdict: string; reason: string; failedOn?: string } } }[] | null;
  /** Book logs: A/B/C + controls (state/books/log), S (state/books-s/log), main book (state/portfolio/log). */
  bookRows: LogRow[] | null;
  sRows: LogRow[] | null;
  mainRows: LogRow[] | null;
  scoutRows: (LogRow & { type?: string; signalHash?: string; changePct?: number | null; grade?: string; hash?: string })[] | null;
  smRows: (LogRow & { wallets?: string[] })[] | null;
  /** Book S: tokens that passed its tests this cycle and why it did or did not buy (state/books-s/open.json). */
  sPassed: { ts: string; mint: string; symbol: string | null; type: string; why: string }[] | null;
  /** Shield blocks of the main book's preset (state/flags, kind block, preset balanced). */
  flagBlocks: { ts: string; mint: string; symbol?: string | null; reason: string }[] | null;
  anchors: {
    books: Anchor[] | null; bookS: Anchor[] | null; main: Anchor[] | null; scout: Anchor[] | null;
    smartMoney: Anchor[] | null; snipers: Anchor[] | null; flags: Anchor[] | null;
  };
  openABC: OpenLite[] | null;
  openS: OpenLite[] | null;
  mainOpen: MainOpen[] | null;
  mainPeaks: Record<string, number> | null;
  /** Config exits per book. */
  exits: { abc: Exits | null; s: Exits | null; main: Exits | null };
  books: { today: BookStatLite[]; sinceStart: BookStatLite[]; day?: string } | null;
  bookS: { today: BookStatLite | null; sinceStart: BookStatLite | null } | null;
  smartMoney: { signals: number; n: number; median6hPct: number | null; rugs: number; tooEarly: boolean; walletsPassed?: number } | null;
  snipers: { version: string; byBook: Record<string, { buys: number; measured: number; medianBoughtPct: number | null; medianHeldPct: number | null }> } | null;
  configs: { bk1: any; bk21: any; pf3: any; sc2: any; sm1: any; ra1: any; pg1: any; fl1: any; rp1: any; sn21: any };
  locks: Record<string, { at: string; tx?: string | null }>;
  ruleChanges: { kind: string; from: string; to: string; reason: string; decidedAt?: string; lockedAt?: string; lockTx?: string }[] | null;
  /** Days shown on History (YYYY-MM-DD, newest first). */
  historyDays: string[];
}

/* ---------------- helpers ---------------- */

const ms = (s: string | undefined | null): number => (s ? Date.parse(s) : NaN);
const round = (x: number, d = 1): number => Math.round(x * 10 ** d) / 10 ** d;

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
}

/** Group texts that differ only in their numbers; the example is the newest text of the biggest group. */
export function topReason(texts: string[]): { text: string; n: number } | null {
  const g = new Map<string, { text: string; n: number }>();
  for (const t of texts) {
    const k = t.replace(/-?\d[\d,.]*/g, '#');
    const e = g.get(k);
    if (e) { e.n += 1; e.text = t; } else g.set(k, { text: t, n: 1 });
  }
  let best: { text: string; n: number } | null = null;
  for (const e of g.values()) if (!best || e.n > best.n) best = e;
  return best;
}

const DANGER_LABEL: Record<string, string> = {
  mintAuthorityActive: 'Mint: not revoked',
  freezeAuthorityActive: 'Freeze: not revoked',
  lpCreatorHeldUnlocked: 'LP not burned',
  topHolderPctOver30: 'Top holder over 30%',
  honeypotFlagged: 'Honeypot flag',
};
export const dangerLabel = (d: string): string => DANGER_LABEL[d] ?? d;

/** Plain trader words for an engine reason (the log keeps its own words). */
export function plainReason(r: string): string {
  return r
    .replace(/\bopportunity\b/gi, 'Upside')
    .replace(/danger: (\w+)/g, (_, d: string) => `danger: ${dangerLabel(d)}`)
    .replace(/\bReal Volume\b/g, 'Wash trading check');
}

/** Which exit rule a sell row used. */
export function exitRule(reason: string | undefined): 'half' | 'trailing' | 'stop' | 'rug alarm' | 'liquidity drop' | 'watch' | 'no route' | 'time' | 'no price' | 'other' {
  const r = reason ?? '';
  if (/^Sold half/i.test(r)) return 'half';
  if (/^Trailing stop/i.test(r)) return 'trailing';
  if (/^Stop loss/i.test(r)) return 'stop';
  if (/^Rug alarm/i.test(r)) return 'rug alarm';
  if (/^Liquidity fell/i.test(r)) return 'liquidity drop';
  if (/Watch said get out|Watch says get out/i.test(r)) return 'watch';
  if (/no sell route/i.test(r)) return 'no route';
  if (/^Time limit/i.test(r)) return 'time';
  if (/No price read/i.test(r)) return 'no price';
  return 'other';
}

/** First sent anchor at or after a row's time (the anchor whose tip covers it). */
export function stampFor(anchors: Anchor[] | null, ts: string): { tx: string | null; status: 'stamped' | 'pending' | 'none' } {
  if (!anchors) return { tx: null, status: 'none' };
  const t = ms(ts);
  const a = anchors
    .filter((x) => x.memoTx && (x.status === 'sent' || x.proofStatus === 'anchored' || x.status === undefined) && ms(x.anchoredAt) >= t)
    .sort((x, y) => ms(x.anchoredAt) - ms(y.anchoredAt))[0];
  return a ? { tx: a.memoTx as string, status: 'stamped' } : { tx: null, status: 'pending' };
}

const isSell = (r: LogRow): boolean => r.kind === 'sell' || r.kind === 'half';
const isHalf = (r: LogRow): boolean => r.kind === 'half' || r.part === 'half';

const BOOK_NAMES: Record<string, string> = { main: 'Guardian · Balanced', A: 'A · Real Volume', B: 'B · Confirmed Momentum', C: 'C · Early Runner', S: 'S · Scout', all: 'Buy all (baseline)', trending: 'Trending (baseline)' };

const pctTxt = (x: number): string => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x)}%`;

/* ---------------- Running ---------------- */

export interface Item { tag: 'BLOCKED' | 'BOUGHT' | 'SKIPPED' | 'SOLD' | 'SIGNAL' | 'STAMPED'; book?: string; symbol?: string | null; mint?: string; text: string; returnPct?: number | null; tx?: string | null }
export interface Step { key: 'scan' | 'shield' | 'signals' | 'decide' | 'exit' | 'stamp'; title: string; summary: string | null; counts: Record<string, number>; items: Item[]; more: number }

const MAX_ITEMS = 6;
const cap = (items: Item[]): { items: Item[]; more: number } => ({ items: items.slice(0, MAX_ITEMS), more: Math.max(0, items.length - MAX_ITEMS) });

export function lastCycleAt(inp: Inputs): string | null {
  if (inp.checksCycle?.at) return inp.checksCycle.at;
  const ts = [...(inp.bookRows ?? []), ...(inp.sRows ?? [])].map((r) => r.ts).sort();
  return ts.length ? ts[ts.length - 1] : null;
}

export function buildSteps(inp: Inputs, cycleAt: string): Step[] {
  const c = ms(cycleAt);
  const lo = c - CYCLE_HALF_WINDOW_MIN * MIN;
  const hi = c + CYCLE_HALF_WINDOW_MIN * MIN;
  const inCycle = (ts: string | undefined): boolean => { const t = ms(ts); return t >= lo && t <= hi; };
  const steps: Step[] = [];

  // 1. Scan
  const checked = inp.checksCycle?.checks ?? null;
  const listed = inp.funnel && inCycle(inp.funnel.at) ? inp.funnel.counts?.listed ?? null : null;
  steps.push({
    key: 'scan', title: 'Scan',
    summary: checked || listed !== null
      ? [listed !== null ? `Read ${listed} new and trending pools from CoinGecko` : null, checked ? `checked ${checked.length} tokens on the radar` : null].filter(Boolean).join(' and ') + '.'
      : null,
    counts: { pools: listed ?? 0, tokens: checked?.length ?? 0 }, items: [], more: 0,
  });

  // 2. Shield
  const blocked: Item[] = [];
  for (const k of checked ?? []) {
    const d = (k.dangers ?? []).map(dangerLabel);
    if (d.length) blocked.push({ tag: 'BLOCKED', symbol: k.symbol, mint: k.mint, text: d.join(', ') });
  }
  if (inp.funnel && inCycle(inp.funnel.at)) {
    for (const t of inp.funnel.leftOut ?? []) {
      if (t.droppedAt === 'safe' && !blocked.some((b) => b.mint === t.mint)) blocked.push({ tag: 'BLOCKED', symbol: t.symbol ?? null, mint: t.mint, text: (t.reasons ?? []).join('; ') || 'failed the safety checks' });
    }
  }
  const shieldTop = topReason(blocked.flatMap((b) => b.text.split(/, |; /)));
  steps.push({
    key: 'shield', title: 'Shield',
    summary: checked || blocked.length ? (blocked.length ? `Blocked ${blocked.length} token${blocked.length === 1 ? '' : 's'}. Top reason: ${shieldTop?.text} (${shieldTop?.n}).` : 'Blocked nothing this cycle.') : null,
    counts: { blocked: blocked.length }, ...cap(blocked),
  });

  // 3. Signals
  const sig: Item[] = [];
  for (const r of inp.scoutRows ?? []) if (r.kind === 'signal' && inCycle(r.ts)) sig.push({ tag: 'SIGNAL', book: `Scout · ${scoutTypeName(inp, r.type)}`, symbol: r.symbol ?? null, mint: r.mint, text: r.reason ?? '' });
  const nScout = sig.length;
  for (const r of inp.smRows ?? []) if (r.kind === 'signal' && inCycle(r.ts)) sig.push({ tag: 'SIGNAL', book: 'Smart Money', symbol: r.symbol ?? null, mint: r.mint, text: r.reason ?? '' });
  steps.push({
    key: 'signals', title: 'Signals',
    summary: inp.scoutRows || inp.smRows ? `Scout ${inp.configs.sc2?.version ?? ''}: ${nScout} signal${nScout === 1 ? '' : 's'} · Smart Money ${inp.configs.sm1?.version ?? ''}: ${sig.length - nScout}.` : null,
    counts: { scout: nScout, smartMoney: sig.length - nScout }, ...cap(sig),
  });

  // 4. Decide, per book
  const decide: Item[] = [];
  const perBook: Record<string, { bought: number; skipped: number; top: { text: string; n: number } | null }> = {};
  const buysIn = (rows: LogRow[] | null, book: string): LogRow[] => (rows ?? []).filter((r) => r.book === book && r.kind === 'buy' && inCycle(r.ts));
  // main book: the balanced preset on radar rows read this cycle
  const mainBuys = buysIn(inp.mainRows, 'guardian');
  const mainSkips = (inp.radar ?? []).filter((t) => inCycle(t.ts) && t.presets?.balanced?.verdict === 'fail' && !mainBuys.some((b) => b.mint === t.mint));
  perBook.main = { bought: mainBuys.length, skipped: mainSkips.length, top: topReason(mainSkips.map((t) => plainReason(t.presets!.balanced!.reason))) };
  for (const b of mainBuys) decide.push({ tag: 'BOUGHT', book: 'main', symbol: b.symbol, mint: b.mint, text: plainReason(b.reason ?? '') });
  for (const t of mainSkips.slice(0, 1)) decide.push({ tag: 'SKIPPED', book: 'main', symbol: t.symbol, mint: t.mint, text: plainReason(t.presets!.balanced!.reason) });
  for (const book of ['A', 'B', 'C'] as const) {
    const buys = buysIn(inp.bookRows, book);
    const skips = (checked ?? []).filter((k) => k[book] && k[book] !== 'BUY' && k[book] !== 'already bought');
    perBook[book] = { bought: buys.length, skipped: skips.length, top: topReason(skips.map((k) => plainReason(k[book]))) };
    for (const b of buys) decide.push({ tag: 'BOUGHT', book, symbol: b.symbol, mint: b.mint, text: plainReason(b.reason ?? '') });
    const ex = skips.find((k) => k[book] !== 'Not enough data') ?? skips[0];
    if (ex) decide.push({ tag: 'SKIPPED', book, symbol: ex.symbol, mint: ex.mint, text: plainReason(ex[book]) });
  }
  const sBuys = buysIn(inp.sRows, 'S');
  const sSkips = (inp.sPassed ?? []).filter((p) => inCycle(p.ts) && !sBuys.some((b) => b.mint === p.mint));
  perBook.S = { bought: sBuys.length, skipped: sSkips.length, top: topReason(sSkips.map((p) => p.why)) };
  for (const b of sBuys) decide.push({ tag: 'BOUGHT', book: 'S', symbol: b.symbol, mint: b.mint, text: plainReason(b.reason ?? '') });
  for (const p of sSkips.slice(0, 1)) decide.push({ tag: 'SKIPPED', book: 'S', symbol: p.symbol, mint: p.mint, text: p.why });
  const nBought = Object.values(perBook).reduce((s, x) => s + x.bought, 0);
  decide.sort((x, y) => (x.tag === y.tag ? 0 : x.tag === 'BOUGHT' ? -1 : 1));
  steps.push({
    key: 'decide', title: 'Decide',
    summary: checked ? `Bought ${nBought} across books: ${['main', 'A', 'B', 'C', 'S'].map((b) => `${b === 'main' ? 'Main' : b} ${perBook[b].bought}`).join(' · ')}.` : null,
    counts: Object.fromEntries(Object.entries(perBook).map(([k, v]) => [k, v.bought])), items: decide.slice(0, 10), more: Math.max(0, decide.length - 10),
  });
  (steps[steps.length - 1] as Step & { perBook?: unknown }).perBook = perBook;

  // 5. Exits
  const exits: Item[] = [];
  const sells = [
    ...(inp.bookRows ?? []).filter((r) => ['A', 'B', 'C'].includes(r.book)),
    ...(inp.sRows ?? []),
    ...(inp.mainRows ?? []).filter((r) => r.book === 'guardian').map((r) => ({ ...r, book: 'main' })),
  ].filter((r) => isSell(r) && inCycle(r.ts));
  const byRule: Record<string, number> = {};
  for (const r of sells) {
    const rule = exitRule(r.reason);
    byRule[rule] = (byRule[rule] ?? 0) + 1;
    exits.push({ tag: 'SOLD', book: r.book, symbol: r.symbol ?? null, mint: r.mint, text: `${isHalf(r) ? 'Half sold' : 'Sold'}: ${r.reason ?? ''}`, returnPct: typeof r.returnPct === 'number' ? round(r.returnPct) : null });
  }
  steps.push({
    key: 'exit', title: 'Exits',
    summary: inp.bookRows ? (sells.length ? `Sold ${sells.length}: ${Object.entries(byRule).map(([k, v]) => `${v} ${k}`).join(' · ')}.` : 'No exit this cycle.') : null,
    counts: byRule, ...cap(exits),
  });

  // 6. Stamped on devnet
  const stamps: Item[] = [];
  const labels: [keyof Inputs['anchors'], string][] = [['books', 'Books A, B, C log'], ['bookS', 'Book S log'], ['main', 'Main book log'], ['scout', 'Scout log'], ['smartMoney', 'Smart Money log'], ['snipers', 'Snipers log'], ['flags', 'Shield flags']];
  for (const [k, label] of labels) {
    for (const a of inp.anchors[k] ?? []) {
      if (a.memoTx && inCycle(a.anchoredAt)) stamps.push({ tag: 'STAMPED', text: `${label}${typeof a.rows === 'number' ? ` · ${a.rows} rows` : ''}`, tx: a.memoTx });
    }
  }
  steps.push({
    key: 'stamp', title: 'Stamp on devnet',
    summary: stamps.length ? `Stamped ${stamps.length} log tip${stamps.length === 1 ? '' : 's'} on Solana devnet.` : 'Nothing stamped this cycle; logs are stamped about once an hour.',
    counts: { stamps: stamps.length }, ...cap(stamps),
  });
  return steps;
}

function scoutTypeName(inp: Inputs, type: string | undefined): string {
  return (type && inp.configs.sc2?.signals?.[type]?.name) || type || 'signal';
}

/* ---------------- Holding now ---------------- */

export interface Holding {
  book: string; bookName: string; symbol: string | null; mint: string; entryAt: string;
  entryPrice: number; priceUsd: number | null; pnlPct: number | null; halfDone: boolean;
  plan: string; stopPrice: number; halfAtPrice: number | null; trailStopPrice: number | null;
}

export function exitPlan(x: Exits, entryPrice: number, halfDone: boolean, peak: number | null): { plan: string; stopPrice: number; halfAtPrice: number | null; trailStopPrice: number | null } {
  const stopPrice = entryPrice * (1 + x.stopLossPct / 100);
  if (!halfDone) {
    return {
      plan: `Sell ${Math.round(x.halfShare * 100)}% at ${pctTxt(x.takeHalfPct)}, then trail the rest ${x.trailingPct}% from its top. Stop ${pctTxt(x.stopLossPct)}, out after ${x.maxHoldHours}h.`,
      stopPrice, halfAtPrice: entryPrice * (1 + x.takeHalfPct / 100), trailStopPrice: null,
    };
  }
  const trail = peak ? peak * (1 - x.trailingPct / 100) : null;
  return {
    plan: `Half sold. The rest sells if price falls ${x.trailingPct}% from its top. Stop ${pctTxt(x.stopLossPct)}, out after ${x.maxHoldHours}h.`,
    stopPrice, halfAtPrice: null, trailStopPrice: trail,
  };
}

export function buildHolding(inp: Inputs): Holding[] | null {
  if (!inp.openABC && !inp.openS && !inp.mainOpen) return null;
  const out: Holding[] = [];
  const add = (book: string, p: OpenLite, x: Exits | null): void => {
    if (!x) return;
    const value = typeof p.priceUsd === 'number' ? p.qty * p.priceUsd + (p.backUsd ?? 0) : null;
    const plan = exitPlan(x, p.entryPrice, !!p.halfDone, p.peak);
    out.push({ book, bookName: BOOK_NAMES[book] ?? book, symbol: p.symbol, mint: p.mint, entryAt: p.entryAt, entryPrice: p.entryPrice, priceUsd: p.priceUsd, pnlPct: value !== null && p.stake > 0 ? round((value / p.stake - 1) * 100) : null, halfDone: !!p.halfDone, ...plan });
  };
  for (const p of inp.mainOpen ?? []) {
    const halfDone = (p.soldUsd ?? 0) > 0;
    const peak = inp.mainPeaks?.[`guardian|${p.mint}|${p.entryAt}`] ?? null;
    if (!inp.exits.main) continue;
    const plan = exitPlan(inp.exits.main, p.entryPrice, halfDone, peak);
    out.push({ book: 'main', bookName: BOOK_NAMES.main, symbol: p.symbol, mint: p.mint, entryAt: p.entryAt, entryPrice: p.entryPrice, priceUsd: p.priceUsd, pnlPct: typeof p.pnlPct === 'number' ? round(p.pnlPct) : null, halfDone, ...plan });
  }
  for (const p of inp.openABC ?? []) add(p.book, p, inp.exits.abc);
  for (const p of inp.openS ?? []) add('S', p, inp.exits.s);
  return out;
}

/* ---------------- Report ---------------- */

export interface ReportBook { book: string; name: string; medianPct: number | null; n: number; open: number; winPct: number | null; rugs: number; tooEarly: boolean }

export function buildReport(inp: Inputs): Record<string, unknown> | null {
  if (!inp.books && !inp.bookS && !inp.scoutRows && !inp.smartMoney) return null;
  const day = inp.books?.day ?? inp.nowIso.slice(0, 10);
  const dayStart = ms(`${day}T00:00:00.000Z`);
  const rb = (s: BookStatLite | null | undefined, book: string): ReportBook | null => (s ? { book, name: BOOK_NAMES[book] ?? s.name, medianPct: s.medianPct, n: s.closed, open: s.open, winPct: s.winPct, rugs: s.rugs, tooEarly: s.tooEarly } : null);
  const today = (b: string): BookStatLite | undefined => inp.books?.today.find((x) => x.book === b);
  // Scout per type: signals today and the 6-hour grades of those signals, median of the change.
  let scout: unknown = null;
  if (inp.scoutRows && inp.configs.sc2) {
    const grades = new Map(inp.scoutRows.filter((r) => r.kind === 'grade' && r.signalHash).map((r) => [r.signalHash as string, r]));
    const minGraded = inp.configs.sc2.grade?.minGraded ?? 30;
    scout = Object.keys(inp.configs.sc2.signals).map((type) => {
      const sig = inp.scoutRows!.filter((r) => r.kind === 'signal' && r.type === type && ms(r.ts) >= dayStart);
      const gs = sig.map((s) => grades.get(s.hash as string)).filter((g): g is NonNullable<typeof g> => !!g);
      const chg = gs.map((g) => g.changePct).filter((x): x is number => typeof x === 'number');
      return { type, name: inp.configs.sc2.signals[type].name, signals: sig.length, n: chg.length, median6hPct: median(chg), rugs: gs.filter((g) => g.rug === true).length, tooEarly: gs.length < minGraded };
    });
  }
  const sn = inp.snipers
    ? ['A', 'B', 'C', 'S', 'all', 'trending'].filter((b) => inp.snipers!.byBook[b]).map((b) => {
      const x = inp.snipers!.byBook[b];
      return { book: b, name: BOOK_NAMES[b] ?? b, measured: x.measured, boughtAtLaunchPct: x.medianBoughtPct, stillHeldFloorPct: x.medianHeldPct };
    })
    : null;
  return {
    day,
    scout,
    smartMoney: inp.smartMoney ? { signals: inp.smartMoney.signals, n: inp.smartMoney.n, median6hPct: inp.smartMoney.median6hPct, rugs: inp.smartMoney.rugs, tooEarly: inp.smartMoney.tooEarly, walletsPassed: inp.smartMoney.walletsPassed ?? null } : null,
    books: [rb(today('A'), 'A'), rb(today('B'), 'B'), rb(today('C'), 'C'), rb(inp.bookS?.today, 'S')].filter(Boolean),
    baselines: [rb(today('all'), 'all'), rb(today('trending'), 'trending')].filter(Boolean),
    snipers: sn ? { version: inp.snipers!.version, byBook: sn } : null,
  };
}

/* ---------------- Strategies ---------------- */

export function exitLines(x: Exits): string[] {
  return [
    `Sells ${Math.round(x.halfShare * 100)}% at ${pctTxt(x.takeHalfPct)}, then the rest on a ${x.trailingPct}% trailing stop from the highest price read since the buy.`,
    `Stop loss at ${pctTxt(x.stopLossPct)}; out when liquidity falls ${Math.abs(x.poolDropPct)}% since the buy, after ${x.maxHoldHours}h, or with no price for ${x.maxStaleHours}h.`,
    'Out at once when Watch says get out, the honeypot check finds no sell route, or the rug alarm fires.',
  ];
}

export function buildStrategies(inp: Inputs): Record<string, unknown> {
  const { bk1, bk21, sc2, ra1, pg1, fl1, rp1 } = inp.configs;
  const lock = (v: string): { version: string; lockedAt: string | null; tx: string | null } => ({ version: v, lockedAt: inp.locks[v]?.at ?? null, tx: inp.locks[v]?.tx ?? null });
  const since = (b: string): BookStatLite | null => (b === 'S' ? inp.bookS?.sinceStart ?? null : inp.books?.sinceStart.find((x) => x.book === b) ?? null);
  const losses = (rows: LogRow[] | null, b: string) => (rows ?? [])
    .filter((r) => r.book === b && r.kind === 'sell' && r.part !== 'half' && typeof r.returnPct === 'number' && r.returnPct < 0)
    .map((r) => ({ symbol: r.symbol ?? null, mint: r.mint, at: r.ts, returnPct: round(r.returnPct as number), reason: r.reason ?? '' }))
    .sort((x, y) => ms(y.at) - ms(x.at));
  const results = (b: string) => {
    const s = since(b);
    return s ? { medianPct: s.medianPct, n: s.closed, open: s.open, winPct: s.winPct, rugs: s.rugs, tooEarly: s.tooEarly, leftOut: s.excludedCount ?? 0 } : null;
  };
  const common = bk1?.common;
  const commonLine = common ? `Every buy needs Safety ${common.minSafety}+, confidence ${common.minConfidence}+, no danger on the token (mint or freeze on, LP not burned, top holder over 30%, a Token-2022 trap, a dev with a rug history) and a wash trading read at most ${common.realVolumeMaxAgeMin} min old.` : null;
  const shared = [
    pg1 ? `Price guard ${pg1.version}: a price that jumps over ${pg1.maxJump}x from the last read is held one cycle before it counts; rug exits are never held.` : null,
    fl1 ? `Fill rule ${fl1.version}: a buy counts only when the pool holds at least ${fl1.minPoolVsBuy}x the buy, in every book and baseline.` : null,
    rp1 ? `Report ${rp1.version}: results lead with the median and n; trades with a broken price are left out and counted.` : null,
    ra1 ? `Rug alarm ${ra1.version}: sells the same cycle when ${ra1.minRemoveSharePct}%+ of the liquidity is removed or locked liquidity drops ${ra1.minLockedDropPts}+ points. Remove events are read on ${ra1.eventDexes.join(', ')} pools only; other pools rely on the liquidity-drop exit.` : null,
    `Paper trades only: no swap is built or sent. Costs of ${bk1?.costPctPerSide ?? 1.5}% a side are counted. Under ${bk1?.report?.minClosed ?? 30} closed trades a book reads too early to call.`,
  ].filter((x): x is string => !!x);
  const cards = [];
  if (bk1) {
    const A = bk1.books.A; const C = bk1.books.C;
    const ex = bk1.exit as Exits;
    cards.push({
      book: 'A', name: BOOK_NAMES.A, rules: lock(bk1.version), stakeUsd: A.stakeUsd,
      buysWhen: [`Wash trading check reads ${A.realVolumeLabels.join(' or ')}.`, `Older than ${A.minAgeHours}h.`, `A $${A.sellTest.sizeUsd} honeypot check sells back with under ${A.sellTest.maxLossPct}% loss (quote at most ${A.sellTest.maxAgeMin} min old).`, commonLine].filter(Boolean),
      sells: exitLines(ex), results: results('A'), losses: losses(inp.bookRows, 'A'),
      method: ['Reads the radar every cycle; the wash trading check uses CoinGecko trades of the main pool; the honeypot check is a Jupiter quote only.', ...shared],
    });
    cards.push({
      book: 'B', name: BOOK_NAMES.B, rules: lock(bk1.version), stakeUsd: bk1.books.B.stakeUsd,
      buysWhen: ['The 30-minute check (strategy s1-v2) said BUY NOW and that verdict is still valid: price at or above the flag price, liquidity down no more than 10%, buys at least sells over 30 minutes.', commonLine].filter(Boolean),
      sells: exitLines(ex), results: results('B'), losses: losses(inp.bookRows, 'B'),
      method: ['Buys only tokens the strategy step flagged and re-checked 30 minutes later.', ...shared],
    });
    cards.push({
      book: 'C', name: BOOK_NAMES.C, rules: lock(bk1.version), stakeUsd: C.stakeUsd,
      buysWhen: [`Younger than ${C.maxAgeHours}h.`, `Wash trading check reads ${C.realVolumeLabels.join(' or ')}.`, `Buys in the last hour above the previous radar read (at most ${C.buysRising.maxGapMin} min earlier).`, commonLine].filter(Boolean),
      sells: exitLines(ex), results: results('C'), losses: losses(inp.bookRows, 'C'),
      method: ['Compares this cycle\'s 1-hour buys with the last read of the same token.', ...shared],
    });
  }
  if (bk21 && sc2) {
    const e = bk21.entry; const s = bk21.size; const sg = sc2.signals;
    cards.push({
      book: 'S', name: BOOK_NAMES.S, rules: lock(bk21.version), scout: lock(sc2.version), stakeUsd: s.stakeUsd,
      buysWhen: [
        `A Scout signal at most ${e.maxSignalAgeMin} min old: ${sg.realTraders.name} (wash trading under ${sg.realTraders.maxWashPct}%, ${sg.realTraders.minBuyers24h}+ buyers and $${sg.realTraders.minVolume24hUsd.toLocaleString('en-US')}+ volume in 24h), ${sg.retest.name} (back near the start of a ${sg.retest.minPeakMultiple}x run within ${sg.retest.windowHours}h, liquidity down under ${sg.retest.maxLiquidityDropPct}%) or ${sg.newPair.name} (under ${sg.newPair.maxAgeHours}h, ${sg.newPair.minTx24h}+ trades, ${sg.newPair.minBuyers24h}+ buyers, Top 10 under ${sg.newPair.maxTop10Pct}%, mint and freeze revoked).`,
        `A honeypot check of $${s.sellTestSizesUsd.join(', $')} sells back with under ${s.maxLossPct}% loss.`,
        `At most ${e.maxNewPerRun} buys a cycle, ${bk21.maxOpen} open, and $${e.minCashAfterBuyUsd} cash kept.`,
      ],
      sells: exitLines(bk21.exit as Exits), results: results('S'), losses: losses(inp.sRows, 'S'),
      method: ['Scout grades every signal 6 hours later (up at +20%, crash at −30%); Top 10 leaves out pools, bonding curves, burn and locker wallets.', ...shared],
    });
  }
  return { cards, ruleChanges: buildRuleChanges(inp) };
}

export function buildRuleChanges(inp: Inputs): { version: string; kind: string; from: string; date: string | null; reason: string; tx: string | null }[] {
  const out = (inp.ruleChanges ?? []).map((r) => ({ version: r.to, kind: r.kind, from: r.from, date: r.lockedAt ?? inp.locks[r.to]?.at ?? r.decidedAt ?? null, reason: firstSentence(r.reason), tx: r.lockTx ?? inp.locks[r.to]?.tx ?? null }));
  // bk1 came before the rule-change log: its reason is the config's changelog line.
  const bk1 = inp.configs.bk1;
  if (bk1 && !out.some((r) => r.version === bk1.version)) {
    out.push({ version: bk1.version, kind: 'books', from: 'none', date: inp.locks[bk1.version]?.at ?? null, reason: firstSentence(String(bk1.changelog?.[0] ?? '').replace(/^bk1 \([^)]*\):\s*/, '')), tx: inp.locks[bk1.version]?.tx ?? null });
  }
  return out.sort((a, b) => (ms(b.date) || 0) - (ms(a.date) || 0));
}

function firstSentence(s: string): string {
  const m = s.match(/^.*?[.!?](?=\s|$)/);
  const t = (m ? m[0] : s).trim();
  return t.length > 220 ? `${t.slice(0, 219)}…` : t;
}

/* ---------------- History ---------------- */

export interface HistoryRow { ts: string; kind: 'buy' | 'sell' | 'half' | 'block'; book: string; symbol: string | null; mint: string; reason: string; returnPct: number | null; tx: string | null; stamp: 'stamped' | 'pending' | 'none' }

export function buildHistory(inp: Inputs): { days: { day: string; rows: HistoryRow[] }[] } | null {
  if (!inp.bookRows && !inp.sRows && !inp.mainRows && !inp.flagBlocks) return null;
  const rows: HistoryRow[] = [];
  const push = (r: LogRow, book: string, anchors: Anchor[] | null): void => {
    const st = stampFor(anchors, r.ts);
    // The main book's log keeps profit in dollars; its stake is fixed (pf3 stakeUsd).
    const stake = book === 'main' ? inp.configs.pf3?.stakeUsd : null;
    const ret = typeof r.returnPct === 'number' ? r.returnPct : r.kind === 'sell' && typeof r.pnlUsd === 'number' && stake ? (r.pnlUsd / stake) * 100 : null;
    rows.push({ ts: r.ts, kind: r.kind === 'buy' ? 'buy' : isHalf(r) ? 'half' : 'sell', book, symbol: r.symbol ?? null, mint: r.mint, reason: plainReason(r.reason ?? ''), returnPct: ret === null ? null : round(ret), tx: st.tx, stamp: st.status });
  };
  for (const r of inp.bookRows ?? []) if (['A', 'B', 'C'].includes(r.book)) push(r, r.book, inp.anchors.books);
  for (const r of inp.sRows ?? []) if (r.book === 'S') push(r, 'S', inp.anchors.bookS);
  for (const r of inp.mainRows ?? []) if (r.book === 'guardian') push(r, 'main', inp.anchors.main);
  for (const f of inp.flagBlocks ?? []) {
    const st = stampFor(inp.anchors.flags, f.ts);
    rows.push({ ts: f.ts, kind: 'block', book: 'main', symbol: f.symbol ?? null, mint: f.mint, reason: plainReason(f.reason), returnPct: null, tx: st.tx, stamp: st.status });
  }
  rows.sort((a, b) => ms(b.ts) - ms(a.ts));
  const days = inp.historyDays.map((day) => ({ day, rows: rows.filter((r) => r.ts.slice(0, 10) === day) })).filter((d) => d.rows.length);
  return { days };
}

/* ---------------- all ---------------- */

/** Replace raw obscene tickers inside free text with their masked name (rows keep {mint, symbol}, masked later by mask-names). */
export function maskText<T>(value: T): T {
  const swaps = new Map<string, string>();
  const scan = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(scan); return; }
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if (typeof o.mint === 'string' && typeof o.symbol === 'string' && o.symbol) {
      const d = displayName(o.symbol, o.mint).name;
      if (d.includes('*')) swaps.set(o.symbol, d);
    }
    Object.values(o).forEach(scan);
  };
  scan(value);
  if (!swaps.size) return value;
  const fix = (s: string): string => { let t = s; for (const [raw, m] of swaps) t = t.split(raw).join(m); return t; };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return fix(v);
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = k === 'mint' || k === 'tx' ? x : k === 'symbol' && typeof x === 'string' ? swaps.get(x) ?? x : walk(x);
    return out;
  };
  return walk(value) as T;
}

export function buildAgentPages(inp: Inputs): Record<string, unknown> {
  const cycleAt = lastCycleAt(inp);
  const running = {
    cycle: cycleAt ? { at: cycleAt, nextAt: new Date(ms(cycleAt) + CYCLE_MIN * MIN).toISOString(), everyMin: CYCLE_MIN } : null,
    steps: cycleAt ? buildSteps(inp, cycleAt) : null,
    holding: buildHolding(inp),
    report: buildReport(inp),
  };
  return maskText({
    version: AGENT_PAGES_VERSION,
    generatedAt: inp.nowIso,
    note: 'Display only: every number is copied from Guardian\'s logs and snapshots; null means no data yet.',
    running,
    strategies: buildStrategies(inp),
    history: buildHistory(inp),
    scout: buildScoutRadar(inp),
  });
}
