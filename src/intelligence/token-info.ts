/**
 * CoinGecko token info (GET /onchain/networks/solana/tokens/{mint}/info,
 * verified live 2026-12-05 with the Analyst key): GeckoTerminal's GT
 * score and its five parts, holder count and top-10 share, developer
 * holding, mint / freeze authority, honeypot flag, socials, categories.
 *
 * Display and explanation only under the locked configs (p2-v2 scores,
 * d1-v2 decisions): nothing here changes a score, a confidence or a
 * verdict. Using it in scoring would need a new versioned config with
 * a changelog and a backtest comparison.
 *
 * Budget: at most MAX_CALLS_PER_CYCLE calls a cycle, trending tokens
 * first, each mint cached for TTL_MS, stored in
 * <stateDir>/token-info.json (pruned after PRUNE_MS).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CoinGeckoClient } from './coingecko';
import { safeImageUrl } from './token-image';

export const MAX_CALLS_PER_CYCLE = 12;
export const TTL_MS = 60 * 60_000;
const PRUNE_MS = 48 * 3600_000;

export interface TokenInfo {
  fetchedAt: string;
  gtScore: number | null;
  gtParts: { pool: number | null; transaction: number | null; creation: number | null; info: number | null; holders: number | null } | null;
  gtVerified: boolean | null;
  holdersCount: number | null;
  top10Pct: number | null;
  devHoldingPct: number | null;
  /** Developer (creator) wallet as CoinGecko reports it. Optional: absent on cache entries written before 5 Dec 2026. */
  devAddress?: string | null;
  mintAuthority: boolean | null;
  freezeAuthority: boolean | null;
  honeypot: 'yes' | 'no' | 'unknown' | null;
  nsfw: boolean | null;
  hasSocials: boolean;
  /** Holder distribution (% of supply) as CoinGecko splits it: top 10, ranks 11-20, ranks 21-40, rest. Absent on older cache entries. */
  holdersDist?: { top10: number | null; p11to20: number | null; p21to40: number | null; rest: number | null } | null;
  /** Links the project lists on CoinGecko (https only, cleaned). Absent on older cache entries. */
  links?: { websites: string[]; twitter: string | null; telegram: string | null; discord: string | null };
  categories: string[];
  imageUrl: string | null;
  /** CoinGecko coin id the token is listed under, if any (p4-v3 look-alike check). Absent on older cache entries. */
  coingeckoCoinId?: string | null;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null);
function num(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}
function yesNo(v: unknown): boolean | null {
  if (v === true || v === 'yes') return true;
  if (v === false || v === 'no') return false;
  return null;
}

/** A Solana address (base58, 32-44 chars), else null. */
function base58(v: unknown): string | null {
  return typeof v === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v) ? v : null;
}

/**
 * Launches per developer wallet among the tokens in the info cache
 * (Guardian's own reads, last 48 hours). A count of what Guardian has
 * seen, never the wallet's full history.
 */
export function devLaunchCounts(cache: Record<string, TokenInfo>): Map<string, number> {
  const out = new Map<string, number>();
  for (const info of Object.values(cache)) {
    const d = info.devAddress;
    if (d) out.set(d, (out.get(d) ?? 0) + 1);
  }
  return out;
}

/** An https URL with a plain host, at most 200 chars; else null. */
function httpsUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 200) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' || u.username || u.password || u.port || !/^[a-z0-9.-]+$/i.test(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}
/** A social handle: letters, digits and underscore only. */
function handle(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const h = v.trim().replace(/^@/, '');
  return /^[A-Za-z0-9_]{1,32}$/.test(h) ? h : null;
}

