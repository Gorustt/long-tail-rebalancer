/**
 * Meme Radar v0 — CoinGecko fetchers (typed, defensive parsers).
 *
 * Response shapes were verified live 2026-12-02 (Pro API, Analyst key):
 *  - trending_pools: JSON:API {data: [pool], included: [token]};
 *    price changes are STRINGS; base token id is "solana_<mint>".
 *  - tokens/{addr}: attributes carry price/mcap/fdv/total_reserve/
 *    volume h24; price_change_percentage is NULL on the token object
 *    (momentum uses the POOL object's h1/h24 instead).
 *  - tokens/{addr}/pools: same pool attributes as trending_pools.
 *  - top_holders: {data: {attributes: {last_updated_at, holders:
 *    [{rank, address, label, amount, percentage, value}]}}};
 *    percentages are STRINGS; `label` ("Wallet 3") is CoinGecko's
 *    own label — never a risk classification, never used for scoring.
 *  - holders_chart: token_holders_list = [[ISO timestamp, count], …].
 *  - pools/{pool}/ohlcv/day: ohlcv_list = [[unix ts, o, h, l, c, v], …]
 *    in descending time order.
 *
 * Parsers accept only the verified shapes. An unrecognized shape yields
 * missing data (recorded with a reason) — never a fabricated value.
 * Transport failures (4xx/5xx after retries) throw CoinGeckoError and
 * are handled per-token by the pipeline.
 */
import { safeImageUrl } from './token-image';
import { CoinGeckoClient } from './coingecko';

export interface PoolData {
  address: string | null;
  name: string | null;
  /** CoinGecko dex id (from relationships.dex), e.g. 'raydium', 'pumpswap', 'pump-fun', 'meteora-damm-v2'. */
  dexId?: string | null;
  createdAt: string | null;
  /** Base token price in USD (base_token_price_usd). null when the pool object omits it. */
  priceUsd?: number | null;
  reserveUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  priceChangeH1: number | null;
  priceChangeH24: number | null;
  volumeH24: number | null;
  uniqueTradersH24: number | null;
  buysH24: number | null;
  sellsH24: number | null;
  /** Short-window pulse (same pool object, 0 extra calls). Optional so older literals typecheck. */
  priceChangeM5?: number | null;
  buysM5?: number | null;
  sellsM5?: number | null;
  buysH1?: number | null;
  sellsH1?: number | null;
  buyersH1?: number | null;
  sellersH1?: number | null;
}

/**
 * Market pulse of ONE pool (the token's primary pool, same-pool rule):
 * price change 5m/1h/24h and the last hour's buys, sells, buyers and
 * sellers, as CoinGecko reports them on the pool object. Display and
 * explanation only, never a scoring input under p2-v2.
 */
export interface MarketPulse {
  pool: string;
  chg5m: number | null;
  chg1h: number | null;
  chg24h: number | null;
  /** Last 5 minutes' buys and sells (transaction counts). Optional: absent on rows written before 5 Dec 2026. */
  buysM5?: number | null;
  sellsM5?: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  buyersH1: number | null;
  sellersH1: number | null;
}

export function marketPulse(pool: PoolData | null | undefined): MarketPulse | undefined {
  if (!pool || !pool.address) return undefined;
  const m: MarketPulse = {
    pool: pool.address,
    chg5m: pool.priceChangeM5 ?? null,
    chg1h: pool.priceChangeH1 ?? null,
    chg24h: pool.priceChangeH24 ?? null,
    buysM5: pool.buysM5 ?? null,
    sellsM5: pool.sellsM5 ?? null,
    buysH1: pool.buysH1 ?? null,
    sellsH1: pool.sellsH1 ?? null,
    buyersH1: pool.buyersH1 ?? null,
    sellersH1: pool.sellersH1 ?? null,
  };
  const any = Object.entries(m).some(([k, v]) => k !== 'pool' && v !== null);
  return any ? m : undefined;
}

