/**
 * Meme Radar v0 — pipeline: discovery → fetch → screen → score → rank.
 *
 * Pure orchestration over the CoinGecko client (injectable for tests —
 * the test suite runs this with a stub transport and no network).
 *
 * Per-token fetch failures never fail the whole run: the token is
 * recorded in screenedOut with the reason (HTTP status only, never a
 * response body). The run fails only when discovery fails or when zero
 * tokens can be scored.
 *
 * Call budget (MVP-P0-1): 1 trending_pools + 1–5 new_pools discovery
 * calls + 5 calls per distinct token (token, pools, top_holders,
 * holders_chart, ohlcv on the largest pool). trades/range is
 * deliberately NOT fetched in v0 — no v0 component consumes it
 * (net flow is Topic/S4 work).
 *
 * P2-4 adds one latest-trades call per scored token (the Opportunity
 * inputs: unique buyers, buy/sell ratio, tx trend) and, while a token
 * is young (bonding curve or age < 1h) and its first 5 minutes are
 * still fresh (pool age < 10 min), one trades/range call for those
 * first 5 minutes (arXiv 2608.20271).
 */
import { applySafetyScreen, screenContextFor } from './safety-screen';
import { readTokenInfo, refreshTokenInfo } from './token-info';
import { pickRecheck, readRecentSnapshotRows } from './recheck';
import { CoinGeckoClient, CoinGeckoError } from './coingecko';
import { QuotaGuard, QuotaCheck, isOverSlowCeiling } from '../analysis/quota';
import {
  applyDiscoveryToCheckpoint,
  emptyCheckpoint,
  writeCheckpoint,
  CheckpointV3,
  MintSighting,
} from './discovery-checkpoint';
import {
  fetchTrendingPools,
  fetchNewPools,
  fetchToken,
  fetchTokenPools,
  fetchTopHolders,
  fetchHoldersChart,
  fetchPoolOhlcv,
  fetchPoolTrades,
  fetchPoolTradesRange,
  toRangeMinute,
  Fetched,
  PoolData,
  TrendingCandidate, marketPulse } from './fetch';
import { computeTradeFeatures, TradeFeatures, type TradesPage } from './trades';
import { readSnapshotHistory, SnapshotRow } from './snapshots';
import { evaluateFlagsForToken, EarlyTradeSummary, FlagRow } from './flags';
import {
  CyclePayload,
  HISTORY_CHAIN_ID,
  HISTORY_SCHEMA_VERSION,
  HistoryComponentResult,
  ObservationRecord,
  SCORER_VERSION,
  ScoreRecord,
} from './history';
import {
  ComponentResult,
  DroppedCandidate,
  RadarSnapshot,
  ScoredToken,
  ScreenedOut,
  ev,
} from './types';
import {
  scoreMomentum,
  scoreLiquidity,
  scoreHolder,
  notComputable,
  V0_NOT_COMPUTABLE,
  computeComposite,
  computeConfidence,
  computeCoverage,
  classifyAdvice,
  AdviceInput,
  lifecycleStage,
  holderTrendPct,
  screenToken,
  rankTokens,
  detectSymbolDuplicates,
  Agreement,
} from './score';
import { isBondingCurvePhase } from './pool-state';
import { gatherSafety, SafetyRpc } from './safety';
import { scoreTrendingLight, TRENDING_LIGHT_MAX_RANK } from './trending-light';
import {
  scoreSafety,
  scoreOpportunity,
  SafetyInput,
  OpportunityInput,
  RadarConfig,
  DEFAULT_RADAR_CONFIG,
} from './radar-scores';

export const MAX_TOKENS = 8;

/** MVP-P0-1 (v1.1 §3.5.3, D-4): page cap for the new_pools loop. */
export const MAX_NEW_POOLS_PAGES = 5;
/**
 * Pools per new_pools page (Gate 4 probe returned 20 on page 1;
 * v1.1 §3.5.4 counts 5 pages as 100 pools). A page shorter than this
 * is the last page — the loop stops.
 */
export const NEW_POOLS_PAGE_SIZE = 20;
/** MVP-P0-1-SLOT quotas (v1.1 §3.2.3, D-2): 4 NEW / 4 TRENDING, with fill. */
export const NEW_SLOT_QUOTA = 4;
export const TRENDING_SLOT_QUOTA = 4;

/** Short status for a discovery failure: a number, or 'network'. */
function statusOf(err: unknown): string {
  if (err instanceof CoinGeckoError) return err.status === null ? 'network' : String(err.status);
  return 'network';
}

/** Describe a discovery failure for the both-sources-failed error. */
function describeErr(err: unknown): string {
  if (err instanceof CoinGeckoError) return err.status === null ? 'network' : `status ${err.status}`;
  return err instanceof Error ? err.message : 'unknown';
}

/**
 * One pool as carried by a discovery fetch, with the receipt time of
 * the fetch that returned it. Per-pool fetchedAt is carried via a
 * local map in discoverCandidates — PoolData has no fetchedAt field
 * (v1.3 R-10).
 */
interface PoolWithReceipt {
  pool: PoolData;
  fetchedAt: string;
  symbol: string | null;
  name: string | null;
  /** 1-based trending rank when the pool came from trending_pools; null otherwise. */
  trendingRank?: number | null;
  imageUrl?: string | null;
}

/**
 * Retention, step 1 (v1.5 §1.2, D-2b option (a)): among one mint's
 * pools, keep the OLDEST (earliest poolCreatedAt). Null poolCreatedAt
 * loses to a known value; ties (same timestamp, or both null) break
 * by pool address ascending. Deterministic: independent of response
 * order. The retained pool is the mint's representative — it is the
 * pool the provenance cites and the pool whose poolCreatedAt orders
 * the NEW partition.
 */
/** First logo URL among a mint's pools (display only). */
function firstImage(entries: PoolWithReceipt[]): string | null {
  for (const e of entries) if (e.imageUrl) return e.imageUrl;
  return null;
}

function oldestPoolEntry(entries: PoolWithReceipt[]): PoolWithReceipt {
  const sorted = [...entries].sort((a, b) => {
    const ca = a.pool.createdAt;
    const cb = b.pool.createdAt;
    if (ca === null && cb === null) return (a.pool.address ?? '').localeCompare(b.pool.address ?? '');
    if (ca === null) return 1;
    if (cb === null) return -1;
    const d = Date.parse(ca) - Date.parse(cb);
    if (d !== 0) return d;
    return (a.pool.address ?? '').localeCompare(b.pool.address ?? '');
  });
  return sorted[0];
}

/**
 * NEW ordering, step 2 (v1.2 §1.2, v1.3 §2.2, v1.5 §1.2): order
 * mints by the RETAINED pool's poolCreatedAt, DESCENDING (newest
 * first). Ties break by mint ascending (lexicographic). Null
 * poolCreatedAt goes LAST (after all known values; among nulls, mint
 * ascending). This is the ranking step — it never re-picks the pool
 * (step 1 already did that).
 */
function compareNew(a: TrendingCandidate, b: TrendingCandidate): number {
  const ca = a.discoveryPool.createdAt;
  const cb = b.discoveryPool.createdAt;
  if (ca === null && cb === null) return a.mint.localeCompare(b.mint);
  if (ca === null) return 1;
  if (cb === null) return -1;
  const d = Date.parse(cb) - Date.parse(ca);
  if (d !== 0) return d;
  return a.mint.localeCompare(b.mint);
}

/**
 * Result of one discovery round (both sources, merged, allocated).
 * Fase 2: firstSeenAt on the candidates is the checkpoint value
 * (retained across polls, or the poll receipt for a new mint);
 * cross-poll retention lives in the checkpoint, not in-memory.
 */
export interface DiscoveryResult {
  /** Selected candidates (≤ MAX_TOKENS): NEW-selected, then TRENDING-selected. */
  candidates: TrendingCandidate[];
  droppedCandidates: DroppedCandidate[];
  /** Pools returned by trending_pools (page 1), including duplicates per mint. */
  discoveredPoolsTrending: number;
  /** Pools returned by new_pools across all fetched pages. */
  discoveredPoolsNew: number;
  /** new_pools calls attempted, including failed ones. */
  newPoolsCalls: number;
  /** Discovery sources that succeeded, in fetch order. */
  discoverySources: string[];
  /** Fallback / cap-hit warnings for this poll (D-3, v1.1 §3.6). */
  discoveryWarnings: string[];
  /**
   * MVP-P0-1 Fase 2: the checkpoint after this poll's discovery
   * step 5 (firstSeenAt retained / recorded, lastSeenAt updated
   * for every candidate seen on the fetched pages — selected,
   * dropped, screened-out, failed-fetch, all of them).
   */
  checkpoint: CheckpointV3;
  /** Mints that got their firstSeenAt in this poll (new to the checkpoint). */
  newFirstSeenMints: string[];
  /**
   * P2-4: every pool the discovery step saw (trending page 1 + all
   * new_pools pages), BEFORE the per-mint merge — the universe log.
   * No extra calls; these are the responses already fetched.
   */
  discoveredPools: TrendingCandidate[];
  /**
   * Trending coverage (owner 2026-12-05): every distinct trending
   * mint, merged (one candidate per mint, same retained pool as the
   * merge) and ordered by trending rank ascending — the top 10 are
   * the ones the light path scores when the full path did not.
   * Cross-source mints (retained pool from new_pools) keep their
   * trending rank. Empty when trending_pools failed.
   */
  trendingTokens: TrendingCandidate[];
  /**
   * The quota-guard check for this poll (when a guard was passed).
   * The CLI reads it for the 70% slow ceiling (owner 2026-12-05):
   * above it, the outcome-check cycle is skipped.
   */
  quotaCheck?: QuotaCheck;
}

