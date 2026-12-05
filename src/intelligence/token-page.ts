/**
 * Token page data (owner 2026-12-05: "token details must match
 * GeckoTerminal, users must trust the numbers"). Everything here comes
 * straight from CoinGecko's onchain API (the same data GeckoTerminal's
 * token page shows), kept per token with the time it was read:
 *
 *  - pool:    the primary pool's market stats — price change and
 *             buys / sells / buyers / sellers / volume for 5m, 1h, 6h
 *             and 24h, liquidity, locked liquidity %, FDV, market cap,
 *             pool age and DEX.
 *             GET /onchain/networks/solana/pools/multi/{pools}
 *             (up to 30 pools in ONE call).
 *  - holders: the top holders list (address, share, label).
 *             GET /onchain/networks/solana/tokens/{mint}/top_holders
 *  - chart:   hourly OHLCV candles of the primary pool (last 48h).
 *             GET /onchain/networks/solana/pools/{pool}/ohlcv/hour
 *
 * GT score with its parts, holder count and distribution, mint/freeze
 * authority, honeypot flag and socials come from token info
 * (token-info.ts). Display and explanation only: nothing here changes
 * a score or a verdict.
 *
 * Budget per cycle: ceil(pools / 30) calls for pool stats (each pool
 * re-read after POOL_TTL_MS), at most `maxHolders` top-holder calls and
 * `maxCharts` chart calls (each re-read after SLOW_TTL_MS). Stored in
 * <stateDir>/token-pages.json, pruned after PRUNE_MS.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CoinGeckoClient } from './coingecko';
import { TOP_HOLDERS_FETCHED } from './fetch';

export const POOL_TTL_MS = 10 * 60_000;
export const SLOW_TTL_MS = 60 * 60_000;
export const MAX_HOLDER_CALLS = 6;
export const MAX_CHART_CALLS = 6;
export const MAX_PAGES = 40;
const PRUNE_MS = 48 * 3600_000;
const MULTI_MAX = 30;

export type Window = 'm5' | 'h1' | 'h6' | 'h24';
export const WINDOWS: Window[] = ['m5', 'h1', 'h6', 'h24'];

export interface WindowStats {
  priceChangePct: number | null;
  buys: number | null;
  sells: number | null;
  buyers: number | null;
  sellers: number | null;
  volumeUsd: number | null;
}

export interface PoolStats {
  fetchedAt: string;
  address: string;
  name: string | null;
  dexId: string | null;
  createdAt: string | null;
  priceUsd: number | null;
  priceNative: number | null;
  reserveUsd: number | null;
  lockedLiquidityPct: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  windows: Record<Window, WindowStats>;
}

export interface TopHolder {
  address: string;
  label: string | null;
  pct: number;
}

export interface HolderList {
  fetchedAt: string;
  lastUpdatedAt: string | null;
  holders: TopHolder[];
}

/** [ts seconds, open, high, low, close, volume USD], oldest first. */
export type Candle = [number, number, number, number, number, number];

export interface Chart {
  fetchedAt: string;
  pool: string;
  timeframe: 'hour';
  candles: Candle[];
}

export interface TokenPage {
  pool: PoolStats | null;
  holders: HolderList | null;
  chart: Chart | null;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null);
