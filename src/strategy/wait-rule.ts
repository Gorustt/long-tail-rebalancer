/**
 * Strategy s1-v2: "Buy now, wait, or skip?" (rules: config/strategy.json).
 *
 * Pure functions only: episodes from the flag log, the verdict at the
 * 30-minute re-check, the paired E0-vs-E2 backtest on stored candles and
 * the top-traders context line. Guardian's verdict is our own rule on
 * CoinGecko data, never a CoinGecko field. Simulation only, not advice.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import { FlagCandle } from '../intelligence/flag-candles';

export const STRATEGY_CONFIG_PATH = 'config/strategy.json';

export interface StrategyConfig {
  version: string;
  verdict: {
    minConfidence: number;
    waitMin: number;
    recheckGraceMin: number;
    checks: { priceAtLeastFlagPct: number; liquidityDropMaxPct: number; buysAtLeastSells: boolean; buysSellsWindow: string };
    buyValidMin: number;
    episodeHours: number;
  };
  backtest: {
    positionUsd: number;
    costPct: number;
    holdHours: number;
    rugPriceDropPct: number;
    rugHours: number;
    runMultiple: number;
    entryBandMultiple: number;
    minResolved: number;
    bootstrap: { draws: number; seed: number };
  };
  topTraders: { max: number; botTradeCount: number; refreshMin: number; maxCallsPerRun: number };
}

export function loadStrategyConfig(filePath: string): { cfg: StrategyConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as StrategyConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

/* ---------------- episodes ---------------- */

export interface FlagRowLite {
  kind: string;
  ts: string;
  pool: string | null;
  mint: string;
  symbol: string | null;
  preset: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  flagId?: string;
  reason?: string;
  safetyConfidence?: number | null;
  opportunityConfidence?: number | null;
}

/** One token's run of flags: starts at a flag, lasts episodeHours; a later flag after that starts a new one. */
export interface Episode {
  id: string;
  pool: string;
  mint: string;
  symbol: string | null;
  flagSec: number;
  flagPrice: number | null;
  flagLiquidity: number | null;
  presets: string[];
  flagIds: string[];
  /** First block row on the same pool after the flag and within the wait, if any. */
  blockedSec: number | null;
  blockReason: string | null;
}

/**
 * which = 'gated' (default): flags with both confidences at or above
 * minConfidence, the only ones that start a wait. which = 'low': the
 * flags under it, shown as Not enough data (d1-v2), never re-checked or tested.
 */
export function buildEpisodes(rows: FlagRowLite[], cfg: StrategyConfig, which: 'gated' | 'low' = 'gated'): Episode[] {
  const span = cfg.verdict.episodeHours * 3600;
  const waitSec = cfg.verdict.waitMin * 60;
  const sorted = rows
    .filter((r) => r.pool && Number.isFinite(Date.parse(r.ts)))
    .map((r) => ({ r, sec: Math.floor(Date.parse(r.ts) / 1000) }))
    .sort((a, b) => a.sec - b.sec);
  const open = new Map<string, Episode>();
  const out: Episode[] = [];
  for (const { r, sec } of sorted) {
    const pool = r.pool as string;
    const cur = open.get(pool);
    if (r.kind === 'block') {
      if (cur && cur.blockedSec === null && sec >= cur.flagSec && sec <= cur.flagSec + waitSec) {
        cur.blockedSec = sec;
        cur.blockReason = r.reason ?? 'Guardian blocked it';
      }
      continue;
    }
    if (r.kind !== 'flag') continue;
    const mc = cfg.verdict.minConfidence;
    const confident = (r.safetyConfidence ?? -1) >= mc && (r.opportunityConfidence ?? -1) >= mc;
    if (confident !== (which === 'gated')) continue;
    if (cur && sec < cur.flagSec + span) {
      if (!cur.presets.includes(r.preset)) cur.presets.push(r.preset);
      if (r.flagId) cur.flagIds.push(r.flagId);
      if (cur.flagLiquidity === null && r.liquidityUsd !== null && sec - cur.flagSec <= 900) cur.flagLiquidity = r.liquidityUsd;
      continue;
    }
    const ep: Episode = {
      id: `${pool}@${sec}`,
      pool,
      mint: r.mint,
      symbol: r.symbol,
      flagSec: sec,
      flagPrice: r.priceUsd,
      flagLiquidity: r.liquidityUsd,
      presets: [r.preset],
      flagIds: r.flagId ? [r.flagId] : [],
      blockedSec: null,
      blockReason: null,
    };
    open.set(pool, ep);
    out.push(ep);
  }
  return out;
}

/* ---------------- verdict ---------------- */

export interface PoolRead {
  at: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  buys: number | null;
  sells: number | null;
}

export type Verdict = 'BUY NOW' | 'SKIP' | 'NOT ENOUGH DATA' | 'MISSED';

