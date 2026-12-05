/**
 * New-pair funnel (part of radar p4, TEST MODE, owner 2026-12-05
 * "Bangun"; p4-v2 drops the holder-growth gate): turn the flood of new Solana pairs into a short list that
 * says how it got there, and prove each stage earns its place.
 * Rules: the `funnel` block of config/radar-p4.json. Method and sources:
 * docs/radar-p4.md and the research note it cites.
 *
 * Stage 0, universe: pools under 24h old from two megafilter searches
 *   (server-side floors on reserve, 1h transactions, holders, top 10)
 *   plus GeckoTerminal trending, the same floors applied here.
 * Stage 1, alive: 30 min old or more, still trading in the last 5 min,
 *   30+ traders in 1h, not up 400%+ in 1h.
 * Stage 2, safe: mint and freeze authority revoked, not a honeypot,
 *   developer holding 5% or less, 100+ holders, top 10 holders 30% or
 *   less with pools and the curve left out, no copycat symbol.
 * Stage 3, organic: Real Volume rv1 not "Mostly fake", not one-sided
 *   bot buying; under p4-v1 also holders up 10%+ over about an hour
 *   (p4-v2: no growth gate, `minHolderGrowthPct` null, no chart calls).
 * Stage 4, rank: fixed weights, top 8 = the short list.
 *
 * Missing data never passes silently: a token whose inputs are missing
 * at a stage is "not checked" there and cannot reach the short list,
 * except holder growth (a part of the score, listed as not checked).
 *
 * Calls: capped per stage and per cycle (`maxCallsPerCycle`); token
 * info, top holders, trades and the holders chart are cached, so a
 * token is read once, not every cycle. Simulation only, not advice.
 * Writes under state/discovery/p4/funnel only.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  parseCandidateList,
  mergeCandidates,
  copycats,
  momentumPart,
  buyPressurePart,
  type Candidate,
  type ShadowClient,
  type BasketEntry,
  type SourceHit,
} from './discovery-v2';
import { readTokenInfo, refreshTokenInfo, type TokenInfo } from './token-info';
import { parseTopHolders, type HolderList } from './token-page';
import { TOP_HOLDERS_FETCHED } from './fetch';
import { POOL_PROGRAM_HOLDER_EXCLUSIONS } from './safety';
import { computeRealVolume, type RealVolumeConfig, type RealVolumeVerdict } from './real-volume';
import { parseTradeItems, parseHoldersChart, type HoldersChartData } from './fetch';

// ---------------------------------------------------------------- config

export interface FunnelMegafilter {
  name: string;
  pages: number;
  params: Record<string, string>;
  /** Params dropped on a retry when the API refuses the query (checked again in Stage 2). */
  optionalParams?: string[];
}

export interface FunnelConfig {
  universe: {
    megafilter: FunnelMegafilter[];
    trendingDurations: string[];
    maxPoolAgeHours: number;
    minReserveUsd: number;
    minTxH1: number;
    demoNewPoolsPages: number;
  };
  alive: { minAgeMinutes: number; minTradesM5: number; minTradersH1: number; maxChangeH1Pct: number };
  safety: {
    maxDevHoldingPct: number;
    maxTop10PctExclPool: number;
    minHolders: number;
    maxInfoCalls: number;
    infoTtlHours: number;
    maxHolderCalls: number;
    holdersTtlHours: number;
    /** p4-v3: bot-farm checks. Absent (p4-v1/v2) = none of them run, byte-for-byte the older funnel. */
    farm?: FarmConfig;
  };
  organic: {
    dropRealVolume: RealVolumeVerdict[];
    maxBuyShareH1: number;
    buyShareMinTraders: number;
    /** null (p4-v2): holder growth is not a gate. */
    minHolderGrowthPct: number | null;
    holderGrowthLookbackMinutes: [number, number];
    maxTradeCalls: number;
    tradesTtlMinutes: number;
    maxChartCalls: number;
    chartTtlMinutes: number;
  };
  weights: Record<FunnelPart, number>;
  shortList: number;
  test: { random: number; samplePerStage: number };
  maxCallsPerCycle: number;
}

/** p4-v3 bot-farm checks (docs/radar-p4.md, "Bot farms"). */
export interface FarmConfig {
  /** Top holders asked for (Solana max 40); the locked gate still reads the first 10. */
  holdersFetched: number;
  /** Holders within this % of each other count as one equal-balance group. */
  equalTolerancePct: number;
  /** Drop when this many non-pool holders of the fetched list sit in one equal-balance group. */
  maxEqualHolders: number;
  /** Drop when FDV is at least this many times the pool reserve ... */
  maxFdvToReserve: number;
  /** ... and the pool holds under this % of supply. */
  thinPoolSharePct: number;
  /** Buyer burst: a pool this old ... */
  burstMinAgeHours: number;
  /** ... with this many 1h buyers ... */
  burstMinBuyersH1: number;
  /** ... and 6h buyers at most this multiple of 1h buyers (everyone arrived in the last hour). */
  burstMaxH6PerH1: number;
  /** Twins: two pools whose holders, 24h buyers and 1h buyers all match within tolerancePct. */
  twin: { minHolders: number; minBuyersH24: number; tolerancePct: number };
  /** Look-alike: a symbol that a CoinGecko-listed coin of this rank or better uses, and the token lists that coin's website or X account. */
  lookalike: { maxRank: number; maxCalls: number; ttlHours: number };
  /** How long a farm verdict keeps a mint out of the p4 lane. */
  markTtlHours: number;
}

export type FunnelPart = 'activity' | 'organic' | 'holderGrowth' | 'buyPressure' | 'depth' | 'momentum' | 'freshness';
export const FUNNEL_PARTS: FunnelPart[] = ['activity', 'organic', 'holderGrowth', 'buyPressure', 'depth', 'momentum', 'freshness'];

export function checkFunnelConfig(f: FunnelConfig | undefined): FunnelConfig {
  if (!f || !f.universe || !f.alive || !f.safety || !f.organic || !f.weights || !f.test) throw new Error('funnel config incomplete');
  const sum = FUNNEL_PARTS.reduce((s, p) => s + (f.weights[p] ?? 0), 0);
  if (Math.abs(sum - 1) > 1e-6) throw new Error(`funnel weights must sum to 1 (got ${sum})`);
  return f;
}