/**
 * One pool trade (verified live 2026-12-05 on the QI pool: 300 rows,
 * attributes carry kind 'buy'/'sell', tx_from_address, volume_in_usd).
 * For a BUY the buyer pays the quote token (SOL) and receives the base
 * token; for a SELL the seller sends the base token. The wallet in
 * tx_from_address is the buyer on a buy and the seller on a sell.
 */
export interface TradeData {
  blockNumber: number | null;
  blockTimestamp: string | null;
  txHash: string | null;
  txFromAddress: string | null;
  kind: 'buy' | 'sell' | null;
  fromTokenAddress: string | null;
  toTokenAddress: string | null;
  fromTokenAmount: number | null;
  toTokenAmount: number | null;
  priceFromUsd: number | null;
  priceToUsd: number | null;
  volumeUsd: number | null;
  /** CoinGecko's is_anomalous flag — present only on pages fetched with include_anomalous=true. */
  isAnomalous?: boolean | null;
}

export interface TrendingCandidate {
  mint: string;
  symbol: string | null;
  name: string | null;
  /** The trending pool this token was discovered from. */
  discoveryPool: PoolData;
  /** Which discovery source provided the retained pool. Set by the fetcher. */
  discoverySource: 'trending_pools' | 'new_pools';
  /**
   * Receipt time of the fetch that provided the retained pool.
   * Set at merge in discoverCandidates (per-pool fetchedAt is carried
   * via a local map there — PoolData has no fetchedAt field, v1.3 R-10).
   * Null before merge.
   */
  discoveryFetchedAt: string | null;
  /** Address of the retained pool (same as discoveryPool.address). Set at merge. */
  discoveryPoolAddress: string | null;
  /** True when the mint also appears in the other discovery source. Set at merge. */
  alsoInOtherSource: boolean;
  /**
   * 1-based position in the trending_pools response (owner 2026-12-05:
   * trending is "today's news" — the rank is recorded in the universe
   * log and on the snapshot row, and the top 10 go to the 30-min tier
   * in the Dec 6 tiered schedule). null for new_pools-sourced tokens
   * and when unknown. Set by the fetcher, carried through the merge.
   */
  trendingRank?: number | null;
  /** Token logo from the included token object (sanitized), display only. */
  imageUrl?: string | null;
  /**
   * Phase 1: the discovery receipt time of this poll (per-poll value).
   * Cross-poll retention is Phase 2 (checkpoint) — until then this is
   * NOT a retained first-seen across polls, only this poll's receipt.
   * Set at merge. Null before merge.
   */
  firstSeenAt: string | null;
}

export interface TokenData {
  address: string | null;
  name: string | null;
  symbol: string | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  totalReserveUsd: number | null;
  volumeH24: number | null;
  /**
   * Launchpad (pump.fun) details, when the token is a launchpad token.
   * null when the response carries no launchpad_details. The bonding-curve
   * phase rule (verified 2026-12-05): completed == false (graduation < 100%)
   * means the token is still on the bonding curve; completed == true means
   * it migrated, and migratedPoolAddress is the destination pool.
   */
  launchpad?: {
    completed: boolean | null;
    graduationPct: number | null;
    migratedPoolAddress: string | null;
  } | null;
}

export interface TopHoldersData {
  /** The first 10 holders exactly as CoinGecko ranks them (what the locked scores read). */
  holders: { address: string; percentage: number }[];
  /**
   * The same ranking out to TOP_HOLDERS_FETCHED (20), with GeckoTerminal's label
   * ("LP" for the pool). Shadow data only: CoinGecko returns 10 holders by default,
   * so once the pool is left out the locked "top 10" really sums 8 or 9 wallets.
   * Logged beside the locked value until a versioned rule decides to use it.
   */
  extended?: { address: string; percentage: number; label: string | null }[];
  lastUpdatedAt: string | null;
}

/** Holders asked for per top_holders call (docs: default 10, Solana max 40; same call cost). */
export const TOP_HOLDERS_FETCHED = 20;

export interface HoldersChartData {
  points: { timestamp: string; count: number }[];
}

