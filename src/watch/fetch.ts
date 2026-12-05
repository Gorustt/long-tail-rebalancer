/**
 * Guardian Watch — CoinGecko onchain reads for one held token.
 *
 * Fast reads every check (2 calls):
 *   GET /onchain/networks/solana/tokens/{mint}/pools  → primary pool
 *       (largest reserve where the token is the BASE token), price,
 *       liquidity, price change 5m / 15m / 1h.
 *   GET /onchain/networks/solana/pools/{pool}/trades  → recent trades
 *       (who sold, how much).
 * Slow reads, cached for `slowRefreshMinutes` (Analyst plan):
 *   GET /onchain/networks/solana/tokens/{mint}/info        → holders,
 *       top-10 share, developer holding/address, mint/freeze
 *       authority, honeypot flag.
 *   GET /onchain/networks/solana/tokens/{mint}/top_holders → top-10
 *       holder addresses (to recognise a whale's sell in the trades).
 *
 * Parsers accept only the expected shapes; anything else is missing
 * data (null), never a made-up value. A failed call leaves its fields
 * null and the rules mark that family "not checked".
 */
import { CoinGeckoClient } from '../intelligence/coingecko';
import { parseTradeAttributes, num } from '../intelligence/fetch';
import { WatchObservation, WatchTrade } from './rules';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function isMint(v: unknown): v is string {
  return typeof v === 'string' && MINT_RE.test(v);
}

export interface PrimaryPool {
  address: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  priceChange5mPct: number | null;
  priceChange15mPct: number | null;
  priceChange1hPct: number | null;
  symbol: string | null;
}

/** Pick the largest-reserve pool where `mint` is the base token (prices in the pool object are the base token's). */
export function parsePrimaryPool(body: unknown, mint: string): PrimaryPool | null {
  const items = Array.isArray(rec(body)?.data) ? (rec(body)?.data as unknown[]) : [];
  let best: PrimaryPool | null = null;
  for (const it of items) {
    const r = rec(it);
    const a = rec(r?.attributes);
    if (!a) continue;
    const baseId = str(rec(rec(rec(r?.relationships)?.base_token)?.data)?.id);
    if (baseId !== null && baseId !== `solana_${mint}`) continue;
    const address = str(a.address);
    if (address === null) continue;
    const pc = rec(a.price_change_percentage) ?? {};
    const pool: PrimaryPool = {
      address,
      priceUsd: num(a.base_token_price_usd),
      liquidityUsd: num(a.reserve_in_usd),
      priceChange5mPct: num(pc.m5),
      priceChange15mPct: num(pc.m15),
      priceChange1hPct: num(pc.h1),
      symbol: (() => {
        const name = str(a.name);
        return name === null ? null : name.split('/')[0].trim().slice(0, 24) || null;
      })(),
    };
    if (best === null || (pool.liquidityUsd ?? -1) > (best.liquidityUsd ?? -1)) best = pool;
  }
  return best;
}

export function parseTrades(body: unknown): WatchTrade[] {
  const items = Array.isArray(rec(body)?.data) ? (rec(body)?.data as unknown[]) : [];
  const out: WatchTrade[] = [];
  for (const it of items) {
    const t = parseTradeAttributes(rec(it)?.attributes);
    if (t.kind === null || t.blockTimestamp === null || t.volumeUsd === null) continue;
    out.push({ ts: t.blockTimestamp, kind: t.kind, wallet: t.txFromAddress, volumeUsd: t.volumeUsd });
  }
  return out;
}

export interface SlowInfo {
  fetchedAt: string;
  devAddress: string | null;
  devHoldingPct: number | null;
  top10Pct: number | null;
  holders: number | null;
  isHoneypot: boolean | null;
  freezeAuthoritySet: boolean | null;
  mintAuthoritySet: boolean | null;
  topHolders: string[] | null;
}

function yesNo(v: unknown): boolean | null {
  if (v === true || v === 'yes') return true;
  if (v === false || v === 'no') return false;
  return null;
}

/** /tokens/{mint}/info attributes (shape verified live 2026-12-05 by the API probe). */
export function parseInfo(body: unknown): Omit<SlowInfo, 'fetchedAt' | 'topHolders'> {
  const a = rec(rec(rec(body)?.data)?.attributes) ?? {};
  const holders = rec(a.holders);
  const dist = rec(holders?.distribution_percentage);
  const dev = str(a.developer_address);
  return {
    devAddress: dev !== null && isMint(dev) ? dev : null,
    devHoldingPct: num(a.developer_holding_percentage),
    top10Pct: num(dist?.top_10),
    holders: num(holders?.count),
    isHoneypot: yesNo(a.is_honeypot),
    freezeAuthoritySet: yesNo(a.freeze_authority),
    mintAuthoritySet: yesNo(a.mint_authority),
  };
}