export function parseTokenInfo(body: unknown, fetchedAt: string): TokenInfo {
  const a = rec(rec(rec(body)?.data)?.attributes) ?? {};
  const parts = rec(a.gt_score_details);
  const holders = rec(a.holders);
  const dist = rec(holders?.distribution_percentage);
  const hp = a.is_honeypot;
  const websites = Array.isArray(a.websites) ? a.websites : [];
  const gtScore = num(a.gt_score);
  return {
    fetchedAt,
    gtScore,
    // A new token answers all-zero parts with a null score: that is
    // "not rated yet", not five zeros.
    gtParts:
      parts && gtScore !== null
        ? { pool: num(parts.pool), transaction: num(parts.transaction), creation: num(parts.creation), info: num(parts.info), holders: num(parts.holders) }
        : null,
    gtVerified: typeof a.gt_verified === 'boolean' ? a.gt_verified : null,
    holdersCount: num(holders?.count),
    top10Pct: num(dist?.top_10),
    devHoldingPct: num(a.developer_holding_percentage),
    devAddress: base58(a.developer_address),
    mintAuthority: yesNo(a.mint_authority),
    freezeAuthority: yesNo(a.freeze_authority),
    honeypot: hp === 'yes' || hp === true ? 'yes' : hp === 'no' || hp === false ? 'no' : hp === 'unknown' ? 'unknown' : null,
    nsfw: typeof a.is_nsfw === 'boolean' ? a.is_nsfw : null,
    hasSocials: Boolean(a.twitter_handle || a.telegram_handle || a.discord_url || websites.length > 0),
    holdersDist: dist
      ? { top10: num(dist.top_10), p11to20: num(dist['11_20']), p21to40: num(dist['21_40']), rest: num(dist.rest) }
      : null,
    links: {
      websites: websites.map(httpsUrl).filter((u): u is string => u !== null).slice(0, 3),
      twitter: handle(a.twitter_handle),
      telegram: handle(a.telegram_handle),
      discord: httpsUrl(a.discord_url),
    },
    categories: (Array.isArray(a.categories) ? a.categories : [])
      .filter((c): c is string => typeof c === 'string')
      .map((c) => c.replace(/[^\p{L}\p{N} .&+-]/gu, '').slice(0, 32))
      .filter(Boolean)
      .slice(0, 4),
    imageUrl: safeImageUrl(a.image_url),
    coingeckoCoinId: typeof a.coingecko_coin_id === 'string' && /^[a-z0-9-]{1,100}$/.test(a.coingecko_coin_id) ? a.coingecko_coin_id : null,
  };
}

export function tokenInfoPath(stateDir: string): string {
  return path.join(stateDir, 'token-info.json');
}

export function readTokenInfo(stateDir: string): Record<string, TokenInfo> {
  try {
    const raw = JSON.parse(fs.readFileSync(tokenInfoPath(stateDir), 'utf8')) as unknown;
    const tokens = rec(rec(raw)?.tokens);
    if (!tokens) return {};
    const out: Record<string, TokenInfo> = {};
    for (const [mint, v] of Object.entries(tokens)) {
      const r = rec(v);
      if (r && typeof r.fetchedAt === 'string') out[mint] = r as unknown as TokenInfo;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Refresh token info for `mints` (already in priority order), skipping
 * any fetched within TTL_MS, at most `maxCalls` calls. Never throws: a
 * failed mint keeps its older entry. Returns the number of calls made.
 */
export async function refreshTokenInfo(
  client: Pick<CoinGeckoClient, 'get'>,
  stateDir: string,
  mints: string[],
  nowMs: number,
  maxCalls: number = MAX_CALLS_PER_CYCLE,
  ttlMs: number = TTL_MS,
): Promise<{ calls: number; updated: number }> {
  const cache = readTokenInfo(stateDir);
  let calls = 0;
  let updated = 0;
  const seen = new Set<string>();
  for (const mint of mints) {
    if (calls >= maxCalls) break;
    if (seen.has(mint) || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) continue;
    seen.add(mint);
    const prev = cache[mint];
    if (prev && nowMs - Date.parse(prev.fetchedAt) < ttlMs) continue;
    calls += 1;
    try {
      const body = await client.get(`/onchain/networks/solana/tokens/${mint}/info`);
      cache[mint] = parseTokenInfo(body, new Date(nowMs).toISOString());
      updated += 1;
    } catch {
      // keep the older entry, if any
    }
  }
  for (const [mint, v] of Object.entries(cache)) {
    if (nowMs - Date.parse(v.fetchedAt) > PRUNE_MS) delete cache[mint];
  }
  fs.mkdirSync(stateDir, { recursive: true });
  const tmp = tokenInfoPath(stateDir) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ source: '/onchain/networks/solana/tokens/{mint}/info', tokens: cache }) + '\n');
  fs.renameSync(tmp, tokenInfoPath(stateDir));
  return { calls, updated };
}