export interface Check {
  key: 'price' | 'liquidity' | 'buys' | 'guardian';
  ok: boolean | null;
  text: string;
}

export interface VerdictRecord {
  episode: string;
  pool: string;
  mint: string;
  symbol: string | null;
  presets: string[];
  flagAt: string;
  flagPrice: number | null;
  flagLiquidity: number | null;
  /** The pool read Guardian used as the flag-time liquidity when the flag row had none. */
  flagRead: PoolRead | null;
  checkAt: string;
  read: PoolRead | null;
  verdict: Verdict;
  checks: Check[];
  rules: { version: string; sha256: string };
  source: string;
}

function pct(a: number, b: number): number {
  return ((a - b) / b) * 100;
}

function fmtPct(x: number): string {
  const r = Math.round(x * 10) / 10;
  return `${r > 0 ? '+' : ''}${r}%`;
}

/** The decision at the re-check. Missing data is never a pass. */
export function decide(ep: Episode, flagLiquidity: number | null, read: PoolRead | null, cfg: StrategyConfig): { verdict: Verdict; checks: Check[] } {
  const c = cfg.verdict.checks;
  if (ep.blockedSec !== null) {
    return { verdict: 'SKIP', checks: [{ key: 'guardian', ok: false, text: `Guardian blocked it during the wait: ${ep.blockReason ?? 'a danger signal'}` }] };
  }
  const checks: Check[] = [];
  const price = read?.priceUsd ?? null;
  if (price === null || ep.flagPrice === null || ep.flagPrice <= 0) {
    checks.push({ key: 'price', ok: null, text: 'Price at the flag or now is missing' });
  } else {
    const d = pct(price, ep.flagPrice);
    checks.push({ key: 'price', ok: d >= -c.priceAtLeastFlagPct, text: `Price ${fmtPct(d)} since the flag (needs ${c.priceAtLeastFlagPct === 0 ? 'at or above the flag price' : `no worse than -${c.priceAtLeastFlagPct}%`})` });
  }
  const liq = read?.liquidityUsd ?? null;
  if (liq === null || flagLiquidity === null || flagLiquidity <= 0) {
    checks.push({ key: 'liquidity', ok: null, text: 'Liquidity at the flag or now is missing' });
  } else {
    const d = pct(liq, flagLiquidity);
    checks.push({ key: 'liquidity', ok: d >= -c.liquidityDropMaxPct, text: `Liquidity ${fmtPct(d)} since the flag (needs no drop over ${c.liquidityDropMaxPct}%)` });
  }
  if (c.buysAtLeastSells) {
    const b = read?.buys ?? null;
    const s = read?.sells ?? null;
    if (b === null || s === null) checks.push({ key: 'buys', ok: null, text: 'Buys and sells over the last 30 min are missing' });
    else if (b + s === 0) checks.push({ key: 'buys', ok: false, text: 'No trades in the last 30 min' });
    else checks.push({ key: 'buys', ok: b >= s, text: `${b} buys vs ${s} sells in the last 30 min (needs buys at least sells)` });
  }
  if (checks.some((x) => x.ok === false)) return { verdict: 'SKIP', checks };
  if (checks.some((x) => x.ok === null)) return { verdict: 'NOT ENOUGH DATA', checks };
  return { verdict: 'BUY NOW', checks };
}

export type Phase = 'wait' | 'due' | 'missed';

/** Where an episode without a verdict stands at nowSec. */
export function phaseAt(ep: Episode, nowSec: number, cfg: StrategyConfig): Phase {
  const due = ep.flagSec + cfg.verdict.waitMin * 60;
  if (nowSec < due) return 'wait';
  if (nowSec <= due + cfg.verdict.recheckGraceMin * 60) return 'due';
  return 'missed';
}

/* ---------------- hash chain ---------------- */

export interface ChainedRecord<T> {
  n: number;
  prevHash: string;
  hash: string;
  record: T;
}

export const GENESIS = '0'.repeat(64);

export function chainHash(prevHash: string, record: unknown): string {
  return crypto.createHash('sha256').update(prevHash + JSON.stringify(record)).digest('hex');
}

export function verifyChain<T>(rows: ChainedRecord<T>[]): boolean {
  let prev = GENESIS;
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    if (r.n !== i + 1 || r.prevHash !== prev || r.hash !== chainHash(prev, r.record)) return false;
    prev = r.hash;
  }
  return true;
}

/* ---------------- backtest ---------------- */

export interface TradeResult {
  /** Net return in percent after costs, or null when the pool could not be scored. */
  ret: number | null;
  exit: 'rug' | 'hold' | 'open' | 'no-candles' | 'mismatch';
  ran: boolean;
}

