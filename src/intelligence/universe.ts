/**
 * Universe log (P2-4) — every pool the discovery step saw, from the
 * responses ALREADY fetched (trending_pools page 1 + new_pools pages),
 * with NO extra API calls.
 *
 * Purpose: recall + baseline. Only ~6-8 tokens get scored per cycle,
 * which is too few to measure how many runners Guardian missed. The
 * universe is the full set of pools that were visible at each poll,
 * so the evaluator can ask, for any token that later became a RUN:
 * was it in the universe, and did Guardian flag it first?
 *
 * One JSON line per pool per cycle (deduped by pool address within
 * the run): state/universe/YYYY-MM-DD.jsonl (gitignored, never
 * committed). Append-only; a failed append never fails the cycle.
 */
import * as fs from 'fs';
import * as path from 'path';
import { TrendingCandidate } from './fetch';

export interface UniverseRow {
  ts: string;
  runId: string;
  mint: string;
  symbol: string | null;
  pool: string;
  dexId: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volumeH24Usd: number | null;
  poolCreatedAt: string | null;
  /** Pool age in hours at the poll time (null when createdAt is missing). */
  ageHours: number | null;
  source: 'trending_pools' | 'new_pools';
  /** 1-based rank in the trending_pools response (owner 2026-12-05). Absent/null for new_pools-only pools. */
  trendingRank?: number | null;
}

export function universeRowsForRun(
  pools: TrendingCandidate[],
  ts: string,
  runId: string,
): UniverseRow[] {
  const seen = new Set<string>();
  const rows: UniverseRow[] = [];
  for (const c of pools) {
    const pool = c.discoveryPool;
    if (!pool.address || seen.has(pool.address)) continue;
    seen.add(pool.address);
    const ageHours =
      pool.createdAt !== null
        ? Math.max(0, (Date.parse(ts) - Date.parse(pool.createdAt)) / 3_600_000)
        : null;
    rows.push({
      ts,
      runId,
      mint: c.mint,
      symbol: c.symbol,
      pool: pool.address,
      dexId: pool.dexId ?? null,
      priceUsd: pool.priceUsd ?? null,
      liquidityUsd: pool.reserveUsd,
      volumeH24Usd: pool.volumeH24,
      poolCreatedAt: pool.createdAt,
      ageHours: ageHours === null ? null : Math.round(ageHours * 100) / 100,
      source: c.discoverySource,
      trendingRank: c.trendingRank ?? null,
    });
  }
  return rows;
}

export function universeRowsPath(stateDir: string, ts: string): string {
  const day = new Date(ts).toISOString().slice(0, 10);
  return path.join(stateDir, 'universe', `${day}.jsonl`);
}

export function appendUniverseRows(
  stateDir: string,
  pools: TrendingCandidate[],
  ts: string,
  runId: string,
): { filePath: string; rows: number } {
  const rows = universeRowsForRun(pools, ts, runId);
  if (rows.length === 0) return { filePath: universeRowsPath(stateDir, ts), rows: 0 };
  const filePath = universeRowsPath(stateDir, ts);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return { filePath, rows: rows.length };
}
