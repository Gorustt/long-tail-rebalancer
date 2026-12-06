/**
 * Guardian Smart Money sm1 (config/smart-money-sm1.json). A signal only: no
 * book buys from it.
 *
 * Daily: candidate tokens (listed Solana meme coins up 20%+ in 7 days with
 * $100K+ 24h volume) -> their top traders -> wallet PnL reads -> up to 30
 * proven wallets, each with its reasons.
 * Every 30 minutes (60 once the key has used 90% of its monthly calls): the
 * proven wallets' trades -> a signal when 2+ of them bought the
 * same token within 2 hours and the token passes the Shield; an exit signal
 * when half or more of those wallets sold it; a grade 6 hours after the signal.
 *
 * Pure functions here; scripts/smart-money.ts does the reads and the log.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const SM_CONFIG_PATH = 'config/smart-money-sm1.json';
export const GENESIS = '0'.repeat(64);

export interface SmConfig {
  version: string;
  candidates: { categoryId: string; marketsPages: number; min7dPct: number; minVolume24hUsd: number; maxTokens: number };
  traders: { tradersPerToken: number; minBuySellRatio: number; excludeLabelPattern: string; maxPnlReads: number };
  wallet: {
    minTokens: number;
    maxTokens: number;
    winSample: number;
    minWinPct: number;
    maxTradesPerToken: number;
    minRealizedUsd: number;
    minBuySellRatio: number;
    maxWallets: number;
    refreshHours: number;
  };
  signal: {
    quoteMints: Record<string, string>;
    watchMinutes: number;
    graceMinutes: number;
    tradesPerRead: number;
    firstReadHours: number;
    minWallets: number;
    windowHours: number;
    sameSignalHours: number;
    exitShare: number;
    exitWatchHours: number;
    spacingMs: number;
  };
  quotaBrake: { maxSharePct: number; slowWatchMinutes: number };
  shield: { maxTop10Pct: number; maxShieldReads: number };
  grade: { afterHours: number; upPct: number; crashPct: number; maxLateHours: number; rugPriceShare: number; rugPoolShare: number; minGraded: number };
}

export function loadSmConfig(filePath: string): { cfg: SmConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as SmConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;
const H = 3_600_000;

/* ---------------- candidate tokens ---------------- */

export interface Candidate {
  id: string;
  symbol: string | null;
  mint: string;
  change7dPct: number;
  volume24hUsd: number;
}

/** CoinGecko coin id -> Solana mint, from /coins/list?include_platform=true. */
export function solanaMints(list: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of Array.isArray(list) ? list : []) {
    const r = c as { id?: unknown; platforms?: Record<string, unknown> };
    const m = r?.platforms?.solana;
    if (typeof r?.id === 'string' && typeof m === 'string' && m.length >= 32) out[r.id] = m;
  }
  return out;
}

/** Candidates from /coins/markets rows (price_change_percentage=7d): both floors pass, biggest 7d first, capped. */
export function pickCandidates(rows: unknown[], mintById: Record<string, string>, cfg: SmConfig): Candidate[] {
  const c = cfg.candidates;
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const x of rows) {
    const r = x as { id?: unknown; symbol?: unknown; price_change_percentage_7d_in_currency?: unknown; total_volume?: unknown };
    if (typeof r?.id !== 'string' || seen.has(r.id)) continue;
    seen.add(r.id);
    const ch = num(r.price_change_percentage_7d_in_currency);
    const vol = num(r.total_volume);
    const mint = mintById[r.id];
    if (ch === null || vol === null || !mint || ch < c.min7dPct || vol < c.minVolume24hUsd) continue;
    out.push({ id: r.id, symbol: typeof r.symbol === 'string' ? r.symbol : null, mint, change7dPct: r1(ch), volume24hUsd: Math.round(vol) });
  }
  return out.sort((a, b) => b.change7dPct - a.change7dPct).slice(0, c.maxTokens);
}

/* ---------------- traders and wallets ---------------- */

