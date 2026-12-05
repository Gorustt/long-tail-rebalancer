/**
 * Discovery v2 (config dsc-v1, SHADOW): how Guardian finds tokens,
 * tested against GeckoTerminal's own trending list before it is
 * allowed to change anything (owner 2026-12-05: "if our discovery is
 * better than GeckoTerminal's, use ours; otherwise use theirs", and
 * "a precise, solid radar").
 *
 * Universe: GeckoTerminal trending pools at 5m, 1h, 6h and 24h, plus
 * the megafilter queries in config/discovery.json (Analyst key only).
 * Every list is read through the CoinGecko API, never the website.
 *
 * One pool per token (same-pool rule): the listed pool with the largest
 * reserve. A transparent pre-rank, from list numbers only (0 extra
 * calls): fixed gates, then five parts with fixed weights. A part with
 * no data is left out and the weights renormalised; completeness says
 * how much of the weight had data.
 *
 * Shadow test: every cycle logs three baskets of the same size with
 * their entry price and reserve: d2 (this pre-rank's picks), gtH1
 * (GeckoTerminal's 1h trending top N, as a GeckoTerminal user sees it)
 * and live (the radar's current pick by Opportunity). Each pool is
 * re-read at +1h, +6h and +24h through pools/multi. Returns pay the
 * s1-v1 costs (impact on entry and exit, 0.25% fee + 0.1% each way).
 * Results are split by time (tuning half, test half) and every rate
 * carries N and a Wilson 95% interval; below 30 resolved trades the
 * test half reads "too early to call".
 *
 * Simulation on public data only, not advice. Changes no flag.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CoinGeckoClient } from './coingecko';

/** The client calls this module makes (a fake in tests). */
export type ShadowClient = Pick<CoinGeckoClient, 'get'> & { tier?: CoinGeckoClient['tier'] };
import { parsePoolStats, type PoolStats } from './token-page';
import { safeImageUrl } from './token-image';
import { wilson, type Rate } from '../watch/replay';

export interface MegafilterQuery {
  name: string;
  params: Record<string, string>;
}

export interface DiscoveryConfig {
  version: string;
  status: 'shadow' | 'live';
  megafilter: MegafilterQuery[];
  trendingDurations: string[];
  gates: { minReserveUsd: number; minTradersH1: number; minAgeMinutes: number; maxChangeH1Pct: number; maxBuyShareH1: number; buyShareMinTraders: number };
  weights: { activity: number; buyPressure: number; depth: number; momentum: number; freshness: number };
  picks: number;
  changelog: string[];
}

export type Part = keyof DiscoveryConfig['weights'];
const PARTS: Part[] = ['activity', 'buyPressure', 'depth', 'momentum', 'freshness'];

