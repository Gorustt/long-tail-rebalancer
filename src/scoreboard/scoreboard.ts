/**
 * Guardian Scoreboard (rules sb1, config/scoreboard.json): what would
 * have happened to $100 in each token Guardian looked at — the tokens
 * it ALLOWED (per preset), the tokens it REFUSED ("loss avoided"),
 * and three baselines (buy every token Guardian checked, random
 * picks of the same size, CoinGecko trending). Also the Real Volume
 * rv1 test (H1): 'Mostly fake' vs 'Mostly real' at first sighting.
 *
 * Pure apart from the config loader: no network. The script (scripts/scoreboard.ts) reads
 * the state logs, fetches/caches the candles, and calls computeScoreboard.
 * It measures the decisions already locked (p2-v2 / d1-v2) and changes
 * none of them.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import { wilson, type Rate } from '../watch/replay';

export interface ScoreboardConfig {
  version: string;
  baselines: { randomDraws: number; seed: number; maxTrending: number };
  trade: { positionUsd: number; horizonHours: number; secondaryHorizonHours: number; costPct: number; entryBandMultiple: number };
  rug: { priceDropPct: number; windowHours: number };
  report: { minResolved: number; cards?: number };
  /** sb2: a flag counts as ALLOWED only when both confidences reach this (missing = under). Absent in sb1. */
  groups?: { minConfidence?: number };
  budget: { maxCallsPerRun: number };
}

/** A compact 15-min candle: [startSec, high, low, close]. */
export type Candle = [number, number, number, number];

/** Scores on the radar row an entry was taken from (flag entries only). */
export interface EntryScores {
  safety: number | null;
  safetyConfidence: number | null;
  opportunity: number | null;
  opportunityConfidence: number | null;
}

export interface Entry {
  mint: string;
  symbol: string | null;
  pool: string;
  ts: string;
  priceUsd: number;
  scores?: EntryScores;
}

/** sb2: both confidences at `min` or more; a missing confidence never passes. */
export function confident(s: EntryScores | { safetyConfidence: number | null; opportunityConfidence: number | null }, min: number): boolean {
  const ok = (x: number | null): boolean => typeof x === 'number' && Number.isFinite(x) && x >= min;
  return ok(s.safetyConfidence) && ok(s.opportunityConfidence);
}

/**
 * "At flag -> now" card (GMGN study item 6, SkyEye-style event card):
 * the scores Guardian saw at the flag, the locked 6h result, and the
 * latest 15-min close the scoreboard holds for the same pool.
 */
export interface FlagCard {
  mint: string;
  symbol: string | null;
  ts: string;
  group: 'allowed' | 'not-enough-data';
  entryPriceUsd: number;
  scores: EntryScores | null;
  status: TradeStatus;
  returnPct: number | null;
  rug: boolean | null;
  /** Latest close we hold vs the entry, in %; null when no candle after the entry. */
  latestPct: number | null;
  /** Start of that candle (ISO). */
  latestAt: string | null;
}

export type TradeStatus = 'done' | 'open' | 'no-price' | 'price-mismatch';

export interface TradeResult {
  mint: string;
  symbol: string | null;
  ts: string;
  status: TradeStatus;
  /** Value of the $100 position after the horizon and costs (done only). */
  valueUsd: number | null;
  /** valueUsd / position - 1, in % (done only). */
  returnPct: number | null;
  /** Low reached <= (1 - priceDropPct) x entry within the rug window. */
  rug: boolean | null;
}

const BUCKET_SEC = 15 * 60;

function r1(x: number): number {
  return Math.round(x * 10) / 10;
}

/**
 * One $100 trade: bought at the entry price, sold at the close of the
 * last 15-min candle that ENDS at or before entry + horizon; the
 * round-trip cost comes off. The bucket holding the entry must have
 * traded within `entryBandMultiple` of the entry price, otherwise the
 * entry price came from another market (the VIDA pool-switch
 * artifact) and no verdict is drawn.
 */