function num(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}
function iso(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** Display-safe holder label: letters, digits and a few signs, 40 chars. */
function cleanLabel(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[^\p{L}\p{N} .:&()#_-]/gu, '').trim().slice(0, 40);
  return s.length > 0 ? s : null;
}

/** One pool item of a JSON:API response (pools/multi, trending_pools, tokens/{mint}/pools). */
export function parsePoolStats(item: unknown, fetchedAt: string): PoolStats | null {
  const it = rec(item);
  const a = rec(it?.attributes);
  if (!a) return null;
  const address = str(a.address);
  if (!address || !BASE58.test(address)) return null;
  const pc = rec(a.price_change_percentage) ?? {};
  const tx = rec(a.transactions) ?? {};
  const vol = rec(a.volume_usd) ?? {};
  const windows = {} as Record<Window, WindowStats>;
  for (const w of WINDOWS) {
    const t = rec(tx[w]) ?? {};
    windows[w] = {
      priceChangePct: num(pc[w]),
      buys: num(t.buys),
      sells: num(t.sells),
      buyers: num(t.buyers),
      sellers: num(t.sellers),
      volumeUsd: num(vol[w]),
    };
  }
  const dexId = str(rec(rec(rec(it?.relationships)?.dex)?.data)?.id);
  return {
    fetchedAt,
    address,
    name: str(a.name),
    dexId: dexId && /^[a-z0-9-]{1,40}$/.test(dexId) ? dexId : null,
    createdAt: iso(a.pool_created_at),
    priceUsd: num(a.base_token_price_usd),
    priceNative: num(a.base_token_price_native_currency),
    reserveUsd: num(a.reserve_in_usd),
    lockedLiquidityPct: num(a.locked_liquidity_percentage),
    fdvUsd: num(a.fdv_usd),
    marketCapUsd: num(a.market_cap_usd),
    windows,
  };
}

export function parseTopHolders(body: unknown, fetchedAt: string, keep = 20): HolderList {
  const a = rec(rec(rec(body)?.data)?.attributes) ?? {};
  const raw = Array.isArray(a.holders) ? (a.holders as unknown[]) : [];
  const holders: TopHolder[] = [];
  for (const h of raw) {
    const r = rec(h);
    const address = str(r?.address);
    const pct = num(r?.percentage);
    if (!address || !BASE58.test(address) || pct === null) continue;
    holders.push({ address, label: cleanLabel(r?.label), pct });
  }
  holders.sort((x, y) => y.pct - x.pct);
  return { fetchedAt, lastUpdatedAt: iso(a.last_updated_at), holders: holders.slice(0, keep) };
}

export function parseCandles(body: unknown): Candle[] {
  const a = rec(rec(rec(body)?.data)?.attributes) ?? {};
  const raw = Array.isArray(a.ohlcv_list) ? (a.ohlcv_list as unknown[]) : [];
  const out: Candle[] = [];
  for (const c of raw) {
    if (!Array.isArray(c) || c.length < 6) continue;
    const v = c.slice(0, 6).map(num);
    if (v.some((x) => x === null)) continue;
    out.push(v as Candle);
  }
  return out.sort((x, y) => x[0] - y[0]);
}

export function tokenPagesPath(stateDir: string): string {
  return path.join(stateDir, 'token-pages.json');
}

export function readTokenPages(stateDir: string): Record<string, TokenPage> {
  try {
    const raw = rec(JSON.parse(fs.readFileSync(tokenPagesPath(stateDir), 'utf8')));
    const tokens = rec(raw?.tokens);
    if (!tokens) return {};
    const out: Record<string, TokenPage> = {};
    for (const [mint, v] of Object.entries(tokens)) {
      const r = rec(v);
      if (!r || !BASE58.test(mint)) continue;
      out[mint] = {
        pool: (rec(r.pool) as unknown as PoolStats) ?? null,
        holders: (rec(r.holders) as unknown as HolderList) ?? null,
        chart: (rec(r.chart) as unknown as Chart) ?? null,
      };
    }
    return out;
  } catch {
    return {};
  }
}

const fresh = (at: string | undefined, ttl: number, nowMs: number): boolean =>
  at !== undefined && nowMs - Date.parse(at) < ttl;

/**
 * Refresh the token pages of `entries` (already in priority order:
 * trending first, then flagged). Never throws: a failed call keeps the
 * older data. Returns the number of calls made.
 */
export async function refreshTokenPages(
  client: Pick<CoinGeckoClient, 'get'>,
  stateDir: string,
  entries: { mint: string; pool: string | null }[],
  nowMs: number,
  opts: { maxHolders?: number; maxCharts?: number } = {},
): Promise<{ calls: number; pools: number; holders: number; charts: number }> {
  const cache = readTokenPages(stateDir);
  const now = new Date(nowMs).toISOString();
  const list: { mint: string; pool: string | null }[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (list.length >= MAX_PAGES) break;
    if (seen.has(e.mint) || !BASE58.test(e.mint)) continue;
    seen.add(e.mint);
    list.push({ mint: e.mint, pool: e.pool && BASE58.test(e.pool) ? e.pool : null });
  }
  let calls = 0;
  let pools = 0;
  let holders = 0;
  let charts = 0;
  const page = (mint: string): TokenPage => (cache[mint] ??= { pool: null, holders: null, chart: null });

  // 1. Pool stats, 30 pools per call.
  const due = list.filter((e) => e.pool && !(cache[e.mint]?.pool?.address === e.pool && fresh(cache[e.mint]?.pool?.fetchedAt, POOL_TTL_MS, nowMs)));
  for (let i = 0; i < due.length; i += MULTI_MAX) {
    const chunk = due.slice(i, i + MULTI_MAX);
    calls += 1;
    try {
      const body = await client.get(`/onchain/networks/solana/pools/multi/${chunk.map((e) => e.pool).join(',')}`, { include: 'dex' });
      const items = Array.isArray(rec(body)?.data) ? (rec(body)?.data as unknown[]) : [];
      const byPool = new Map<string, PoolStats>();
      for (const it of items) {
        const p = parsePoolStats(it, now);
        if (p) byPool.set(p.address, p);
      }
      for (const e of chunk) {
        const p = byPool.get(e.pool as string);
        if (p) {
          page(e.mint).pool = p;
          pools += 1;
        }
      }
    } catch {
      // keep the older stats
    }
  }

  // 2. Top holders and 3. hourly chart, slower cadence, capped.
  const maxHolders = opts.maxHolders ?? MAX_HOLDER_CALLS;
  const maxCharts = opts.maxCharts ?? MAX_CHART_CALLS;
  let hCalls = 0;
  let cCalls = 0;
  for (const e of list) {
    if (hCalls < maxHolders && !fresh(cache[e.mint]?.holders?.fetchedAt, SLOW_TTL_MS, nowMs)) {
      hCalls += 1;
      calls += 1;
      try {
        page(e.mint).holders = parseTopHolders(await client.get(`/onchain/networks/solana/tokens/${e.mint}/top_holders`, { holders: String(TOP_HOLDERS_FETCHED) }), now);
        holders += 1;
      } catch {
        // keep the older list
      }
    }
    const c = cache[e.mint]?.chart;
    if (e.pool && cCalls < maxCharts && !(c?.pool === e.pool && fresh(c.fetchedAt, SLOW_TTL_MS, nowMs))) {
      cCalls += 1;
      calls += 1;
      try {
        const body = await client.get(`/onchain/networks/solana/pools/${e.pool}/ohlcv/hour`, { aggregate: '1', limit: '48' });
        page(e.mint).chart = { fetchedAt: now, pool: e.pool, timeframe: 'hour', candles: parseCandles(body) };
        charts += 1;
      } catch {
        // keep the older chart
      }
    }
  }

  for (const [mint, p] of Object.entries(cache)) {
    const newest = Math.max(
      ...[p.pool?.fetchedAt, p.holders?.fetchedAt, p.chart?.fetchedAt].map((t) => (t ? Date.parse(t) : 0)),
    );
    if (nowMs - newest > PRUNE_MS) delete cache[mint];
  }
  fs.mkdirSync(stateDir, { recursive: true });
  const tmp = tokenPagesPath(stateDir) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ sources: ['/onchain/networks/solana/pools/multi/{pools}', '/onchain/networks/solana/tokens/{mint}/top_holders', '/onchain/networks/solana/pools/{pool}/ohlcv/hour'], tokens: cache }) + '\n');
  fs.renameSync(tmp, tokenPagesPath(stateDir));
  return { calls, pools, holders, charts };
}