/**
 * One simulated trade: buy at entryPrice at entrySec, sell at the rug
 * line (within rugHours) or at flagSec + holdHours. Candles after the
 * sell time are never read.
 */
export function simulate(entryPrice: number, entrySec: number, flagSec: number, candles: FlagCandle[], nowSec: number, cfg: StrategyConfig): TradeResult {
  const b = cfg.backtest;
  const endSec = flagSec + b.holdHours * 3600;
  if (nowSec < endSec) return { ret: null, exit: 'open', ran: false };
  const after = candles.filter((c) => c[0] >= entrySec - 300 && c[0] <= endSec);
  if (after.length === 0 || entryPrice <= 0) return { ret: null, exit: 'no-candles', ran: false };
  const rugLine = entryPrice * (1 - b.rugPriceDropPct / 100);
  const rugEnd = entrySec + b.rugHours * 3600;
  let ran = false;
  for (const c of after) {
    if (c[0] < entrySec - 300) continue;
    if (c[2] >= entryPrice * b.runMultiple) ran = true;
    if (c[0] <= rugEnd && c[3] <= rugLine) {
      return { ret: (c[4] / entryPrice - 1) * 100 - b.costPct, exit: 'rug', ran };
    }
  }
  const last = after[after.length - 1];
  return { ret: (last[4] / entryPrice - 1) * 100 - b.costPct, exit: 'hold', ran };
}

/** Continuity guard: the candle at the flag must trade within entryBandMultiple of the flag price. */
export function priceMatches(flagPrice: number, flagSec: number, candles: FlagCandle[], cfg: StrategyConfig): boolean {
  const m = cfg.backtest.entryBandMultiple;
  const near = candles.filter((c) => Math.abs(c[0] - flagSec) <= 600);
  if (near.length === 0) return true; // no trade near the flag: judged by the trade itself (no-candles)
  return near.some((c) => c[2] >= flagPrice / m && c[3] <= flagPrice * m);
}

export interface PairedRow {
  episode: string;
  mint: string;
  symbol: string | null;
  verdict: Verdict;
  e0: TradeResult;
  e2: TradeResult | null; // null = held cash (skip)
  diff: number | null; // E2 minus E0 net return, points
}

export interface PairedSummary {
  resolved: number;
  open: number;
  unscored: number;
  rugsE0: number;
  rugsDodged: number;
  runsE0: number;
  runsMissed: number;
  medianDiff: number | null;
  diffCi: [number, number] | null;
  meanE0: number | null;
  meanE2: number | null;
  dodgeCi: [number, number] | null;
  tooEarly: boolean;
}