/**
 * Trending over the last 5 minutes (trending_pools?duration=5m, one
 * call a cycle): the mints rising fastest right now, in order. Display
 * only, an early-momentum hint next to the regular trending rank.
 */
export interface Hot5m {
  fetchedAt: string;
  mints: string[];
}

export function hot5mPath(stateDir: string): string {
  return path.join(stateDir, 'trending-5m.json');
}

export function parseHot5m(body: unknown, fetchedAt: string): Hot5m {
  const data = Array.isArray(rec(body)?.data) ? (rec(body)?.data as unknown[]) : [];
  const mints: string[] = [];
  for (const item of data) {
    const id = rec(rec(rec(rec(item)?.relationships)?.base_token)?.data)?.id;
    if (typeof id !== 'string') continue;
    const mint = id.startsWith('solana_') ? id.slice(7) : id;
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint) && !mints.includes(mint)) mints.push(mint);
  }
  return { fetchedAt, mints: mints.slice(0, 20) };
}

export async function refreshHot5m(client: CoinGeckoClient, stateDir: string, nowMs: number): Promise<number> {
  const body = await client.get('/onchain/networks/solana/trending_pools', { duration: '5m', page: '1' });
  const hot = parseHot5m(body, new Date(nowMs).toISOString());
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(hot5mPath(stateDir), JSON.stringify(hot) + '\n');
  return hot.mints.length;
}

export function readHot5m(stateDir: string): Hot5m | null {
  try {
    const r = rec(JSON.parse(fs.readFileSync(hot5mPath(stateDir), 'utf8')));
    if (!r || typeof r.fetchedAt !== 'string' || !Array.isArray(r.mints)) return null;
    return { fetchedAt: r.fetchedAt, mints: r.mints.filter((m): m is string => typeof m === 'string') };
  } catch {
    return null;
  }
}

/**
 * GeckoTerminal's trending lists for 5m, 1h, 6h and 24h
 * (trending_pools?duration=..., one call each a cycle; the bodies are
 * shared with the funnel and discovery, which read the same four lists,
 * so the 24h list costs no extra call). Stored as GeckoTerminal ranks them, with
 * each pool's own numbers, so the Radar can show the same lists a
 * GeckoTerminal user sees and put Guardian's scores next to the tokens
 * it scored. Display only. Also rewrites trending-5m.json (Hot 5m).
 */
export type TrendWindow = 'm5' | 'h1' | 'h6' | 'h24';
export const TREND_WINDOWS: { key: TrendWindow; duration: string }[] = [
  { key: 'm5', duration: '5m' },
  { key: 'h1', duration: '1h' },
  { key: 'h6', duration: '6h' },
  { key: 'h24', duration: '24h' },
];

export interface TrendItem {
  rank: number;
  mint: string;
  pool: string;
  symbol: string | null;
  name: string | null;
  imageUrl: string | null;
  priceUsd: number | null;
  reserveUsd: number | null;
  volumeH24Usd: number | null;
  chg1h: number | null;
  chg24h: number | null;
  createdAt: string | null;
}

export interface TrendList {
  fetchedAt: string;
  items: TrendItem[];
}

export function trendingWindowsPath(stateDir: string): string {
  return path.join(stateDir, 'trending-windows.json');
}