export interface Trader {
  address: string;
  label: string | null;
  name: string | null;
  buys: number;
  sells: number;
}

export function parseTraders(body: unknown): Trader[] {
  const list = (body as { data?: { attributes?: { traders?: unknown } } })?.data?.attributes?.traders;
  const out: Trader[] = [];
  for (const t of Array.isArray(list) ? list : []) {
    const r = t as { address?: unknown; label?: unknown; name?: unknown; total_buy_count?: unknown; total_sell_count?: unknown };
    if (typeof r?.address !== 'string') continue;
    out.push({
      address: r.address,
      label: typeof r.label === 'string' && r.label ? r.label : null,
      name: typeof r.name === 'string' && r.name ? r.name : null,
      buys: num(r.total_buy_count) ?? 0,
      sells: num(r.total_sell_count) ?? 0,
    });
  }
  return out;
}

export const isExchangeLabel = (label: string | null, name: string | null, cfg: SmConfig): boolean =>
  new RegExp(cfg.traders.excludeLabelPattern, 'i').test(`${label ?? ''} ${name ?? ''}`);

/** Traders worth a wallet read: bought at least minBuySellRatio as often as they sold this token, no exchange label. */
export function traderPasses(t: Trader, cfg: SmConfig): boolean {
  return t.buys >= cfg.traders.minBuySellRatio * t.sells && t.buys > 0 && !isExchangeLabel(t.label, t.name, cfg);
}

export interface WalletEval {
  address: string;
  label: string | null;
  pass: boolean;
  /** Plain reasons: every rule with its number, failed ones first. */
  reasons: string[];
  totalTokens: number | null;
  realizedUsd: number | null;
  /** Of the winSample biggest buys: how many were measured, and how many were still held at a loss. */
  measured: number;
  heldAtLoss: number;
  wins: number;
  winPct: number | null;
  buys: number;
  sells: number;
  foundOn: string[];
}

/** One wallet against the wallet rules, from wallets/{address}/pnl (sort total_buy_usd_desc, per_page winSample). */
export function gradeWallet(address: string, body: unknown, label: string | null, foundOn: string[], cfg: SmConfig): WalletEval {
  const w = cfg.wallet;
  const a = (body as { data?: { attributes?: { total_tokens?: unknown; total_realized_pnl_usd?: unknown; token_stats?: unknown } } })?.data?.attributes;
  const stats = (Array.isArray(a?.token_stats) ? a!.token_stats : []).slice(0, w.winSample) as { realized_pnl_usd?: unknown; unrealized_pnl_usd?: unknown; total_buy_count?: unknown; total_sell_count?: unknown }[];
  const totalTokens = num(a?.total_tokens);
  const realizedUsd = num(a?.total_realized_pnl_usd);
  // A token is a win only if realized + unrealized PnL is above $0: a position still held at a loss is a loss.
  const pnl = (s: (typeof stats)[number]) => (num(s.realized_pnl_usd) ?? 0) + (num(s.unrealized_pnl_usd) ?? 0);
  const wins = stats.filter((s) => pnl(s) > 0).length;
  const heldAtLoss = stats.filter((s) => (num(s.unrealized_pnl_usd) ?? 0) < 0 && pnl(s) <= 0).length;
  const winPct = stats.length ? r1((wins / stats.length) * 100) : null;
  const buys = stats.reduce((s, x) => s + (num(x.total_buy_count) ?? 0), 0);
  const sells = stats.reduce((s, x) => s + (num(x.total_sell_count) ?? 0), 0);
  const perToken = stats.length ? Math.round((buys + sells) / stats.length) : null;
  const fails: string[] = [];
  const oks: string[] = [];
  const check = (ok: boolean, text: string) => (ok ? oks : fails).push(text);
  if (totalTokens === null) fails.push('tokens traded not read');
  else {
    check(totalTokens >= w.minTokens, `${totalTokens.toLocaleString('en-US')} tokens traded (needs ${w.minTokens}+)`);
    if (totalTokens >= w.minTokens) check(totalTokens <= w.maxTokens, `${totalTokens.toLocaleString('en-US')} tokens traded (bot cap ${w.maxTokens.toLocaleString('en-US')})`);
  }
  if (winPct === null) fails.push('no tokens to measure');
  else check(winPct >= w.minWinPct, `${winPct}% profitable (${wins} of its ${stats.length} biggest buys, open positions counted; ${heldAtLoss} still held at a loss; needs ${w.minWinPct}%)`);
  if (perToken !== null) check(perToken <= w.maxTradesPerToken, `${perToken.toLocaleString('en-US')} trades per token (bot cap ${w.maxTradesPerToken.toLocaleString('en-US')})`);
  if (realizedUsd === null) fails.push('realized PnL not read');
  else check(realizedUsd >= w.minRealizedUsd, `realized PnL $${Math.round(realizedUsd).toLocaleString('en-US')} (needs $${w.minRealizedUsd.toLocaleString('en-US')})`);
  check(sells === 0 ? buys > 0 : buys >= w.minBuySellRatio * sells, `${buys.toLocaleString('en-US')} buys vs ${sells.toLocaleString('en-US')} sells (buys need ${Math.round(w.minBuySellRatio * 100)}% of sells)`);
  check(!isExchangeLabel(label, null, cfg), label ? `label "${label}"` : 'no exchange label');
  return { address, label, pass: fails.length === 0, reasons: [...fails, ...oks], totalTokens, realizedUsd: realizedUsd === null ? null : Math.round(realizedUsd), measured: stats.length, heldAtLoss, wins, winPct, buys, sells, foundOn };
}