/**
 * Discovery for one poll: fetch trending_pools (page 1) + new_pools
 * (pages 1..MAX_NEW_POOLS_PAGES, safe strategy — all pages until the
 * cap, an empty page, or a short page; no early-stop on age, v1.1
 * §3.5.3), merge + dedupe by mint, allocate MVP-P0-1-SLOT.
 *
 * D-3 fallback (v1.1 §3.6): the run continues with whichever source
 * succeeded. It fails ONLY when BOTH sources fail. A new_pools
 * failure on page 2+ keeps the pages already fetched (partial).
 *
 * Merge rules (v1.1 §3.2.3, v1.2 §3, v1.3 §2.2, v1.5 §1.2):
 * - one mint = one candidate; the new_pools candidate wins a
 *   cross-source mint (dual-source mints count on the NEW side);
 * - the retained pool is the mint's OLDEST pool among its new_pools
 *   pools (D-2b option (a)); for trending-only mints, the oldest
 *   among its trending_pools pools;
 * - NEW is ordered by the retained pool's poolCreatedAt DESCENDING
 *   (newest first), ties by mint ascending, null last; TRENDING is
 *   ordered by API order (first appearance);
 * - quota 4 NEW / 4 TRENDING, with fill: an unused slot on one side
 *   goes to the other side's next candidate.
 */
export async function discoverCandidates(
  client: CoinGeckoClient,
  opts: { checkpoint?: CheckpointV3 | null; nowMs?: number; quotaGuard?: QuotaGuard } = {},
): Promise<DiscoveryResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const warnings: string[] = [];

  // --- Phase 3 (quota guard): the check runs BEFORE all discovery
  // fetches, at the start of discoverCandidates. 'blocked' → hard
  // stop (no trending request, no new_pools request — the error
  // propagates and the run fails). 'cache-only' → skip new_pools,
  // continue trending-only + warning. 'ok' → both sources. No guard
  // injected (opt-in) → behaviour unchanged (no check, no warning).
  // A persistWarning (the /key result could not be stored) is
  // surfaced as a warning; it never changes the decision.
  let skipNewPools = false;
  let quotaCheck: QuotaCheck | undefined;
  if (opts.quotaGuard) {
    const check = await opts.quotaGuard.check();
    quotaCheck = check;
    if (check.decision === 'blocked') {
      throw new Error('discovery-quota-blocked: quota state unverifiable');
    }
    if (check.decision === 'cache-only') {
      skipNewPools = true;
      warnings.push(
        `discovery-quota-guard-tripped: cache-only (${check.source}) used ${check.used}/${check.limit}`,
      );
    }
    if (check.persistWarning) {
      warnings.push(`discovery-quota-persist-failed: ${check.persistWarning}`);
    }
  }

  // --- trending_pools (one call, page 1) ---
  let trending: Fetched<TrendingCandidate[]> | null = null;
  let trendingErr: unknown = null;
  try {
    trending = await fetchTrendingPools(client);
  } catch (err) {
    trendingErr = err;
  }

  // --- new_pools loop (pages 1..MAX_NEW_POOLS_PAGES) ---
  // Skipped entirely when the guard said 'cache-only'.
  const newPages: Fetched<TrendingCandidate[]>[] = [];
  let newPoolsCalls = 0;
  let newErr: unknown = null;
  if (!skipNewPools) {
    for (let page = 1; page <= MAX_NEW_POOLS_PAGES; page++) {
      try {
        newPoolsCalls += 1;
        const p = await fetchNewPools(client, { page: String(page) });
        newPages.push(p);
        if (p.data.length === 0) break; // empty page: end of the result set
        if (p.data.length < NEW_POOLS_PAGE_SIZE) break; // short page: last page
      } catch (err) {
        if (page === 1) {
          newErr = err;
        } else {
          // Partial: pages already fetched are kept and used.
          warnings.push(
            `discovery-new-pools-partial: fetched ${newPages.length} pages, page ${page} failed (${statusOf(err)})`,
          );
        }
        break;
      }
    }
  }

  // --- D-3: both sources failed -> the run fails ---
  if (trending === null && newPages.length === 0) {
    if (skipNewPools) {
      // new_pools was skipped by the guard (cache-only), not failed —
      // the error must say so, not claim new_pools failed.
      throw new Error(
        `discovery failed: trending_pools (${describeErr(trendingErr)}) and new_pools skipped by quota guard (cache-only)`,
      );
    }
    throw new Error(
      `discovery failed: trending_pools (${describeErr(trendingErr)}) and new_pools (${describeErr(newErr)})`,
    );
  }
  if (trending === null) warnings.push(`discovery-trending-pools-failed: ${statusOf(trendingErr)}`);
  if (newErr !== null) warnings.push(`discovery-new-pools-failed: ${statusOf(newErr)}`);
  if (
    newPages.length === MAX_NEW_POOLS_PAGES &&
    newPages[newPages.length - 1].data.length >= NEW_POOLS_PAGE_SIZE
  ) {
    warnings.push('discovery-new-pools-cap-hit: fetched 5 pages (100 pools), more pages may exist');
  }

  // --- group pools per mint per source (first-appearance order kept) ---
  const newByMint = new Map<string, PoolWithReceipt[]>();
  for (const page of newPages) {
    for (const c of page.data) {
      const list = newByMint.get(c.mint) ?? [];
      list.push({ pool: c.discoveryPool, fetchedAt: page.fetchedAt, symbol: c.symbol, name: c.name, trendingRank: null, imageUrl: c.imageUrl ?? null });
      newByMint.set(c.mint, list);
    }
  }
  const trendingByMint = new Map<string, PoolWithReceipt[]>();
  if (trending !== null) {
    for (const c of trending.data) {
      const list = trendingByMint.get(c.mint) ?? [];
      list.push({ pool: c.discoveryPool, fetchedAt: trending.fetchedAt, symbol: c.symbol, name: c.name, trendingRank: c.trendingRank ?? null, imageUrl: c.imageUrl ?? null });
      trendingByMint.set(c.mint, list);
    }
  }

  // --- merge: one candidate per mint; new_pools wins a cross-source mint ---
  const merged: TrendingCandidate[] = [];
  for (const [mint, pools] of newByMint) {
    const retained = oldestPoolEntry(pools);
    merged.push({
      mint,
      symbol: retained.symbol,
      name: retained.name,
      discoveryPool: retained.pool,
      discoverySource: 'new_pools',
      discoveryFetchedAt: retained.fetchedAt,
      discoveryPoolAddress: retained.pool.address,
      alsoInOtherSource: trendingByMint.has(mint),
      // A cross-source mint keeps its trending rank (the token IS
      // trending even though the retained pool came from new_pools).
      trendingRank: trendingByMint.get(mint)?.[0]?.trendingRank ?? null,
      imageUrl: firstImage(pools) ?? firstImage(trendingByMint.get(mint) ?? []),
      // Placeholder until step 5 overwrites it from the checkpoint
      // (retained firstSeenAt, or the poll receipt for a new mint).
      firstSeenAt: retained.fetchedAt,
    });
  }
  for (const [mint, pools] of trendingByMint) {
    if (newByMint.has(mint)) continue; // already merged on the NEW side
    const retained = oldestPoolEntry(pools);
    merged.push({
      mint,
      symbol: retained.symbol,
      name: retained.name,
      discoveryPool: retained.pool,
      discoverySource: 'trending_pools',
      discoveryFetchedAt: retained.fetchedAt,
      discoveryPoolAddress: retained.pool.address,
      alsoInOtherSource: false,
      trendingRank: retained.trendingRank ?? null,
      imageUrl: firstImage(pools),
      // Placeholder until step 5 overwrites it from the checkpoint
      // (retained firstSeenAt, or the poll receipt for a new mint).
      firstSeenAt: retained.fetchedAt,
    });
  }

  // --- Step 5 (v1.2 §4.5, Fase 2): record EVERY candidate in the
  // checkpoint BEFORE any fetch/scoring (step 7) — selected,
  // dropped, screened-out, failed-fetch, all of them. firstSeenAt
  // is retained from the checkpoint (immutable) or is the poll
  // receipt for a new mint; lastSeenAt is updated for every mint
  // re-sighted on the fetched pages (any source, any pool), and
  // for every pool address on those pages. The checkpoint is the
  // SOLE persistent record of firstSeenAt for non-scored
  // candidates (no history backup — accepted MVP limitation).
  const sightings: MintSighting[] = [];
  for (const [mint, pools] of newByMint) {
    sightings.push({
      mint,
      source: 'new_pools',
      pools: pools.map((p) => ({ address: p.pool.address, receipt: p.fetchedAt, createdAt: p.pool.createdAt })),
    });
  }
  for (const [mint, pools] of trendingByMint) {
    sightings.push({
      mint,
      source: 'trending_pools',
      pools: pools.map((p) => ({ address: p.pool.address, receipt: p.fetchedAt, createdAt: p.pool.createdAt })),
    });
  }
  const startingCheckpoint = opts.checkpoint ?? emptyCheckpoint(nowIso);
  const applied = applyDiscoveryToCheckpoint(startingCheckpoint, sightings, nowMs);
  const checkpoint = applied.checkpoint;
  for (const c of merged) {
    const entry = checkpoint.firstSeen[c.mint];
    if (entry) c.firstSeenAt = entry.firstSeenAt;
  }

  // --- partition, order, quota 4/4 with fill ---
  const newPart = merged.filter((c) => c.discoverySource === 'new_pools').sort(compareNew);
  // TRENDING keeps API order (first appearance in the trending response).
  const trendingPart = merged.filter((c) => c.discoverySource === 'trending_pools');
  const newTake = Math.min(NEW_SLOT_QUOTA, newPart.length);
  const trendingTake = Math.min(TRENDING_SLOT_QUOTA, trendingPart.length);
  const newSelected = newPart.slice(0, newTake + Math.max(0, TRENDING_SLOT_QUOTA - trendingTake));
  const trendingSelected = trendingPart.slice(0, trendingTake + Math.max(0, NEW_SLOT_QUOTA - newTake));
  const selected = [...newSelected, ...trendingSelected].slice(0, MAX_TOKENS);
  const selectedMints = new Set(selected.map((c) => c.mint));
  // Dropped: NEW drops in NEW order, then TRENDING drops in API order.
  const droppedCandidates: DroppedCandidate[] = [
    ...newPart.filter((c) => !selectedMints.has(c.mint)),
    ...trendingPart.filter((c) => !selectedMints.has(c.mint)),
  ].map((c) => ({
    mint: c.mint,
    symbol: c.symbol,
    discoverySource: c.discoverySource,
    discoveryPoolAddress: c.discoveryPoolAddress,
    alsoInOtherSource: c.alsoInOtherSource,
    poolCreatedAt: c.discoveryPool.createdAt,
    firstSeenAt: c.firstSeenAt,
    reason: 'slot-cap' as const,
  }));

  const discoverySources: string[] = [];
  if (trending !== null) discoverySources.push('trending_pools');
  if (newPages.length > 0) discoverySources.push('new_pools');

  // Trending coverage: the merged trending mints in rank order
  // (the light path scores the top 10 of these when the full path
  // did not). Built from `merged` so the retained pool and the
  // checkpoint firstSeenAt match the merge exactly.
  const trendingTokens = merged
    .filter((c) => c.trendingRank !== null && c.trendingRank !== undefined)
    .sort((a, b) => (a.trendingRank as number) - (b.trendingRank as number));

  return {
    candidates: selected,
    droppedCandidates,
    discoveredPoolsTrending: trending !== null ? trending.data.length : 0,
    discoveredPoolsNew: newPages.reduce((s, p) => s + p.data.length, 0),
    newPoolsCalls,
    discoverySources,
    discoveryWarnings: warnings,
    checkpoint,
    newFirstSeenMints: applied.newFirstSeenMints,
    discoveredPools: [...(trending?.data ?? []), ...newPages.flatMap((p) => p.data)],
    trendingTokens,
    quotaCheck,
  };
}