export function parseTrendList(body: unknown, fetchedAt: string): TrendList {
  const root = rec(body);
  const data = Array.isArray(root?.data) ? (root?.data as unknown[]) : [];
  const included = Array.isArray(root?.included) ? (root?.included as unknown[]) : [];
  const byId = new Map<string, Rec>();
  for (const inc of included) {
    const r = rec(inc);
    if (r && typeof r.id === 'string') byId.set(r.id, rec(r.attributes) ?? {});
  }
  const items: TrendItem[] = [];
  const seen = new Set<string>();
  for (const it of data) {
    const r = rec(it);
    const a = rec(r?.attributes) ?? {};
    const id = rec(rec(rec(r?.relationships)?.base_token)?.data)?.id;
    if (typeof id !== 'string') continue;
    const mint = id.startsWith('solana_') ? id.slice(7) : id;
    const pool = typeof a.address === 'string' ? a.address : '';
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint) || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pool) || seen.has(mint)) continue;
    seen.add(mint);
    const b = byId.get(id) ?? {};
    const pc = rec(a.price_change_percentage) ?? {};
    const vol = rec(a.volume_usd) ?? {};
    const created = typeof a.pool_created_at === 'string' && Number.isFinite(Date.parse(a.pool_created_at)) ? new Date(Date.parse(a.pool_created_at)).toISOString() : null;
    items.push({
      rank: items.length + 1,
      mint,
      pool,
      symbol: typeof b.symbol === 'string' ? b.symbol : null,
      name: typeof b.name === 'string' ? b.name : null,
      imageUrl: safeImageUrl(b.image_url),
      priceUsd: num(a.base_token_price_usd),
      reserveUsd: num(a.reserve_in_usd),
      volumeH24Usd: num(vol.h24),
      chg1h: num(pc.h1),
      chg24h: num(pc.h24),
      createdAt: created,
    });
  }
  return { fetchedAt, items: items.slice(0, 20) };
}

export async function refreshTrendingWindows(
  client: CoinGeckoClient,
  stateDir: string,
  nowMs: number,
  /** Receives each list body as read ('5m', '1h', '6h', '24h'), so discovery can reuse it at no extra call. */
  onBody?: (duration: string, body: unknown) => void,
): Promise<{ calls: number; lists: number }> {
  const at = new Date(nowMs).toISOString();
  const out: Partial<Record<TrendWindow, TrendList>> = readTrendingWindows(stateDir);
  let calls = 0;
  let lists = 0;
  for (const w of TREND_WINDOWS) {
    calls += 1;
    try {
      const body = await client.get('/onchain/networks/solana/trending_pools', { duration: w.duration, page: '1', include: 'base_token,dex' });
      onBody?.(w.duration, body);
      out[w.key] = parseTrendList(body, at);
      lists += 1;
      if (w.key === 'm5') {
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(hot5mPath(stateDir), JSON.stringify({ fetchedAt: at, mints: out.m5!.items.map((i) => i.mint) }) + '\n');
      }
    } catch {
      // keep the older list
    }
  }
  fs.mkdirSync(stateDir, { recursive: true });
  const tmp = trendingWindowsPath(stateDir) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ source: '/onchain/networks/solana/trending_pools?duration=5m|1h|6h|24h', lists: out }) + '\n');
  fs.renameSync(tmp, trendingWindowsPath(stateDir));
  return { calls, lists };
}

export function readTrendingWindows(stateDir: string): Partial<Record<TrendWindow, TrendList>> {
  try {
    const lists = rec(rec(JSON.parse(fs.readFileSync(trendingWindowsPath(stateDir), 'utf8')))?.lists) ?? {};
    const out: Partial<Record<TrendWindow, TrendList>> = {};
    for (const w of TREND_WINDOWS) {
      const l = rec(lists[w.key]);
      if (l && typeof l.fetchedAt === 'string' && Array.isArray(l.items)) out[w.key] = l as unknown as TrendList;
    }
    return out;
  } catch {
    return {};
  }
}