export type FunnelStage = 'alive' | 'safe' | 'organic';
export const FUNNEL_STAGES: FunnelStage[] = ['alive', 'safe', 'organic'];

// ---------------------------------------------------------------- pure stages

const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));
const lin = (x: number, lo: number, hi: number): number => clamp01((x - lo) / (hi - lo));
const r1 = (x: number): number => Math.round(x * 10) / 10;

const ageMinutes = (c: Candidate, nowMs: number): number | null => {
  const t = c.pool.createdAt ? Date.parse(c.pool.createdAt) : NaN;
  return Number.isFinite(t) ? (nowMs - t) / 60_000 : null;
};
const tradersH1 = (c: Candidate): number | null => {
  const h1 = c.pool.windows.h1;
  return h1.buyers !== null && h1.sellers !== null ? h1.buyers + h1.sellers : null;
};

/** Stage 0 floor, the megafilter's own floors applied to every list (trending included). */
export function floorFails(c: Candidate, u: FunnelConfig['universe'], nowMs: number): string[] {
  const out: string[] = [];
  const age = ageMinutes(c, nowMs);
  if (age === null) out.push('no pool age');
  else if (age > u.maxPoolAgeHours * 60) out.push(`pool older than ${u.maxPoolAgeHours}h`);
  if (c.pool.reserveUsd === null || c.pool.reserveUsd < u.minReserveUsd) out.push(`reserve under $${u.minReserveUsd.toLocaleString('en-US')}`);
  const h1 = c.pool.windows.h1;
  const tx = h1.buys !== null && h1.sells !== null ? h1.buys + h1.sells : null;
  if (tx === null || tx < u.minTxH1) out.push(`fewer than ${u.minTxH1} trades in 1h`);
  return out;
}

export interface StageCheck {
  fails: string[];
  missing: string[];
}

export function aliveCheck(c: Candidate, a: FunnelConfig['alive'], nowMs: number): StageCheck {
  const fails: string[] = [];
  const missing: string[] = [];
  const age = ageMinutes(c, nowMs);
  if (age === null) missing.push('pool age');
  else if (age < a.minAgeMinutes) fails.push(`younger than ${a.minAgeMinutes} min`);
  const m5 = c.pool.windows.m5;
  const tx5 = m5.buys !== null && m5.sells !== null ? m5.buys + m5.sells : null;
  if (tx5 === null) missing.push('5 min trades');
  else if (tx5 < a.minTradesM5) fails.push('no trade in the last 5 min');
  const tr = tradersH1(c);
  if (tr === null) missing.push('1h traders');
  else if (tr < a.minTradersH1) fails.push(`fewer than ${a.minTradersH1} traders in 1h`);
  const chg = c.pool.windows.h1.priceChangePct;
  if (chg !== null && chg >= a.maxChangeH1Pct) fails.push(`up ${a.maxChangeH1Pct}%+ in 1h`);
  return { fails, missing };
}

export interface HolderFacts {
  at: string;
  top10ExclPool: number | null;
  largestExclPool: number | null;
  excluded: number;
  /** SHADOW, never a gate: the same top 10 over 20 fetched holders (docs/api-audit.md). */
  top10ExclPoolOf20?: number | null;
  /** p4-v3: the largest group of non-pool holders with equal balances (within the tolerance), and how many were read. */
  equalHolders?: number;
  holdersRead?: number;
  /** p4-v3: % of supply held by the pool, LP and curve accounts in the fetched list. */
  poolSharePct?: number;
}

const POOL_LABEL = /\b(lp|pool|liquidity|bonding|curve|vault|burn)\b/i;

/** Top 10 holders with the pool, its LP-labelled accounts, pool programs and burn left out. */
export function holderFacts(list: HolderList, poolAddress: string, at: string, farm?: Pick<FarmConfig, 'equalTolerancePct'>): HolderFacts {
  const keep = (h: HolderList['holders'][number]): boolean =>
    !POOL_PROGRAM_HOLDER_EXCLUSIONS.has(h.address) && h.address !== poolAddress && !(h.label && POOL_LABEL.test(h.label));
  // The rules (p4-v1/v2) read CoinGecko's default 10 holders; the call now asks for 20,
  // so the gate keeps using the first 10 and the rest only feeds the shadow value.
  const first10 = list.holders.slice(0, 10);
  const out = first10.filter(keep);
  const all = list.holders.filter(keep);
  const shadow = list.holders.length > 10 && all.length > 0 ? r1(all.slice(0, 10).reduce((s, h) => s + h.pct, 0)) : undefined;
  const extra = { ...(shadow !== undefined ? { top10ExclPoolOf20: shadow } : {}), ...(farm ? farmHolderFacts(list, poolAddress, farm.equalTolerancePct) : {}) };
  if (out.length === 0) return { at, top10ExclPool: null, largestExclPool: null, excluded: first10.length, ...extra };
  return {
    at,
    top10ExclPool: r1(out.reduce((s, h) => s + h.pct, 0)),
    largestExclPool: r1(Math.max(...out.map((h) => h.pct))),
    excluded: first10.length - out.length,
    ...extra,
  };
}

const POOL_SHARE_LABEL = /\b(lp|pool|liquidity|bonding|curve|vault)\b/i;

/**
 * p4-v3. A bot farm spreads supply over hundreds of fresh wallets with the
 * same balance (5 Dec: USFF and QRL, 39 of the top 40 non-pool holders at
 * exactly 0.0499%), which makes "top 10 hold 0.4%" look like healthy spread.
 */
export function farmHolderFacts(list: HolderList, poolAddress: string, tolerancePct: number): { equalHolders: number; holdersRead: number; poolSharePct: number } {
  const isPool = (h: HolderList['holders'][number]): boolean => h.address === poolAddress || !!(h.label && POOL_SHARE_LABEL.test(h.label));
  const rest = list.holders.filter((h) => !isPool(h) && !POOL_PROGRAM_HOLDER_EXCLUSIONS.has(h.address) && h.pct > 0).map((h) => h.pct);
  let equal = 0;
  for (const v of rest) {
    const n = rest.filter((w) => Math.abs(w - v) <= (v * tolerancePct) / 100).length;
    if (n > equal) equal = n;
  }
  return { equalHolders: equal, holdersRead: rest.length, poolSharePct: Math.round(list.holders.filter(isPool).reduce((s, h) => s + h.pct, 0) * 100) / 100 };
}