interface TokenDatasets {
  candidate: TrendingCandidate;
  token: Awaited<ReturnType<typeof fetchToken>>['data'] | null;
  tokenFetchedAt: string | null;
  pools: PoolData[];
  poolsFetchedAt: string | null;
  holders: Awaited<ReturnType<typeof fetchTopHolders>>['data'] | null;
  holdersFetchedAt: string | null;
  chart: Awaited<ReturnType<typeof fetchHoldersChart>>['data'] | null;
  chartFetchedAt: string | null;
  ohlcv: Awaited<ReturnType<typeof fetchPoolOhlcv>>['data'] | null;
  ohlcvFetchedAt: string | null;
  fetchErrors: string[];
  /**
   * Discovery receipt time + endpoint, per candidate (v1.1 §3.4):
   * the receipt time of the fetch that provided the candidate's
   * RETAINED pool, and that pool's source ('trending_pools' or
   * 'new_pools'). The discovery pool is the fallback when the
   * per-token pools fetch fails (or returns no pools); in that case
   * the observation's pool data came from the discovery pool, so the
   * provenance must record it (F-2). Null only if the discovery info
   * was not passed (defensive — discoverCandidates always sets it).
   */
  discoveryFetchedAt: string | null;
  discoverySource: string | null;
  /**
   * When this token's data assembly completed (after its last fetch
   * returned). This is the observation's observedAt — the moment the
   * observation was assembled — never the cycle start time.
   */
  assembledAt: string | null;
  /** P2-3: gathered safety inputs (only when runRadar was given an RPC). */
  safetyInput?: SafetyInput | null;
  /** P2-3: evidence lines from the safety gather. */
  safetyEvidence?: string[];
  /** P2-3: pool kind detected from the pool account's owner program. */
  poolKind?: string | null;
  /** P2-4: latest-trades features (one page, primary pool). null when the fetch failed. */
  trades?: TradeFeatures | null;
  /** P2-4: first-5-minutes trade features (trades/range, captured when first seen). */
  earlyTrades?: TradeFeatures | null;
  /** P2-4: receipt time of the latest-trades fetch. */
  tradesFetchedAt?: string | null;
  /** Real Volume rv1: the raw trades page (in memory only; display/research, not scoring). */
  tradesPage?: TradesPage | null;
  /** P2-4: previous snapshot rows for this mint (past cycles only — trend + fade inputs). */
  history?: SnapshotRow[];
}

function largestPool(pools: PoolData[]): PoolData | null {
  const withReserve = pools.filter((p) => p.address !== null && p.reserveUsd !== null);
  if (withReserve.length > 0) {
    return withReserve.reduce((a, b) => ((b.reserveUsd as number) > (a.reserveUsd as number) ? b : a));
  }
  return pools.find((p) => p.address !== null) ?? null;
}

/**
 * Primary pool rule (same-pool price rule, 2026-12-05): the largest
 * reserve among LIVE pools (reserveUsd > 0). A graduated bonding
 * curve has $0 reserve, so it is never primary when a live pool
 * exists — its price is the pre-migration curve price, not the live
 * market price (the VIDA artifact: curve price $0.00000606 paired
 * with the Raydium pool at $0.0272). When no live pool exists (a
 * pure bonding-curve token with no AMM pool yet), fall back to the
 * largest reserve overall — the curve itself, the only market there
 * is. Price, liquidity and volume are all read from this one pool.
 */
function primaryPool(pools: PoolData[]): PoolData | null {
  const live = pools.filter((p) => p.address !== null && p.reserveUsd !== null && p.reserveUsd > 0);
  if (live.length > 0) {
    return live.reduce((a, b) => ((b.reserveUsd as number) > (a.reserveUsd as number) ? b : a));
  }
  return largestPool(pools);
}

function oldestPool(pools: PoolData[]): PoolData | null {
  const dated = pools.filter((p) => p.address !== null && p.createdAt !== null);
  if (dated.length === 0) return null;
  return dated.reduce((a, b) =>
    Date.parse(b.createdAt as string) < Date.parse(a.createdAt as string) ? b : a,
  );
}

async function fetchOneToken(
  client: CoinGeckoClient,
  candidate: TrendingCandidate,
  nowMs: number,
): Promise<TokenDatasets> {
  const ds: TokenDatasets = {
    candidate,
    token: null,
    tokenFetchedAt: null,
    pools: [],
    poolsFetchedAt: null,
    holders: null,
    holdersFetchedAt: null,
    chart: null,
    chartFetchedAt: null,
    ohlcv: null,
    ohlcvFetchedAt: null,
    fetchErrors: [],
    // Per-candidate discovery info (v1.1 §3.4): the receipt time and
    // source of the fetch that provided the retained pool.
    discoveryFetchedAt: candidate.discoveryFetchedAt,
    discoverySource: candidate.discoverySource,
    assembledAt: null,
  };
  const note = (label: string, err: unknown): void => {
    if (err instanceof CoinGeckoError) {
      ds.fetchErrors.push(`${label} failed (status ${err.status === null ? 'network' : err.status})`);
    } else {
      ds.fetchErrors.push(`${label} failed`);
    }
  };
  const [tokenR, poolsR, holdersR, chartR] = await Promise.allSettled([
    fetchToken(client, candidate.mint),
    fetchTokenPools(client, candidate.mint),
    fetchTopHolders(client, candidate.mint),
    fetchHoldersChart(client, candidate.mint, 7),
  ]);
  if (tokenR.status === 'fulfilled') {
    ds.token = tokenR.value.data;
    ds.tokenFetchedAt = tokenR.value.fetchedAt;
  } else {
    note('token detail', tokenR.reason);
  }
  if (poolsR.status === 'fulfilled') {
    ds.pools = poolsR.value.data;
    ds.poolsFetchedAt = poolsR.value.fetchedAt;
  } else {
    note('token pools', poolsR.reason);
  }
  if (holdersR.status === 'fulfilled') {
    ds.holders = holdersR.value.data;
    ds.holdersFetchedAt = holdersR.value.fetchedAt;
  } else {
    note('top_holders', holdersR.reason);
  }
  if (chartR.status === 'fulfilled') {
    ds.chart = chartR.value.data;
    ds.chartFetchedAt = chartR.value.fetchedAt;
  } else {
    note('holders_chart', chartR.reason);
  }
  const pools = ds.pools.length > 0 ? ds.pools : [candidate.discoveryPool];
  const primary = primaryPool(pools);
  if (primary?.address) {
    try {
      const ohlcv = await fetchPoolOhlcv(client, primary.address);
      ds.ohlcv = ohlcv.data;
      ds.ohlcvFetchedAt = ohlcv.fetchedAt;
    } catch (err) {
      note('pool ohlcv', err);
    }
    // P2-4: latest trades, one page (300 rows) on the primary pool —
    // the Opportunity inputs (unique buyers, buy/sell ratio, tx trend).
    try {
      const trades = await fetchPoolTrades(client, primary.address);
      ds.trades = computeTradeFeatures(trades.data);
      ds.tradesFetchedAt = trades.fetchedAt;
      ds.tradesPage = { pool: primary.address, fetchedAt: trades.fetchedAt, source: trades.source, trades: trades.data };
    } catch (err) {
      note('pool trades', err);
      ds.trades = null;
    }
    // P2-4: first-5-minutes capture — when the token is young and its
    // first 5 minutes are still fresh (pool age < 10 min). At the
    // 15-min cadence a token is < 10 min old in at most one cycle, so
    // this fires at most once per token. The window's end is clamped
    // to now: a `to` in the future makes the API answer 400 (seen
    // live 2026-12-05 on brand-new bonding tokens). When the window
    // is empty at minute granularity (token < 1 min old) the fetch
    // is skipped — the next cycle the window is fully in the past
    // and the capture fires then.
    const launchpad = ds.token?.launchpad ?? null;
    const isBonding = launchpad !== null && isBondingCurvePhase(launchpad);
    const oldest = oldestPool(pools);
    const createdAt = oldest?.createdAt ?? candidate.discoveryPool.createdAt ?? null;
    const ageHours =
      createdAt !== null ? (nowMs - Date.parse(createdAt)) / 3_600_000 : null;
    const isYoung = isBonding || (ageHours !== null && ageHours < 1);
    if (isYoung && createdAt !== null && ageHours !== null && ageHours * 60 < 10) {
      const fromMs = Date.parse(createdAt);
      const toMs = Math.min(fromMs + 5 * 60_000, nowMs);
      const from = toRangeMinute(new Date(fromMs).toISOString());
      const to = toRangeMinute(new Date(toMs).toISOString());
      if (to > from) {
        try {
          const early = await fetchPoolTradesRange(client, primary.address, from, to);
          ds.earlyTrades = computeTradeFeatures(early.data);
        } catch (err) {
          note('early trades (first 5 min)', err);
          ds.earlyTrades = null;
        }
      }
    }
  } else {
    ds.fetchErrors.push('pool ohlcv skipped (no pool address)');
  }
  // Assembly completes here (after the last fetch returned). This is
  // the observation's observedAt — never the cycle start time.
  ds.assembledAt = new Date().toISOString();
  return ds;
}

