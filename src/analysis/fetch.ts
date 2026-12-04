/**
 * Guardian AI v2 — analyze_token fetch pipeline (P0 Stage B1).
 *
 * Baseline: Technical Specification v1.4 §5, §5.1, §5.3 and P0
 * Implementation Plan v1.1 (Stage B1).
 *
 * Fetches the five CoinGecko datasets analyze_token needs, reusing
 * the Radar fetchers WITHOUT modifying them (wrapper, not a fork):
 *  - tokens/{mint} (price, market cap, reserve, volume)
 *  - tokens/{mint}/pools (pool table)
 *  - tokens/{mint}/top_holders (holder distribution)
 *  - tokens/{mint}/holders_chart (7d holder trend)
 *  - pools/{pool}/ohlcv/day (daily candles for the largest pool)
 * trending_pools (discovery) is deliberately NOT fetched:
 * analyze_token works from a mint, not from discovery (§5).
 *
 * Cache + quota (A3): each endpoint is cached as its Fetched<T>
 * (data + fetchedAt + source) under its endpoint path. A cache
 * hit/hit-fallback (AD-28) is used without a live call; a miss
 * fetches live only when the quota guard allows it. The guard is
 * consulted once per call; 'blocked'/'cache-only' means no live
 * fetches at all. Per-source failures never fail the whole fetch:
 * the source is recorded as missing with a reason (HTTP status
 * only, never a response body).
 *
 * This module never signs, never executes, never stores keys. It
 * only reads CoinGecko through the injected client.
 */
import type { CoinGeckoClient } from '../intelligence/coingecko';
import { CoinGeckoError } from '../intelligence/coingecko';
import {
  fetchToken,
  fetchTokenPools,
  fetchTopHolders,
  fetchHoldersChart,
  fetchPoolOhlcv,
  type Fetched,
  type TokenData,
  type PoolData,
  type TopHoldersData,
  type HoldersChartData,
  type OhlcvData,
} from '../intelligence/fetch';
import type { Freshness } from '../intelligence/types';
import { Cache, type CacheKind } from './cache';
import { evaluateFreshness, type DataKind } from './freshness';
import type { QuotaGuard, QuotaDecision } from './quota';

/** The five datasets analyze_token works from (null = not fetched). */
export interface AnalysisDatasets {
  mint: string;
  token: Fetched<TokenData> | null;
  pools: Fetched<PoolData[]> | null;
  holders: Fetched<TopHoldersData> | null;
  chart: Fetched<HoldersChartData> | null;
  ohlcv: Fetched<OhlcvData> | null;
  /** Pool the OHLCV was fetched for (null when OHLCV was skipped). */
  ohlcvPoolAddress: string | null;
  /** Per-source failure labels (HTTP status only, never a body). */
  errors: string[];
  /** Live CoinGecko calls made by this fetch. */
  apiCalls: number;
  /** Endpoints served from cache (no live call). */
  fromCache: string[];
  /** Freshness per source, evaluated at fetch time. */
  freshness: Record<'token' | 'pools' | 'holders' | 'chart' | 'ohlcv', Freshness>;
  /** Quota guard decision for this fetch ('ok' when no guard given). */
  quotaDecision: QuotaDecision;
}

export interface FetchAnalysisOptions {
  cache?: Cache;
  quotaGuard?: QuotaGuard;
  now?: Date;
}

const KIND_BY_SOURCE: Record<'token' | 'pools' | 'holders' | 'chart' | 'ohlcv', { kind: CacheKind; dataKind: DataKind }> = {
  token: { kind: 'price', dataKind: 'price' },
  pools: { kind: 'pool', dataKind: 'pool' },
  holders: { kind: 'holder', dataKind: 'holder' },
  chart: { kind: 'holder', dataKind: 'holder' },
  ohlcv: { kind: 'ohlcv', dataKind: 'ohlcv' },
};

/** Largest pool by reserve (OHLCV target); fallback: first with an address. */
function largestPoolAddress(pools: PoolData[]): string | null {
  const withReserve = pools.filter((p) => p.address !== null && p.reserveUsd !== null);
  if (withReserve.length > 0) {
    return withReserve.reduce((a, b) =>
      (b.reserveUsd as number) > (a.reserveUsd as number) ? b : a,
    ).address;
  }
  return pools.find((p) => p.address !== null)?.address ?? null;
}