/** p4-v3 safe-stage farm checks (0 calls): equal balances, and a pool too thin for its valuation. */
export function farmSafetyFails(c: Candidate, h: HolderFacts | null, f: FarmConfig): string[] {
  const out: string[] = [];
  if (h && h.equalHolders !== undefined && h.equalHolders >= f.maxEqualHolders) {
    out.push(`holders look farmed: ${h.equalHolders} of the top ${h.holdersRead} hold the same balance`);
  }
  const fdv = c.pool.fdvUsd;
  const res = c.pool.reserveUsd;
  if (h && h.poolSharePct !== undefined && fdv !== null && res !== null && res > 0 && fdv / res >= f.maxFdvToReserve && h.poolSharePct < f.thinPoolSharePct) {
    out.push(`pool too thin to sell into: FDV is ${Math.round(fdv / res)}x the pool, which holds ${h.poolSharePct}% of supply`);
  }
  return out;
}

/** p4-v3 organic-stage buyer burst (0 calls): a pool hours old whose 6h buyers all arrived in the last hour. */
export function buyerBurstFail(c: Candidate, f: FarmConfig, nowMs: number): string | null {
  const age = ageMinutes(c, nowMs);
  const b1 = c.pool.windows.h1.buyers;
  const b6 = c.pool.windows.h6.buyers;
  if (age === null || b1 === null || b6 === null) return null;
  if (age < f.burstMinAgeHours * 60 || b1 < f.burstMinBuyersH1 || b6 > b1 * f.burstMaxH6PerH1) return null;
  return `buyer burst: ${b1} of ${b6} buyers in 6h came in the last hour, on a pool ${Math.floor(age / 60)}h old`;
}

const near = (a: number, b: number, tolPct: number): boolean => Math.abs(a - b) <= (Math.max(a, b) * tolPct) / 100;

/**
 * p4-v3 twins (0 calls): pools in one cycle whose holder count, 24h buyers
 * and 1h buyers all match within the tolerance are one operator's pattern.
 * Returns, per mint, the symbol of the first twin found.
 */
export function findTwins(xs: { mint: string; symbol: string | null; holders: number | null; b24: number | null; b1: number | null }[], t: FarmConfig['twin']): Map<string, string> {
  const out = new Map<string, string>();
  const ok = xs.filter((x) => x.holders !== null && x.holders >= t.minHolders && x.b24 !== null && x.b24 >= t.minBuyersH24 && x.b1 !== null);
  for (let i = 0; i < ok.length; i++) {
    for (let j = i + 1; j < ok.length; j++) {
      const a = ok[i];
      const b = ok[j];
      if (near(a.holders!, b.holders!, t.tolerancePct) && near(a.b24!, b.b24!, t.tolerancePct) && near(a.b1!, b.b1!, t.tolerancePct)) {
        if (!out.has(a.mint)) out.set(a.mint, b.symbol ?? b.mint.slice(0, 6));
        if (!out.has(b.mint)) out.set(b.mint, a.symbol ?? a.mint.slice(0, 6));
      }
    }
  }
  return out;
}

export interface ListedCoin {
  id: string;
  name: string;
  symbol: string;
  rank: number | null;
  hosts: string[];
  twitter: string | null;
}

const hostOf = (u: string): string | null => {
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
};

/** p4-v3 look-alike: the token lists the website or X account of a listed coin it is not. */
export function lookalikeFail(info: TokenInfo | null, coins: ListedCoin[]): string | null {
  if (!info?.links) return null;
  const hosts = new Set(info.links.websites.map(hostOf).filter((h): h is string => !!h));
  const tw = info.links.twitter?.toLowerCase() ?? null;
  for (const coin of coins) {
    if (info.coingeckoCoinId && info.coingeckoCoinId === coin.id) continue;
    const site = coin.hosts.find((h) => hosts.has(h));
    const x = tw && coin.twitter && coin.twitter.toLowerCase() === tw ? coin.twitter : null;
    if (site || x) return `look-alike: uses ${site ? `the website ${site}` : `the X account @${x}`} of ${coin.name} (CoinGecko #${coin.rank ?? '?'}), but is not that coin`;
  }
  return null;
}

/** /search body -> listed coins with this exact symbol and rank at or better than maxRank. */
export function parseSearchCoins(body: unknown, symbol: string, maxRank: number): { id: string; name: string; symbol: string; rank: number | null }[] {
  const coins = Array.isArray((body as { coins?: unknown })?.coins) ? ((body as { coins: unknown[] }).coins) : [];
  const out: { id: string; name: string; symbol: string; rank: number | null }[] = [];
  for (const c of coins) {
    const r = c as Record<string, unknown>;
    const rank = typeof r.market_cap_rank === 'number' ? r.market_cap_rank : null;
    if (typeof r.id !== 'string' || typeof r.symbol !== 'string' || r.symbol.toLowerCase() !== symbol.toLowerCase()) continue;
    if (rank === null || rank > maxRank) continue;
    out.push({ id: r.id, name: typeof r.name === 'string' ? r.name.slice(0, 40) : r.id, symbol: r.symbol, rank });
  }
  return out.slice(0, 2);
}

/** /coins/{id} body -> website hosts and X handle. */
export function parseCoinLinks(body: unknown): { hosts: string[]; twitter: string | null } {
  const links = ((body as { links?: Record<string, unknown> })?.links ?? {}) as Record<string, unknown>;
  const home = Array.isArray(links.homepage) ? links.homepage.filter((u): u is string => typeof u === 'string' && u.length > 0) : [];
  const tw = typeof links.twitter_screen_name === 'string' && links.twitter_screen_name ? links.twitter_screen_name : null;
  return { hosts: home.map(hostOf).filter((h): h is string => !!h).slice(0, 3), twitter: tw };
}