/** The proven list: passing wallets, biggest realized PnL first, capped. */
export function pickWallets(evals: WalletEval[], cfg: SmConfig): WalletEval[] {
  return evals.filter((e) => e.pass).sort((a, b) => (b.realizedUsd ?? 0) - (a.realizedUsd ?? 0)).slice(0, cfg.wallet.maxWallets);
}

/* ---------------- trades ---------------- */

export interface Trade {
  id: string;
  ts: string;
  wallet: string;
  mint: string;
  side: 'buy' | 'sell';
  usd: number | null;
}

/** Buys and sells of non-quote tokens from wallets/{address}/trades (a buy: quote -> token; a sell: token -> quote). */
export function parseWalletTrades(body: unknown, wallet: string, cfg: SmConfig): Trade[] {
  const quotes = cfg.signal.quoteMints;
  const out: Trade[] = [];
  for (const d of Array.isArray((body as { data?: unknown[] })?.data) ? (body as { data: unknown[] }).data : []) {
    const r = d as { id?: unknown; attributes?: { block_timestamp?: unknown; from_token_address?: unknown; to_token_address?: unknown; volume_in_usd?: unknown; tx_hash?: unknown } };
    const a = r?.attributes;
    if (!a || typeof a.block_timestamp !== 'string' || typeof a.from_token_address !== 'string' || typeof a.to_token_address !== 'string') continue;
    const fromQ = !!quotes[a.from_token_address];
    const toQ = !!quotes[a.to_token_address];
    let side: Trade['side'] | null = null;
    let mint = '';
    if (fromQ && !toQ) {
      side = 'buy';
      mint = a.to_token_address;
    } else if (!fromQ && toQ) {
      side = 'sell';
      mint = a.from_token_address;
    }
    if (!side) continue;
    const id = typeof r.id === 'string' ? r.id : `${typeof a.tx_hash === 'string' ? a.tx_hash : a.block_timestamp}:${mint}:${side}`;
    const v = num(a.volume_in_usd);
    out.push({ id, ts: a.block_timestamp, wallet, mint, side, usd: v === null ? null : r2(v) });
  }
  return out;
}

