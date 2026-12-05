/**
 * Real Volume rv1 — the per-cycle step the radar CLI runs after the
 * flag log: one row per scored token from the trades page the cycle
 * already fetched (0 calls), plus the raw compare
 * (include_anomalous=true, 1 call each) for at most
 * `source.rawCompare.maxPerCycle` tokens. Tokens never compared
 * before go first (trending, then flagged, then the rest), so over a
 * day most scored tokens get one raw compare. Never fails the cycle.
 */
import type { CoinGeckoClient } from './coingecko';
import { fetchPoolTradesRaw } from './fetch';
import type { RadarRun } from './radar';
import {
  appendRealVolumeRows,
  computeRawCompare,
  computeRealVolume,
  readRealVolumeRows,
  type LoadedRealVolumeConfig,
  type RealVolumeRow,
} from './real-volume';

export interface RealVolumeCycleResult {
  rows: number;
  rawCompared: number;
  calls: number;
  filePath: string | null;
}

export async function runRealVolumeCycle(args: {
  client: CoinGeckoClient | null;
  stateDir: string;
  run: Pick<RadarRun, 'scored' | 'flagRows' | 'tradesPages' | 'generatedAt'>;
  runId: string;
  rules: LoadedRealVolumeConfig;
  /** false when the quota guard says slow down: rows are still written, no raw compare. */
  allowCalls: boolean;
}): Promise<RealVolumeCycleResult> {
  const { run, rules } = args;
  const cfg = rules.config;
  const pages = run.tradesPages ?? new Map();
  const rows: RealVolumeRow[] = [];
  for (const t of run.scored) {
    const page = pages.get(t.mint);
    if (!page) continue;
    rows.push({
      ts: run.generatedAt,
      runId: args.runId,
      mint: t.mint,
      symbol: t.symbol,
      pool: page.pool,
      fetchedAt: page.fetchedAt,
      source: page.source,
      rulesVersion: cfg.version,
      rulesHash: rules.hash,
      scoring: t.scoring ?? 'full',
      result: computeRealVolume(page.trades, cfg),
    });
  }
  let rawCompared = 0;
  let calls = 0;
  if (args.client && args.allowCalls && cfg.source.rawCompare.enabled && rows.length > 0) {
    let compared = new Set<string>();
    try {
      compared = new Set(readRealVolumeRows(args.stateDir).filter((r) => r.rawCompare).map((r) => r.mint));
    } catch {
      // no history: everyone is new
    }
    const rank = (r: RealVolumeRow): number => {
      const t = run.scored.find((s) => s.mint === r.mint);
      const trending = typeof t?.trendingRank === 'number' ? 0 : 1;
      const flagged = run.flagRows.some((f) => f.mint === r.mint && f.kind === 'flag') ? 0 : 1;
      return (compared.has(r.mint) ? 10 : 0) + trending * 2 + flagged;
    };
    const order = [...rows].sort((a, b) => rank(a) - rank(b)).slice(0, Math.max(0, cfg.source.rawCompare.maxPerCycle));
    for (const r of order) {
      try {
        calls += 1;
        const raw = await fetchPoolTradesRaw(args.client, r.pool);
        r.rawCompare = computeRawCompare(raw.data, cfg, raw.fetchedAt);
        rawCompared += 1;
      } catch {
        // one failed compare never stops the others
      }
    }
  }
  const filePath = appendRealVolumeRows(args.stateDir, rows);
  return { rows: rows.length, rawCompared, calls, filePath };
}
