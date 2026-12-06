/**
 * Guardian Scout sc1 (2026-12-06): three signal detectors over the radar.
 *
 *   Real traders: wash under 20%, at least 100 unique buyers over 24h,
 *                 CoinGecko 24h volume at least $10K, no measured danger.
 *   Retest:       a peak at least 1.5x the start point within 48h, the price
 *                 now 1.0-1.3x the start point, buys at least sells over the
 *                 last 30 minutes, liquidity down no more than 20% since the
 *                 peak.
 *   New pair:     under 6h old, no Token-2022 trap, a clean creator wallet,
 *                 at least 100 trades from at least 50 buyers, top 10 under 30%.
 *
 * Pure functions only (the collector step is scripts/scout.ts). A rule whose
 * data is missing is never a pass: the detector says "Not enough data" for
 * that token this run. Each "Looks good" is a row of a hash-chained log,
 * stamped on devnet, then graded 6 hours later (up / crash / flat, rug apart).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** sc2 takes over once it is locked on devnet; until then sc1 runs. */
export const SCOUT_CONFIG_PATH = 'config/scout-sc2.json';
export const SCOUT_PREV_CONFIG_PATH = 'config/scout-sc1.json';
export const GENESIS = '0'.repeat(64);

export type SignalType = 'realTraders' | 'retest' | 'newPair';
export const SIGNAL_TYPES: SignalType[] = ['realTraders', 'retest', 'newPair'];

export interface ScoutConfig {
  version: string;
  read: {
    maxPoolBatches: number;
    maxCandleReads: number;
    candleReuseMin: number;
    candleMaxAgeMin: number;
    maxHolderReads: number;
    holdersReuseMin: number;
    holdersMaxAgeMin: number;
    spacingMs: number;
    realVolumeMaxAgeMin: number;
  };
  signals: {
    realTraders: { name: string; maxWashPct: number; minBuyers24h: number; minVolume24hUsd: number };
    retest: {
      name: string;
      windowHours: number;
      minPeakMultiple: number;
      minNowMultiple: number;
      maxNowMultiple: number;
      buysSellsWindow: string;
      maxLiquidityDropPct: number;
      liquidityAtPeakMaxGapMin: number;
    };
    newPair: {
      name: string;
      maxAgeHours: number;
      minTx24h: number;
      minBuyers24h: number;
      maxTop10Pct: number;
      /** sc2: deployer checked = mint and freeze authority both 'no' in CoinGecko token info. sc1: deployer book read. */
      deployerCheck?: 'mintFreezeRevoked';
    };
  };
  /** sc2: holders left out of the top 10 besides the pool and LP-labeled ones. */
  top10?: { excludeAddresses: Record<string, string>; excludeOwnerPrograms: Record<string, string> };
  repeat: { sameSignalHours: number };
  grade: { afterHours: number; upPct: number; crashPct: number; maxLateHours: number; rugPriceShare: number; rugPoolShare: number; minGraded: number };
}

export function loadScoutConfig(filePath: string): { cfg: ScoutConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as ScoutConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

/** The Scout version that runs: sc2 once locked (or when sc1 is not), else sc1. */
export function pickScoutConfig(lockedAtFn: (version: string, hash: string) => string | null, cwd = process.cwd()): { cfg: ScoutConfig; sha256: string } {
  const next = loadScoutConfig(path.join(cwd, SCOUT_CONFIG_PATH));
  const prev = loadScoutConfig(path.join(cwd, SCOUT_PREV_CONFIG_PATH));
  return lockedAtFn(next.cfg.version, next.sha256) || !lockedAtFn(prev.cfg.version, prev.sha256) ? next : prev;
}

/* ---------------- inputs ---------------- */

export interface ScoutRadarRow {
  mint: string;
  symbol: string | null;
  pool: string | null;
  ts?: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volumeH24Usd?: number | null;
  ageHours?: number | null;
  dangers?: string[] | null;
  token2022?: { traps?: string[] | null; unchecked?: boolean | null } | null;
  devBook?: { rugs?: number | null } | null;
}

/** One pool read: GET /onchain/networks/solana/pools/multi/{pools} (CoinGecko API). */
export interface PoolRead {
  at: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  buysM30: number | null;
  sellsM30: number | null;
  buysH24: number | null;
  sellsH24: number | null;
  buyersH24: number | null;
}

/** Hourly candles: [unix seconds, open, high, low, close]. */
export interface Candles {
  at: string;
  list: [number, number, number, number, number][];
}

export interface HolderRead {
  at: string;
  top10Pct: number | null;
  /** Scout version the read was made for (a new version reads again). */
  v?: string;
  /** sc2: holders left out of the top 10 (pool, LP, burn, program-owned). */
  excluded?: number;
  /** sc2: the holder owner read failed, so program-owned holders were kept in (stricter). */
  ownersUnread?: boolean;
  /** sc2: CoinGecko token info, 'yes' | 'no' | null (not given). */
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
}

/** sc2 exclusions: fixed addresses, and the account owner of each holder (null = not read). */
export interface Top10Exclusions {
  addresses: Set<string>;
  programs: Set<string>;
  ownerOf: Record<string, string | null> | null;
}

export interface Verdict {
  type: SignalType;
  ok: boolean;
  /** Short reason: what passed, or the first rule that did not. */
  why: string;
  /** The numbers the verdict used (logged with a signal). */
  facts: Record<string, number | string | null>;
}

const r2 = (x: number): number => Math.round(x * 100) / 100;
const minutesAgo = (iso: string | undefined, nowMs: number): number => (iso ? (nowMs - Date.parse(iso)) / 60_000 : Infinity);
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : null;
};