/** Trades kept between runs: new ones added once (by id), older than keepHours dropped, oldest first. */
export function mergeTrades(prev: Trade[], added: Trade[], nowMs: number, keepHours: number): Trade[] {
  const byId = new Map(prev.map((t) => [t.id, t]));
  for (const t of added) if (!byId.has(t.id)) byId.set(t.id, t);
  return [...byId.values()].filter((t) => nowMs - Date.parse(t.ts) <= keepHours * H).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

export interface Cluster {
  mint: string;
  wallets: string[];
  firstBuyAt: string;
  lastBuyAt: string;
  buyUsd: number;
  /** Each wallet's buys of the token in the window: dollars (null when no trade carried a dollar value) and count. Log only, no rule uses it. */
  byWallet: { wallet: string; buyUsd: number | null; buys: number }[];
}

/**
 * Tokens that minWallets+ different proven wallets bought within windowHours
 * (ending now), skipping tokens logged (signal or held) within sameSignalHours.
 */
export function findClusters(trades: Trade[], proven: Set<string>, lastLogged: Map<string, number>, nowMs: number, cfg: SmConfig): Cluster[] {
  const s = cfg.signal;
  const byMint = new Map<string, Trade[]>();
  for (const t of trades) {
    if (t.side !== 'buy' || !proven.has(t.wallet) || nowMs - Date.parse(t.ts) > s.windowHours * H || Date.parse(t.ts) > nowMs) continue;
    byMint.set(t.mint, [...(byMint.get(t.mint) ?? []), t]);
  }
  const out: Cluster[] = [];
  for (const [mint, ts] of byMint) {
    const wallets = [...new Set(ts.map((t) => t.wallet))].sort();
    if (wallets.length < s.minWallets) continue;
    const last = lastLogged.get(mint);
    if (last !== undefined && nowMs - last < s.sameSignalHours * H) continue;
    const times = ts.map((t) => Date.parse(t.ts));
    out.push({
      mint,
      wallets,
      firstBuyAt: new Date(Math.min(...times)).toISOString(),
      lastBuyAt: new Date(Math.max(...times)).toISOString(),
      buyUsd: Math.round(ts.reduce((a, t) => a + (t.usd ?? 0), 0)),
      byWallet: wallets.map((w) => {
        const mine = ts.filter((t) => t.wallet === w);
        const priced = mine.filter((t) => t.usd !== null);
        return { wallet: w, buyUsd: priced.length ? Math.round(priced.reduce((a, t) => a + (t.usd as number), 0)) : null, buys: mine.length };
      }),
    });
  }
  return out.sort((a, b) => b.wallets.length - a.wallets.length || b.buyUsd - a.buyUsd);
}

/** Wallets behind a signal that sold the token after it (within exitWatchHours of the signal). */
export function soldAfter(trades: Trade[], mint: string, wallets: string[], signalAt: string, cfg: SmConfig): string[] {
  const from = Date.parse(signalAt);
  const ws = new Set(wallets);
  return [
    ...new Set(
      trades
        .filter((t) => t.side === 'sell' && t.mint === mint && ws.has(t.wallet) && Date.parse(t.ts) > from && Date.parse(t.ts) - from <= cfg.signal.exitWatchHours * H)
        .map((t) => t.wallet),
    ),
  ].sort();
}

export const exitDue = (sold: string[], wallets: string[], cfg: SmConfig): boolean => wallets.length > 0 && sold.length >= Math.ceil(cfg.signal.exitShare * wallets.length);

/* ---------------- Shield ---------------- */

export interface ShieldInputs {
  /** Token-2022 scan: traps found, or null when the mint was not read. */
  t22Traps: string[] | null;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  /** Top 10 % with the sc2 exclusions, or null when not read. */
  top10Pct: number | null;
  /** Danger flags on this run's radar (null when the token is not on the radar). */
  radarDangers: string[] | null;
}

export interface ShieldVerdict {
  pass: boolean;
  /** Failed or missing checks, then passed ones. */
  checks: string[];
}

export function shield(inp: ShieldInputs, cfg: SmConfig): ShieldVerdict {
  const bad: string[] = [];
  const ok: string[] = [];
  if (inp.t22Traps === null) bad.push('Not enough data: Token-2022 scan');
  else if (inp.t22Traps.length) bad.push(`Token-2022 trap: ${inp.t22Traps[0]}`);
  else ok.push('no Token-2022 trap');
  if (inp.mintAuthority === null || inp.freezeAuthority === null) bad.push('Not enough data: mint/freeze authority');
  else if (inp.mintAuthority !== 'no' || inp.freezeAuthority !== 'no') bad.push(`Mint: ${inp.mintAuthority === 'no' ? 'revoked' : 'not revoked'} · Freeze: ${inp.freezeAuthority === 'no' ? 'revoked' : 'not revoked'}`);
  else ok.push('Mint: revoked · Freeze: revoked');
  if (inp.top10Pct === null) bad.push('Not enough data: top 10 holders');
  else if (inp.top10Pct >= cfg.shield.maxTop10Pct) bad.push(`Top 10: ${inp.top10Pct.toFixed(1)}% (needs under ${cfg.shield.maxTop10Pct}%)`);
  else ok.push(`Top 10: ${inp.top10Pct.toFixed(1)}%`);
  if (inp.radarDangers && inp.radarDangers.length) bad.push(`radar danger: ${inp.radarDangers[0]}`);
  return { pass: bad.length === 0, checks: [...bad, ...ok] };
}

/* ---------------- watch cadence and quota brake ---------------- */

export interface KeyUsage {
  used: number;
  credit: number;
}

/** /key (CoinGecko API): calls used this month and the monthly credit; null when not read. */
export function parseKeyUsage(body: unknown): KeyUsage | null {
  const b = body as { current_total_monthly_calls?: unknown; monthly_call_credit?: unknown; api_key_current_total_monthly_calls?: unknown; api_key_monthly_call_credit?: unknown };
  const used = num(b?.api_key_current_total_monthly_calls) ?? num(b?.current_total_monthly_calls);
  const credit = num(b?.api_key_monthly_call_credit) ?? num(b?.monthly_call_credit);
  return used !== null && credit !== null && credit > 0 ? { used, credit } : null;
}

/** Brake on at maxSharePct% used; the last state stays when usage was not read. */
export function brakeOn(usage: KeyUsage | null, wasOn: boolean, cfg: SmConfig): boolean {
  return usage ? (usage.used / usage.credit) * 100 >= cfg.quotaBrake.maxSharePct : wasOn;
}

export const watchEveryMinutes = (braked: boolean, cfg: SmConfig): number => (braked ? cfg.quotaBrake.slowWatchMinutes : cfg.signal.watchMinutes);

/** A watch is due when watchEveryMinutes minus graceMinutes have passed since the last one (collector runs drift). */
export function watchDue(lastWatchAt: string | null, braked: boolean, nowMs: number, cfg: SmConfig): boolean {
  if (!lastWatchAt) return true;
  return nowMs - Date.parse(lastWatchAt) >= (watchEveryMinutes(braked, cfg) - cfg.signal.graceMinutes) * 60_000;
}

/* ---------------- log ---------------- */

export interface SmRow {
  ts: string;
  kind: 'wallets' | 'signal' | 'held' | 'exit' | 'grade' | 'brake';
  mint: string | null;
  symbol: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  reason: string;
  /** wallets: the proven list; signal/held/exit: the wallets behind it. */
  wallets?: string[];
  walletList?: { address: string; realizedUsd: number | null; winPct: number | null; totalTokens: number | null; reasons: string[]; foundOn: string[] }[];
  facts?: Record<string, number | string | null | { wallet: string; buyUsd: number | null; buys: number }[]>;
  checks?: string[];
  signalHash?: string;
  signalAt?: string;
  grade?: 'up' | 'crash' | 'flat' | 'no price';
  changePct?: number | null;
  lowPct?: number | null;
  highPct?: number | null;
  rug?: boolean;
  rulesVersion: string;
  rulesHash: string;
  prevHash: string;
  hash: string;
}

export type NewSmRow = Omit<SmRow, 'prevHash' | 'hash' | 'rulesVersion' | 'rulesHash'>;

const rowHash = (row: Omit<SmRow, 'hash'>): string => crypto.createHash('sha256').update(JSON.stringify(row), 'utf8').digest('hex');

export function readSmLog(dir: string): SmRow[] {
  const d = path.join(dir, 'log');
  if (!fs.existsSync(d)) return [];
  const out: SmRow[] = [];
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) if (line.trim()) out.push(JSON.parse(line) as SmRow);
  }
  return out;
}