/**
 * History observation input for one scored token: the facts plus the
 * per-source provenance (actual fetch times) and the assembly time.
 * Built by scoreOneToken; consumed by buildCyclePayload.
 *
 * Provenance lists ONLY the sources whose fetch succeeded and whose
 * data was actually used. A failed source is not in the provenance —
 * its failure is recorded in the score record's missing[] instead.
 * timeSource is 'receipt' for every CoinGecko onchain call: the
 * responses carry no per-value timestamp, so the receipt time (when
 * the call returned) is the fetch time.
 */
export interface RadarObservation {
  mint: string;
  facts: ScoredToken['facts'];
  provenance: Array<{ endpoint: string; fetchedAt: string; timeSource: 'api' | 'receipt' }>;
  observedAt: string;
}

/**
 * One radar cycle: the ranked snapshot (as before) plus the data the
 * history needs to commit the cycle. `scored` and `observations`
 * cover ALL scored tokens (before the limit slice); the snapshot
 * carries only the ranked top N. `failedMints`/`errors` are empty
 * for a successful run — per-token fetch failures are handled by
 * screening (screenedOut) or recorded in the token's missing[].
 */
export interface RadarRun {
  snapshot: RadarSnapshot;
  startedAt: string;
  generatedAt: string;
  observations: RadarObservation[];
  scored: ScoredToken[];
  screenedOut: ScreenedOut[];
  failedMints: string[];
  errors: string[];
  /** P2-4: every pool discovery saw (pre-merge) — the universe log. */
  universePools: TrendingCandidate[];
  /** P2-4: flag/block rows decided this cycle (chaining + cooldown happen at append time, in the CLI). */
  flagRows: Omit<FlagRow, 'prevHash' | 'hash'>[];
  /** Real Volume rv1: the trades page each scored token was fetched with (mint -> page). Optional; display/research only. */
  tradesPages?: Map<string, TradesPage>;
  /** The quota-guard check for this poll (when a guard was passed) — the CLI reads it for the 70% slow ceiling. */
  quotaCheck?: QuotaCheck;
  /** Radar p4-v1 (test): the extra lane, scored apart from the live radar. */
  extra?: LaneToken[];
  /** Radar p4-v1 (test): Safety inputs and early trades of the live scored tokens (mint -> inputs). */
  liveInputs?: Map<string, Omit<LaneToken, 'token'>>;
  /** Second look: tokens fetched again this cycle (snapshot rows + history only, never flagged). */
  recheck?: ScoredToken[];
}