/** Parse one item of a pools/multi (or pools/{pool}) response. */
export function parsePool(item: unknown, at: string): { address: string; read: PoolRead } | null {
  const a = (item as { attributes?: Record<string, unknown> })?.attributes;
  const address = typeof a?.address === 'string' ? a.address : null;
  if (!a || !address) return null;
  const tx = (a.transactions ?? {}) as Record<string, { buys?: unknown; sells?: unknown; buyers?: unknown; sellers?: unknown }>;
  return {
    address,
    read: {
      at,
      priceUsd: num(a.base_token_price_usd),
      liquidityUsd: num(a.reserve_in_usd),
      buysM30: num(tx.m30?.buys),
      sellsM30: num(tx.m30?.sells),
      buysH24: num(tx.h24?.buys),
      sellsH24: num(tx.h24?.sells),
      buyersH24: num(tx.h24?.buyers),
    },
  };
}

/** Parse GET /onchain/networks/solana/pools/{pool}/ohlcv/hour (newest first in the API; kept as given). */
export function parseCandles(body: unknown, at: string): Candles {
  const raw = (body as { data?: { attributes?: { ohlcv_list?: unknown } } })?.data?.attributes?.ohlcv_list;
  const list: Candles['list'] = [];
  if (Array.isArray(raw)) {
    for (const c of raw) {
      if (!Array.isArray(c) || c.length < 5) continue;
      const v = c.slice(0, 5).map(num);
      if (v.some((x) => x === null)) continue;
      list.push(v as Candles['list'][number]);
    }
  }
  return { at, list };
}

/** Labels of top holders that are pool or launchpad accounts, not people. */
const POOL_LABEL = /\b(lp|pool|amm|raydium|meteora|orca|pump\.?fun|pumpswap|bonding|launchlab|moonshot|whirlpool|vault)\b/i;

/**
 * Top 10 share from GET /onchain/networks/solana/tokens/{mint}/top_holders,
 * leaving out the radar pool address and holders CoinGecko labels as a pool
 * or launchpad account. sc2 also leaves out burn and authority addresses and
 * holders whose account belongs to a bonding-curve, AMM or locker program.
 * A pool account that is not caught counts as a holder, so the figure can
 * only come out higher (stricter), never lower.
 */
export function top10FromHolders(body: unknown, pool: string | null, at: string, ex?: Top10Exclusions): HolderRead {
  const raw = (body as { data?: { attributes?: { holders?: unknown } } })?.data?.attributes?.holders;
  const extra = ex ? { excluded: 0, ownersUnread: ex.ownerOf === null } : {};
  if (!Array.isArray(raw) || raw.length === 0) return { at, top10Pct: null, ...extra };
  const kept: number[] = [];
  let excluded = 0;
  for (const h of raw) {
    const r = h as { address?: unknown; label?: unknown; percentage?: unknown };
    const pct = num(r.percentage);
    if (pct === null) continue;
    const addr = typeof r.address === 'string' ? r.address : null;
    const skip =
      (addr !== null && pool !== null && addr === pool) ||
      (typeof r.label === 'string' && POOL_LABEL.test(r.label)) ||
      (!!ex && addr !== null && (ex.addresses.has(addr) || (!!ex.ownerOf && !!ex.ownerOf[addr] && ex.programs.has(ex.ownerOf[addr] as string))));
    if (skip) {
      excluded += 1;
      continue;
    }
    kept.push(pct);
  }
  if (!kept.length) return { at, top10Pct: null, ...extra, ...(ex ? { excluded } : {}) };
  kept.sort((a, b) => b - a);
  return { at, top10Pct: r2(kept.slice(0, 10).reduce((s, x) => s + x, 0)), ...extra, ...(ex ? { excluded } : {}) };
}