export function pairTrade(
  ep: Episode,
  verdict: Verdict,
  buyPrice: number | null,
  buySec: number | null,
  candles: FlagCandle[],
  nowSec: number,
  cfg: StrategyConfig,
): PairedRow {
  const base = { episode: ep.id, mint: ep.mint, symbol: ep.symbol, verdict };
  if (ep.flagPrice === null || !priceMatches(ep.flagPrice, ep.flagSec, candles, cfg)) {
    return { ...base, e0: { ret: null, exit: 'mismatch', ran: false }, e2: null, diff: null };
  }
  const e0 = simulate(ep.flagPrice, ep.flagSec, ep.flagSec, candles, nowSec, cfg);
  let e2: TradeResult | null = null;
  if (verdict === 'BUY NOW' && buyPrice !== null && buySec !== null) e2 = simulate(buyPrice, buySec, ep.flagSec, candles, nowSec, cfg);
  const e2ret = e2 ? e2.ret : 0;
  const diff = e0.ret === null || e2ret === null ? null : e2ret - e0.ret;
  return { ...base, e0, e2, diff };
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Percentile bootstrap 95% interval of the median, seeded so the box is reproducible. */
export function bootstrapMedianCi(xs: number[], draws: number, seed: number): [number, number] | null {
  if (xs.length < 2) return null;
  const rnd = mulberry32(seed);
  const meds: number[] = [];
  for (let i = 0; i < draws; i += 1) {
    const s: number[] = [];
    for (let j = 0; j < xs.length; j += 1) s.push(xs[Math.floor(rnd() * xs.length)]);
    meds.push(median(s) as number);
  }
  meds.sort((a, b) => a - b);
  return [meds[Math.floor(0.025 * (draws - 1))], meds[Math.ceil(0.975 * (draws - 1))]];
}

export function wilsonCi(k: number, n: number): [number, number] | null {
  if (n <= 0) return null;
  const z = 1.96;
  const p = k / n;
  const den = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den;
  return [Math.max(0, mid - half) * 100, Math.min(1, mid + half) * 100];
}

export function summarizePaired(rows: PairedRow[], cfg: StrategyConfig): PairedSummary {
  const scored = rows.filter((r) => r.diff !== null);
  const open = rows.filter((r) => r.e0.exit === 'open').length;
  const unscored = rows.length - scored.length - open;
  const rugs = scored.filter((r) => r.e0.exit === 'rug');
  const dodged = rugs.filter((r) => r.e2 === null || r.e2.exit !== 'rug').length;
  const runs = scored.filter((r) => r.e0.ran);
  const missed = runs.filter((r) => r.e2 === null || !r.e2.ran).length;
  const diffs = scored.map((r) => r.diff as number);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  return {
    resolved: scored.length,
    open,
    unscored,
    rugsE0: rugs.length,
    rugsDodged: dodged,
    runsE0: runs.length,
    runsMissed: missed,
    medianDiff: median(diffs),
    diffCi: bootstrapMedianCi(diffs, cfg.backtest.bootstrap.draws, cfg.backtest.bootstrap.seed),
    meanE0: mean(scored.map((r) => r.e0.ret as number)),
    meanE2: mean(scored.map((r) => (r.e2 ? (r.e2.ret as number) : 0))),
    dodgeCi: wilsonCi(dodged, rugs.length),
    tooEarly: scored.length < cfg.backtest.minResolved,
  };
}

/* ---------------- top traders (context, not a signal) ---------------- */

export interface TopTrader {
  address: string;
  avgBuyUsd: number | null;
  balance: number;
  buys: number;
  sells: number;
  realizedPnlUsd: number | null;
  explorerUrl: string | null;
}

export interface TopTradersSummary {
  at: string;
  counted: number;
  botsLeftOut: number;
  stillHolding: number;
  holdingBelowNow: number;
  /** Median of price now / average buy price over holders who bought lower. */
  medianMultiple: number | null;
  /** USD value (balance x price now) held by holders who bought lower: what they could sell into a buyer. */
  heldAtProfitUsd: number;
  traders: TopTrader[];
  source: string;
}

function n(x: unknown): number | null {
  const v = typeof x === 'number' ? x : typeof x === 'string' ? Number(x) : NaN;
  return Number.isFinite(v) ? v : null;
}

export function parseTopTraders(body: unknown): TopTrader[] {
  const list = (body as { data?: { attributes?: { traders?: unknown } } })?.data?.attributes?.traders;
  if (!Array.isArray(list)) return [];
  const out: TopTrader[] = [];
  for (const t of list as Record<string, unknown>[]) {
    if (!t || typeof t.address !== 'string') continue;
    const url = typeof t.explorer_url === 'string' && /^https:\/\/solscan\.io\/account\/[1-9A-HJ-NP-Za-km-z]{32,48}$/.test(t.explorer_url) ? t.explorer_url : null;
    out.push({
      address: t.address,
      avgBuyUsd: n(t.average_buy_price_usd),
      balance: n(t.token_balance) ?? 0,
      buys: n(t.total_buy_count) ?? 0,
      sells: n(t.total_sell_count) ?? 0,
      realizedPnlUsd: n(t.realized_pnl_usd),
      explorerUrl: url,
    });
  }
  return out;
}

export function summarizeTopTraders(traders: TopTrader[], priceNow: number | null, at: string, cfg: StrategyConfig): TopTradersSummary {
  const humans = traders.filter((t) => t.buys + t.sells <= cfg.topTraders.botTradeCount).slice(0, cfg.topTraders.max);
  const holding = humans.filter((t) => t.balance > 0);
  const lower = priceNow === null ? [] : holding.filter((t) => t.avgBuyUsd !== null && t.avgBuyUsd > 0 && t.avgBuyUsd < priceNow);
  const multiples = lower.map((t) => (priceNow as number) / (t.avgBuyUsd as number));
  return {
    at,
    counted: humans.length,
    botsLeftOut: traders.length - traders.filter((t) => t.buys + t.sells <= cfg.topTraders.botTradeCount).length,
    stillHolding: holding.length,
    holdingBelowNow: lower.length,
    medianMultiple: median(multiples),
    heldAtProfitUsd: priceNow === null ? 0 : lower.reduce((s, t) => s + t.balance * (priceNow as number), 0),
    traders: humans,
    source: 'GET /onchain/networks/solana/tokens/{mint}/top_traders (CoinGecko API)',
  };
}

/** Pool read from GET /onchain/networks/solana/pools/{pool}. */
export function parsePoolRead(body: unknown, windowKey: string, at: string): PoolRead {
  const a = (body as { data?: { attributes?: Record<string, unknown> } })?.data?.attributes ?? {};
  const tx = (a.transactions as Record<string, { buys?: unknown; sells?: unknown }> | undefined)?.[windowKey];
  return {
    at,
    priceUsd: n(a.base_token_price_usd),
    liquidityUsd: n(a.reserve_in_usd),
    buys: tx ? n(tx.buys) : null,
    sells: tx ? n(tx.sells) : null,
  };
}