function scoreOneToken(ds: TokenDatasets, nowMs: number, radarConfig: RadarConfig = DEFAULT_RADAR_CONFIG): {
  scored: ScoredToken | null;
  screened: ScreenedOut | null;
  adviceInput: AdviceInput | null;
  observation: RadarObservation | null;
} {
  const { candidate } = ds;
  const nowIso = new Date(nowMs).toISOString();
  const pools = ds.pools.length > 0 ? ds.pools : [candidate.discoveryPool];
  const primary = primaryPool(pools);
  const oldest = oldestPool(pools);
  const token = ds.token;

  // Facts (all from CoinGecko responses; null = missing, never guessed).
  // Same-pool price rule (2026-12-05): price, liquidity and volume all
  // come from ONE pool — the primary pool — never from the
  // token-endpoint aggregates, which can be a different market after a
  // pump.fun graduation (the VIDA artifact: bonding-curve price
  // $0.00000606 paired with the Raydium pool at $0.0272). The token
  // endpoint is kept as tokenPriceUsd for audit only. Each pool value
  // falls back to its token-endpoint aggregate only when the primary
  // pool carries no value at all (then there is nothing to compare,
  // so no mismatch is raised).
  const poolPriceUsd = primary?.priceUsd ?? null;
  const tokenPriceUsd = token?.priceUsd ?? null;
  const priceUsd = poolPriceUsd ?? tokenPriceUsd ?? null;
  const marketCapUsd = token?.marketCapUsd ?? null;
  const totalReserveUsd = primary?.reserveUsd ?? token?.totalReserveUsd ?? null;
  const volumeH24 = primary?.volumeH24 ?? token?.volumeH24 ?? null;
  const holdersList = ds.holders?.holders ?? [];
  const top10Sum = holdersList.length > 0
    ? Math.round(holdersList.reduce((s, h) => s + h.percentage, 0) * 10000) / 10000
    : null;
  const top1Pct = holdersList.length > 0 ? Math.max(...holdersList.map((h) => h.percentage)) : null;
  const points = ds.chart?.points ?? [];
  const holderCount = points.length > 0 ? points[points.length - 1].count : null;
  const holderTrend7dPct = points.length >= 2
    ? holderTrendPct(points[0].count, points[points.length - 1].count)
    : null;
  const uniqueTradersH24 = primary?.uniqueTradersH24 ?? candidate.discoveryPool.uniqueTradersH24 ?? null;
  const poolCreatedAt = oldest?.createdAt ?? candidate.discoveryPool.createdAt ?? null;
  const poolCount = ds.pools.length > 0 ? ds.pools.length : null;
  const mcLiqRatio =
    marketCapUsd !== null && totalReserveUsd !== null && totalReserveUsd > 0
      ? marketCapUsd / totalReserveUsd
      : null;
  const poolAgeDays = poolCreatedAt ? (nowMs - Date.parse(poolCreatedAt)) / 86_400_000 : null;
  const poolAgeSeconds = poolCreatedAt ? (nowMs - Date.parse(poolCreatedAt)) / 1000 : null;

  // Phase (P2-3, owner rule): a token still on the pump.fun bonding
  // curve ENTERS the radar, labelled "bonding curve" — it is the
  // earliest runner. Graduation percentage and its rise rate are
  // Opportunity signals (P2-4). Once completed == true the token has
  // migrated: largestPool already follows the migrated pool (the old
  // pump-fun pool's reserve is $0), so nothing else needs to change.
  const launchpad = token?.launchpad ?? null;
  const phase: 'bonding-curve' | 'migrated' | 'other' =
    launchpad === null
      ? 'other'
      : isBondingCurvePhase(launchpad)
        ? 'bonding-curve'
        : launchpad.completed === true
          ? 'migrated'
          : 'other';
  const graduationPct = launchpad?.graduationPct ?? null;

  // Screening (Tahap 2 §6). Reserve falls back to the largest pool
  // when the token aggregate is missing (design's own rule).
  const screenReserve = totalReserveUsd ?? primary?.reserveUsd ?? null;
  // Bonding-curve tokens have no AMM pool: the v0 reserve/volume/mcap
  // screens do not apply (a curve's reserve is small by nature). They
  // enter when the token + pool data exist at all.
  const screen =
    phase === 'bonding-curve'
      ? {
          pass: token !== null && primary !== null,
          reasons:
            token === null ? ['token detail unavailable'] : primary === null ? ['no pool'] : [],
        }
      : screenToken({
          reserve: screenReserve,
          volumeH24,
          marketCap: marketCapUsd,
          uniqueTraders: uniqueTradersH24,
          poolAgeDays,
        });
  if (!screen.pass) {
    return {
      scored: null,
      screened: { mint: candidate.mint, symbol: candidate.symbol, reasons: screen.reasons },
      adviceInput: null,
      observation: null,
    };
  }
  if (ds.fetchErrors.length > 0 && token === null && ds.pools.length === 0) {
    return {
      scored: null,
      screened: { mint: candidate.mint, symbol: candidate.symbol, reasons: ds.fetchErrors },
      adviceInput: null,
      observation: null,
    };
  }

  // Sources + timestamps per dataset (evidence traceability).
  const tokenSrc = `/onchain/networks/solana/tokens/${candidate.mint}`;
  const poolsSrc = `/onchain/networks/solana/tokens/${candidate.mint}/pools`;
  const holdersSrc = `/onchain/networks/solana/tokens/${candidate.mint}/top_holders`;
  const chartSrc = `/onchain/networks/solana/tokens/${candidate.mint}/holders_chart`;
  const ohlcvSrc = primary?.address ? `/onchain/networks/solana/pools/${primary.address}/ohlcv/day` : 'ohlcv (unavailable)';
  const tradesSrc = primary?.address ? `/onchain/networks/solana/pools/${primary.address}/trades` : 'trades (unavailable)';
  const ts = (t: string | null): string => t ?? nowIso;

  const h1 = primary?.priceChangeH1 ?? candidate.discoveryPool.priceChangeH1 ?? null;
  const h24 = primary?.priceChangeH24 ?? candidate.discoveryPool.priceChangeH24 ?? null;
  const candles = ds.ohlcv?.candles ?? [];
  const candleUp = candles.length > 0 ? candles[0].close > candles[0].open : null;

  const components: ComponentResult[] = [
    scoreMomentum({ h1, h24, candleUp, source: poolsSrc, candleSource: ohlcvSrc, timestamp: ts(ds.poolsFetchedAt) }),
    scoreLiquidity({
      totalReserve: totalReserveUsd,
      poolCount,
      marketCap: marketCapUsd,
      source: tokenSrc,
      timestamp: ts(ds.tokenFetchedAt),
    }),
    notComputable('O', V0_NOT_COMPUTABLE.O),
    scoreHolder({
      top10Sum,
      top1Pct,
      holderTrend7dPct,
      source: holdersSrc,
      timestamp: ts(ds.holdersFetchedAt),
    }),
    notComputable('D', V0_NOT_COMPUTABLE.D),
    notComputable('A', V0_NOT_COMPUTABLE.A),
  ];
  // Evidence for the two derived facts.
  if (holderTrend7dPct !== null) {
    const h = components.find((c) => c.key === 'H');
    h?.evidence.push(ev('holder_trend_7d', `${holderTrend7dPct}%`, chartSrc, ts(ds.chartFetchedAt)));
  }

  const { composite } = computeComposite(components);
  const { coveragePct, scoreStatus } = computeCoverage(components);

  // Confidence (Tahap 2 §8.2): 7 required fields + agreement factor.
  const requiredPresent = [
    priceUsd !== null,
    marketCapUsd !== null,
    totalReserveUsd !== null,
    top10Sum !== null,
    volumeH24 !== null,
    poolCreatedAt !== null,
    uniqueTradersH24 !== null,
  ];
  let agreement: Agreement = 'single';
  let hasDivergence = false;
  if (
    marketCapUsd !== null &&
    primary !== null &&
    primary.marketCapUsd !== null &&
    primary.marketCapUsd !== undefined
  ) {
    const diff = Math.abs(marketCapUsd - primary.marketCapUsd) / marketCapUsd;
    if (diff <= 0.2) {
      agreement = 'agree';
    } else {
      agreement = 'divergent';
      hasDivergence = true;
    }
  }
  // Price source mismatch (same-pool rule, 2026-12-05): the primary
  // pool's price and the token-endpoint price must agree within 2x.
  // A larger gap means the two sources are different markets (a
  // graduated bonding curve + its Raydium pool). It lowers confidence
  // via the divergent agreement factor (never Safety) and is recorded
  // as a flag + reason. Only checked when both prices are present.
  const priceMismatch =
    poolPriceUsd !== null &&
    tokenPriceUsd !== null &&
    (poolPriceUsd > tokenPriceUsd * 2 || tokenPriceUsd > poolPriceUsd * 2);
  if (priceMismatch) {
    agreement = 'divergent';
    hasDivergence = true;
  }
  const confidencePct = computeConfidence(requiredPresent, agreement);
  const confidenceBand = confidencePct < 50 ? 'INSUFFICIENT_DATA' : confidencePct < 70 ? 'LOW_CONFIDENCE' : 'FULL';

  const lifecycle = lifecycleStage(poolCreatedAt, nowMs);
  const flags: string[] = [];
  if (hasDivergence) flags.push('DATA_DIVERGENCE');
  if (priceMismatch) flags.push('PRICE_SOURCE_MISMATCH');
  if (poolCount === 1) flags.push('SINGLE_POOL');
  if (ds.fetchErrors.length > 0) flags.push('PARTIAL_FETCH');
  if (phase === 'bonding-curve') flags.push('BONDING_CURVE');

  const missing: string[] = [
    ...components.flatMap((c) => c.missing),
    ...ds.fetchErrors,
  ];
  // F-2: if the discovery pool is used as the fallback but its receipt
  // time is unavailable, the provenance cannot record the discovery
  // source. Never fabricate a timestamp — record the limitation instead.
  if (ds.pools.length === 0 && !ds.discoveryFetchedAt) {
    missing.push(
      `provenance incomplete: discovery pool used but ${ds.discoverySource ?? 'discovery'} timestamp unavailable.`,
    );
  }
  // Same-pool rule: a price source mismatch is a data-quality note,
  // not a missing field — it is recorded here so the history row and
  // the decision card can show why confidence was lowered.
  if (priceMismatch) {
    missing.push(
      `price source mismatch: primary pool price $${poolPriceUsd} vs token-endpoint price $${tokenPriceUsd} (>2x) — confidence lowered, Safety unchanged.`,
    );
  }

  const computableScores = components.filter((c) => c.status === 'COMPUTABLE' && c.score !== null).map((c) => c.score as number);
  const anyComponentWeak = computableScores.some((s) => s < 40);
  const mixedSignals =
    computableScores.length >= 2 &&
    Math.max(...computableScores) - Math.min(...computableScores) >= 40;
  const keyFieldNull = requiredPresent.some((p) => !p);

  // Scoring depth (owner 2026-12-05, Demo honesty): 'full' only when
  // the full signal set landed — top_holders + holders_chart + pool
  // trades, plus the first-5-minutes capture when the token is young
  // enough that the capture was attempted (same rule as the
  // trending-light promotion). Otherwise 'light'. The flag rows and
  // snapshot rows carry this field, so a Demo run (holder endpoints
  // are Analyst-only and always fail there) never claims full
  // scoring. Missing data lowers confidence only, never Safety.
  const earlyRequired =
    (phase === 'bonding-curve' || (poolAgeSeconds !== null && poolAgeSeconds < 3600)) &&
    poolAgeSeconds !== null &&
    poolAgeSeconds < 600;
  const scoring: 'full' | 'light' =
    ds.holders !== null && ds.chart !== null && ds.trades !== null && (!earlyRequired || ds.earlyTrades !== null)
      ? 'full'
      : 'light';

  const scored: ScoredToken = {
    mint: candidate.mint,
    symbol: candidate.symbol,
    name: candidate.name,
    lifecycle,
    primaryPool: primary?.address ?? null,
    oldestPool: oldest?.address ?? null,
    components,
    composite,
    coveragePct,
    scoreStatus,
    confidencePct,
    confidenceBand,
    scoring,
    // Advice is classified after duplicate detection (see runRadar).
    advice: 'INVESTIGATE',
    flags,
    missing,
    facts: {
      priceUsd,
      tokenPriceUsd,
      marketCapUsd,
      totalReserveUsd,
      volumeH24Usd: volumeH24,
      top10SumPct: top10Sum,
      ...(ds.safetyInput?.top10PctOf20 !== undefined ? { top10PctOf20: ds.safetyInput.top10PctOf20 } : {}),
      top1Pct,
      holderCount,
      holderTrend7dPct,
      uniqueTradersH24,
      poolCreatedAt,
      // Fase 2: the checkpoint value (retained across polls, or the
      // poll receipt for a new mint). Evidence only, never a
      // scoring input (v1.1 §3.3.4).
      firstSeenAt: candidate.firstSeenAt,
      poolCount: poolCount ?? 0,
      mcLiqRatio,
    },
    // Assembly time (after the last fetch returned) — never the cycle
    // start. The per-source fetch times live in the provenance.
    fetchedAt: ds.assembledAt ?? nowIso,
    // Trending rank (owner 2026-12-05): recorded on the snapshot row
    // so the P6 Radar filter and the trending baseline can use it.
    trendingRank: candidate.trendingRank ?? null,
  };
  if (candidate.imageUrl) scored.imageUrl = candidate.imageUrl;
  const pulse = marketPulse(primary);
  if (pulse) scored.market = pulse;
  // P2 two-score layer: only when the data was gathered, so v0-only
  // runs keep the exact old snapshot shape.
  if (launchpad !== null) {
    scored.phase = phase;
    scored.graduationPct = graduationPct;
  }
  if (ds.safetyInput) {
    scored.safety = scoreSafety(ds.safetyInput, radarConfig);
  }
  // P2-4: Opportunity — computed for every scored token (its inputs
  // are all CoinGecko/snapshot data, no RPC). Missing inputs lower
  // confidence only, never the score (same rule as Safety).
  {
    const history = ds.history ?? [];
    const last = history.length > 0 ? history[history.length - 1] : null;
    const pctChange = (cur: number | null, prev: number | null): number | null =>
      cur !== null && prev !== null && prev !== 0 ? ((cur - prev) / prev) * 100 : null;
    // Holder growth: the chart window when available; for <1h tokens
    // the chart is empty, so the Guardian's own snapshots fill in.
    let holderGrowth = holderTrend7dPct;
    if (holderGrowth === null && history.length > 0 && holderCount !== null) {
      const firstHolders = history[0].holders;
      if (firstHolders !== null && firstHolders > 0) {
        holderGrowth = ((holderCount - firstHolders) / firstHolders) * 100;
      }
    }
    // Opportunity inputs come from the LATEST trades page (current
    // buyer activity). The first-5-minutes features feed the Safety
    // concentration only (and are recorded on the flag row) — the
    // early window naturally has few buyers, so using its count here
    // would penalise a token for being young.
    const tradeSrc = ds.trades ?? null;
    const tradeVolume = ds.trades?.totalVolumeUsd ?? null;
    const tradeCount = ds.trades?.tradeCount ?? null;
    // Fade inputs from the history (past cycles only — no lookahead).
    let volumeDownPolls = 0;
    if (tradeVolume !== null && last !== null && last.tradeVolumeUsd !== null) {
      if (tradeVolume < last.tradeVolumeUsd) {
        volumeDownPolls = 1;
        for (let i = history.length - 1; i > 0; i--) {
          const cur = history[i].tradeVolumeUsd;
          const prev = history[i - 1].tradeVolumeUsd;
          if (cur !== null && prev !== null && cur < prev) volumeDownPolls += 1;
          else break;
        }
      }
    }
    const peakPrice = history.reduce((m, r) => (r.priceUsd !== null ? Math.max(m, r.priceUsd) : m), 0);
    const peakLiquidity = history.reduce((m, r) => (r.liquidityUsd !== null ? Math.max(m, r.liquidityUsd) : m), 0);
    const priceVsPeakPct =
      priceUsd !== null && peakPrice > 0 ? ((priceUsd - peakPrice) / peakPrice) * 100 : null;
    const liquidityVsPeakPct =
      totalReserveUsd !== null && peakLiquidity > 0
        ? ((totalReserveUsd - peakLiquidity) / peakLiquidity) * 100
        : null;
    const holderDeclining =
      holderCount !== null && last !== null && last.holders !== null ? holderCount < last.holders : false;
    const oppInput: OpportunityInput = {
      ageHours: poolAgeSeconds !== null ? poolAgeSeconds / 3600 : null,
      holderGrowthPct: holderGrowth,
      uniqueBuyers: tradeSrc?.uniqueBuyers ?? null,
      volumeTrendPct: pctChange(tradeVolume, last?.tradeVolumeUsd ?? null),
      txTrendPct: pctChange(tradeCount, last?.tradeCount ?? null),
      buySellRatio: tradeSrc?.buySellRatio ?? null,
      liquidityTrendPct: pctChange(totalReserveUsd, last?.liquidityUsd ?? null),
      trending: candidate.discoverySource === 'trending_pools' || candidate.alsoInOtherSource,
      volumeDownPolls,
      priceVsPeakPct,
      liquidityVsPeakPct,
      holderDeclining,
    };
    scored.opportunity = scoreOpportunity(oppInput, radarConfig);
    scored.tradeVolumeUsd = tradeVolume;
    scored.tradeCount = tradeCount;
    if (scored.opportunity.fading && !flags.includes('FADING')) flags.push('FADING');
  }
  // Attach the advice inputs for the second pass (duplicate detection
  // re-classifies with symbolDuplicate=true, same other inputs).
  const adviceInput: AdviceInput = {
    confidencePct,
    composite,
    priceUsd,
    marketCapUsd,
    totalReserveUsd,
    top10Sum,
    top1Pct,
    totalLiquidity: totalReserveUsd,
    mcLiqRatio,
    componentHScore: components.find((c) => c.key === 'H')?.score ?? null,
    componentAScore: null,
    hasDivergence,
    symbolDuplicate: false,
    lifecycle,
    dNotComputable: true,
    anyComponentWeak,
    mixedSignals,
    singlePool: poolCount === 1,
    keyFieldNull,
    allComputableAtLeast60: false,
    poolAgeSeconds,
  };
  scored.advice = classifyAdvice(adviceInput);
  // History observation: per-source provenance from the ACTUAL fetch
  // times (never the cycle start). Only sources whose fetch succeeded
  // and whose data was used are listed; a failed source is recorded
  // in the score record's missing[] instead.
  const provenance: RadarObservation['provenance'] = [];
  // F-2: discovery fallback. When the per-token pools fetch failed (or
  // returned no pools), the pool data came from the discovery pool
  // (trending_pools or new_pools, per the candidate) — so that source
  // is a source that was actually used and must be recorded, with its
  // own receipt time. It is listed FIRST (discovery precedes every
  // per-token fetch). The pools endpoint is NOT listed here when its
  // fetch failed (poolsFetchedAt is null) — the two sources are never
  // conflated. Provenance endpoints are full API paths (as before:
  // the candidate's discoverySource is the short name, mapped here).
  if (ds.pools.length === 0 && ds.discoveryFetchedAt && ds.discoverySource) {
    const endpoint =
      ds.discoverySource === 'new_pools'
        ? '/onchain/networks/solana/new_pools'
        : '/onchain/networks/solana/trending_pools';
    provenance.push({ endpoint, fetchedAt: ds.discoveryFetchedAt, timeSource: 'receipt' });
  }
  if (ds.tokenFetchedAt) provenance.push({ endpoint: tokenSrc, fetchedAt: ds.tokenFetchedAt, timeSource: 'receipt' });
  if (ds.poolsFetchedAt) provenance.push({ endpoint: poolsSrc, fetchedAt: ds.poolsFetchedAt, timeSource: 'receipt' });
  if (ds.holdersFetchedAt) provenance.push({ endpoint: holdersSrc, fetchedAt: ds.holdersFetchedAt, timeSource: 'receipt' });
  if (ds.chartFetchedAt) provenance.push({ endpoint: chartSrc, fetchedAt: ds.chartFetchedAt, timeSource: 'receipt' });
  if (ds.ohlcvFetchedAt) provenance.push({ endpoint: ohlcvSrc, fetchedAt: ds.ohlcvFetchedAt, timeSource: 'receipt' });
  if (ds.tradesFetchedAt) provenance.push({ endpoint: tradesSrc, fetchedAt: ds.tradesFetchedAt, timeSource: 'receipt' });
  const observation: RadarObservation = {
    mint: candidate.mint,
    facts: scored.facts,
    provenance,
    observedAt: ds.assembledAt ?? nowIso,
  };
  return { scored, screened: null, adviceInput, observation };
}