/** Holder addresses from a top_holders body (for the owner read). */
export function holderAddresses(body: unknown): string[] {
  const raw = (body as { data?: { attributes?: { holders?: unknown } } })?.data?.attributes?.holders;
  return Array.isArray(raw) ? raw.map((h) => (h as { address?: unknown }).address).filter((a): a is string => typeof a === 'string') : [];
}

/** Mint and freeze authority from GET /onchain/networks/solana/tokens/{mint}/info. */
export function authoritiesFromInfo(body: unknown): { mintAuthority: string | null; freezeAuthority: string | null } {
  const a = (body as { data?: { attributes?: { mint_authority?: unknown; freeze_authority?: unknown } } })?.data?.attributes;
  const v = (x: unknown) => (typeof x === 'string' && x ? x.toLowerCase() : null);
  return { mintAuthority: v(a?.mint_authority), freezeAuthority: v(a?.freeze_authority) };
}

/* ---------------- detectors ---------------- */

const noData = (type: SignalType, what: string, facts: Verdict['facts'] = {}): Verdict => ({ type, ok: false, why: `Not enough data: ${what}`, facts });
const no = (type: SignalType, why: string, facts: Verdict['facts'] = {}): Verdict => ({ type, ok: false, why, facts });

export function realTraders(
  t: ScoutRadarRow,
  rv: { ts: string; washSharePct?: number | null; tradeCount?: number | null; windowMinutes?: number | null } | undefined,
  pool: PoolRead | undefined,
  cfg: ScoutConfig,
  nowMs: number,
): Verdict {
  const c = cfg.signals.realTraders;
  const T: SignalType = 'realTraders';
  if (t.dangers === undefined || t.dangers === null) return noData(T, 'dangers not recorded');
  if (t.dangers.length > 0) return no(T, `danger: ${t.dangers[0]}`);
  const vol = typeof t.volumeH24Usd === 'number' ? t.volumeH24Usd : null;
  if (vol === null) return noData(T, '24h volume');
  if (vol < c.minVolume24hUsd) return no(T, `24h volume $${Math.round(vol)}, needs $${c.minVolume24hUsd}`);
  if (!rv || minutesAgo(rv.ts, nowMs) > cfg.read.realVolumeMaxAgeMin || typeof rv.washSharePct !== 'number') return noData(T, 'no fresh wash-trading read');
  const wash = rv.washSharePct;
  if (wash >= c.maxWashPct) return no(T, `wash trading ${wash.toFixed(1)}%, needs under ${c.maxWashPct}%`);
  if (!pool || pool.buyersH24 === null) return noData(T, 'buyers 24h');
  if (pool.buyersH24 < c.minBuyers24h) return no(T, `${pool.buyersH24} buyers in 24h, needs ${c.minBuyers24h}`);
  return {
    type: T,
    ok: true,
    why: `Wash trading ${wash.toFixed(1)}%, ${pool.buyersH24} buyers in 24h, 24h volume $${Math.round(vol)}, no danger`,
    facts: { washPct: r2(wash), washTrades: rv.tradeCount ?? null, washWindowMin: rv.windowMinutes ?? null, buyersH24: pool.buyersH24, volumeH24Usd: Math.round(vol) },
  };
}

/** Peak and start point of the last `windowHours` hourly candles; null when there is no candle before the peak. */
export function retestPoints(candles: Candles['list'], nowMs: number, windowHours: number): { peak: number; peakAt: number; start: number; startAt: number } | null {
  const from = nowMs / 1000 - windowHours * 3600;
  const xs = candles.filter((c) => c[0] >= from && c[0] <= nowMs / 1000).sort((a, b) => a[0] - b[0]);
  if (xs.length < 2) return null;
  let pi = 0;
  for (let i = 1; i < xs.length; i++) if (xs[i][2] > xs[pi][2]) pi = i;
  if (pi === 0) return null;
  let si = 0;
  for (let i = 1; i < pi; i++) if (xs[i][3] < xs[si][3]) si = i;
  const start = xs[si][3];
  if (!(start > 0)) return null;
  return { peak: xs[pi][2], peakAt: xs[pi][0], start, startAt: xs[si][0] };
}