export function verifySmLog(rows: SmRow[]): boolean {
  let prev = GENESIS;
  for (const r of rows) {
    const { hash, ...rest } = r;
    if (r.prevHash !== prev || rowHash(rest) !== hash) return false;
    prev = hash;
  }
  return true;
}

export const smTip = (rows: SmRow[]): string => (rows.length ? rows[rows.length - 1].hash : GENESIS);

export function chainSmRows(existing: SmRow[], rows: NewSmRow[], rules: { version: string; hash: string }): SmRow[] {
  let prev = smTip(existing);
  return rows.map((r) => {
    const base = { ...r, rulesVersion: rules.version, rulesHash: rules.hash, prevHash: prev };
    const row = { ...base, hash: rowHash(base) };
    prev = row.hash;
    return row;
  });
}

export function appendSmLog(dir: string, existing: SmRow[], rows: NewSmRow[], rules: { version: string; hash: string }): SmRow[] {
  const add = chainSmRows(existing, rows, rules);
  if (!add.length) return add;
  const byDay = new Map<string, SmRow[]>();
  for (const r of add) byDay.set(r.ts.slice(0, 10), [...(byDay.get(r.ts.slice(0, 10)) ?? []), r]);
  fs.mkdirSync(path.join(dir, 'log'), { recursive: true });
  for (const [day, rs] of byDay) fs.appendFileSync(path.join(dir, 'log', `${day}.jsonl`), rs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return add;
}

export function smMemoText(version: string, hash: string, tip: string, rows: number): string {
  return `guardian-smart-money|rules=${version}:${hash}|tip=${tip}|rows=${rows}`;
}

/** Latest signal or held time per mint, for the repeat rule. */
export function lastLoggedByMint(rows: SmRow[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of rows) if ((r.kind === 'signal' || r.kind === 'held') && r.mint) m.set(r.mint, Math.max(m.get(r.mint) ?? 0, Date.parse(r.ts)));
  return m;
}

/** Signals still watched for an exit: no exit row yet, within exitWatchHours. */
export function openSignals(rows: SmRow[], nowMs: number, cfg: SmConfig): SmRow[] {
  const exited = new Set(rows.filter((r) => r.kind === 'exit' && r.signalHash).map((r) => r.signalHash));
  return rows.filter((r) => r.kind === 'signal' && !exited.has(r.hash) && nowMs - Date.parse(r.ts) <= cfg.signal.exitWatchHours * H);
}

/* ---------------- grading ---------------- */

export interface Track {
  mint: string;
  symbol: string | null;
  signalAt: string;
  entryPrice: number;
  entryPool: number | null;
  low: number;
  high: number;
  poolLow: number | null;
  lastPrice: number | null;
}

export const newTrack = (r: SmRow): Track => ({
  mint: r.mint as string, symbol: r.symbol, signalAt: r.ts, entryPrice: r.priceUsd as number, entryPool: r.liquidityUsd,
  low: r.priceUsd as number, high: r.priceUsd as number, poolLow: r.liquidityUsd, lastPrice: r.priceUsd,
});

export function nextTrack(tr: Track, price: number | null, pool: number | null, nowMs: number, cfg: SmConfig): Track {
  const inWindow = nowMs - Date.parse(tr.signalAt) <= cfg.grade.afterHours * H;
  return {
    ...tr,
    low: price !== null && inWindow ? Math.min(tr.low, price) : tr.low,
    high: price !== null && inWindow ? Math.max(tr.high, price) : tr.high,
    poolLow: pool !== null && pool > 0 && inWindow ? (tr.poolLow === null ? pool : Math.min(tr.poolLow, pool)) : tr.poolLow,
    lastPrice: price ?? tr.lastPrice,
  };
}

export function gradeTrack(signalHash: string, tr: Track, price: number | null, nowMs: number, cfg: SmConfig): NewSmRow | null {
  const g = cfg.grade;
  const age = nowMs - Date.parse(tr.signalAt);
  if (age < g.afterHours * H) return null;
  const rug = tr.low <= tr.entryPrice * g.rugPriceShare || (tr.entryPool !== null && tr.entryPool > 0 && tr.poolLow !== null && tr.poolLow <= tr.entryPool * g.rugPoolShare);
  const base = {
    ts: new Date(nowMs).toISOString(), kind: 'grade' as const, mint: tr.mint, symbol: tr.symbol, liquidityUsd: null,
    signalHash, signalAt: tr.signalAt, lowPct: r2((tr.low / tr.entryPrice - 1) * 100), highPct: r2((tr.high / tr.entryPrice - 1) * 100), rug,
  };
  if (price === null) {
    if (age < (g.afterHours + g.maxLateHours) * H) return null;
    return { ...base, priceUsd: null, reason: `No price read ${g.afterHours}-${g.afterHours + g.maxLateHours}h after the signal`, grade: 'no price', changePct: null };
  }
  const chg = r2((price / tr.entryPrice - 1) * 100);
  const grade = chg >= g.upPct ? 'up' : chg <= g.crashPct ? 'crash' : 'flat';
  return { ...base, priceUsd: price, reason: `${chg >= 0 ? '+' : ''}${chg}% ${r1(age / H)}h after the signal${rug ? ', rug' : ''}`, grade, changePct: chg };
}

/* ---------------- report ---------------- */

export interface SmSummary {
  walletsPassed: number | null;
  walletListAt: string | null;
  signals: number;
  held: number;
  exits: number;
  graded: number;
  median6hPct: number | null;
  n: number;
  outliersDropped: number;
  up: number;
  crash: number;
  flat: number;
  noPrice: number;
  rugs: number;
  tooEarly: boolean;
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return r1(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
};

/**
 * Signals logged in [fromMs, toMs) and their grades (whenever they came).
 * Median + n as rp1: a 6h change above maxMultiple x the signal price is a
 * broken read, left out and counted.
 */
export function summarizeSm(rows: SmRow[], fromMs: number, toMs: number, cfg: SmConfig, maxMultiple = 1000): SmSummary {
  const inRange = (r: SmRow) => Date.parse(r.ts) >= fromMs && Date.parse(r.ts) < toMs;
  const grades = new Map(rows.filter((r) => r.kind === 'grade' && r.signalHash).map((r) => [r.signalHash as string, r]));
  const sig = rows.filter((r) => r.kind === 'signal' && inRange(r));
  const gs = sig.map((s) => grades.get(s.hash)).filter((g): g is SmRow => !!g);
  const chg = gs.map((g) => g.changePct).filter((x): x is number => typeof x === 'number');
  const kept = chg.filter((x) => x <= (maxMultiple - 1) * 100);
  const lists = rows.filter((r) => r.kind === 'wallets' && Date.parse(r.ts) < toMs);
  const last = lists[lists.length - 1];
  return {
    walletsPassed: last ? (last.wallets ?? []).length : null,
    walletListAt: last ? last.ts : null,
    signals: sig.length,
    held: rows.filter((r) => r.kind === 'held' && inRange(r)).length,
    exits: rows.filter((r) => r.kind === 'exit' && inRange(r)).length,
    graded: gs.length,
    median6hPct: median(kept),
    n: kept.length,
    outliersDropped: chg.length - kept.length,
    up: gs.filter((g) => g.grade === 'up').length,
    crash: gs.filter((g) => g.grade === 'crash').length,
    flat: gs.filter((g) => g.grade === 'flat').length,
    noPrice: gs.filter((g) => g.grade === 'no price').length,
    rugs: gs.filter((g) => g.rug === true).length,
    tooEarly: gs.length < cfg.grade.minGraded,
  };
}