export function parseTopHolderAddresses(body: unknown): string[] {
  const a = rec(rec(rec(body)?.data)?.attributes) ?? {};
  const raw = Array.isArray(a.holders) ? (a.holders as unknown[]) : [];
  const out: string[] = [];
  for (const h of raw) {
    const addr = str(rec(h)?.address);
    if (addr !== null && isMint(addr)) out.push(addr);
    if (out.length >= 10) break;
  }
  return out;
}

export interface FetchResult {
  obs: WatchObservation;
  slow: SlowInfo | null;
  calls: number;
  errors: string[];
}

/**
 * Read one token. `cachedSlow` is reused when younger than
 * `slowRefreshMs`; `allowSlow` false skips the slow reads (budget).
 */
export async function fetchWatchObservation(
  client: CoinGeckoClient,
  mint: string,
  nowIso: string,
  opts: { cachedSlow: SlowInfo | null; slowRefreshMs: number; allowSlow: boolean },
): Promise<FetchResult> {
  const errors: string[] = [];
  let calls = 0;
  let pool: PrimaryPool | null = null;
  calls += 1;
  try {
    pool = parsePrimaryPool(await client.get(`/onchain/networks/solana/tokens/${mint}/pools`), mint);
  } catch (e) {
    errors.push(`pools: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
  }
  let trades: WatchTrade[] | null = null;
  if (pool !== null) {
    calls += 1;
    try {
      trades = parseTrades(await client.get(`/onchain/networks/solana/pools/${pool.address}/trades`));
    } catch (e) {
      errors.push(`trades: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
    }
  }
  let slow = opts.cachedSlow;
  const nowMs = Date.parse(nowIso);
  const stale = slow === null || !(nowMs - Date.parse(slow.fetchedAt) < opts.slowRefreshMs);
  if (stale && opts.allowSlow) {
    let info: Omit<SlowInfo, 'fetchedAt' | 'topHolders'> | null = null;
    let top: string[] | null = null;
    calls += 1;
    try {
      info = parseInfo(await client.get(`/onchain/networks/solana/tokens/${mint}/info`));
    } catch (e) {
      errors.push(`info: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
    }
    calls += 1;
    try {
      top = parseTopHolderAddresses(await client.get(`/onchain/networks/solana/tokens/${mint}/top_holders`));
    } catch (e) {
      errors.push(`top_holders: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
    }
    if (info !== null || top !== null) {
      slow = {
        fetchedAt: nowIso,
        devAddress: info?.devAddress ?? slow?.devAddress ?? null,
        devHoldingPct: info?.devHoldingPct ?? null,
        top10Pct: info?.top10Pct ?? null,
        holders: info?.holders ?? null,
        isHoneypot: info?.isHoneypot ?? null,
        freezeAuthoritySet: info?.freezeAuthoritySet ?? null,
        mintAuthoritySet: info?.mintAuthoritySet ?? null,
        topHolders: top ?? slow?.topHolders ?? null,
      };
    }
  }
  // Slow values only count as "new" on the check that fetched them;
  // a cached value is still shown but compared only once.
  const freshSlow = slow !== null && slow.fetchedAt === nowIso;
  const obs: WatchObservation = {
    ts: nowIso,
    mint,
    symbol: pool?.symbol ?? null,
    pool: pool?.address ?? null,
    priceUsd: pool?.priceUsd ?? null,
    liquidityUsd: pool?.liquidityUsd ?? null,
    priceChange5mPct: pool?.priceChange5mPct ?? null,
    priceChange15mPct: pool?.priceChange15mPct ?? null,
    priceChange1hPct: pool?.priceChange1hPct ?? null,
    trades,
    devAddress: slow?.devAddress ?? null,
    devHoldingPct: freshSlow ? slow!.devHoldingPct : null,
    topHolders: slow?.topHolders ?? null,
    top10Pct: freshSlow ? slow!.top10Pct : null,
    holders: freshSlow ? slow!.holders : null,
    isHoneypot: slow?.isHoneypot ?? null,
    freezeAuthoritySet: slow?.freezeAuthoritySet ?? null,
    mintAuthoritySet: slow?.mintAuthoritySet ?? null,
  };
  return { obs, slow, calls, errors };
}