export function safetyCheck(info: TokenInfo | null, holders: HolderFacts | null, copyOf: string | undefined, s: FunnelConfig['safety']): StageCheck {
  const fails: string[] = [];
  const missing: string[] = [];
  if (copyOf) fails.push(`a deeper token also uses the symbol ${copyOf}`);
  if (!info) {
    missing.push('token info');
  } else {
    if (info.mintAuthority === null) missing.push('mint authority');
    else if (info.mintAuthority) fails.push('mint authority not revoked');
    if (info.freezeAuthority === null) missing.push('freeze authority');
    else if (info.freezeAuthority) fails.push('freeze authority not revoked');
    if (info.honeypot === 'yes') fails.push('flagged as a honeypot');
    if (info.devHoldingPct === null) missing.push('developer holding');
    else if (info.devHoldingPct > s.maxDevHoldingPct) fails.push(`developer holds ${r1(info.devHoldingPct)}% (over ${s.maxDevHoldingPct}%)`);
    if (info.holdersCount === null) missing.push('holder count');
    else if (info.holdersCount < s.minHolders) fails.push(`${info.holdersCount} holders (under ${s.minHolders})`);
  }
  if (holders === null || holders.top10ExclPool === null) missing.push('top 10 holders');
  else if (holders.top10ExclPool > s.maxTop10PctExclPool) fails.push(`top 10 hold ${holders.top10ExclPool}% (over ${s.maxTop10PctExclPool}%)`);
  return { fails, missing };
}

export interface RealVolumeFacts {
  at: string;
  verdict: RealVolumeVerdict;
  label: string;
  washSharePct: number | null;
}

export interface GrowthFacts {
  at: string;
  growthPct: number | null;
  why: string;
}

/** Holders now vs the point closest to 1h earlier, inside the lookback window. */
export function holderGrowth(chart: HoldersChartData, lookback: [number, number], at: string): GrowthFacts {
  const pts = chart.points.filter((p) => Number.isFinite(Date.parse(p.timestamp)));
  if (pts.length < 2) return { at, growthPct: null, why: 'fewer than 2 chart points' };
  const last = pts[pts.length - 1];
  const t1 = Date.parse(last.timestamp);
  let best: { count: number; d: number } | null = null;
  for (const p of pts.slice(0, -1)) {
    const back = (t1 - Date.parse(p.timestamp)) / 60_000;
    if (back < lookback[0] || back > lookback[1]) continue;
    const d = Math.abs(back - 60);
    if (!best || d < best.d) best = { count: p.count, d };
  }
  if (!best) return { at, growthPct: null, why: `no chart point ${lookback[0]}-${lookback[1]} min earlier` };
  if (!(best.count > 0)) return { at, growthPct: null, why: 'zero holders an hour earlier' };
  return { at, growthPct: r1(((last.count - best.count) / best.count) * 100), why: 'holders_chart' };
}

export function organicCheck(c: Candidate, rv: RealVolumeFacts | null, growth: GrowthFacts | null, o: FunnelConfig['organic']): StageCheck & { notCheckedParts: string[] } {
  const fails: string[] = [];
  const missing: string[] = [];
  const notCheckedParts: string[] = [];
  const tr = tradersH1(c);
  const buyers = c.pool.windows.h1.buyers;
  if (tr !== null && tr >= o.buyShareMinTraders && buyers !== null && buyers / tr >= o.maxBuyShareH1) {
    fails.push(`${Math.round((buyers / tr) * 100)}% of 1h traders only bought (bot pattern)`);
  }
  if (!rv) missing.push('Real Volume');
  else if (o.dropRealVolume.includes(rv.verdict)) fails.push(`Real Volume: ${rv.label}${rv.washSharePct !== null ? ` (${rv.washSharePct}% wash)` : ''}`);
  else if (rv.verdict === 'none') missing.push(`Real Volume: ${rv.label}`);
  // p4-v2: minHolderGrowthPct null = holder growth is not a gate, so it is not "not checked" either.
  if (o.minHolderGrowthPct !== null) {
    if (!growth || growth.growthPct === null) notCheckedParts.push(`holder growth (${growth?.why ?? 'not read'})`);
    else if (growth.growthPct < o.minHolderGrowthPct) fails.push(`holders ${growth.growthPct >= 0 ? '+' : ''}${growth.growthPct}% in 1h (under +${o.minHolderGrowthPct}%)`);
  }
  return { fails, missing, notCheckedParts };
}

/** Pool-only parts (0 calls), used to order who gets the capped calls first. */
function poolParts(c: Candidate, cfg: FunnelConfig, nowMs: number): Pick<Record<FunnelPart, number | null>, 'activity' | 'buyPressure' | 'depth' | 'momentum' | 'freshness'> {
  const tr = tradersH1(c);
  const buyers = c.pool.windows.h1.buyers;
  const share = tr !== null && tr > 0 && buyers !== null ? buyers / tr : null;
  const reserve = c.pool.reserveUsd;
  const chg = c.pool.windows.h1.priceChangePct;
  const age = ageMinutes(c, nowMs);
  return {
    activity: tr !== null && tr > 0 ? lin(Math.log10(tr), Math.log10(30), Math.log10(3000)) : tr === 0 ? 0 : null,
    buyPressure: share !== null ? buyPressurePart(share, cfg.organic.maxBuyShareH1) : null,
    depth: reserve !== null && reserve > 0 ? lin(Math.log10(reserve), 4, 6) : null,
    momentum: chg !== null ? momentumPart(chg, cfg.alive.maxChangeH1Pct) : null,
    // 30 min to 3h old scores 1, 24h old scores 0 (the funnel only sees pools under 24h).
    freshness: age !== null ? 1 - lin(age / 60, 3, 24) : null,
  };
}

export function funnelScore(c: Candidate, rv: RealVolumeFacts | null, growth: GrowthFacts | null, cfg: FunnelConfig, nowMs: number): { score: number | null; parts: Record<FunnelPart, number | null>; completeness: number } {
  const parts: Record<FunnelPart, number | null> = {
    ...poolParts(c, cfg, nowMs),
    organic: rv && rv.washSharePct !== null ? clamp01(1 - rv.washSharePct / 100) : null,
    // +0% scores 0, +50% in an hour scores 1.
    holderGrowth: growth && growth.growthPct !== null ? lin(growth.growthPct, 0, 50) : null,
  };
  let w = 0;
  let acc = 0;
  for (const p of FUNNEL_PARTS) {
    const v = parts[p];
    if (v === null) continue;
    w += cfg.weights[p];
    acc += cfg.weights[p] * v;
  }
  return { score: w > 0 ? Math.round((acc / w) * 1000) / 10 : null, parts, completeness: Math.round(w * 100) };
}