/** Guardian's own stored liquidity read nearest the peak hour, within maxGapMin of that hour. */
export function liquidityAtPeak(reads: { ts: string; liquidityUsd: number | null }[], peakAtSec: number, maxGapMin: number): { ts: string; liquidityUsd: number } | null {
  const lo = peakAtSec * 1000 - maxGapMin * 60_000;
  const hi = (peakAtSec + 3600) * 1000 + maxGapMin * 60_000;
  const mid = (peakAtSec + 1800) * 1000;
  let best: { ts: string; liquidityUsd: number } | null = null;
  for (const r of reads) {
    const t = Date.parse(r.ts);
    if (!(t >= lo && t <= hi) || !(typeof r.liquidityUsd === 'number' && r.liquidityUsd > 0)) continue;
    if (!best || Math.abs(t - mid) < Math.abs(Date.parse(best.ts) - mid)) best = { ts: r.ts, liquidityUsd: r.liquidityUsd };
  }
  return best;
}

/** Peak and start point worked out from one candle read (only these are kept between runs, not the candles). */
export interface RetestRead {
  at: string;
  candles: number;
  pts: { peak: number; peakAt: number; start: number; startAt: number } | null;
}

export const retestRead = (c: Candles, nowMs: number, cfg: ScoutConfig): RetestRead => ({
  at: c.at,
  candles: c.list.length,
  pts: retestPoints(c.list, nowMs, cfg.signals.retest.windowHours),
});

export function retest(
  t: ScoutRadarRow,
  rr: RetestRead | undefined,
  pool: PoolRead | undefined,
  liqReads: { ts: string; liquidityUsd: number | null }[],
  cfg: ScoutConfig,
  nowMs: number,
): Verdict {
  const c = cfg.signals.retest;
  const T: SignalType = 'retest';
  if (!(typeof t.priceUsd === 'number' && t.priceUsd > 0)) return noData(T, 'price');
  if (!rr || rr.candles === 0 || minutesAgo(rr.at, nowMs) > cfg.read.candleMaxAgeMin) return noData(T, 'hourly candles');
  const pts = rr.pts;
  if (!pts) return no(T, 'no low before the 48h high');
  const peakX = pts.peak / pts.start;
  const nowX = t.priceUsd / pts.start;
  const facts: Verdict['facts'] = {
    startUsd: pts.start, startAt: new Date(pts.startAt * 1000).toISOString(), peakUsd: pts.peak, peakAt: new Date(pts.peakAt * 1000).toISOString(),
    peakX: r2(peakX), nowX: r2(nowX),
  };
  if (peakX < c.minPeakMultiple) return no(T, `peak ${peakX.toFixed(2)}x the start point, needs ${c.minPeakMultiple}x`, facts);
  if (nowX < c.minNowMultiple || nowX > c.maxNowMultiple) return no(T, `price ${nowX.toFixed(2)}x the start point, needs ${c.minNowMultiple}-${c.maxNowMultiple}x`, facts);
  if (!pool || pool.buysM30 === null || pool.sellsM30 === null) return noData(T, 'buys and sells 30m', facts);
  facts.buysM30 = pool.buysM30;
  facts.sellsM30 = pool.sellsM30;
  if (pool.buysM30 < pool.sellsM30) return no(T, `buys ${pool.buysM30} under sells ${pool.sellsM30} in 30m`, facts);
  const atPeak = liquidityAtPeak(liqReads, pts.peakAt, c.liquidityAtPeakMaxGapMin);
  const liqNow = typeof t.liquidityUsd === 'number' && t.liquidityUsd > 0 ? t.liquidityUsd : pool.liquidityUsd;
  if (!atPeak || liqNow === null) return noData(T, 'liquidity at the peak not read by Guardian', facts);
  const drop = (liqNow / atPeak.liquidityUsd - 1) * 100;
  facts.liquidityPeakUsd = Math.round(atPeak.liquidityUsd);
  facts.liquidityNowUsd = Math.round(liqNow);
  facts.liquidityChangePct = r2(drop);
  if (drop < -c.maxLiquidityDropPct) return no(T, `liquidity ${Math.round(drop)}% since the peak, needs at most -${c.maxLiquidityDropPct}%`, facts);
  return {
    type: T,
    ok: true,
    why: `Peak ${peakX.toFixed(2)}x the start point, now ${nowX.toFixed(2)}x, buys ${pool.buysM30} vs sells ${pool.sellsM30} in 30m, liquidity ${drop >= 0 ? '+' : ''}${Math.round(drop)}% since the peak`,
    facts,
  };
}

