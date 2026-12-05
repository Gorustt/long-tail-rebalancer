/**
 * Second look (coverage fix, 2026-12-05). Measured on 5 Dec: 238 of
 * the day's 255 radar tokens were pump.fun bonding-curve launches read
 * about one minute after creation. At that age CoinGecko has no holder
 * list, no holder chart and often no reserve yet, and the trend inputs
 * need a previous row, so the token ended as "Not enough data" and was
 * never read again. Probed live the same day: 20 tokens read hours
 * earlier all had a reserve by then and 16 had a holder list.
 *
 * This file only picks WHICH tokens to fetch again; the fetch, the
 * Safety gather, the scorer and the confidence rule are the locked
 * ones, unchanged. A second-look token gets a new snapshot row (the
 * Radar shows its latest row) and a history observation. It is never
 * a flag candidate and never enters the p4 test lane, so the locked
 * flag log and the anchored p4 universe are untouched.
 */
import * as fs from 'fs';
import { snapshotRowsPath, type SnapshotRow } from './snapshots';
import type { PoolData, TrendingCandidate } from './fetch';

export interface RecheckPolicy {
  /** Tokens fetched again per cycle, at most. */
  maxPerCycle: number;
  /** First look at least this long ago (data needs time to appear). */
  minAgeMin: number;
  /** First look at most this long ago. */
  maxAgeHours: number;
  /** Latest look at least this long ago. */
  minGapMin: number;
  /** Looks per token in all (the first one included). */
  maxLooks: number;
}

export const RECHECK_POLICY: RecheckPolicy = {
  maxPerCycle: 6,
  minAgeMin: 20,
  maxAgeHours: 6,
  minGapMin: 20,
  maxLooks: 3,
};

const lowConfidence = (r: SnapshotRow): boolean =>
  r.safetyConfidence === null || r.safetyConfidence < 50 || r.opportunityConfidence === null || r.opportunityConfidence < 50;

/**
 * Tokens whose latest row is still below the confidence line, first
 * seen between minAgeMin and maxAgeHours ago, not looked at in the
 * last minGapMin, with fewer than maxLooks rows. Busiest first (24h
 * volume of the latest row), then oldest first look.
 */
export function pickRecheck(
  rows: SnapshotRow[],
  nowMs: number,
  exclude: ReadonlySet<string>,
  policy: RecheckPolicy = RECHECK_POLICY,
): TrendingCandidate[] {
  const byMint = new Map<string, SnapshotRow[]>();
  for (const r of rows) {
    if (exclude.has(r.mint)) continue;
    const list = byMint.get(r.mint);
    if (list) list.push(r);
    else byMint.set(r.mint, [r]);
  }
  const picks: { first: number; firstTs: string; last: SnapshotRow }[] = [];
  for (const list of byMint.values()) {
    list.sort((a, b) => a.ts.localeCompare(b.ts));
    const first = Date.parse(list[0].ts);
    const last = list[list.length - 1];
    if (!Number.isFinite(first) || last.pool === null) continue;
    if (list.length >= policy.maxLooks) continue;
    if (!lowConfidence(last)) continue;
    const age = nowMs - first;
    if (age < policy.minAgeMin * 60_000 || age > policy.maxAgeHours * 3_600_000) continue;
    if (nowMs - Date.parse(last.ts) < policy.minGapMin * 60_000) continue;
    picks.push({ first, firstTs: list[0].ts, last });
  }
  picks.sort((a, b) => (b.last.volumeH24Usd ?? -1) - (a.last.volumeH24Usd ?? -1) || a.first - b.first);
  const nowIso = new Date(nowMs).toISOString();
  return picks.slice(0, policy.maxPerCycle).map(({ last, firstTs }) => candidateFromRow(last, nowIso, firstTs));
}

function candidateFromRow(r: SnapshotRow, nowIso: string, firstTs: string): TrendingCandidate {
  const pool: PoolData = {
    address: r.pool,
    name: null,
    createdAt: null,
    priceUsd: null,
    reserveUsd: null,
    marketCapUsd: null,
    fdvUsd: null,
    priceChangeH1: null,
    priceChangeH24: null,
    volumeH24: null,
    uniqueTradersH24: null,
    buysH24: null,
    sellsH24: null,
  };
  return {
    mint: r.mint,
    symbol: r.symbol,
    name: null,
    discoveryPool: pool,
    discoverySource: 'new_pools',
    discoveryFetchedAt: nowIso,
    discoveryPoolAddress: r.pool,
    alsoInOtherSource: false,
    trendingRank: null,
    imageUrl: r.imageUrl ?? null,
    firstSeenAt: firstTs,
  };
}

/** Every snapshot row of today and yesterday (UTC), unsorted. A missing or malformed line is skipped. */
export function readRecentSnapshotRows(stateDir: string, nowMs: number): SnapshotRow[] {
  const out: SnapshotRow[] = [];
  for (const t of [nowMs - 86_400_000, nowMs]) {
    const file = snapshotRowsPath(stateDir, new Date(t).toISOString());
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as SnapshotRow);
      } catch {
        // skip a malformed line
      }
    }
  }
  return out;
}