/** Deterministic shuffle (seeded by the cycle time), so a sample can be re-derived. */
export function seededShuffle<T>(xs: T[], seed: string): T[] {
  let h = crypto.createHash('sha256').update(seed).digest().readUInt32LE(0) || 1;
  const rand = (): number => {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    return (h >>> 0) / 4294967296;
  };
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ---------------------------------------------------------------- caches and files

export interface FunnelCache {
  holders: Record<string, HolderFacts & { pool: string }>;
  rv: Record<string, RealVolumeFacts & { pool: string }>;
  growth: Record<string, GrowthFacts>;
  /** p4-v3: mints the farm checks dropped, kept out of the p4 lane for markTtlHours. */
  farm?: Record<string, { at: string; symbol: string | null; reason: string }>;
  /** p4-v3: listed coins by upper-case symbol (look-alike check). */
  coins?: Record<string, { at: string; coins: ListedCoin[] }>;
}

export const funnelDir = (stateDir: string): string => path.join(stateDir, 'discovery', 'p4', 'funnel');
const cachePath = (stateDir: string): string => path.join(funnelDir(stateDir), 'cache.json');
export const funnelLatestPath = (stateDir: string): string => path.join(funnelDir(stateDir), 'latest.json');

function readCache(stateDir: string): FunnelCache {
  try {
    const c = JSON.parse(fs.readFileSync(cachePath(stateDir), 'utf8')) as Partial<FunnelCache>;
    return { holders: c.holders ?? {}, rv: c.rv ?? {}, growth: c.growth ?? {}, ...(c.farm ? { farm: c.farm } : {}), ...(c.coins ? { coins: c.coins } : {}) };
  } catch {
    return { holders: {}, rv: {}, growth: {} };
  }
}

/** p4-v3: mints a farm check dropped within maxAgeMs (the p4 lane leaves them out). */
export function readFarmMarks(stateDir: string, nowMs: number, maxAgeMs: number): Map<string, string> {
  const out = new Map<string, string>();
  for (const [mint, v] of Object.entries(readCache(stateDir).farm ?? {})) {
    if (nowMs - Date.parse(v.at) <= maxAgeMs) out.set(mint, v.reason);
  }
  return out;
}

function writeAtomic(file: string, body: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(body) + '\n');
  fs.renameSync(file + '.tmp', file);
}

const fresh = (at: string | undefined, ttlMs: number, nowMs: number): boolean => !!at && nowMs - Date.parse(at) < ttlMs;

// ---------------------------------------------------------------- one cycle

export type FunnelBasket = 'f2' | 'rnd' | 'aliveDrop' | 'aliveKeep' | 'safeDrop' | 'safeKeep' | 'organicDrop' | 'organicKeep';

export interface FunnelToken {
  mint: string;
  symbol: string | null;
  name: string | null;
  imageUrl: string | null;
  pool: string;
  dexId: string | null;
  priceUsd: number | null;
  reserveUsd: number | null;
  createdAt: string | null;
  sources: SourceHit[];
  /** Last stage passed ('universe' = dropped or not checked at alive). */
  reached: 'universe' | FunnelStage;
  droppedAt: FunnelStage | null;
  notCheckedAt: FunnelStage | null;
  reasons: string[];
  notChecked: string[];
  score: number | null;
  completeness: number | null;
  /** Plain words: how it got here. */
  path: string;
}

export interface FunnelCounts {
  listed: number;
  universe: number;
  alive: number;
  safe: number;
  organic: number;
  short: number;
  notChecked: Record<FunnelStage, number>;
  dropped: Record<FunnelStage, number>;
}

export interface FunnelResult {
  at: string;
  mode: 'full' | 'limited';
  calls: number;
  counts: FunnelCounts;
  shortList: FunnelToken[];
  /** Entries per test basket, in sample order (the shadow log caps and dedupes them). */
  baskets: Record<FunnelBasket, BasketEntry[]>;
  caps: Record<FunnelBasket, number>;
  notes: string[];
}

const entryOf = (c: Candidate, score: number | null): BasketEntry => ({
  mint: c.mint,
  pool: c.pool.address,
  symbol: c.symbol,
  priceUsd: c.pool.priceUsd,
  reserveUsd: c.pool.reserveUsd,
  score,
});

function pathText(c: Candidate, info: TokenInfo | null, h: HolderFacts | null, rv: RealVolumeFacts | null, g: GrowthFacts | null, nowMs: number, growthGate: boolean): string {
  const age = ageMinutes(c, nowMs);
  const bits: string[] = [];
  if (age !== null) bits.push(`alive ${Math.floor(age / 60)}h ${Math.round(age % 60)}m`);
  if (info?.devHoldingPct !== null && info?.devHoldingPct !== undefined) bits.push(`dev ${r1(info.devHoldingPct)}%`);
  if (h?.top10ExclPool !== null && h?.top10ExclPool !== undefined) bits.push(`top 10 ${h.top10ExclPool}%`);
  if (rv && rv.washSharePct !== null) bits.push(`${r1(100 - rv.washSharePct)}% real volume`);
  if (g && g.growthPct !== null) bits.push(`holders ${g.growthPct >= 0 ? '+' : ''}${g.growthPct}% in 1h`);
  else if (growthGate) bits.push('holder growth not checked'); // p4-v2: no gate, so nothing to flag
  return bits.join(', ');
}