export function loadDiscoveryConfig(file = path.join('config', 'discovery.json')): { cfg: DiscoveryConfig; sha256: string } {
  const raw = fs.readFileSync(file, 'utf8');
  const cfg = JSON.parse(raw) as DiscoveryConfig;
  if (typeof cfg.version !== 'string' || !cfg.gates || !cfg.weights || !Array.isArray(cfg.changelog) || cfg.changelog.length === 0) {
    throw new Error(`${file}: not a discovery config (needs version, gates, weights and a changelog)`);
  }
  const sum = PARTS.reduce((s, p) => s + (cfg.weights[p] ?? 0), 0);
  if (Math.abs(sum - 1) > 1e-6) throw new Error(`${file}: weights must sum to 1 (got ${sum})`);
  return { cfg, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

// ---------------------------------------------------------------- universe

export interface SourceHit {
  /** 'trend-5m', 'trend-1h', 'trend-6h', 'trend-24h' or 'mf-<query name>'. */
  tag: string;
  /** 1-based position in that list. */
  rank: number;
}

export interface Candidate {
  mint: string;
  symbol: string | null;
  name: string | null;
  imageUrl: string | null;
  /** The pool kept for this token: the listed pool with the largest reserve. */
  pool: PoolStats;
  /** Every list the token appeared in (any of its pools). */
  sources: SourceHit[];
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null);
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** One list response (trending_pools or megafilter, include=base_token). Unknown shapes give an empty list. */
export function parseCandidateList(body: unknown, tag: string, fetchedAt: string): Candidate[] {
  const root = rec(body);
  const data = Array.isArray(root?.data) ? (root?.data as unknown[]) : [];
  const included = Array.isArray(root?.included) ? (root?.included as unknown[]) : [];
  const tokens = new Map<string, Rec>();
  for (const inc of included) {
    const r = rec(inc);
    if (r && typeof r.id === 'string') tokens.set(r.id, rec(r.attributes) ?? {});
  }
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    const r = rec(item);
    const id = rec(rec(rec(r?.relationships)?.base_token)?.data)?.id;
    if (typeof id !== 'string') continue;
    // Solana only: a megafilter row from another network never enters.
    if (!id.startsWith('solana_')) continue;
    const mint = id.slice('solana_'.length);
    if (!BASE58.test(mint)) continue;
    const pool = parsePoolStats(item, fetchedAt);
    if (!pool) continue;
    const t = tokens.get(id) ?? {};
    const rank = out.length + 1;
    if (seen.has(mint)) {
      // Same token twice in one list: keep the deeper pool, first rank.
      const prev = out.find((c) => c.mint === mint)!;
      if ((pool.reserveUsd ?? -1) > (prev.pool.reserveUsd ?? -1)) prev.pool = pool;
      continue;
    }
    seen.add(mint);
    out.push({
      mint,
      symbol: typeof t.symbol === 'string' ? t.symbol.slice(0, 24) : null,
      name: typeof t.name === 'string' ? t.name.slice(0, 64) : null,
      imageUrl: safeImageUrl(t.image_url),
      pool,
      sources: [{ tag, rank }],
    });
  }
  return out;
}

/** Merge lists per mint: largest-reserve pool kept, every source hit kept. */
export function mergeCandidates(lists: Candidate[][]): Candidate[] {
  const byMint = new Map<string, Candidate>();
  for (const list of lists) {
    for (const c of list) {
      const prev = byMint.get(c.mint);
      if (!prev) {
        byMint.set(c.mint, { ...c, sources: [...c.sources] });
        continue;
      }
      for (const s of c.sources) if (!prev.sources.some((p) => p.tag === s.tag)) prev.sources.push(s);
      if ((c.pool.reserveUsd ?? -1) > (prev.pool.reserveUsd ?? -1)) prev.pool = c.pool;
      prev.symbol = prev.symbol ?? c.symbol;
      prev.name = prev.name ?? c.name;
      prev.imageUrl = prev.imageUrl ?? c.imageUrl;
    }
  }
  return [...byMint.values()];
}

// ---------------------------------------------------------------- pre-rank

export interface Prerank {
  mint: string;
  pool: string;
  pass: boolean;
  /** Plain-English reason for each failed gate. */
  gateFails: string[];
  /** 0-100, null when no part had data. */
  score: number | null;
  /** Each part 0-1, null when its data was missing. */
  parts: Record<Part, number | null>;
  /** Share of the weight whose data was present, 0-100. */
  completeness: number;
}

const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));
const lin = (x: number, lo: number, hi: number): number => clamp01((x - lo) / (hi - lo));

/** Momentum that is up but not overextended: best from +10% to +60% in 1h. */
export function momentumPart(chg1h: number, maxPct: number): number {
  if (chg1h <= -20) return 0;
  if (chg1h < 10) return lin(chg1h, -20, 10);
  if (chg1h <= 60) return 1;
  if (chg1h >= maxPct) return 0;
  return 1 - lin(chg1h, 60, maxPct);
}

/**
 * Tokens whose symbol is also used by a deeper token in the same
 * universe (copycats ride a theme: two QC, three QRL). Only the token
 * with the largest reserve keeps the symbol; the others fail a gate.
 * Returns mint -> symbol of the deeper token it shares.
 */
export function copycats(cands: Candidate[]): Map<string, string> {
  const best = new Map<string, Candidate>();
  const key = (c: Candidate): string | null => (c.symbol ? c.symbol.trim().toUpperCase() : null);
  for (const c of cands) {
    const k = key(c);
    if (!k) continue;
    const b = best.get(k);
    if (!b || (c.pool.reserveUsd ?? -1) > (b.pool.reserveUsd ?? -1)) best.set(k, c);
  }
  const out = new Map<string, string>();
  for (const c of cands) {
    const k = key(c);
    if (k && best.get(k)!.mint !== c.mint) out.set(c.mint, k);
  }
  return out;
}

/**
 * Share of 1h traders who bought: 45% scores 0, 70% scores 1, then it
 * falls back to 0 at the one-sided gate (90%), because near-100% buying
 * across hundreds of wallets is what micro-buy bots look like.
 */
export function buyPressurePart(share: number, maxShare: number): number {
  if (share <= 0.7) return lin(share, 0.45, 0.7);
  if (share >= maxShare) return 0;
  return 1 - lin(share, 0.7, maxShare);
}