/**
 * New pair. `onlyDeployer` is true when every other rule passed and the one
 * thing missing is a read of the creator wallet (counted in the daily report).
 */
export function newPair(t: ScoutRadarRow, pool: PoolRead | undefined, holders: HolderRead | undefined, cfg: ScoutConfig): Verdict & { onlyDeployer: boolean; needsHolders: boolean } {
  const c = cfg.signals.newPair;
  const T: SignalType = 'newPair';
  const out = (v: Verdict, extra: Partial<{ onlyDeployer: boolean; needsHolders: boolean }> = {}) => ({ onlyDeployer: false, needsHolders: false, ...v, ...extra });
  if (typeof t.ageHours !== 'number') return out(noData(T, 'age'));
  if (t.ageHours >= c.maxAgeHours) return out(no(T, `age ${t.ageHours.toFixed(1)}h, needs under ${c.maxAgeHours}h`));
  const t22 = t.token2022;
  if (!t22 || t22.unchecked) return out(noData(T, 'Token-2022 scan'));
  if ((t22.traps ?? []).length > 0 || (t.dangers ?? []).some((d) => d.startsWith('t22:'))) return out(no(T, `Token-2022 trap: ${(t22.traps ?? [])[0] ?? 'see scan'}`));
  if ((t.dangers ?? []).includes('dev:rug-history') || (t.devBook && (t.devBook.rugs ?? 0) > 0)) return out(no(T, "creator wallet's earlier token rugged"));
  const byAuth = c.deployerCheck === 'mintFreezeRevoked';
  if (!pool || pool.buysH24 === null || pool.sellsH24 === null || pool.buyersH24 === null) return out(noData(T, 'trades 24h'));
  const tx = pool.buysH24 + pool.sellsH24;
  const facts: Verdict['facts'] = { ageHours: r2(t.ageHours), tx24h: tx, buyersH24: pool.buyersH24 };
  if (tx < c.minTx24h) return out(no(T, `${tx} trades, needs ${c.minTx24h}`, facts));
  if (pool.buyersH24 < c.minBuyers24h) return out(no(T, `${pool.buyersH24} buyers, needs ${c.minBuyers24h}`, facts));
  if (!holders || holders.top10Pct === null) return out(noData(T, 'top 10 holders', facts), { needsHolders: true });
  facts.top10Pct = holders.top10Pct;
  if (holders.top10Pct >= c.maxTop10Pct) return out(no(T, `top 10 hold ${holders.top10Pct.toFixed(1)}%, needs under ${c.maxTop10Pct}%`, facts));
  if (byAuth) {
    const m = holders.mintAuthority ?? null;
    const f = holders.freezeAuthority ?? null;
    if (m === 'yes') return out(no(T, 'mint authority not revoked', facts));
    if (f === 'yes') return out(no(T, 'freeze authority not revoked', facts));
    if (m !== 'no' || f !== 'no') return out(no(T, 'deployer not checked', facts), { onlyDeployer: true });
  } else if (!t.devBook) return out(no(T, 'deployer not checked', facts), { onlyDeployer: true });
  return out({
    type: T,
    ok: true,
    why: `${t.ageHours.toFixed(1)}h old, no Token-2022 trap, ${byAuth ? 'mint and freeze revoked' : 'clean creator wallet'}, ${tx} trades from ${pool.buyersH24} buyers, top 10 ${holders.top10Pct.toFixed(1)}%`,
    facts,
  });
}

/** Cheap pre-checks that decide which tokens get a pool read (no API calls). */
export function wantsPool(t: ScoutRadarRow, cfg: ScoutConfig, retestCandidate: boolean): boolean {
  if (!t.pool) return false;
  const rt = cfg.signals.realTraders;
  const realT = Array.isArray(t.dangers) && t.dangers.length === 0 && typeof t.volumeH24Usd === 'number' && t.volumeH24Usd >= rt.minVolume24hUsd;
  const np = typeof t.ageHours === 'number' && t.ageHours < cfg.signals.newPair.maxAgeHours && !!t.token2022 && !t.token2022.unchecked && !(t.token2022.traps ?? []).length;
  return realT || np || retestCandidate;
}

/* ---------------- log ---------------- */