export function evaluateTrade(e: Entry, candles: Candle[] | null, cfg: ScoreboardConfig, horizonHours: number, nowMs: number): TradeResult {
  const base = { mint: e.mint, symbol: e.symbol, ts: e.ts };
  const entryMs = Date.parse(e.ts);
  const horizonMs = entryMs + horizonHours * 3_600_000;
  if (horizonMs + BUCKET_SEC * 1000 > nowMs) return { ...base, status: 'open', valueUsd: null, returnPct: null, rug: null };
  const list = (candles ?? []).filter((c) => c[1] > 0 && c[2] > 0 && c[3] > 0).sort((a, b) => a[0] - b[0]);
  const entrySec = entryMs / 1000;
  const entryBucket = list.find((c) => c[0] <= entrySec && entrySec < c[0] + BUCKET_SEC);
  const after = list.filter((c) => c[0] >= entrySec - BUCKET_SEC && (c[0] + BUCKET_SEC) * 1000 <= horizonMs);
  if (after.length === 0) return { ...base, status: 'no-price', valueUsd: null, returnPct: null, rug: null };
  const band = cfg.trade.entryBandMultiple;
  if (entryBucket && (e.priceUsd > entryBucket[1] * band || e.priceUsd < entryBucket[2] / band)) {
    return { ...base, status: 'price-mismatch', valueUsd: null, returnPct: null, rug: null };
  }
  const exit = after[after.length - 1][3];
  const value = cfg.trade.positionUsd * (exit / e.priceUsd) * (1 - cfg.trade.costPct / 100);
  const rugEndSec = entrySec + cfg.rug.windowHours * 3600;
  const rugLine = e.priceUsd * (1 - cfg.rug.priceDropPct / 100);
  const rug = list.some((c) => c[0] + BUCKET_SEC > entrySec && c[0] < rugEndSec && c[2] <= rugLine);
  return { ...base, status: 'done', valueUsd: Math.round(value * 100) / 100, returnPct: r1((value / cfg.trade.positionUsd - 1) * 100), rug };
}

/** mulberry32, same as the radar's random baseline. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
  return sorted[i];
}

export interface GroupStats {
  n: number;
  done: number;
  open: number;
  noPrice: number;
  priceMismatch: number;
  investedUsd: number;
  backUsd: number;
  /** backUsd - investedUsd. */
  netUsd: number;
  meanReturnPct: number | null;
  meanCi: { lo: number | null; hi: number | null };
  medianReturnPct: number | null;
  rugs: Rate;
}

/** Stats over a set of trade results, with a bootstrap 95% interval on the mean return. */
export function groupStats(results: TradeResult[], cfg: ScoreboardConfig, seed: number): GroupStats {
  const done = results.filter((r) => r.status === 'done');
  const rets = done.map((r) => r.returnPct as number);
  const sorted = [...rets].sort((a, b) => a - b);
  const mean = rets.length > 0 ? rets.reduce((s, x) => s + x, 0) / rets.length : null;
  let lo: number | null = null;
  let hi: number | null = null;
  if (rets.length >= 2) {
    const rand = seeded(seed);
    const means: number[] = [];
    for (let b = 0; b < 1000; b += 1) {
      let s = 0;
      for (let i = 0; i < rets.length; i += 1) s += rets[Math.floor(rand() * rets.length)];
      means.push(s / rets.length);
    }
    means.sort((a, b) => a - b);
    lo = r1(quantile(means, 0.025) as number);
    hi = r1(quantile(means, 0.975) as number);
  }
  const back = done.reduce((s, r) => s + (r.valueUsd as number), 0);
  const invested = done.length * cfg.trade.positionUsd;
  return {
    n: results.length,
    done: done.length,
    open: results.filter((r) => r.status === 'open').length,
    noPrice: results.filter((r) => r.status === 'no-price').length,
    priceMismatch: results.filter((r) => r.status === 'price-mismatch').length,
    investedUsd: invested,
    backUsd: Math.round(back),
    netUsd: Math.round(back - invested),
    meanReturnPct: mean === null ? null : r1(mean),
    meanCi: { lo, hi },
    medianReturnPct: sorted.length > 0 ? r1(quantile(sorted, 0.5) as number) : null,
    rugs: wilson(done.filter((r) => r.rug === true).length, done.length),
  };
}

export type Verdict = 'too-early' | 'better' | 'worse' | 'no-clear-difference';

/** Allowed vs a baseline: a claim only when the bootstrap intervals do not overlap. */
export function compareMeans(a: GroupStats, b: GroupStats, minResolved: number): Verdict {
  if (a.done < minResolved || b.done < minResolved) return 'too-early';
  if (a.meanCi.lo === null || a.meanCi.hi === null || b.meanCi.lo === null || b.meanCi.hi === null) return 'too-early';
  if (a.meanCi.lo > b.meanCi.hi) return 'better';
  if (a.meanCi.hi < b.meanCi.lo) return 'worse';
  return 'no-clear-difference';
}

export interface RandomBaseline {
  size: number;
  draws: number;
  medianNetUsd: number | null;
  lowNetUsd: number | null;
  highNetUsd: number | null;
}

