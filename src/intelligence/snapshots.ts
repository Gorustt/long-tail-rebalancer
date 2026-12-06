/**
 * Backtest snapshot rows (P2-4/P5) — one compact JSON line per scored
 * token per radar cycle, appended to state/snapshots/YYYY-MM-DD.jsonl.
 *
 * This is the durable backtest dataset: every row carries exactly the
 * fields the owner listed (timestamp, mint, pool, phase + graduation %,
 * price, volume, liquidity, holders, Safety score, Opportunity score,
 * confidence). The Opportunity fields are null until P2-4 wires the
 * Opportunity scorer — the column exists now so the schema never
 * changes shape mid-collection.
 *
 * Storage: state/ is gitignored, so the data is never committed.
 * Only this schema (docs/radar-snapshots.md) and a small example are
 * committed. The append never fails a cycle: the CLI catches errors
 * and warns.
 */
import type { MarketPulse } from './fetch';
import * as fs from 'fs';
import * as path from 'path';
import { RadarRun } from './radar';
import type { ScoredToken } from './types';

export interface SnapshotRow {
  /** Cycle time (the run's generatedAt, ISO). */
  ts: string;
  runId: string;
  mint: string;
  symbol: string | null;
  /** Primary pool address (largest by reserve). */
  pool: string | null;
  /** 'bonding-curve' | 'migrated' | 'other' (launchpad_details; 'other' when absent). */
  phase: 'bonding-curve' | 'migrated' | 'other';
  /** Graduation % while on the bonding curve; null otherwise. */
  graduationPct: number | null;
  priceUsd: number | null;
  /**
   * Token-endpoint price (price_usd) kept for audit alongside the
   * primary-pool priceUsd (same-pool rule, 2026-12-05). Null when the
   * token endpoint was not fetched (trending-light path).
   */
  tokenPriceUsd?: number | null;
  volumeH24Usd: number | null;
  liquidityUsd: number | null;
  holders: number | null;
  /** Safety score 0-100 (P2-3); null when the RPC inputs were not gathered. */
  safety: number | null;
  /** Safety confidence 0-100 (share of safety signals available). */
  safetyConfidence: number | null;
  /** Opportunity score 0-100 (P2-4); null until P2-4 wires it. */
  opportunity: number | null;
  /** Opportunity confidence 0-100; null until P2-4 wires it. */
  opportunityConfidence: number | null;
  /** v0 overall confidence 0-100. */
  confidence: number;
  /** Latest-trades page volume in USD (for the volume trend). null when trades were not fetched. */
  tradeVolumeUsd: number | null;
  /** Latest-trades page trade count (for the tx trend). null when trades were not fetched. */
  tradeCount: number | null;
  /** 1-based trending_pools rank (owner 2026-12-05); null when not trending. */
  trendingRank: number | null;
  /**
   * How the row was scored: 'light' = the trending-light path (0
   * extra CoinGecko calls), 'full' = the full per-token fetch.
   * Optional — rows written before the coverage change (2026-12-05)
   * have no field and count as 'full'. The first cycle with 'light'
   * rows marks the coverage change, so metrics before/after split on
   * this field.
   */
  scoring?: 'full' | 'light';
  /**
   * Score flags (e.g. PRICE_SOURCE_MISMATCH, DATA_DIVERGENCE) — shown
   * in Radar's Why column. Omitted when empty so old rows stay valid.
   */
  flags?: string[];
  /** Token logo URL (CoinGecko/GeckoTerminal), display only. Omitted when none. */
  imageUrl?: string;
  /** Primary-pool market pulse, display only. Omitted when none. */
  market?: MarketPulse;
  /**
   * Danger signals the Safety scorer measured this cycle (e.g.
   * mintAuthorityActive, topHolderPctOver30); [] when none. Omitted when
   * Safety was not scored (rows before 2026-12-06 have no field). Later
   * layers (Token-2022 scan, deployer book, entry guard) are recorded per
   * cycle in state/books/checks.
   */
  dangers?: string[];
}

export function snapshotRowsForRun(run: RadarRun, runId: string): SnapshotRow[] {
  return [...run.scored, ...(run.recheck ?? [])].map((t) => snapshotRowFor(t, run.generatedAt, runId));
}

/** One snapshot row for one scored token (also used by the radar p4 test lane for its own log). */
export function snapshotRowFor(t: ScoredToken, ts: string, runId: string): SnapshotRow {
  return {
    ts,
    runId,
    mint: t.mint,
    symbol: t.symbol,
    pool: t.primaryPool,
    phase: t.phase ?? 'other',
    graduationPct: t.graduationPct ?? null,
    priceUsd: t.facts.priceUsd,
    tokenPriceUsd: t.facts.tokenPriceUsd ?? null,
    volumeH24Usd: t.facts.volumeH24Usd,
    liquidityUsd: t.facts.totalReserveUsd,
    holders: t.facts.holderCount,
    /** Score flags (e.g. PRICE_SOURCE_MISMATCH) — shown in Radar's Why column. */
    flags: t.flags.length > 0 ? [...t.flags] : undefined,
    safety: t.safety?.score ?? null,
    safetyConfidence: t.safety?.confidence ?? null,
    opportunity: t.opportunity?.score ?? null,
    opportunityConfidence: t.opportunity?.confidence ?? null,
    confidence: t.confidencePct,
    tradeVolumeUsd: t.tradeVolumeUsd ?? null,
    tradeCount: t.tradeCount ?? null,
    trendingRank: t.trendingRank ?? null,
    scoring: t.scoring ?? 'full',
    imageUrl: t.imageUrl ?? undefined,
    market: t.market ?? undefined,
    dangers: t.safety ? [...(t.safety.dangers ?? [])] : undefined,
  };
}

/** One file per UTC day: <stateDir>/snapshots/YYYY-MM-DD.jsonl. */
export function snapshotRowsPath(stateDir: string, ts: string): string {
  const day = new Date(ts).toISOString().slice(0, 10);
  return path.join(stateDir, 'snapshots', `${day}.jsonl`);
}

/** Append the run's rows; returns the file path. Creates the dir as needed. */
export function appendSnapshotRows(stateDir: string, run: RadarRun, runId: string): string {
  const rows = snapshotRowsForRun(run, runId);
  if (rows.length === 0) return snapshotRowsPath(stateDir, run.generatedAt);
  const filePath = snapshotRowsPath(stateDir, run.generatedAt);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.appendFileSync(filePath, lines, 'utf8');
  return filePath;
}

/**
 * Read the previous snapshot rows for a set of mints (today's file +
 * yesterday's), oldest first. Used for the Opportunity trends and the
 * fade inputs — only PAST cycles, never the current one (no
 * lookahead: the file is written by the CLI after runRadar returns,
 * so it never contains this run's rows).
 */
export function readSnapshotHistory(stateDir: string, mints: Set<string>): Map<string, SnapshotRow[]> {
  const out = new Map<string, SnapshotRow[]>();
  for (const m of mints) out.set(m, []);
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  for (const day of [yesterday, today]) {
    const filePath = snapshotRowsPath(stateDir, `${day}T00:00:00.000Z`);
    if (!fs.existsSync(filePath)) continue;
    for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as SnapshotRow;
        if (mints.has(row.mint)) out.get(row.mint)?.push(row);
      } catch {
        // Skip a malformed line.
      }
    }
  }
  for (const rows of out.values()) rows.sort((a, b) => a.ts.localeCompare(b.ts));
  return out;
}