export interface ScoutRow {
  ts: string;
  kind: 'signal' | 'grade';
  type: SignalType;
  mint: string;
  symbol: string | null;
  pool: string | null;
  /** Signal: price at the signal. Grade: price read at the grade (null for 'no price'). */
  priceUsd: number | null;
  liquidityUsd: number | null;
  /** Signal: why it looks good. Grade: one line on the result. */
  reason: string;
  facts?: Record<string, number | string | null>;
  /** Grade rows: the signal they grade. */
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

export type NewScoutRow = Omit<ScoutRow, 'prevHash' | 'hash' | 'rulesVersion' | 'rulesHash'>;

const rowHash = (row: Omit<ScoutRow, 'hash'>): string => crypto.createHash('sha256').update(JSON.stringify(row), 'utf8').digest('hex');

export function readScoutLog(dir: string): ScoutRow[] {
  const d = path.join(dir, 'log');
  if (!fs.existsSync(d)) return [];
  const out: ScoutRow[] = [];
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line) as ScoutRow);
    }
  }
  return out;
}

export function verifyScoutLog(rows: ScoutRow[]): boolean {
  let prev = GENESIS;
  for (const r of rows) {
    const { hash, ...rest } = r;
    if (r.prevHash !== prev || rowHash(rest) !== hash) return false;
    prev = hash;
  }
  return true;
}

export const scoutTip = (rows: ScoutRow[]): string => (rows.length ? rows[rows.length - 1].hash : GENESIS);

export function chainScoutRows(existing: ScoutRow[], rows: NewScoutRow[], rules: { version: string; hash: string }): ScoutRow[] {
  let prev = scoutTip(existing);
  return rows.map((r) => {
    const base = { ...r, rulesVersion: rules.version, rulesHash: rules.hash, prevHash: prev };
    const row = { ...base, hash: rowHash(base) };
    prev = row.hash;
    return row;
  });
}