/** RANDOM: `draws` seeded samples (without replacement) of `size` done trades from the universe. */
export function randomBaseline(universeDone: TradeResult[], size: number, cfg: ScoreboardConfig): RandomBaseline {
  const pool = universeDone.filter((r) => r.status === 'done');
  if (size <= 0 || pool.length < size) return { size, draws: 0, medianNetUsd: null, lowNetUsd: null, highNetUsd: null };
  const rand = seeded(cfg.baselines.seed);
  const nets: number[] = [];
  for (let d = 0; d < cfg.baselines.randomDraws; d += 1) {
    const idx = pool.map((_, i) => i);
    for (let i = idx.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      [idx[i], idx[j]] = [idx[j], idx[i]];
    }
    const pick = idx.slice(0, size);
    nets.push(pick.reduce((s, i) => s + (pool[i].valueUsd as number), 0) - size * cfg.trade.positionUsd);
  }
  nets.sort((a, b) => a - b);
  const q = (x: number): number => Math.round(quantile(nets, x) as number);
  return { size, draws: nets.length, medianNetUsd: q(0.5), lowNetUsd: q(0.025), highNetUsd: q(0.975) };
}

export interface PresetBoard {
  preset: string;
  allowed: GroupStats;
  refused: GroupStats;
  /** The $ result of REFUSED: negative = money Guardian kept you out of losing. */
  lossAvoidedUsd: number | null;
  random: RandomBaseline;
  vsBuyAll: Verdict;
  vsTrending: Verdict;
  split: { earlier: GroupStats; later: GroupStats; beforeLock: GroupStats; live: GroupStats };
  /** The newest finished ALLOWED trades (up to 8), newest first, for the judge page. */
  recent: TradeResult[];
  /** sb2: tokens only ever flagged under the confidence bar (Guardian answered Not enough data). */
  notEnough?: GroupStats;
  /** sb2: the sb1 ALLOWED group (first flag of any confidence), for the side-by-side view. */
  anyFlag?: GroupStats;
  /** sb2: newest finished flags, both groups, newest first. */
  cards?: FlagCard[];
}

export interface ScoreboardInput {
  nowMs: number;
  /** When the sb1 rules hash was anchored on devnet (null = not yet: everything is "before lock"). */
  lockedAt: string | null;
  universe: Entry[];
  allowedByPreset: Record<string, Entry[]>;
  refusedByPreset: Record<string, Entry[]>;
  /** sb2 groups (absent = sb1 run). */
  notEnoughByPreset?: Record<string, Entry[]>;
  anyFlagByPreset?: Record<string, Entry[]>;
  trending: Entry[];
  /** Real Volume H1 groups (first sighting). */
  realVolume?: { mostlyFake: Entry[]; mostlyReal: Entry[]; mixed: Entry[]; notEnough: Entry[] };
  candlesByKey: Map<string, Candle[]>;
}

export function candleKey(e: Entry): string {
  return `${e.pool}`;
}

export interface Scoreboard {
  horizonHours: number;
  buyAll: GroupStats;
  trending: GroupStats;
  presets: PresetBoard[];
  realVolumeTest: {
    mostlyFake: GroupStats;
    mostlyReal: GroupStats;
    mixed: GroupStats;
    notEnough: GroupStats;
    /** Mostly fake vs mostly real on rug rate: a claim only when the Wilson intervals do not overlap. */
    rugVerdict: Verdict;
    returnVerdict: Verdict;
  } | null;
}

function rateVerdict(a: Rate, b: Rate, minResolved: number): Verdict {
  if (a.n < minResolved || b.n < minResolved || a.lo === null || a.hi === null || b.lo === null || b.hi === null) return 'too-early';
  if (a.lo > b.hi) return 'worse';
  if (a.hi < b.lo) return 'better';
  return 'no-clear-difference';
}