export function prerank(c: Candidate, cfg: DiscoveryConfig, nowMs: number, copyOf?: string): Prerank {
  const g = cfg.gates;
  const h1 = c.pool.windows.h1;
  const reserve = c.pool.reserveUsd;
  const traders = h1.buyers !== null && h1.sellers !== null ? h1.buyers + h1.sellers : null;
  const created = c.pool.createdAt ? Date.parse(c.pool.createdAt) : NaN;
  const ageMin = Number.isFinite(created) ? (nowMs - created) / 60_000 : null;
  const chg1h = h1.priceChangePct;

  const gateFails: string[] = [];
  if (reserve === null) gateFails.push('no reserve reported');
  else if (reserve < g.minReserveUsd) gateFails.push(`reserve under $${g.minReserveUsd.toLocaleString('en-US')}`);
  if (traders === null) gateFails.push('no 1h trader counts');
  else if (traders < g.minTradersH1) gateFails.push(`fewer than ${g.minTradersH1} traders in 1h`);
  if (ageMin === null) gateFails.push('no pool age');
  else if (ageMin < g.minAgeMinutes) gateFails.push(`pool younger than ${g.minAgeMinutes} min`);
  if (chg1h !== null && chg1h >= g.maxChangeH1Pct) gateFails.push(`up ${g.maxChangeH1Pct}%+ in 1h`);
  const buyShare = traders !== null && traders > 0 && h1.buyers !== null ? h1.buyers / traders : null;
  if (buyShare !== null && traders! >= g.buyShareMinTraders && buyShare >= g.maxBuyShareH1) {
    gateFails.push(`${Math.round(buyShare * 100)}% of 1h traders only bought (bot pattern)`);
  }
  if (copyOf) gateFails.push(`a deeper token also uses the symbol ${copyOf}`);

  const parts: Record<Part, number | null> = {
    // 30 traders an hour scores 0, 3,000 scores 1 (log scale).
    activity: traders !== null && traders > 0 ? lin(Math.log10(traders), Math.log10(30), Math.log10(3000)) : traders === 0 ? 0 : null,
    buyPressure: buyShare !== null ? buyPressurePart(buyShare, g.maxBuyShareH1) : null,
    // $10k reserve scores 0, $1M scores 1 (log scale).
    depth: reserve !== null && reserve > 0 ? lin(Math.log10(reserve), 4, 6) : null,
    momentum: chg1h !== null ? momentumPart(chg1h, g.maxChangeH1Pct) : null,
    // Up to 6h old scores 1, a week old scores 0.
    freshness: ageMin !== null ? 1 - lin(ageMin / 60, 6, 168) : null,
  };
  let wSum = 0;
  let acc = 0;
  for (const p of PARTS) {
    const v = parts[p];
    if (v === null) continue;
    wSum += cfg.weights[p];
    acc += cfg.weights[p] * v;
  }
  return {
    mint: c.mint,
    pool: c.pool.address,
    pass: gateFails.length === 0,
    gateFails,
    score: wSum > 0 ? Math.round((acc / wSum) * 1000) / 10 : null,
    parts,
    completeness: Math.round(wSum * 100),
  };
}

export interface Ranked {
  candidate: Candidate;
  rank: Prerank;
}

/** Passing candidates by score, then reserve; the first `cfg.picks` are the picks. */
export function rankUniverse(cands: Candidate[], cfg: DiscoveryConfig, nowMs: number): { ranked: Ranked[]; all: Ranked[]; picks: Ranked[] } {
  const copies = copycats(cands);
  const all = cands.map((candidate) => ({ candidate, rank: prerank(candidate, cfg, nowMs, copies.get(candidate.mint)) }));
  const ranked = all
    .filter((r) => r.rank.pass && r.rank.score !== null)
    .sort((a, b) => (b.rank.score! - a.rank.score!) || ((b.candidate.pool.reserveUsd ?? 0) - (a.candidate.pool.reserveUsd ?? 0)));
  return { ranked, all, picks: ranked.slice(0, cfg.picks) };
}

// ---------------------------------------------------------------- shadow log

/**
 * p4 (added with radar p4-v1, 2026-12-05): the new p4-v1 flags of the
 * cycle (any preset, one entry per token), priced like 'live'. Rows
 * written before p4 existed simply have no p4 basket (counted as 0).
 */
export type BasketName = 'd2' | 'gtH1' | 'live' | 'p4' | FunnelBasketName;
/**
 * Funnel baskets (added with the radar p4-v1 new-pair funnel,
 * 2026-12-05): f2 = the funnel's short list, rnd = random pools from
 * its Stage 0 universe (the base rate of "a new pair"), and for each
 * stage a sample of the tokens it dropped and of those it kept, so the
 * log shows whether a stage removes rugs rather than winners.
 */
export type FunnelBasketName = 'f2' | 'rnd' | 'aliveDrop' | 'aliveKeep' | 'safeDrop' | 'safeKeep' | 'organicDrop' | 'organicKeep';
export const FUNNEL_BASKETS: FunnelBasketName[] = ['f2', 'rnd', 'aliveDrop', 'aliveKeep', 'safeDrop', 'safeKeep', 'organicDrop', 'organicKeep'];
export const BASKETS: BasketName[] = ['d2', 'gtH1', 'live', 'p4', ...FUNNEL_BASKETS];
export const HORIZONS = [1, 6, 24] as const;
export type Horizon = (typeof HORIZONS)[number];