export function appendScoutLog(dir: string, existing: ScoutRow[], rows: NewScoutRow[], rules: { version: string; hash: string }): ScoutRow[] {
  const add = chainScoutRows(existing, rows, rules);
  if (!add.length) return add;
  const byDay = new Map<string, ScoutRow[]>();
  for (const r of add) byDay.set(r.ts.slice(0, 10), [...(byDay.get(r.ts.slice(0, 10)) ?? []), r]);
  fs.mkdirSync(path.join(dir, 'log'), { recursive: true });
  for (const [day, rs] of byDay) fs.appendFileSync(path.join(dir, 'log', `${day}.jsonl`), rs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return add;
}

/* ---------------- grading ---------------- */

/** Reads between a signal and its grade (kept outside the log), keyed by the signal row hash. */
export interface SignalTrack {
  type: SignalType;
  mint: string;
  symbol: string | null;
  pool: string | null;
  signalAt: string;
  entryPrice: number;
  entryPool: number | null;
  low: number;
  high: number;
  poolLow: number | null;
  lastPrice: number | null;
  lastPriceAt: string | null;
}

export const newSignalTrack = (r: ScoutRow): SignalTrack => ({
  type: r.type, mint: r.mint, symbol: r.symbol, pool: r.pool, signalAt: r.ts, entryPrice: r.priceUsd as number, entryPool: r.liquidityUsd,
  low: r.priceUsd as number, high: r.priceUsd as number, poolLow: r.liquidityUsd, lastPrice: r.priceUsd, lastPriceAt: r.ts,
});

/** Update the reads for one signal (only reads inside the grade window count). */
export function nextSignalTrack(tr: SignalTrack, price: number | null, pool: number | null, nowMs: number, cfg: ScoutConfig): SignalTrack {
  const inWindow = nowMs - Date.parse(tr.signalAt) <= cfg.grade.afterHours * 3_600_000;
  return {
    ...tr,
    low: price !== null && inWindow ? Math.min(tr.low, price) : tr.low,
    high: price !== null && inWindow ? Math.max(tr.high, price) : tr.high,
    poolLow: pool !== null && pool > 0 && inWindow ? (tr.poolLow === null ? pool : Math.min(tr.poolLow, pool)) : tr.poolLow,
    lastPrice: price ?? tr.lastPrice,
    lastPriceAt: price !== null ? new Date(nowMs).toISOString() : tr.lastPriceAt,
  };
}

/** The grade row for a signal once afterHours have passed (with this run's price), or null while it waits. */
export function gradeSignal(hashOfSignal: string, tr: SignalTrack, price: number | null, nowMs: number, cfg: ScoutConfig): NewScoutRow | null {
  const g = cfg.grade;
  const age = nowMs - Date.parse(tr.signalAt);
  if (age < g.afterHours * 3_600_000) return null;
  const rug = tr.low <= tr.entryPrice * g.rugPriceShare || (tr.entryPool !== null && tr.entryPool > 0 && tr.poolLow !== null && tr.poolLow <= tr.entryPool * g.rugPoolShare);
  const lowPct = r2((tr.low / tr.entryPrice - 1) * 100);
  const highPct = r2((tr.high / tr.entryPrice - 1) * 100);
  const base = {
    ts: new Date(nowMs).toISOString(), kind: 'grade' as const, type: tr.type, mint: tr.mint, symbol: tr.symbol, pool: tr.pool, liquidityUsd: null,
    signalHash: hashOfSignal, signalAt: tr.signalAt, lowPct, highPct, rug,
  };
  if (price === null) {
    if (age < (g.afterHours + g.maxLateHours) * 3_600_000) return null;
    return { ...base, priceUsd: null, reason: `No price read ${g.afterHours}-${g.afterHours + g.maxLateHours}h after the signal`, grade: 'no price', changePct: null };
  }
  const chg = r2((price / tr.entryPrice - 1) * 100);
  const grade = chg >= g.upPct ? 'up' : chg <= g.crashPct ? 'crash' : 'flat';
  return { ...base, priceUsd: price, reason: `${chg >= 0 ? '+' : ''}${chg}% ${Math.round(age / 3_600_000 * 10) / 10}h after the signal${rug ? ', rug' : ''}`, grade, changePct: chg };
}

/* ---------------- one run ---------------- */

export interface ScoutInputs {
  nowMs: number;
  radar: ScoutRadarRow[];
  realVolume: Record<string, { ts: string; washSharePct?: number | null; tradeCount?: number | null; windowMinutes?: number | null }>;
  pools: Record<string, PoolRead>;
  /** Retest points by pool. */
  retest: Record<string, RetestRead>;
  holders: Record<string, HolderRead>;
  /** Guardian's own stored reads per mint over the window (state/snapshots). */
  liquidityReads: Record<string, { ts: string; liquidityUsd: number | null }[]>;
  /** Fresh prices and pool money for tracked signals (tokens/multi). */
  quotes: Record<string, { priceUsd: number | null; poolUsd: number | null }>;
}

export interface ScoutPlan {
  rows: NewScoutRow[];
  track: Record<string, SignalTrack>;
  verdicts: { mint: string; symbol: string | null; realTraders: string; retest: string; newPair: string }[];
  /** New pair tokens held back only because the creator wallet was not read. */
  onlyDeployer: string[];
  /** New pair tokens that need a top holders read before they can be decided. */
  needHolders: string[];
}

/** Last time each (type, mint) signalled. */
export function lastSignals(rows: ScoutRow[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of rows) if (r.kind === 'signal') m.set(`${r.type}|${r.mint}`, Date.parse(r.ts));
  return m;
}

const freshHolders = (h: HolderRead | undefined, nowMs: number, cfg: ScoutConfig): HolderRead | undefined =>
  h && minutesAgo(h.at, nowMs) <= cfg.read.holdersMaxAgeMin ? h : undefined;

export function evaluateToken(t: ScoutRadarRow, inp: ScoutInputs, cfg: ScoutConfig) {
  const pool = t.pool ? inp.pools[t.pool] : undefined;
  return {
    realTraders: realTraders(t, inp.realVolume[t.mint], pool, cfg, inp.nowMs),
    retest: retest(t, t.pool ? inp.retest[t.pool] : undefined, pool, inp.liquidityReads[t.mint] ?? [], cfg, inp.nowMs),
    newPair: newPair(t, pool, freshHolders(inp.holders[t.mint], inp.nowMs, cfg), cfg),
  };
}

/**
 * One run: grade signals whose 6 hours are up, then evaluate every radar
 * token and log each new "Looks good" (a token logs the same type again only
 * after repeat.sameSignalHours). Pure.
 */
export function planScout(rows: ScoutRow[], trackIn: Record<string, SignalTrack>, inp: ScoutInputs, cfg: ScoutConfig): ScoutPlan {
  const out: NewScoutRow[] = [];
  const track: Record<string, SignalTrack> = {};
  const radarBy = new Map(inp.radar.map((t) => [t.mint, t]));
  const read = (mint: string): { price: number | null; pool: number | null } => {
    const q = inp.quotes[mint];
    if (q && q.priceUsd !== null && q.priceUsd > 0) return { price: q.priceUsd, pool: q.poolUsd };
    const r = radarBy.get(mint);
    if (r && r.priceUsd !== null && r.priceUsd > 0) return { price: r.priceUsd, pool: r.liquidityUsd };
    return { price: null, pool: q?.poolUsd ?? null };
  };
  for (const [h, prev] of Object.entries(trackIn)) {
    const { price, pool } = read(prev.mint);
    const tr = nextSignalTrack(prev, price, pool, inp.nowMs, cfg);
    const g = gradeSignal(h, tr, price, inp.nowMs, cfg);
    if (g) out.push(g);
    else track[h] = tr;
  }

  const last = lastSignals(rows);
  const ts = new Date(inp.nowMs).toISOString();
  const verdicts: ScoutPlan['verdicts'] = [];
  const onlyDeployer: string[] = [];
  const needHolders: string[] = [];
  for (const t of inp.radar) {
    const v = evaluateToken(t, inp, cfg);
    verdicts.push({ mint: t.mint, symbol: t.symbol, realTraders: v.realTraders.ok ? 'Looks good' : v.realTraders.why, retest: v.retest.ok ? 'Looks good' : v.retest.why, newPair: v.newPair.ok ? 'Looks good' : v.newPair.why });
    if (v.newPair.onlyDeployer) onlyDeployer.push(t.mint);
    if (v.newPair.needsHolders) needHolders.push(t.mint);
    for (const type of SIGNAL_TYPES) {
      const x = v[type];
      if (!x.ok || !(typeof t.priceUsd === 'number' && t.priceUsd > 0)) continue;
      const prev = last.get(`${type}|${t.mint}`);
      if (prev !== undefined && inp.nowMs - prev < cfg.repeat.sameSignalHours * 3_600_000) continue;
      out.push({ ts, kind: 'signal', type, mint: t.mint, symbol: t.symbol, pool: t.pool, priceUsd: t.priceUsd, liquidityUsd: t.liquidityUsd, reason: x.why, facts: x.facts });
      last.set(`${type}|${t.mint}`, inp.nowMs);
    }
  }
  return { rows: out, track, verdicts, onlyDeployer, needHolders };
}

/** Add tracks for the signal rows just chained (keyed by their hash). */
export function trackNewSignals(track: Record<string, SignalTrack>, added: ScoutRow[]): Record<string, SignalTrack> {
  const t = { ...track };
  for (const r of added) if (r.kind === 'signal' && typeof r.priceUsd === 'number') t[r.hash] = newSignalTrack(r);
  return t;
}

/* ---------------- report ---------------- */

export interface SignalStats {
  type: SignalType;
  name: string;
  signals: number;
  graded: number;
  meanChange6hPct: number | null;
  up: number;
  crash: number;
  flat: number;
  noPrice: number;
  rugs: number;
  tooEarly: boolean;
}

/** Per type: signals logged in [fromMs, toMs) and the grades of those signals (whenever they came). */
export function summarizeScout(rows: ScoutRow[], cfg: ScoutConfig, fromMs: number, toMs: number): SignalStats[] {
  const grades = new Map(rows.filter((r) => r.kind === 'grade' && r.signalHash).map((r) => [r.signalHash as string, r]));
  return SIGNAL_TYPES.map((type) => {
    const sig = rows.filter((r) => r.kind === 'signal' && r.type === type && Date.parse(r.ts) >= fromMs && Date.parse(r.ts) < toMs);
    const gs = sig.map((s) => grades.get(s.hash)).filter((g): g is ScoutRow => !!g);
    const chg = gs.map((g) => g.changePct).filter((x): x is number => typeof x === 'number');
    return {
      type,
      name: cfg.signals[type].name,
      signals: sig.length,
      graded: gs.length,
      meanChange6hPct: chg.length ? Math.round((chg.reduce((s, x) => s + x, 0) / chg.length) * 10) / 10 : null,
      up: gs.filter((g) => g.grade === 'up').length,
      crash: gs.filter((g) => g.grade === 'crash').length,
      flat: gs.filter((g) => g.grade === 'flat').length,
      noPrice: gs.filter((g) => g.grade === 'no price').length,
      rugs: gs.filter((g) => g.rug === true).length,
      tooEarly: gs.length < cfg.grade.minGraded,
    };
  });
}

export function scoutMemoText(version: string, hash: string, tip: string, rows: number): string {
  return `guardian-scout|rules=${version}:${hash}|tip=${tip}|rows=${rows}`;
}