export function computeScoreboard(input: ScoreboardInput, cfg: ScoreboardConfig, horizonHours: number): Scoreboard {
  const ev = (list: Entry[]): TradeResult[] =>
    list.map((e) => evaluateTrade(e, input.candlesByKey.get(candleKey(e)) ?? null, cfg, horizonHours, input.nowMs));
  const seed = cfg.baselines.seed;
  const universeResults = ev(input.universe);
  const buyAll = groupStats(universeResults, cfg, seed);
  const trending = groupStats(ev(input.trending), cfg, seed + 1);
  const lockMs = input.lockedAt ? Date.parse(input.lockedAt) : Number.POSITIVE_INFINITY;
  const presets: PresetBoard[] = Object.keys(input.allowedByPreset).map((preset, pi) => {
    const allowedR = ev(input.allowedByPreset[preset] ?? []);
    const refusedR = ev(input.refusedByPreset[preset] ?? []);
    const allowed = groupStats(allowedR, cfg, seed + 10 + pi);
    const refused = groupStats(refusedR, cfg, seed + 20 + pi);
    const doneAllowed = allowedR.filter((r) => r.status === 'done').sort((a, b) => a.ts.localeCompare(b.ts));
    const half = Math.ceil(doneAllowed.length / 2);
    const nedR = input.notEnoughByPreset ? ev(input.notEnoughByPreset[preset] ?? []) : null;
    const sb2 = nedR
      ? {
          notEnough: groupStats(nedR, cfg, seed + 80 + pi),
          anyFlag: groupStats(ev(input.anyFlagByPreset?.[preset] ?? []), cfg, seed + 90 + pi),
          cards: flagCards(
            input.allowedByPreset[preset] ?? [],
            allowedR,
            input.notEnoughByPreset?.[preset] ?? [],
            nedR,
            input.candlesByKey,
            cfg.report.cards ?? 8,
          ),
        }
      : {};
    return {
      ...sb2,
      preset,
      allowed,
      refused,
      lossAvoidedUsd: refused.done > 0 ? refused.netUsd : null,
      random: randomBaseline(universeResults, allowed.done, cfg),
      vsBuyAll: compareMeans(allowed, buyAll, cfg.report.minResolved),
      vsTrending: compareMeans(allowed, trending, cfg.report.minResolved),
      split: {
        earlier: groupStats(doneAllowed.slice(0, half), cfg, seed + 30 + pi),
        later: groupStats(doneAllowed.slice(half), cfg, seed + 40 + pi),
        beforeLock: groupStats(allowedR.filter((r) => Date.parse(r.ts) < lockMs), cfg, seed + 50 + pi),
        live: groupStats(allowedR.filter((r) => Date.parse(r.ts) >= lockMs), cfg, seed + 60 + pi),
      },
      recent: [...doneAllowed].reverse().slice(0, 8),
    };
  });
  let realVolumeTest: Scoreboard['realVolumeTest'] = null;
  if (input.realVolume) {
    const fake = groupStats(ev(input.realVolume.mostlyFake), cfg, seed + 70);
    const real = groupStats(ev(input.realVolume.mostlyReal), cfg, seed + 71);
    realVolumeTest = {
      mostlyFake: fake,
      mostlyReal: real,
      mixed: groupStats(ev(input.realVolume.mixed), cfg, seed + 72),
      notEnough: groupStats(ev(input.realVolume.notEnough), cfg, seed + 73),
      rugVerdict: rateVerdict(fake.rugs, real.rugs, cfg.report.minResolved),
      returnVerdict: compareMeans(fake, real, cfg.report.minResolved),
    };
  }
  return { horizonHours, buyAll, trending, presets, realVolumeTest };
}

/** Newest finished flags of both sb2 groups as "at flag -> now" cards. */
export function flagCards(
  allowed: Entry[],
  allowedR: TradeResult[],
  notEnough: Entry[],
  notEnoughR: TradeResult[],
  candlesByKey: Map<string, Candle[]>,
  max: number,
): FlagCard[] {
  const rows: FlagCard[] = [];
  const add = (es: Entry[], rs: TradeResult[], group: FlagCard['group']): void => {
    es.forEach((e, i) => {
      const r = rs[i];
      if (!r || r.status !== 'done') return;
      const after = (candlesByKey.get(candleKey(e)) ?? []).filter((c) => c[3] > 0 && c[0] * 1000 >= Date.parse(e.ts) - BUCKET_SEC * 1000).sort((a, b) => a[0] - b[0]);
      const last = after.length > 0 ? after[after.length - 1] : null;
      rows.push({
        mint: e.mint,
        symbol: e.symbol,
        ts: e.ts,
        group,
        entryPriceUsd: e.priceUsd,
        scores: e.scores ?? null,
        status: r.status,
        returnPct: r.returnPct,
        rug: r.rug,
        latestPct: last ? r1((last[3] / e.priceUsd - 1) * 100) : null,
        latestAt: last ? new Date(last[0] * 1000).toISOString() : null,
      });
    });
  };
  add(allowed, allowedR, 'allowed');
  add(notEnough, notEnoughR, 'not-enough-data');
  return rows.sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, Math.max(0, max));
}

export const SCOREBOARD_CONFIG_PATH = 'config/scoreboard.json';
/** sb1 as anchored on devnet (5 Dec 2026), kept byte for byte so its memo can still be checked. */
export const SCOREBOARD_SB1_CONFIG_PATH = 'config/scoreboard-sb1.json';

export interface LoadedScoreboardConfig {
  config: ScoreboardConfig;
  hash: string;
}

/** Load config/scoreboard.json; the hash is the sha256 of the file bytes (what the devnet memo carries). */
export function loadScoreboardConfig(filePath: string): LoadedScoreboardConfig {
  const raw = fs.readFileSync(filePath);
  return { config: JSON.parse(raw.toString('utf8')) as ScoreboardConfig, hash: crypto.createHash('sha256').update(raw).digest('hex') };
}