export interface BasketEntry {
  mint: string;
  pool: string;
  symbol: string | null;
  priceUsd: number | null;
  reserveUsd: number | null;
  /** d2: pre-rank score; gtH1: GeckoTerminal rank; live and p4: Opportunity score. */
  score: number | null;
}

export interface ShadowRow {
  v: 1;
  cycleAt: string;
  config: string;
  configSha256: string;
  universe: number;
  passed: number;
  /** Lists read this cycle, with how many tokens each gave. */
  lists: { tag: string; n: number }[];
  baskets: Partial<Record<BasketName, BasketEntry[]>> & Record<'d2' | 'gtH1' | 'live', BasketEntry[]>;
}

export interface Mark {
  cycleAt: string;
  pool: string;
  horizonH: Horizon;
  at: string;
  priceUsd: number | null;
  reserveUsd: number | null;
}

export function shadowDir(stateDir: string): string {
  return path.join(stateDir, 'discovery', 'shadow');
}

function readJsonl<T>(dir: string, prefix: string): T[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith('.jsonl')).sort();
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const n of names) {
    for (const line of fs.readFileSync(path.join(dir, n), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as T);
      } catch {
        // a torn last line is skipped, never repaired
      }
    }
  }
  return out;
}

export const readShadowRows = (stateDir: string): ShadowRow[] => readJsonl<ShadowRow>(shadowDir(stateDir), 'rows-');
export const readMarks = (stateDir: string): Mark[] => readJsonl<Mark>(shadowDir(stateDir), 'marks-');