export interface RadarOptions {
  limit?: number;
  nowMs?: number;
  /**
   * MVP-P0-1 Fase 2: the checkpoint loaded by the caller (step 1,
   * cli.ts). Step 5 uses it for firstSeenAt retention; step 6
   * writes it back when `stateDir` is set.
   */
  checkpoint?: CheckpointV3 | null;
  /** When set, the checkpoint is written (step 6) inside this run. */
  stateDir?: string;
  /** Warnings from the step-1 checkpoint load (missing/migration) to carry into the snapshot. */
  checkpointWarnings?: string[];
  /**
   * MVP-P0-1 Phase 3: the quota guard (opt-in). When set, the guard
   * check runs at the start of discoverCandidates (before all
   * discovery fetches); 'blocked' hard-stops the run, 'cache-only'
   * skips new_pools. When absent, behaviour is unchanged.
   */
  quotaGuard?: QuotaGuard;
  /**
   * P2-3: Solana RPC for the safety inputs (mint/freeze authority,
   * pool state, LP supply). Opt-in: when absent, no safety layer is
   * gathered and the snapshot keeps the v0 shape. The production CLI
   * passes a mainnet Connection adapter; tests pass a fake or nothing.
   */
  rpc?: SafetyRpc;
  /** P2-3: radar thresholds/weights (default: DEFAULT_RADAR_CONFIG). */
  radarConfig?: RadarConfig;
  /**
   * P2-4: sha256 of config/radar.json, recorded on every flag row so a
   * flag is traceable to the exact locked config it was written with.
   * The CLI computes it; tests pass 'test-config' or omit it.
   */
  configHash?: string;
  /**
   * Radar p4-v1 (test mode, owner 2026-12-05): extra candidates from
   * Guardian's own list. They are fetched, Safety-gathered and scored
   * with exactly the same code as the live candidates, but they never
   * enter `scored`, the snapshot, the snapshot rows or the locked flag
   * log: they come back in `run.extra` only.
   */
  extraCandidates?: TrendingCandidate[];
  /** Past snapshot rows for the extra lane (its own log), merged into the trend history. */
  extraHistory?: (mints: Set<string>) => Map<string, SnapshotRow[]>;
  /**
   * Second look (recheck.ts): fetch again, 20+ minutes later, the
   * tokens whose last row was under the confidence line (the data a
   * one-minute-old launch lacks appears later). Same fetch, gather,
   * scorer and screen; never a flag candidate, never in the p4 lane.
   */
  recheck?: boolean;
}

/** One scored token of the extra (p4 test) lane, or a live token seen by p4, with the inputs p4 checks. */
export interface LaneToken {
  token: ScoredToken;
  safetyInput: SafetyInput | null;
  early: EarlyTradeSummary | null;
  /** The token's oldest pool (its launch pool), for the p4 launch check and age. */
  oldest: { address: string; createdAt: string | null } | null;
}

/** The oldest pool of a token's datasets (falls back to the discovery pool). */
function oldestOf(ds: TokenDatasets): { address: string; createdAt: string | null } | null {
  const pools = ds.pools.length > 0 ? ds.pools : [ds.candidate.discoveryPool];
  const o = oldestPool(pools);
  return o && o.address ? { address: o.address, createdAt: o.createdAt ?? null } : null;
}