function errorLabel(label: string, err: unknown): string {
  if (err instanceof CoinGeckoError) {
    return `${label} failed (status ${err.status === null ? 'network' : err.status})`;
  }
  return `${label} failed`;
}

/**
 * Fetch the five CoinGecko datasets for one mint.
 *
 * The four per-token fetches run in parallel (Promise.allSettled);
 * OHLCV follows for the largest pool. A failed source is recorded
 * in errors and left null — it never aborts the other fetches.
 */
export async function fetchAnalysisData(
  client: CoinGeckoClient,
  mint: string,
  opts: FetchAnalysisOptions = {},
): Promise<AnalysisDatasets> {
  const now = opts.now ?? new Date();
  const cache = opts.cache;
  const errors: string[] = [];
  const fromCache: string[] = [];
  const callsBefore = client.callCount;

  // Quota gate, consulted once (A3). Without a guard, fetching is
  // allowed and the decision is reported as 'ok'.
  let quotaDecision: QuotaDecision = 'ok';
  if (opts.quotaGuard) {
    const check = await opts.quotaGuard.check(now);
    quotaDecision = check.decision;
  }
  const liveAllowed = quotaDecision === 'ok';

  // Read one endpoint from cache (hit/hit-fallback) or fetch it live.
  async function getOrFetch<T>(
    key: 'token' | 'pools' | 'holders' | 'chart' | 'ohlcv',
    endpoint: string,
    fetchFn: () => Promise<Fetched<T>>,
  ): Promise<Fetched<T> | null> {
    if (cache) {
      const hit = cache.get<Fetched<T>>(endpoint, now);
      if (hit.status !== 'miss' && hit.value !== null) {
        fromCache.push(endpoint);
        return hit.value;
      }
    }
    if (!liveAllowed) {
      errors.push(`${key} unavailable (quota ${quotaDecision} — no live fetch)`);
      return null;
    }
    try {
      const fetched = await fetchFn();
      cache?.set(endpoint, fetched, KIND_BY_SOURCE[key].kind, new Date(fetched.fetchedAt));
      return fetched;
    } catch (err) {
      errors.push(errorLabel(key, err));
      return null;
    }
  }

  const tokenSrc = `/onchain/networks/solana/tokens/${mint}`;
  const poolsSrc = `/onchain/networks/solana/tokens/${mint}/pools`;
  const holdersSrc = `/onchain/networks/solana/tokens/${mint}/top_holders`;
  const chartSrc = `/onchain/networks/solana/tokens/${mint}/holders_chart`;

  const [token, pools, holders, chart] = await Promise.all([
    getOrFetch('token', tokenSrc, () => fetchToken(client, mint)),
    getOrFetch('pools', poolsSrc, () => fetchTokenPools(client, mint)),
    getOrFetch('holders', holdersSrc, () => fetchTopHolders(client, mint)),
    getOrFetch('chart', chartSrc, () => fetchHoldersChart(client, mint, 7)),
  ]);

  let ohlcv: Fetched<OhlcvData> | null = null;
  let ohlcvPoolAddress: string | null = null;
  const poolList = pools?.data ?? [];
  const target = largestPoolAddress(poolList);
  if (target) {
    ohlcvPoolAddress = target;
    const ohlcvSrc = `/onchain/networks/solana/pools/${target}/ohlcv/day`;
    ohlcv = await getOrFetch('ohlcv', ohlcvSrc, () => fetchPoolOhlcv(client, target));
  } else {
    errors.push('pool ohlcv skipped (no pool address)');
  }

  const apiCalls = client.callCount - callsBefore;
  if (opts.quotaGuard && apiCalls > 0) {
    await opts.quotaGuard.recordCalls(apiCalls, now);
  }

  const freshnessOf = (
    key: 'token' | 'pools' | 'holders' | 'chart' | 'ohlcv',
    fetched: Fetched<unknown> | null,
  ): Freshness =>
    fetched === null
      ? 'missing'
      : evaluateFreshness(fetched.fetchedAt, KIND_BY_SOURCE[key].dataKind, now);

  return {
    mint,
    token,
    pools,
    holders,
    chart,
    ohlcv,
    ohlcvPoolAddress,
    errors,
    apiCalls,
    fromCache,
    freshness: {
      token: freshnessOf('token', token),
      pools: freshnessOf('pools', pools),
      holders: freshnessOf('holders', holders),
      chart: freshnessOf('chart', chart),
      ohlcv: freshnessOf('ohlcv', ohlcv),
    },
    quotaDecision,
  };
}