function appendJsonl(stateDir: string, prefix: string, iso: string, rows: unknown[]): void {
  if (rows.length === 0) return;
  const dir = shadowDir(stateDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${prefix}${iso.slice(0, 10)}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

/** How late a mark may be taken and still count for its horizon. */
export const MARK_GRACE_MS: Record<Horizon, number> = { 1: 30 * 60_000, 6: 90 * 60_000, 24: 3 * 3_600_000 };

export interface DueMark {
  cycleAt: string;
  pool: string;
  horizonH: Horizon;
}

/** Marks due now: past the horizon, inside its grace, not taken yet. */
export function dueMarks(rows: ShadowRow[], marks: Mark[], nowMs: number): DueMark[] {
  const taken = new Set(marks.map((m) => `${m.cycleAt}|${m.pool}|${m.horizonH}`));
  const out: DueMark[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const t0 = Date.parse(r.cycleAt);
    if (!Number.isFinite(t0)) continue;
    for (const h of HORIZONS) {
      const due = t0 + h * 3_600_000;
      if (nowMs < due || nowMs > due + MARK_GRACE_MS[h]) continue;
      for (const b of BASKETS) {
        for (const e of r.baskets[b] ?? []) {
          const k = `${r.cycleAt}|${e.pool}|${h}`;
          if (taken.has(k) || seen.has(k)) continue;
          seen.add(k);
          out.push({ cycleAt: r.cycleAt, pool: e.pool, horizonH: h });
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- evaluation

export const COSTS = { sizeUsd: 100, feeEachWay: 0.0025 + 0.001 };

/** Constant-product impact estimate (s1-v1 section 4). */
export function impact(sizeUsd: number, reserveUsd: number | null): number | null {
  if (reserveUsd === null || !(reserveUsd > 0)) return null;
  return sizeUsd / (reserveUsd / 2 + sizeUsd);
}

/** Net return in % after impact and fees on both legs; null when a leg lacks data. */
export function netReturnPct(entry: BasketEntry, exitPrice: number | null, exitReserve: number | null): number | null {
  if (entry.priceUsd === null || !(entry.priceUsd > 0) || exitPrice === null) return null;
  const iIn = impact(COSTS.sizeUsd, entry.reserveUsd);
  const iOut = impact(COSTS.sizeUsd, exitReserve);
  if (iIn === null || iOut === null) return null;
  const f = 1 - COSTS.feeEachWay;
  return ((exitPrice / entry.priceUsd) * (1 - iIn) * (1 - iOut) * f * f - 1) * 100;
}

export interface HorizonStats {
  /** Trades with a usable exit at this horizon. */
  n: number;
  /** Trades whose mark was missed or lacked a price (left out, counted). */
  missing: number;
  medianNetPct: number | null;
  /** Net return above zero after costs. */
  win: Rate;
  /** Spot rug by this horizon: price at or under 20% of entry, or reserve down 70%+. */
  rug: Rate;
  /** Spot run by this horizon: price at 2x entry or more at any mark. */
  run: Rate;
  tooEarly: boolean;
}

export interface BasketStats {
  /** Entries counted (after the 24h per-token cooldown). */
  entries: number;
  horizons: Record<string, HorizonStats>;
}

export interface ShadowReport {
  config: string;
  configSha256: string | null;
  cycles: number;
  firstCycle: string | null;
  lastCycle: string | null;
  /** Cycles before this time are the tuning half, the rest the test half. */
  splitAt: string | null;
  tuning: Record<BasketName, BasketStats>;
  test: Record<BasketName, BasketStats>;
  /** New-pair funnel: does each stage drop more rugs than it keeps? (test half, 24h) */
  stageProof: StageProof[];
  method: string[];
}

export interface StageProof {
  stage: 'alive' | 'safe' | 'organic';
  dropped: Rate;
  kept: Rate;
  /** 'earns its place' only when the dropped rug rate's interval sits above the kept one's. */
  verdict: 'too early to call' | 'earns its place' | 'not shown to earn its place';
}

export function stageProofs(test: Record<BasketName, BasketStats>): StageProof[] {
  return (['alive', 'safe', 'organic'] as const).map((stage) => {
    const d = test[`${stage}Drop` as BasketName]?.horizons['24h']?.rug ?? wilson(0, 0);
    const k = test[`${stage}Keep` as BasketName]?.horizons['24h']?.rug ?? wilson(0, 0);
    const verdict: StageProof['verdict'] =
      d.n < TOO_EARLY_N || k.n < TOO_EARLY_N
        ? 'too early to call'
        : d.lo !== null && k.hi !== null && d.lo > k.hi
          ? 'earns its place'
          : 'not shown to earn its place';
    return { stage, dropped: d, kept: k, verdict };
  });
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  const v = s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  return Math.round(v * 10) / 10;
}

export const TOO_EARLY_N = 30;

function statsFor(rows: ShadowRow[], marks: Map<string, Mark>, basket: BasketName, nowMs: number): BasketStats {
  const lastCounted = new Map<string, number>();
  const nets: Record<Horizon, number[]> = { 1: [], 6: [], 24: [] };
  const n = { 1: 0, 6: 0, 24: 0 } as Record<Horizon, number>;
  const missing = { 1: 0, 6: 0, 24: 0 } as Record<Horizon, number>;
  const wins = { 1: 0, 6: 0, 24: 0 } as Record<Horizon, number>;
  const rugs = { 1: 0, 6: 0, 24: 0 } as Record<Horizon, number>;
  const runs = { 1: 0, 6: 0, 24: 0 } as Record<Horizon, number>;
  let entries = 0;
  for (const r of rows) {
    const t0 = Date.parse(r.cycleAt);
    for (const e of r.baskets[basket] ?? []) {
      // One entry per token per 24h in a basket, like the flag cooldown,
      // so a token that sits in a basket all day counts once.
      const prev = lastCounted.get(e.mint);
      if (prev !== undefined && t0 - prev < 24 * 3_600_000) continue;
      lastCounted.set(e.mint, t0);
      entries += 1;
      let rugged = false;
      let ran = false;
      let rugExit: { price: number | null; reserve: number | null } | null = null;
      for (const h of HORIZONS) {
        if (nowMs < t0 + h * 3_600_000 + MARK_GRACE_MS[h]) break; // not resolved yet
        const m = marks.get(`${r.cycleAt}|${e.pool}|${h}`);
        if (m && m.priceUsd !== null && e.priceUsd !== null && e.priceUsd > 0) {
          const ratio = m.priceUsd / e.priceUsd;
          const resDrop = m.reserveUsd !== null && e.reserveUsd !== null && e.reserveUsd > 0 ? m.reserveUsd / e.reserveUsd : null;
          if (!rugged && (ratio <= 0.2 || (resDrop !== null && resDrop <= 0.3))) {
            rugged = true;
            rugExit = { price: m.priceUsd, reserve: m.reserveUsd };
          }
          if (ratio >= 2) ran = true;
        }
        // After a rug the trade is closed at the rug mark (s1-v1 exit rule).
        const exit = rugged && rugExit ? rugExit : m ? { price: m.priceUsd, reserve: m.reserveUsd } : null;
        const net = exit ? netReturnPct(e, exit.price, exit.reserve) : null;
        if (net === null) {
          missing[h] += 1;
          continue;
        }
        n[h] += 1;
        nets[h].push(net);
        if (net > 0) wins[h] += 1;
        if (rugged) rugs[h] += 1;
        if (ran) runs[h] += 1;
      }
    }
  }
  const horizons: Record<string, HorizonStats> = {};
  for (const h of HORIZONS) {
    horizons[`${h}h`] = {
      n: n[h],
      missing: missing[h],
      medianNetPct: median(nets[h]),
      win: wilson(wins[h], n[h]),
      rug: wilson(rugs[h], n[h]),
      run: wilson(runs[h], n[h]),
      tooEarly: n[h] < TOO_EARLY_N,
    };
  }
  return { entries, horizons };
}

export function evaluateShadow(rows: ShadowRow[], marks: Mark[], nowMs: number): ShadowReport {
  const sorted = [...rows].sort((a, b) => a.cycleAt.localeCompare(b.cycleAt));
  const byKey = new Map(marks.map((m) => [`${m.cycleAt}|${m.pool}|${m.horizonH}`, m] as const));
  const splitIdx = Math.floor(sorted.length / 2);
  const splitAt = sorted.length >= 2 ? sorted[splitIdx].cycleAt : null;
  const tuningRows = splitAt ? sorted.slice(0, splitIdx) : sorted;
  const testRows = splitAt ? sorted.slice(splitIdx) : [];
  const tuning = {} as Record<BasketName, BasketStats>;
  const test = {} as Record<BasketName, BasketStats>;
  for (const b of BASKETS) {
    tuning[b] = statsFor(tuningRows, byKey, b, nowMs);
    test[b] = statsFor(testRows, byKey, b, nowMs);
  }
  const last = sorted[sorted.length - 1];
  return {
    config: last?.config ?? 'dsc-v1',
    configSha256: last?.configSha256 ?? null,
    cycles: sorted.length,
    firstCycle: sorted[0]?.cycleAt ?? null,
    lastCycle: last?.cycleAt ?? null,
    splitAt,
    tuning,
    test,
    stageProof: stageProofs(test),
    method: [
      'Baskets each cycle: Guardian discovery (d2), GeckoTerminal 1h trending top N (gtH1), the live radar by Opportunity (live), and the new radar p4 flags (p4, test mode, from 5 Dec: p4-v1, then p4-v2 from its devnet lock).',
      'New-pair funnel (radar p4, test mode; p4-v2 has no holder-growth gate): its short list (f2), random pools from its universe (rnd), and for each stage (alive, safe, organic) a sample of the tokens it dropped and of those it kept. A stage earns its place only when its dropped tokens rug more than its kept ones at 24h, with the Wilson intervals apart.',
      'Entry at the cycle price of the basket pool; exits read at +1h, +6h and +24h through the CoinGecko API (pools/multi).',
      'Costs on every trade: $100 size, impact size/(reserve/2+size) on entry and exit, 0.25% fee + 0.1% network each way.',
      'Rug and run are spot checks at the marks: rug = price at 20% of entry or less, or reserve down 70%+; run = price 2x or more. A rugged trade exits at the rug mark.',
      'One entry per token per 24h in each basket. Cycles split by time: first half tuning, second half test; only the test half is the result.',
      `Every rate with N and a Wilson 95% interval; under ${TOO_EARLY_N} resolved trades it is too early to call.`,
    ],
  };
}

// ---------------------------------------------------------------- one cycle

export interface ShadowCycleInput {
  cfg: DiscoveryConfig;
  configSha256: string;
  /** The live radar's tokens this cycle (mint, primary pool, Opportunity score and confidence). */
  live: { mint: string; pool: string | null; symbol: string | null; opportunity: number | null; confidence: number | null }[];
  /** Trending bodies already read this cycle, by duration ('5m', '1h', ...), reused at no cost. */
  bodies?: Map<string, unknown>;
  /** Radar p4-v1 (test): this cycle's new p4 flags, one per token. */
  p4?: { mint: string; pool: string | null; symbol: string | null; opportunity: number | null }[];
  /** New-pair funnel baskets (entries in sample order) and how many of each to log. */
  funnel?: { baskets: Partial<Record<FunnelBasketName, BasketEntry[]>>; caps: Partial<Record<FunnelBasketName, number>> };
  /** Cap on pools/multi calls for marks this cycle. */
  maxMarkCalls?: number;
}

/**
 * Funnel baskets: drop tokens already in the same basket in the last
 * 24h (the 24h cooldown, applied at log time so no mark is spent on an
 * entry the report would skip), then keep the first `cap`.
 */
export function freshEntries(rows: ShadowRow[], basket: BasketName, entries: BasketEntry[], cap: number, nowMs: number): BasketEntry[] {
  const recent = new Set<string>();
  for (const r of rows) {
    const t = Date.parse(r.cycleAt);
    if (!Number.isFinite(t) || nowMs - t >= 24 * 3_600_000) continue;
    for (const e of r.baskets[basket] ?? []) recent.add(e.mint);
  }
  const out: BasketEntry[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (out.length >= cap) break;
    if (recent.has(e.mint) || seen.has(e.mint)) continue;
    seen.add(e.mint);
    out.push(e);
  }
  return out;
}

export interface ShadowCycleResult {
  calls: number;
  universe: number;
  passed: number;
  picks: number;
  marks: number;
  lists: { tag: string; n: number }[];
  skipped: string[];
}

async function poolsMulti(client: ShadowClient, pools: string[], at: string): Promise<Map<string, PoolStats>> {
  const body = await client.get(`/onchain/networks/solana/pools/multi/${pools.join(',')}`);
  const out = new Map<string, PoolStats>();
  const data = Array.isArray(rec(body)?.data) ? (rec(body)?.data as unknown[]) : [];
  for (const it of data) {
    const p = parsePoolStats(it, at);
    if (p) out.set(p.address, p);
  }
  return out;
}

export async function runDiscoveryShadow(client: ShadowClient, stateDir: string, nowMs: number, input: ShadowCycleInput): Promise<ShadowCycleResult> {
  const { cfg } = input;
  const at = new Date(nowMs).toISOString();
  const res: ShadowCycleResult = { calls: 0, universe: 0, passed: 0, picks: 0, marks: 0, lists: [], skipped: [] };

  // 1. Universe.
  const lists: Candidate[][] = [];
  for (const d of cfg.trendingDurations) {
    const tag = `trend-${d}`;
    let body = input.bodies?.get(d);
    try {
      if (body === undefined) {
        res.calls += 1;
        body = await client.get('/onchain/networks/solana/trending_pools', { duration: d, page: '1', include: 'base_token,dex' });
        input.bodies?.set(d, body);
      }
      const l = parseCandidateList(body, tag, at);
      lists.push(l);
      res.lists.push({ tag, n: l.length });
    } catch (err) {
      res.skipped.push(`${tag}: ${(err as Error).message.slice(0, 80)}`);
    }
  }
  if (client.tier === 'demo') {
    res.skipped.push('megafilter: needs a paid CoinGecko key');
  } else {
    for (const q of cfg.megafilter) {
      const tag = `mf-${q.name}`;
      try {
        res.calls += 1;
        const body = await client.get('/onchain/pools/megafilter', { ...q.params, page: '1' });
        const l = parseCandidateList(body, tag, at);
        lists.push(l);
        res.lists.push({ tag, n: l.length });
      } catch (err) {
        res.skipped.push(`${tag}: ${(err as Error).message.slice(0, 80)}`);
      }
    }
  }
  const universe = mergeCandidates(lists);
  const { ranked, all, picks } = rankUniverse(universe, cfg, nowMs);
  res.universe = universe.length;
  res.passed = ranked.length;
  res.picks = picks.length;

  // 2. Baselines. GeckoTerminal 1h trending as listed (its own pool).
  const gtList = lists[cfg.trendingDurations.indexOf('1h')] ?? [];
  const gtH1: BasketEntry[] = gtList.slice(0, cfg.picks).map((c) => ({
    mint: c.mint,
    pool: c.pool.address,
    symbol: c.symbol,
    priceUsd: c.pool.priceUsd,
    reserveUsd: c.pool.reserveUsd,
    score: c.sources[0]?.rank ?? null,
  }));
  // Live radar: its tokens with Opportunity and confidence 50+, best first.
  const liveSel = input.live
    .filter((t) => t.pool && t.opportunity !== null && (t.confidence ?? 0) >= 50)
    .sort((a, b) => (b.opportunity ?? 0) - (a.opportunity ?? 0))
    .slice(0, cfg.picks);
  const p4Sel = (input.p4 ?? []).filter((t) => t.pool).slice(0, 30);
  const entryPools = [...new Set([...liveSel.map((t) => t.pool!), ...p4Sel.map((t) => t.pool!)])].slice(0, 30);
  const liveStats = new Map<string, PoolStats>();
  if (entryPools.length > 0) {
    try {
      res.calls += 1;
      for (const [k, v] of await poolsMulti(client, entryPools, at)) liveStats.set(k, v);
    } catch (err) {
      res.skipped.push(`live entry prices: ${(err as Error).message.slice(0, 80)}`);
    }
  }
  const p4: BasketEntry[] = p4Sel.map((t) => {
    const p = liveStats.get(t.pool!);
    return { mint: t.mint, pool: t.pool!, symbol: t.symbol, priceUsd: p?.priceUsd ?? null, reserveUsd: p?.reserveUsd ?? null, score: t.opportunity };
  });
  const live: BasketEntry[] = liveSel.map((t) => {
    const p = liveStats.get(t.pool!);
    return { mint: t.mint, pool: t.pool!, symbol: t.symbol, priceUsd: p?.priceUsd ?? null, reserveUsd: p?.reserveUsd ?? null, score: t.opportunity };
  });
  const d2: BasketEntry[] = picks.map((r) => ({
    mint: r.candidate.mint,
    pool: r.candidate.pool.address,
    symbol: r.candidate.symbol,
    priceUsd: r.candidate.pool.priceUsd,
    reserveUsd: r.candidate.pool.reserveUsd,
    score: r.rank.score,
  }));

  // 3. Marks for earlier cycles.
  const rows = readShadowRows(stateDir);
  const funnelBaskets: Partial<Record<FunnelBasketName, BasketEntry[]>> = {};
  if (input.funnel) {
    for (const b of FUNNEL_BASKETS) {
      const list = input.funnel.baskets[b];
      if (list) funnelBaskets[b] = freshEntries(rows, b, list, input.funnel.caps[b] ?? 8, nowMs);
    }
  }
  const due = dueMarks(rows, readMarks(stateDir), nowMs);
  const pools = [...new Set(due.map((d) => d.pool))];
  const maxCalls = input.maxMarkCalls ?? (input.funnel ? 8 : 4);
  const got = new Map<string, PoolStats>();
  const asked = new Set<string>();
  for (let i = 0; i < pools.length && i / 30 < maxCalls; i += 30) {
    const chunk = pools.slice(i, i + 30);
    try {
      res.calls += 1;
      for (const [k, v] of await poolsMulti(client, chunk, at)) got.set(k, v);
      for (const p of chunk) asked.add(p);
    } catch (err) {
      res.skipped.push(`marks: ${(err as Error).message.slice(0, 80)}`);
    }
  }
  const newMarks: Mark[] = [];
  for (const d of due) {
    // Not asked (cap) or the call failed: left for the next cycle,
    // still inside the grace. Asked but not returned: marked with no
    // price, which counts as missing, never as a rug.
    if (!asked.has(d.pool)) continue;
    const p = got.get(d.pool);
    newMarks.push({ cycleAt: d.cycleAt, pool: d.pool, horizonH: d.horizonH, at, priceUsd: p?.priceUsd ?? null, reserveUsd: p?.reserveUsd ?? null });
  }
  appendJsonl(stateDir, 'marks-', at, newMarks);
  res.marks = newMarks.length;

  // 4. This cycle's row.
  const row: ShadowRow = {
    v: 1,
    cycleAt: at,
    config: cfg.version,
    configSha256: input.configSha256,
    universe: universe.length,
    passed: ranked.length,
    lists: res.lists,
    baskets: { d2, gtH1, live, p4, ...funnelBaskets },
  };
  appendJsonl(stateDir, 'rows-', at, [row]);

  // 5. The ranked universe for the Radar (latest cycle only, display).
  const latest = {
    fetchedAt: at,
    config: cfg.version,
    status: cfg.status,
    lists: res.lists,
    universe: universe.length,
    passed: ranked.length,
    tokens: [...ranked, ...all.filter((r) => !r.rank.pass || r.rank.score === null)]
      .slice(0, 60)
      .map((r) => ({
        mint: r.candidate.mint,
        symbol: r.candidate.symbol,
        name: r.candidate.name,
        imageUrl: r.candidate.imageUrl,
        pool: r.candidate.pool.address,
        dexId: r.candidate.pool.dexId,
        priceUsd: r.candidate.pool.priceUsd,
        reserveUsd: r.candidate.pool.reserveUsd,
        createdAt: r.candidate.pool.createdAt,
        sources: r.candidate.sources,
        traders1h: r.candidate.pool.windows.h1.buyers !== null && r.candidate.pool.windows.h1.sellers !== null ? r.candidate.pool.windows.h1.buyers + r.candidate.pool.windows.h1.sellers : null,
        buyers1h: r.candidate.pool.windows.h1.buyers,
        chg1h: r.candidate.pool.windows.h1.priceChangePct,
        volume1hUsd: r.candidate.pool.windows.h1.volumeUsd,
        pass: r.rank.pass,
        gateFails: r.rank.gateFails,
        score: r.rank.score,
        parts: r.rank.parts,
        completeness: r.rank.completeness,
      })),
  };
  fs.mkdirSync(shadowDir(stateDir), { recursive: true });
  const tmp = path.join(shadowDir(stateDir), 'latest.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify(latest) + '\n');
  fs.renameSync(tmp, path.join(shadowDir(stateDir), 'latest.json'));
  return res;
}

/**
 * What the Radar and the judge Snapshot read: the latest ranked
 * universe (left out when older than 2h) and the shadow report so far.
 */
export function readDiscovery(stateDir: string, nowMs: number = Date.now()): { latest: unknown | null; funnel: unknown | null; report: ShadowReport } {
  // The new-pair funnel's latest cycle (radar p4-v1, test), left out when older than 2h.
  let funnel: unknown | null = null;
  try {
    const f = JSON.parse(fs.readFileSync(path.join(stateDir, 'discovery', 'p4', 'funnel', 'latest.json'), 'utf8')) as { at?: string };
    const t = f.at ? Date.parse(f.at) : NaN;
    if (Number.isFinite(t) && nowMs - t <= 2 * 3_600_000) funnel = f;
  } catch {
    // none yet
  }
  let latest: unknown | null = null;
  try {
    const l = JSON.parse(fs.readFileSync(path.join(shadowDir(stateDir), 'latest.json'), 'utf8')) as { fetchedAt?: string };
    const t = l.fetchedAt ? Date.parse(l.fetchedAt) : NaN;
    if (Number.isFinite(t) && nowMs - t <= 2 * 3_600_000) latest = l;
  } catch {
    // none yet
  }
  return { latest, funnel, report: evaluateShadow(readShadowRows(stateDir), readMarks(stateDir), nowMs) };
}