export async function runRadar(
  client: CoinGeckoClient,
  opts: RadarOptions = {},
): Promise<RadarRun> {
  const limit = Math.max(1, Math.min(opts.limit ?? MAX_TOKENS, MAX_TOKENS));
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Discovery: both sources, merged + deduped + allocated (MVP-P0-1).
  // Fails only when BOTH sources fail (D-3); a single-source failure
  // falls back to the other source inside discoverCandidates. Phase 3:
  // when a guard is passed, its check runs first inside
  // discoverCandidates ('blocked' hard-stops, 'cache-only' skips
  // new_pools).
  const discovery = await discoverCandidates(client, { checkpoint: opts.checkpoint, nowMs, quotaGuard: opts.quotaGuard });
  const candidates = discovery.candidates;

  // Step 6 (v1.2 §4.5): atomic checkpoint write BEFORE any
  // fetch/scoring (step 7), so every candidate recorded in step 5
  // persists even if the run fails later. The write happens inside
  // the lock-held process (the CLI holds the cycle lock for the
  // whole Node run). A write failure does NOT fail the run
  // (fail-open, v1.2 §4.2–§4.3): warnings are recorded, the new
  // mints' firstSeenAt is reported unpersisted, and the run
  // continues in-memory.
  const discoveryWarnings: string[] = [
    ...(opts.checkpointWarnings ?? []),
    ...discovery.discoveryWarnings,
  ];
  let firstSeenUnpersisted: string[] | undefined;
  if (opts.stateDir) {
    try {
      const written = writeCheckpoint(opts.stateDir, discovery.checkpoint, nowMs);
      discoveryWarnings.push(...written.warnings);
      firstSeenUnpersisted = [];
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      discoveryWarnings.push(`discovery-checkpoint-write-failed: ${reason}`);
      if (discovery.newFirstSeenMints.length > 0) {
        discoveryWarnings.push(
          `discovery-firstseen-unpersisted: ${discovery.newFirstSeenMints.join(', ')}`,
        );
        firstSeenUnpersisted = [...discovery.newFirstSeenMints];
      }
    }
  }

  const radarConfig = opts.radarConfig ?? DEFAULT_RADAR_CONFIG;

  // Trending coverage (owner 2026-12-05): the top-10 trending mints
  // that the full path did not score (dropped for lack of a fetch
  // slot, or screened out) are scored light below — from the
  // trending response + RPC only, 0 extra CoinGecko calls. Their
  // history is read here too (the trend/peak inputs need past rows).
  const lightMints = discovery.trendingTokens
    .filter((c) => (c.trendingRank ?? 99) <= TRENDING_LIGHT_MAX_RANK)
    .map((c) => c.mint);

  // P2-4: previous snapshot rows for the trend + fade inputs. Read
  // BEFORE scoring: the snapshot file is written by the CLI after
  // runRadar returns, so it holds only PAST cycles (no lookahead).
  const liveMints = new Set(candidates.map((c) => c.mint));
  const extraCandidates = (opts.extraCandidates ?? []).filter((c) => !liveMints.has(c.mint));
  const historyByMint: Map<string, SnapshotRow[]> = opts.stateDir
    ? readSnapshotHistory(opts.stateDir, new Set([...candidates.map((c) => c.mint), ...lightMints, ...extraCandidates.map((c) => c.mint)]))
    : new Map();
  if (opts.extraHistory && extraCandidates.length > 0) {
    // The extra lane's own past rows: merged by time, one row per cycle.
    const own = opts.extraHistory(new Set(extraCandidates.map((c) => c.mint)));
    for (const [mint, rows] of own) {
      const merged = [...(historyByMint.get(mint) ?? []), ...rows];
      const byTs = new Map(merged.map((r) => [r.ts, r]));
      historyByMint.set(mint, [...byTs.values()].sort((a, b) => a.ts.localeCompare(b.ts)));
    }
  }

  // Fetch per-token data, 4 at a time (gentle on the API). When an RPC
  // is provided (P2-3), the safety inputs are gathered per token right
  // after its CoinGecko fetches resolve (they need the primary pool).
  const assemble = async (c: TrendingCandidate): Promise<TokenDatasets> => {
        const ds = await fetchOneToken(client, c, nowMs);
        ds.history = historyByMint.get(c.mint) ?? [];
        if (opts.rpc) {
          const pools = ds.pools.length > 0 ? ds.pools : [c.discoveryPool];
          const primary = primaryPool(pools);
          // Young = bonding curve or pool age < 1h (the early-buyer
          // signal only applies to young tokens).
          const launchpad = ds.token?.launchpad ?? null;
          const isBonding = launchpad !== null && isBondingCurvePhase(launchpad);
          const oldest = oldestPool(pools);
          const createdAt = oldest?.createdAt ?? c.discoveryPool.createdAt ?? null;
          const ageHours = createdAt !== null ? (nowMs - Date.parse(createdAt)) / 3_600_000 : null;
          const isYoung = isBonding || (ageHours !== null && ageHours < 1);
          const gathered = await gatherSafety({
            mint: c.mint,
            primaryPoolAddress: primary?.address ?? null,
            primaryPoolDexId: primary?.dexId ?? null,
            holders: ds.holders,
            // Same-pool rule: the Safety liquidity input is the primary
            // pool's reserve, not the token-endpoint aggregate.
            totalReserveUsd: primary?.reserveUsd ?? ds.token?.totalReserveUsd ?? null,
            rpc: opts.rpc,
            config: radarConfig,
            earlyTrades: ds.earlyTrades ?? null,
            isYoung,
          });
          ds.safetyInput = gathered.input;
          ds.safetyEvidence = gathered.evidence;
          ds.poolKind = gathered.poolKind;
        }
        return ds;
  };
  const assembleAll = async (list: TrendingCandidate[]): Promise<TokenDatasets[]> => {
    const out: TokenDatasets[] = [];
    for (let i = 0; i < list.length; i += 4) {
      out.push(...(await Promise.all(list.slice(i, i + 4).map(assemble))));
    }
    return out;
  };
  const datasets: TokenDatasets[] = await assembleAll(candidates);

  const scored: ScoredToken[] = [];
  const observations: RadarObservation[] = [];
  const screenedOut: ScreenedOut[] = [];
  const adviceInputs = new Map<string, AdviceInput>();
  const tradesPages = new Map<string, TradesPage>();
  for (const ds of datasets) {
    const { scored: s, screened, adviceInput, observation } = scoreOneToken(ds, nowMs, radarConfig);
    if (s && ds.tradesPage) tradesPages.set(s.mint, ds.tradesPage);
    if (s) {
      scored.push(s);
      if (adviceInput) adviceInputs.set(s.mint, adviceInput);
    }
    if (observation) observations.push(observation);
    if (screened) screenedOut.push(screened);
  }

  // Trending-light (owner 2026-12-05): every top-10 trending mint
  // the full path did not score (dropped for lack of a fetch slot, or
  // screened out) gets Safety + Opportunity from the trending
  // response + RPC — 0 extra CoinGecko calls. Sequential, one token
  // at a time: the RPC pacer spaces the reads, and a burst across
  // tokens is exactly what rate-limited the cycle on 2026-12-05.
  // Promotion (owner 2026-12-05): the light scorer also gets the
  // CoinGecko client, so it fetches top_holders + holders_chart +
  // pool trades (+ the early range for a young token) and can score
  // the token 'full' — unless the quota guard said 'cache-only',
  // in which case the promotion is skipped and the token stays
  // light (the guard's call budget wins over the promotion).
  const lightEarlyByMint = new Map<string, EarlyTradeSummary | null>();
  {
    const scoredMints = new Set(scored.map((t) => t.mint));
    const screenedMints = new Set(screenedOut.map((s) => s.mint));
    for (const c of discovery.trendingTokens) {
      if ((c.trendingRank ?? 99) > TRENDING_LIGHT_MAX_RANK) continue;
      if (scoredMints.has(c.mint)) continue;
      const { scored: s, observation, screened, earlyTrades, tradesPage } = await scoreTrendingLight({
        candidate: c,
        history: historyByMint.get(c.mint) ?? [],
        rpc: opts.rpc,
        nowMs,
        radarConfig,
        client: discovery.quotaCheck?.decision === 'cache-only' ? undefined : client,
      });
      if (earlyTrades !== null) lightEarlyByMint.set(c.mint, earlyTrades);
      if (s && tradesPage) tradesPages.set(s.mint, tradesPage);
      if (s) {
        scored.push(s);
        scoredMints.add(s.mint);
        if (observation) observations.push(observation);
        // The full path rejected this token (it is in screenedOut);
        // the light path scored it anyway per the trending-coverage
        // rule — it must not appear as both scored and screened out.
        const idx = screenedOut.findIndex((x) => x.mint === s.mint);
        if (idx >= 0) screenedOut.splice(idx, 1);
      }
      // A light-screened token is recorded once (the full path may
      // already have screened it with the v0 reasons).
      if (screened && !screenedMints.has(screened.mint)) {
        screenedOut.push(screened);
        screenedMints.add(screened.mint);
      }
    }
  }
  if (scored.length === 0) {
    // Phase 3 micro-fix (T72): preserve the discovery warnings (incl.
    // the persistWarning) on this failure path. runRadarCommand reads
    // them from the thrown error and surfaces them in the failed-cycle
    // record + on stderr. Without this, the warnings die with the
    // exception — no snapshot is built on this path, and the CLI catch
    // cannot see them.
    const err = new Error('Meme Radar v0: no token could be scored (all screened out or failed).');
    (err as Error & { discoveryWarnings?: string[] }).discoveryWarnings = discoveryWarnings;
    throw err;
  }

  // p3-v1 Safety screen (owner 2026-12-05): caps and market checks
  // on top of the p2-v2 Safety checks, before any flag is written.
  // CoinGecko token info comes from the cache the previous cycles
  // wrote (state/token-info.json, refreshed hourly); a token without
  // a fresh entry simply has those checks "not run" (confidence down).
  if (radarConfig.safetyScreen) {
    const infoByMint = opts.stateDir ? readTokenInfo(opts.stateDir) : {};
    for (const t of scored) {
      if (!t.safety) continue;
      t.safety = applySafetyScreen(t.safety, screenContextFor(t, infoByMint[t.mint], nowMs), radarConfig.safetyScreen);
    }
  }

  // Radar p4-v1 (test): the extra lane. Same fetch, Safety gather,
  // scorer and Safety screen as above; the result stays in run.extra.
  // A failure here never touches the live cycle.
  const extra: LaneToken[] = [];
  const quotaHigh =
    discovery.quotaCheck !== undefined &&
    (discovery.quotaCheck.decision !== 'ok' || isOverSlowCeiling(discovery.quotaCheck));
  if (extraCandidates.length > 0 && quotaHigh) {
    discoveryWarnings.push('p4-extra-lane-skipped: quota over the 70% slow ceiling');
  } else if (extraCandidates.length > 0) {
    try {
      const extraSets = await assembleAll(extraCandidates);
      const infoByMint = radarConfig.safetyScreen && opts.stateDir ? readTokenInfo(opts.stateDir) : {};
      for (const ds of extraSets) {
        const { scored: s } = scoreOneToken(ds, nowMs, radarConfig);
        if (!s) continue;
        if (radarConfig.safetyScreen && s.safety) {
          s.safety = applySafetyScreen(s.safety, screenContextFor(s, infoByMint[s.mint], nowMs), radarConfig.safetyScreen);
        }
        extra.push({
          token: s,
          safetyInput: ds.safetyInput ?? null,
          early: ds.earlyTrades
            ? {
                uniqueBuyers: ds.earlyTrades.uniqueBuyers,
                buySellRatio: ds.earlyTrades.buySellRatio,
                top3BuyerConcentrationPct: ds.earlyTrades.top3BuyerConcentrationPct,
              }
            : null,
          oldest: oldestOf(ds),
        });
      }
    } catch (err) {
      discoveryWarnings.push(`p4-extra-lane-failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Second look (recheck.ts). Fetch policy only: the scorer, the
  // Safety gather, the screen and the confidence rule are the locked
  // ones. Kept apart from `scored`, so it never reaches a flag or the
  // p4 lane; the CLI writes its snapshot rows and history records.
  const recheck: ScoredToken[] = [];
  const recheckObs: RadarObservation[] = [];
  if (opts.recheck === true && opts.stateDir) {
    const taken = new Set<string>([...liveMints, ...extraCandidates.map((c) => c.mint), ...scored.map((t) => t.mint)]);
    const picks = pickRecheck(readRecentSnapshotRows(opts.stateDir, nowMs), nowMs, taken);
    if (picks.length > 0 && quotaHigh) {
      discoveryWarnings.push('second-look-skipped: quota over the 70% slow ceiling');
    } else if (picks.length > 0) {
      try {
        const past = readSnapshotHistory(opts.stateDir, new Set(picks.map((c) => c.mint)));
        for (const [m, rows] of past) historyByMint.set(m, rows);
        const sets = await assembleAll(picks);
        if (radarConfig.safetyScreen) {
          await refreshTokenInfo(client, opts.stateDir, picks.map((c) => c.mint), nowMs, picks.length);
        }
        const infoByMint = radarConfig.safetyScreen ? readTokenInfo(opts.stateDir) : {};
        for (const ds of sets) {
          const { scored: s, observation } = scoreOneToken(ds, nowMs, radarConfig);
          if (!s || !observation) continue;
          if (radarConfig.safetyScreen && s.safety) {
            s.safety = applySafetyScreen(s.safety, screenContextFor(s, infoByMint[s.mint], nowMs), radarConfig.safetyScreen);
          }
          recheck.push(s);
          recheckObs.push(observation);
        }
      } catch (err) {
        discoveryWarnings.push(`second-look-failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Second pass: symbol duplicates affect advice (same inputs, only
  // the duplicate flag flips).
  const dups = detectSymbolDuplicates(scored);
  if (dups.size > 0) {
    for (const t of scored) {
      if (!dups.has(t.mint)) continue;
      t.flags.push('SYMBOL_DUPLICATE');
      const input = adviceInputs.get(t.mint);
      if (input) t.advice = classifyAdvice({ ...input, symbolDuplicate: true });
    }
  }

  // The snapshot is the ranked top `limit` — plus, at the default
  // limit, EVERY top-10 trending token (owner 2026-12-05: trending is
  // mandatory; a trending token without a score makes the Guardian
  // useless for the traders who look at trending first). An explicit
  // smaller --limit is an operator cap and still wins (the --limit 1
  // test depends on it).
  const rankedAll = rankTokens(scored);
  let ranked = rankedAll.slice(0, limit);
  if (limit >= MAX_TOKENS) {
    const inSnapshot = new Set(ranked.map((t) => t.mint));
    const trendingTop10 = rankedAll.filter(
      (t) => (t.trendingRank ?? 99) <= TRENDING_LIGHT_MAX_RANK && !inSnapshot.has(t.mint),
    );
    if (trendingTop10.length > 0) {
      ranked = rankTokens([...ranked, ...trendingTop10]);
    }
  }
  const stats: RadarSnapshot['stats'] = {
    // Pools discovered across both sources (before dedupe).
    discoveredPools: discovery.discoveredPoolsTrending + discovery.discoveredPoolsNew,
    // Distinct mints after merge (selected + dropped).
    distinctTokens: candidates.length + discovery.droppedCandidates.length,
    screenedOut: screenedOut.length,
    scored: ranked.length,
    apiCalls: client.callCount,
    discoveredPoolsTrending: discovery.discoveredPoolsTrending,
    discoveredPoolsNew: discovery.discoveredPoolsNew,
    droppedCandidates: discovery.droppedCandidates.length,
    newPoolsCalls: discovery.newPoolsCalls,
    discoverySources: discovery.discoverySources,
    discoveryWarnings,
  };
  // Only present when a checkpoint write was attempted (T32): the
  // field must not appear as an `undefined` own key, which would
  // break the strict stats deep-equal in the existing T5 test.
  if (firstSeenUnpersisted !== undefined) stats.firstSeenUnpersisted = firstSeenUnpersisted;
  const snapshot: RadarSnapshot = {
    version: 1,
    generatedAt: nowIso,
    source: client.tier === 'demo' ? 'coingecko-demo' : 'coingecko-pro',
    mode: 'live',
    tokens: ranked,
    screenedOut,
    droppedCandidates: discovery.droppedCandidates,
    stats,
    ...(recheck.length > 0 ? { recheck } : {}),
  };
  // P2-4: flag/block decisions for the RANKED tokens (the snapshot's
  // top N). The early-trade summary comes from the token's datasets.
  const datasetsByMint = new Map(datasets.map((d) => [d.candidate.mint, d]));
  const configHash = opts.configHash ?? 'unknown';
  const flagRows: Omit<FlagRow, 'prevHash' | 'hash'>[] = [];
  for (const t of ranked) {
    const ds = datasetsByMint.get(t.mint);
    const early = ds?.earlyTrades
      ? {
          uniqueBuyers: ds.earlyTrades.uniqueBuyers,
          buySellRatio: ds.earlyTrades.buySellRatio,
          top3BuyerConcentrationPct: ds.earlyTrades.top3BuyerConcentrationPct,
        }
      : lightEarlyByMint.get(t.mint) ?? null;
    flagRows.push(...evaluateFlagsForToken(t, radarConfig, configHash, nowIso, early));
  }
  return {
    snapshot,
    startedAt: nowIso,
    generatedAt: nowIso,
    observations: [...observations, ...recheckObs],
    scored,
    recheck,
    screenedOut,
    failedMints: [],
    errors: [],
    universePools: discovery.discoveredPools,
    flagRows,
    tradesPages,
    quotaCheck: discovery.quotaCheck,
    extra,
    liveInputs: new Map(
      scored.map((t) => {
        const ds = datasetsByMint.get(t.mint);
        const early = ds?.earlyTrades
          ? {
              uniqueBuyers: ds.earlyTrades.uniqueBuyers,
              buySellRatio: ds.earlyTrades.buySellRatio,
              top3BuyerConcentrationPct: ds.earlyTrades.top3BuyerConcentrationPct,
            }
          : lightEarlyByMint.get(t.mint) ?? null;
        return [t.mint, { safetyInput: ds?.safetyInput ?? null, early, oldest: ds ? oldestOf(ds) : null }];
      }),
    ),
  };
}

/**
 * Builds the history CyclePayload for one radar cycle. Maps the scored
 * tokens (the FULL list, before the limit slice) to observation +
 * score records. The status is derived by the history (complete when
 * failedMints and errors are both empty). Screened-out tokens are
 * recorded (mint + reasons) but carry no observation/score rows.
 * The snapshot in the payload is the ranked snapshot (top N).
 */
export function buildCyclePayload(run: RadarRun, runId: string): CyclePayload {
  const obsByMint = new Map(run.observations.map((o) => [o.mint, o]));
  const observations: ObservationRecord[] = [];
  const scores: ScoreRecord[] = [];
  for (const t of [...run.scored, ...(run.recheck ?? [])]) {
    const obs = obsByMint.get(t.mint);
    if (!obs) {
      throw new Error(`buildCyclePayload: scored token ${t.mint} has no observation (internal inconsistency)`);
    }
    observations.push({
      recordType: 'observation',
      schemaVersion: HISTORY_SCHEMA_VERSION,
      runId,
      chainId: HISTORY_CHAIN_ID,
      mint: t.mint,
      startedAt: run.startedAt,
      observedAt: obs.observedAt,
      facts: obs.facts,
      provenance: obs.provenance,
    });
    const components: HistoryComponentResult[] = t.components.map((c) => ({
      key: c.key,
      name: c.name,
      weight: c.weight,
      status: c.status,
      score: c.score,
      band: c.band,
      missing: c.missing,
    }));
    scores.push({
      recordType: 'score',
      schemaVersion: HISTORY_SCHEMA_VERSION,
      scorerVersion: SCORER_VERSION,
      runId,
      chainId: HISTORY_CHAIN_ID,
      mint: t.mint,
      startedAt: run.startedAt,
      observedAt: obs.observedAt,
      symbol: t.symbol,
      name: t.name,
      lifecycle: t.lifecycle,
      primaryPool: t.primaryPool,
      oldestPool: t.oldestPool,
      components,
      composite: t.composite,
      coveragePct: t.coveragePct,
      scoreStatus: t.scoreStatus,
      confidencePct: t.confidencePct,
      confidenceBand: t.confidenceBand,
      advice: t.advice,
      flags: t.flags,
      missing: t.missing,
    });
  }
  return {
    runId,
    startedAt: run.startedAt,
    generatedAt: run.generatedAt,
    observations,
    scores,
    // Second-look tokens carry observation + score rows too, so they are scored mints here.
    scoredMints: [...run.scored, ...(run.recheck ?? [])].map((t) => t.mint),
    orphanMints: [],
    failedMints: run.failedMints,
    errors: run.errors,
    screenedOut: run.screenedOut.map((s) => ({ mint: s.mint, reasons: s.reasons })),
    snapshot: run.snapshot,
  };
}