export interface OhlcvCandle {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface OhlcvData {
  candles: OhlcvCandle[];
}

export interface Fetched<T> {
  data: T;
  fetchedAt: string;
  source: string;
}

/** Parse a number or a numeric string; anything else → null. */
export function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function iso(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : v;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

export function parsePoolAttributes(a: unknown): PoolData {
  const r = asRecord(a) ?? {};
  const pc = asRecord(r.price_change_percentage) ?? {};
  const tx = asRecord(r.transactions) ?? {};
  const h24 = asRecord(tx.h24) ?? {};
  const h1 = asRecord(tx.h1) ?? {};
  const m5 = asRecord(tx.m5) ?? {};
  const vol = asRecord(r.volume_usd) ?? {};
  return {
    address: str(r.address),
    name: str(r.name),
    dexId: null,
    createdAt: iso(r.pool_created_at),
    priceUsd: num(r.base_token_price_usd),
    reserveUsd: num(r.reserve_in_usd),
    marketCapUsd: num(r.market_cap_usd),
    fdvUsd: num(r.fdv_usd),
    priceChangeH1: num(pc.h1),
    priceChangeH24: num(pc.h24),
    volumeH24: num(vol.h24),
    uniqueTradersH24: num(h24.unique_traders),
    buysH24: num(h24.buys),
    sellsH24: num(h24.sells),
    priceChangeM5: num(pc.m5),
    buysM5: num(m5.buys),
    sellsM5: num(m5.sells),
    buysH1: num(h1.buys),
    sellsH1: num(h1.sells),
    buyersH1: num(h1.buyers),
    sellersH1: num(h1.sellers),
  };
}

export function parseTradeAttributes(a: unknown): TradeData {
  const r = asRecord(a) ?? {};
  const kind = str(r.kind);
  return {
    blockNumber: num(r.block_number),
    blockTimestamp: iso(r.block_timestamp),
    txHash: str(r.tx_hash),
    txFromAddress: str(r.tx_from_address),
    kind: kind === 'buy' || kind === 'sell' ? kind : null,
    fromTokenAddress: str(r.from_token_address),
    toTokenAddress: str(r.to_token_address),
    fromTokenAmount: num(r.from_token_amount),
    toTokenAmount: num(r.to_token_amount),
    priceFromUsd: num(r.price_from_in_usd),
    priceToUsd: num(r.price_to_in_usd),
    volumeUsd: num(r.volume_in_usd),
    ...(typeof r.is_anomalous === 'boolean' ? { isAnomalous: r.is_anomalous } : {}),
  };
}

export function parseTradeItems(body: unknown): TradeData[] {
  const items = Array.isArray(asRecord(body)?.data) ? (asRecord(body)?.data as unknown[]) : [];
  return items
    .map((it) => parseTradeAttributes(asRecord(it)?.attributes))
    .filter((t) => t.txHash !== null || t.blockTimestamp !== null);
}

function mintFromTokenId(id: unknown): string | null {
  if (typeof id !== 'string') return null;
  return id.startsWith('solana_') ? id.slice('solana_'.length) : id;
}

export async function fetchTrendingPools(
  client: CoinGeckoClient,
): Promise<Fetched<TrendingCandidate[]>> {
  const source = '/onchain/networks/solana/trending_pools';
  const body = await client.get(source, { include: 'base_token', page: '1' });
  const fetchedAt = new Date().toISOString();
  const root = asRecord(body);
  const items = Array.isArray(root?.data) ? (root.data as unknown[]) : [];
  const included = Array.isArray(root?.included) ? (root.included as unknown[]) : [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const inc of included) {
    const rec = asRecord(inc);
    if (rec && typeof rec.id === 'string') byId.set(rec.id, rec);
  }
  const out: TrendingCandidate[] = [];
  for (let i = 0; i < items.length; i++) {
    const rec = asRecord(items[i]);
    if (!rec) continue;
    const pool = parsePoolAttributes(rec.attributes);
    const rel = asRecord(rec.relationships) ?? {};
    const base = asRecord(asRecord(rel.base_token)?.data) ?? {};
    const mint = mintFromTokenId(base.id);
    if (!mint || !pool.address) continue;
    const incAttrs = asRecord(byId.get(base.id as string)?.attributes) ?? {};
    let symbol = str(incAttrs.symbol);
    let name = str(incAttrs.name);
    if (!symbol && pool.name) {
      // Fallback only: pool name is "SYMBOL / QUOTE".
      const first = pool.name.split(' / ')[0]?.trim();
      if (first) symbol = first;
    }
    if (!name) name = symbol;
    out.push({
      mint,
      symbol,
      name,
      discoveryPool: pool,
      discoverySource: 'trending_pools',
      discoveryFetchedAt: null, // set at merge (discoverCandidates)
      discoveryPoolAddress: pool.address,
      alsoInOtherSource: false, // set at merge
      trendingRank: i + 1, // 1-based position in the trending response
      imageUrl: safeImageUrl(incAttrs.image_url),
      firstSeenAt: null, // set at merge
    });
  }
  return { data: out, fetchedAt, source };
}

/**
 * Fetch one page of new pools (MVP-P0-1, v1.1 §3.1). Mirrors
 * fetchTrendingPools line by line — not a rewrite.
 *
 * Endpoint: GET /onchain/networks/solana/new_pools, params
 * { include: 'base_token', page } (default '1'). The cross-network
 * form (/onchain/networks/new_pools) is NOT used — the Radar is
 * Solana-only (hackathon edition).
 *
 * One page per call. The fetcher does NOT loop pagination — the loop
 * lives in discoverCandidates (radar.ts), so each page is one
 * countable credit. The fetcher does NOT assume response order.
 * relationships.dex is ignored (not used in scoring, v1.1 §3.1).
 */
export async function fetchNewPools(
  client: CoinGeckoClient,
  opts?: { page?: string },
): Promise<Fetched<TrendingCandidate[]>> {
  const source = '/onchain/networks/solana/new_pools';
  const page = opts?.page ?? '1';
  const body = await client.get(source, { include: 'base_token', page });
  const fetchedAt = new Date().toISOString();
  const root = asRecord(body);
  const items = Array.isArray(root?.data) ? (root.data as unknown[]) : [];
  const included = Array.isArray(root?.included) ? (root.included as unknown[]) : [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const inc of included) {
    const rec = asRecord(inc);
    if (rec && typeof rec.id === 'string') byId.set(rec.id, rec);
  }
  const out: TrendingCandidate[] = [];
  for (const item of items) {
    const rec = asRecord(item);
    if (!rec) continue;
    const pool = parsePoolAttributes(rec.attributes);
    const rel = asRecord(rec.relationships) ?? {};
    const base = asRecord(asRecord(rel.base_token)?.data) ?? {};
    const mint = mintFromTokenId(base.id);
    if (!mint || !pool.address) continue;
    const incAttrs = asRecord(byId.get(base.id as string)?.attributes) ?? {};
    let symbol = str(incAttrs.symbol);
    let name = str(incAttrs.name);
    if (!symbol && pool.name) {
      // Fallback only: pool name is "SYMBOL / QUOTE".
      const first = pool.name.split(' / ')[0]?.trim();
      if (first) symbol = first;
    }
    if (!name) name = symbol;
    out.push({
      mint,
      symbol,
      name,
      discoveryPool: pool,
      discoverySource: 'new_pools',
      discoveryFetchedAt: null, // set at merge (discoverCandidates)
      discoveryPoolAddress: pool.address,
      alsoInOtherSource: false, // set at merge
      trendingRank: null, // new pools are not trending-ranked
      imageUrl: safeImageUrl(incAttrs.image_url),
      firstSeenAt: null, // set at merge
    });
  }
  return { data: out, fetchedAt, source };
}

/** P2-4: resolve a token's pools, newest first. */

export async function fetchToken(
  client: CoinGeckoClient,
  mint: string,
): Promise<Fetched<TokenData>> {
  const source = `/onchain/networks/solana/tokens/${mint}`;
  const body = await client.get(source);
  const fetchedAt = new Date().toISOString();
  const attrs = asRecord(asRecord(body)?.data) !== null
    ? asRecord((asRecord(body)?.data as Record<string, unknown>).attributes)
    : null;
  const a = attrs ?? {};
  const vol = asRecord(a.volume_usd) ?? {};
  const launch = asRecord(a.launchpad_details);
  return {
    data: {
      address: str(a.address),
      name: str(a.name),
      symbol: str(a.symbol),
      priceUsd: num(a.price_usd),
      marketCapUsd: num(a.market_cap_usd),
      fdvUsd: num(a.fdv_usd),
      totalReserveUsd: num(a.total_reserve_in_usd),
      volumeH24: num(vol.h24),
      launchpad:
        launch === null
          ? null
          : {
              completed: typeof launch.completed === 'boolean' ? launch.completed : null,
              graduationPct: num(launch.graduation_percentage),
              migratedPoolAddress: str(launch.migrated_destination_pool_address),
            },
    },
    fetchedAt,
    source,
  };
}

export async function fetchTokenPools(
  client: CoinGeckoClient,
  mint: string,
): Promise<Fetched<PoolData[]>> {
  const source = `/onchain/networks/solana/tokens/${mint}/pools`;
  const body = await client.get(source);
  const fetchedAt = new Date().toISOString();
  const items = Array.isArray(asRecord(body)?.data)
    ? (asRecord(body)?.data as unknown[])
    : [];
  const pools = items
    .map((it) => {
      const pool = parsePoolAttributes(asRecord(it)?.attributes);
      // Dex id lives in relationships.dex.data.id, not in attributes.
      const dex = asRecord(asRecord(asRecord(it)?.relationships)?.dex)?.data;
      pool.dexId = str(asRecord(dex)?.id);
      return pool;
    })
    .filter((p) => p.address !== null);
  return { data: pools, fetchedAt, source };
}

export async function fetchTopHolders(
  client: CoinGeckoClient,
  mint: string,
): Promise<Fetched<TopHoldersData>> {
  const source = `/onchain/networks/solana/tokens/${mint}/top_holders`;
  const body = await client.get(source, { holders: String(TOP_HOLDERS_FETCHED) });
  const fetchedAt = new Date().toISOString();
  const attrs = asRecord(asRecord(asRecord(body)?.data)?.attributes) ?? {};
  const raw = Array.isArray(attrs.holders) ? (attrs.holders as unknown[]) : [];
  const extended: { address: string; percentage: number; label: string | null }[] = [];
  for (const h of raw) {
    const rec = asRecord(h);
    if (!rec) continue;
    const address = str(rec.address);
    const percentage = num(rec.percentage);
    if (address && percentage !== null) extended.push({ address, percentage, label: str(rec.label) });
  }
  // Locked scores read the first 10 only, exactly as before the call asked for 20.
  const holders = extended.slice(0, 10).map((h) => ({ address: h.address, percentage: h.percentage }));
  return {
    data: { holders, extended, lastUpdatedAt: iso(attrs.last_updated_at) },
    fetchedAt,
    source,
  };
}

export async function fetchHoldersChart(
  client: CoinGeckoClient,
  mint: string,
  days = 7,
): Promise<Fetched<HoldersChartData>> {
  const source = `/onchain/networks/solana/tokens/${mint}/holders_chart`;
  const body = await client.get(source, { days: String(days) });
  const fetchedAt = new Date().toISOString();
  return { data: parseHoldersChart(body), fetchedAt, source };
}

/** holders_chart body -> points oldest first (unknown shapes give no points). */
export function parseHoldersChart(body: unknown): HoldersChartData {
  const attrs = asRecord(asRecord(asRecord(body)?.data)?.attributes) ?? {};
  const raw = Array.isArray(attrs.token_holders_list)
    ? (attrs.token_holders_list as unknown[])
    : [];
  const points: { timestamp: string; count: number }[] = [];
  for (const p of raw) {
    if (!Array.isArray(p) || p.length < 2) continue;
    const timestamp = iso(p[0]);
    const count = num(p[1]);
    if (timestamp && count !== null) points.push({ timestamp, count });
  }
  points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return { points };
}

export async function fetchPoolOhlcv(
  client: CoinGeckoClient,
  poolAddress: string,
  opts: { timeframe?: 'day' | 'hour' | 'minute'; aggregate?: number; limit?: number } = {},
): Promise<Fetched<OhlcvData>> {
  const timeframe = opts.timeframe ?? 'day';
  const aggregate = opts.aggregate ?? 1;
  const limit = opts.limit ?? 5;
  const source = `/onchain/networks/solana/pools/${poolAddress}/ohlcv/${timeframe}`;
  const body = await client.get(source, { aggregate: String(aggregate), limit: String(limit) });
  const fetchedAt = new Date().toISOString();
  const attrs = asRecord(asRecord(asRecord(body)?.data)?.attributes) ?? {};
  const raw = Array.isArray(attrs.ohlcv_list) ? (attrs.ohlcv_list as unknown[]) : [];
  const candles: OhlcvCandle[] = [];
  for (const c of raw) {
    if (!Array.isArray(c) || c.length < 6) continue;
    const ts = num(c[0]);
    const open = num(c[1]);
    const high = num(c[2]);
    const low = num(c[3]);
    const close = num(c[4]);
    const volume = num(c[5]);
    if (ts !== null && open !== null && high !== null && low !== null && close !== null && volume !== null) {
      candles.push({ ts, open, high, low, close, volume });
    }
  }
  candles.sort((a, b) => b.ts - a.ts);
  return { data: { candles }, fetchedAt, source };
}

/**
 * Latest pool trades, one page (300 rows — the P2-2 rule: one page per
 * token per cycle). Used for the Opportunity inputs (unique buyers,
 * buy/sell ratio) and the tx trend. Verified live 2026-12-05.
 *
 * Endpoint: GET /onchain/networks/solana/pools/{pool}/trades.
 */
export async function fetchPoolTrades(
  client: CoinGeckoClient,
  poolAddress: string,
): Promise<Fetched<TradeData[]>> {
  const source = `/onchain/networks/solana/pools/${poolAddress}/trades`;
  const body = await client.get(source);
  const fetchedAt = new Date().toISOString();
  return { data: parseTradeItems(body), fetchedAt, source };
}

/**
 * Real Volume rv1 raw compare: the same latest-trades page WITH the
 * trades CoinGecko marks anomalous (include_anomalous=true), so the
 * dashboard can show how much CoinGecko's own filter already removed.
 * One extra call; the CLI caps it per cycle (config/real-volume.json).
 */
export async function fetchPoolTradesRaw(
  client: CoinGeckoClient,
  poolAddress: string,
): Promise<Fetched<TradeData[]>> {
  const source = `/onchain/networks/solana/pools/${poolAddress}/trades?include_anomalous=true`;
  const body = await client.get(`/onchain/networks/solana/pools/${poolAddress}/trades`, { include_anomalous: 'true' });
  const fetchedAt = new Date().toISOString();
  return { data: parseTradeItems(body), fetchedAt, source };
}

/**
 * Trades in a time window (first page, up to 100 rows — enough for the
 * first-5-minutes features). The range endpoint takes `from`/`to` as
 * ISO datetimes in the form YYYY-MM-DDTHH:MM (no seconds, no Z — the
 * API answers 400 otherwise; probed live 2026-12-05).
 *
 * Endpoint: GET /onchain/networks/solana/pools/{pool}/trades/range.
 */
export async function fetchPoolTradesRange(
  client: CoinGeckoClient,
  poolAddress: string,
  fromIsoMinute: string,
  toIsoMinute: string,
): Promise<Fetched<TradeData[]>> {
  const source = `/onchain/networks/solana/pools/${poolAddress}/trades/range`;
  const body = await client.get(source, { from: fromIsoMinute, to: toIsoMinute });
  const fetchedAt = new Date().toISOString();
  return { data: parseTradeItems(body), fetchedAt, source };
}

/** Format an ISO timestamp as YYYY-MM-DDTHH:MM (the trades/range parameter form). */
export function toRangeMinute(isoTs: string): string {
  return isoTs.slice(0, 16);
}