export async function runFunnel(args: {
  client: ShadowClient;
  stateDir: string;
  nowMs: number;
  cfg: FunnelConfig;
  rv: RealVolumeConfig;
  version: string;
  sha256: string;
  /** Trending bodies by duration; filled with any the funnel reads, so later steps reuse them. */
  bodies?: Map<string, unknown>;
}): Promise<FunnelResult> {
  const { client, stateDir, nowMs, cfg } = args;
  const at = new Date(nowMs).toISOString();
  const notes: string[] = [];
  let calls = 0;
  const left = (): number => cfg.maxCallsPerCycle - calls;
  const get = async (p: string, q?: Record<string, string>): Promise<unknown> => {
    calls += 1;
    return client.get(p, q);
  };
  const mode: FunnelResult['mode'] = client.tier === 'demo' ? 'limited' : 'full';

  // ---- Stage 0: universe.
  const lists: Candidate[][] = [];
  for (const d of cfg.universe.trendingDurations) {
    let body = args.bodies?.get(d);
    if (body === undefined) {
      if (left() <= 0) break;
      try {
        body = await get('/onchain/networks/solana/trending_pools', { duration: d, page: '1', include: 'base_token,dex' });
        args.bodies?.set(d, body);
      } catch (err) {
        notes.push(`trend-${d}: ${(err as Error).message.slice(0, 60)}`);
        continue;
      }
    }
    lists.push(parseCandidateList(body, `trend-${d}`, at));
  }
  if (mode === 'full') {
    for (const q of cfg.universe.megafilter) {
      const params = { ...q.params };
      for (let page = 1; page <= q.pages && left() > 0; page++) {
        try {
          const l = parseCandidateList(await get('/onchain/pools/megafilter', { ...params, page: String(page) }), `fn-${q.name}`, at);
          lists.push(l);
          if (l.length < 20) break;
        } catch (err) {
          const opt = (q.optionalParams ?? []).filter((k) => k in params);
          if (page === 1 && opt.length > 0 && left() > 0) {
            // The API refused a floor: retry without it; Stage 2 checks the same thing.
            for (const k of opt) delete params[k];
            notes.push(`fn-${q.name}: retried without ${opt.join(', ')}`);
            page -= 1;
            continue;
          }
          notes.push(`fn-${q.name} p${page}: ${(err as Error).message.slice(0, 60)}`);
          break;
        }
      }
    }
  } else {
    notes.push('limited mode: megafilter needs a paid CoinGecko key, so new pools and trending are used with the same floors');
    for (let page = 1; page <= cfg.universe.demoNewPoolsPages && left() > 0; page++) {
      try {
        lists.push(parseCandidateList(await get('/onchain/networks/solana/new_pools', { page: String(page), include: 'base_token,dex' }), 'fn-new', at));
      } catch (err) {
        notes.push(`new pools p${page}: ${(err as Error).message.slice(0, 60)}`);
        break;
      }
    }
  }
  const listed = mergeCandidates(lists);
  const universe = listed.filter((c) => floorFails(c, cfg.universe, nowMs).length === 0);
  const copies = copycats(universe);

  type Row = { c: Candidate; info: TokenInfo | null; holders: HolderFacts | null; rv: RealVolumeFacts | null; growth: GrowthFacts | null; t: FunnelToken; base: number };
  const rows: Row[] = universe.map((c) => {
    const pp = poolParts(c, cfg, nowMs);
    const base = (pp.activity ?? 0) * 0.4 + (pp.depth ?? 0) * 0.3 + (pp.momentum ?? 0) * 0.2 + (pp.buyPressure ?? 0) * 0.1;
    return {
      c,
      info: null,
      holders: null,
      rv: null,
      growth: null,
      base,
      t: {
        mint: c.mint,
        symbol: c.symbol,
        name: c.name,
        imageUrl: c.imageUrl,
        pool: c.pool.address,
        dexId: c.pool.dexId,
        priceUsd: c.pool.priceUsd,
        reserveUsd: c.pool.reserveUsd,
        createdAt: c.pool.createdAt,
        sources: c.sources,
        reached: 'universe',
        droppedAt: null,
        notCheckedAt: null,
        reasons: [],
        notChecked: [],
        score: null,
        completeness: null,
        path: '',
      },
    };
  });
  const byBase = (a: Row, b: Row): number => b.base - a.base || (b.c.pool.reserveUsd ?? 0) - (a.c.pool.reserveUsd ?? 0);
  const settle = (r: Row, stage: FunnelStage, chk: StageCheck): boolean => {
    if (chk.fails.length > 0) {
      r.t.droppedAt = stage;
      r.t.reasons = chk.fails;
      return false;
    }
    if (chk.missing.length > 0) {
      r.t.notCheckedAt = stage;
      r.t.notChecked = chk.missing;
      return false;
    }
    r.t.reached = stage;
    return true;
  };

  // ---- Stage 1: alive (0 calls).
  const alive = rows.filter((r) => settle(r, 'alive', aliveCheck(r.c, cfg.alive, nowMs))).sort(byBase);

  // ---- Stage 2: safe. Token info first (shared cache), then top holders for those that pass it.
  const cache = readCache(stateDir);
  const infoTtl = cfg.safety.infoTtlHours * 3_600_000;
  let info = readTokenInfo(stateDir);
  const needInfo = alive.filter((r) => !copies.has(r.c.mint) && !fresh(info[r.c.mint]?.fetchedAt, infoTtl, nowMs)).map((r) => r.c.mint);
  if (needInfo.length > 0 && left() > 0) {
    try {
      const ti = await refreshTokenInfo(client, stateDir, needInfo, nowMs, Math.min(cfg.safety.maxInfoCalls, left()), infoTtl);
      calls += ti.calls;
      info = readTokenInfo(stateDir);
    } catch (err) {
      notes.push(`token info: ${(err as Error).message.slice(0, 60)}`);
    }
  }
  for (const r of alive) r.info = info[r.c.mint] && fresh(info[r.c.mint].fetchedAt, infoTtl, nowMs) ? info[r.c.mint] : null;
  const holdersTtl = cfg.safety.holdersTtlHours * 3_600_000;
  const fa = cfg.safety.farm;
  const farmOut = new Map<Row, string[]>();
  let holderCalls = 0;
  for (const r of alive) {
    const pre = safetyCheck(r.info, { at, top10ExclPool: 0, largestExclPool: 0, excluded: 0 }, copies.get(r.c.mint), cfg.safety);
    if (pre.fails.length > 0 || pre.missing.length > 0) continue; // no holder call for a token already out
    const hc = cache.holders[r.c.mint];
    if (hc && hc.pool === r.c.pool.address && fresh(hc.at, holdersTtl, nowMs) && (!fa || hc.equalHolders !== undefined)) {
      r.holders = hc;
      continue;
    }
    if (holderCalls >= cfg.safety.maxHolderCalls || left() <= 0) continue;
    holderCalls += 1;
    try {
      const list = parseTopHolders(await get(`/onchain/networks/solana/tokens/${r.c.mint}/top_holders`, { holders: String(fa ? fa.holdersFetched : TOP_HOLDERS_FETCHED) }), at, fa ? fa.holdersFetched : undefined);
      r.holders = holderFacts(list, r.c.pool.address, at, fa);
      cache.holders[r.c.mint] = { ...r.holders, pool: r.c.pool.address };
    } catch (err) {
      notes.push(`top holders ${r.c.symbol ?? r.c.mint.slice(0, 6)}: ${(err as Error).message.slice(0, 40)}`);
    }
  }
  // p4-v3 farm checks: equal balances and a thin pool (0 calls), then the look-alike check (capped calls, cached by symbol).
  const safeChecks = new Map<Row, StageCheck>();
  for (const r of alive) {
    const chk = safetyCheck(r.info, r.holders, copies.get(r.c.mint), cfg.safety);
    if (fa && r.t.droppedAt === null && r.t.notCheckedAt === null) {
      const ff = farmSafetyFails(r.c, r.holders, fa);
      if (ff.length > 0) farmOut.set(r, ff);
      chk.fails.push(...ff);
    }
    safeChecks.set(r, chk);
  }
  if (fa) {
    cache.coins = cache.coins ?? {};
    const coinsTtl = fa.lookalike.ttlHours * 3_600_000;
    let lookCalls = 0;
    for (const r of alive) {
      const chk = safeChecks.get(r)!;
      if (chk.fails.length > 0 || chk.missing.length > 0) continue;
      const sym = (r.c.symbol ?? '').trim().toUpperCase();
      const hasLinks = !!r.info?.links && (r.info.links.websites.length > 0 || !!r.info.links.twitter);
      if (!sym || !hasLinks) continue; // nothing to impersonate with
      let entry = cache.coins[sym];
      if (!entry || !fresh(entry.at, coinsTtl, nowMs)) {
        if (lookCalls >= fa.lookalike.maxCalls || left() <= 0) {
          chk.missing.push('look-alike check');
          continue;
        }
        try {
          lookCalls += 1;
          const found = parseSearchCoins(await get('/search', { query: sym }), sym, fa.lookalike.maxRank);
          const coins: ListedCoin[] = [];
          for (const f of found) {
            if (lookCalls >= fa.lookalike.maxCalls || left() <= 0) break;
            lookCalls += 1;
            const l = parseCoinLinks(await get(`/coins/${f.id}`, { localization: 'false', tickers: 'false', market_data: 'false', community_data: 'false', developer_data: 'false' }));
            coins.push({ ...f, ...l });
          }
          if (coins.length < found.length) {
            chk.missing.push('look-alike check');
            continue;
          }
          entry = { at, coins };
          cache.coins[sym] = entry;
        } catch (err) {
          notes.push(`look-alike ${sym.slice(0, 10)}: ${(err as Error).message.slice(0, 40)}`);
          chk.missing.push('look-alike check');
          continue;
        }
      }
      const la = lookalikeFail(r.info, entry.coins);
      if (la) {
        chk.fails.push(la);
        farmOut.set(r, [...(farmOut.get(r) ?? []), la]);
      }
    }
    for (const [k, v] of Object.entries(cache.coins)) if (!fresh(v.at, coinsTtl, nowMs)) delete cache.coins[k];
  }
  const safe = alive.filter((r) => settle(r, 'safe', safeChecks.get(r)!));

  // ---- Stage 3: organic. One-sided check (0 calls), then trades (Real Volume), then the holders chart.
  const o = cfg.organic;
  // p4-v3: buyer burst and twins (0 calls). Twins are matched across every alive pool with token info, not only the safe ones.
  const farmOrganic = new Map<Row, string[]>();
  if (fa) {
    const twins = findTwins(
      alive.map((r) => ({ mint: r.c.mint, symbol: r.c.symbol, holders: r.info?.holdersCount ?? null, b24: r.c.pool.windows.h24.buyers, b1: r.c.pool.windows.h1.buyers })),
      fa.twin,
    );
    for (const r of safe) {
      const f: string[] = [];
      const b = buyerBurstFail(r.c, fa, nowMs);
      if (b) f.push(b);
      const tw = twins.get(r.c.mint);
      if (tw) f.push(`same bot pattern as ${tw} (holders and buyers match within ${fa.twin.tolerancePct}%)`);
      if (f.length > 0) farmOrganic.set(r, f);
    }
  }
  let tradeCalls = 0;
  let chartCalls = 0;
  for (const r of safe) {
    if (farmOrganic.has(r)) continue;
    if (organicCheck(r.c, { at, verdict: 'low', label: '', washSharePct: 0 }, { at, growthPct: Infinity, why: '' }, o).fails.length > 0) continue;
    const rc = cache.rv[r.c.mint];
    if (rc && rc.pool === r.c.pool.address && fresh(rc.at, o.tradesTtlMinutes * 60_000, nowMs)) {
      r.rv = rc;
    } else if (tradeCalls < o.maxTradeCalls && left() > 0) {
      tradeCalls += 1;
      try {
        const res = computeRealVolume(parseTradeItems(await get(`/onchain/networks/solana/pools/${r.c.pool.address}/trades`)), args.rv);
        r.rv = { at, verdict: res.verdict, label: res.label, washSharePct: res.washSharePct };
        cache.rv[r.c.mint] = { ...r.rv, pool: r.c.pool.address };
      } catch (err) {
        notes.push(`trades ${r.c.symbol ?? r.c.mint.slice(0, 6)}: ${(err as Error).message.slice(0, 40)}`);
      }
    }
    if (!r.rv || o.dropRealVolume.includes(r.rv.verdict) || r.rv.verdict === 'none') continue;
    const gc = cache.growth[r.c.mint];
    if (gc && fresh(gc.at, o.chartTtlMinutes * 60_000, nowMs)) {
      r.growth = gc;
    } else if (chartCalls < o.maxChartCalls && left() > 0) {
      chartCalls += 1;
      try {
        r.growth = holderGrowth(parseHoldersChart(await get(`/onchain/networks/solana/tokens/${r.c.mint}/holders_chart`, { days: '7' })), o.holderGrowthLookbackMinutes, at);
        cache.growth[r.c.mint] = r.growth;
      } catch (err) {
        notes.push(`holders chart ${r.c.symbol ?? r.c.mint.slice(0, 6)}: ${(err as Error).message.slice(0, 40)}`);
      }
    }
  }
  const organic: Row[] = [];
  for (const r of safe) {
    const chk = organicCheck(r.c, r.rv, r.growth, o);
    const ff = farmOrganic.get(r);
    if (ff) {
      chk.fails.push(...ff);
      farmOut.set(r, [...(farmOut.get(r) ?? []), ...ff]);
    }
    if (settle(r, 'organic', chk)) {
      organic.push(r);
      r.t.notChecked = chk.notCheckedParts;
    }
  }

  // ---- Stage 4: rank.
  for (const r of organic) {
    const s = funnelScore(r.c, r.rv, r.growth, cfg, nowMs);
    r.t.score = s.score;
    r.t.completeness = s.completeness;
  }
  for (const r of rows) r.t.path = pathText(r.c, r.info, r.holders, r.rv, r.growth, nowMs, o.minHolderGrowthPct !== null);
  const ranked = organic.filter((r) => r.t.score !== null).sort((a, b) => b.t.score! - a.t.score! || (b.c.pool.reserveUsd ?? 0) - (a.c.pool.reserveUsd ?? 0));
  const short = ranked.slice(0, cfg.shortList);

  // ---- Farm marks for the p4 lane (p4-v3).
  if (fa) {
    cache.farm = cache.farm ?? {};
    for (const [r, why] of farmOut) if (r.t.droppedAt !== null) cache.farm[r.c.mint] = { at, symbol: r.c.symbol, reason: why[0] };
    for (const [mint, v] of Object.entries(cache.farm)) if (nowMs - Date.parse(v.at) > fa.markTtlHours * 3_600_000) delete cache.farm[mint];
  }

  // ---- Cache (pruned after 48h).
  for (const k of ['holders', 'rv', 'growth'] as const) {
    const m = cache[k] as Record<string, { at: string }>;
    for (const [mint, v] of Object.entries(m)) if (nowMs - Date.parse(v.at) > 48 * 3_600_000) delete m[mint];
  }
  try {
    writeAtomic(cachePath(stateDir), cache);
  } catch (err) {
    notes.push(`funnel cache: ${(err as Error).message.slice(0, 60)}`);
  }

  // ---- Test baskets: the short list, random Stage 0 pools, and dropped vs kept at each stage.
  const seed = `${args.version}|${at}`;
  const dropAt = (s: FunnelStage): Row[] => rows.filter((r) => r.t.droppedAt === s);
  const passed = (s: FunnelStage): Row[] => rows.filter((r) => r.t.reached !== 'universe' && FUNNEL_STAGES.indexOf(r.t.reached) >= FUNNEL_STAGES.indexOf(s));
  const sample = (rs: Row[], tag: string): BasketEntry[] => seededShuffle(rs, `${seed}|${tag}`).map((r) => entryOf(r.c, r.t.score));
  const baskets: Record<FunnelBasket, BasketEntry[]> = {
    f2: short.map((r) => entryOf(r.c, r.t.score)),
    rnd: sample(rows, 'rnd'),
    aliveDrop: sample(dropAt('alive'), 'aliveDrop'),
    aliveKeep: sample(passed('alive'), 'aliveKeep'),
    safeDrop: sample(dropAt('safe'), 'safeDrop'),
    safeKeep: sample(passed('safe'), 'safeKeep'),
    organicDrop: sample(dropAt('organic'), 'organicDrop'),
    organicKeep: sample(passed('organic'), 'organicKeep'),
  };
  const n = cfg.test.samplePerStage;
  const caps: Record<FunnelBasket, number> = { f2: cfg.shortList, rnd: cfg.test.random, aliveDrop: n, aliveKeep: n, safeDrop: n, safeKeep: n, organicDrop: n, organicKeep: n };

  const count = (pred: (r: Row) => boolean): number => rows.filter(pred).length;
  const counts: FunnelCounts = {
    listed: listed.length,
    universe: universe.length,
    alive: alive.length,
    safe: safe.length,
    organic: organic.length,
    short: short.length,
    notChecked: { alive: count((r) => r.t.notCheckedAt === 'alive'), safe: count((r) => r.t.notCheckedAt === 'safe'), organic: count((r) => r.t.notCheckedAt === 'organic') },
    dropped: { alive: dropAt('alive').length, safe: dropAt('safe').length, organic: dropAt('organic').length },
  };

  // ---- Log row (append-only) and the latest cycle for the Radar.
  const reasonTally = (s: FunnelStage): { reason: string; n: number }[] => {
    const m = new Map<string, number>();
    for (const r of dropAt(s)) for (const x of r.t.reasons) {
      const k = x.replace(/\d+(\.\d+)?/g, '#');
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return [...m.entries()].map(([reason, k]) => ({ reason, n: k })).sort((a, b) => b.n - a.n).slice(0, 6);
  };
  const reasons = { alive: reasonTally('alive'), safe: reasonTally('safe'), organic: reasonTally('organic') };
  try {
    fs.mkdirSync(funnelDir(stateDir), { recursive: true });
    fs.appendFileSync(
      path.join(funnelDir(stateDir), `${at.slice(0, 10)}.jsonl`),
      JSON.stringify({ v: 1, at, config: args.version, configSha256: args.sha256, mode, calls, counts, reasons, shortList: short.map((r) => r.c.mint), notes }) + '\n',
    );
    writeAtomic(funnelLatestPath(stateDir), {
      at,
      config: args.version,
      status: 'test',
      mode,
      counts,
      reasons,
      notes,
      shortList: short.map((r) => r.t),
      // Left out this cycle (display): the closest calls first.
      leftOut: [...rows]
        .filter((r) => r.t.droppedAt === 'organic' || r.t.droppedAt === 'safe' || r.t.notCheckedAt === 'safe' || r.t.notCheckedAt === 'organic')
        .sort(byBase)
        .slice(0, 12)
        .map((r) => r.t),
    });
  } catch (err) {
    notes.push(`funnel log: ${(err as Error).message.slice(0, 60)}`);
  }
  return { at, mode, calls, counts, shortList: short.map((r) => r.t), baskets, caps, notes };
}

/** The latest funnel cycle (display and the next cycle's p4 lane); null when missing or older than maxAgeMs. */
export function readFunnelLatest(stateDir: string, nowMs: number, maxAgeMs: number): { at: string; counts: FunnelCounts; shortList: FunnelToken[] } & Record<string, unknown> | null {
  try {
    const l = JSON.parse(fs.readFileSync(funnelLatestPath(stateDir), 'utf8')) as { at?: string; counts?: FunnelCounts; shortList?: FunnelToken[] };
    const t = l.at ? Date.parse(l.at) : NaN;
    if (!Number.isFinite(t) || nowMs - t > maxAgeMs || !l.counts || !Array.isArray(l.shortList)) return null;
    return l as { at: string; counts: FunnelCounts; shortList: FunnelToken[] };
  } catch {
    return null;
  }
}
