/**
 * Backtest comparison: p3-v1 Safety screen vs p2-v2 on the SAME
 * flags (owner 2026-12-05: a rules change ships only with a
 * comparison on the data already logged).
 *
 * Every full-scoring flag written under p2-v2 (safetyVersion without
 * a screen) is replayed through applySafetyScreen using only what the
 * flag row stored at the time: its p2 Safety and confidence, phase,
 * holder count and liquidity, plus the pool age from the universe log
 * (pool created-at at the same pool). The two CoinGecko token-info
 * checks (honeypot flag, developer holding) were not run then, so the
 * replay counts them as not run — exactly what p3-v1 would have seen.
 *
 * Because the screen never raises a score, a p2 flag is either KEPT
 * (p3 Safety still meets the preset minimum) or DROPPED (it would have
 * been a block). The comparison reports runs and rugs among both, so
 * anyone can see whether the screen dropped good calls or bad ones.
 */
import type { FlagRow } from './flags';
import type { OutcomeResult } from './outcomes';
import type { RadarConfig, SafetyResult } from './radar-scores';
import { applySafetyScreen } from './safety-screen';
import type { UniverseRow } from './universe';

export interface CompareBucket {
  n: number;
  resolved: number;
  runs: number;
  rugs: number;
}

export interface SafetyComparePreset {
  /** Every p2-v2 full-scoring flag of this preset. */
  p2: CompareBucket;
  /** The subset p3-v1 would still have flagged. */
  kept: CompareBucket;
  /** The subset p3-v1 would have blocked instead. */
  dropped: CompareBucket;
  /** Why the dropped flags fell below the minimum (cap or penalty text, counted). */
  dropReasons: { reason: string; n: number }[];
}

export interface SafetyCompare {
  fromVersion: string;
  toVersion: string;
  /** Checks the replay could not run on past flags (not stored then). */
  notReplayed: string[];
  presets: Record<'safe' | 'balanced' | 'degen', SafetyComparePreset>;
}

function bucket(): CompareBucket {
  return { n: 0, resolved: 0, runs: 0, rugs: 0 };
}

function add(b: CompareBucket, o: OutcomeResult | undefined): void {
  b.n += 1;
  if (o && o.status !== 'PENDING') b.resolved += 1;
  if (o?.status === 'RUN') b.runs += 1;
  if (o?.status === 'RUG') b.rugs += 1;
}

/** Strip numbers so "Capped at 78.6: only 71% of the checks ran" groups as one reason. */
function reasonKey(r: string): string {
  return r.replace(/^Capped at [\d.]+: /, 'Capped: ').replace(/\d+(\.\d+)?/g, 'N');
}

export function compareSafetyScreen(
  flags: FlagRow[],
  outcomesByFlagId: Map<string, OutcomeResult>,
  universe: UniverseRow[],
  cfg: RadarConfig,
  fromVersion = 'p2-v2',
): SafetyCompare | null {
  if (!cfg.safetyScreen) return null;
  // Pool created-at per mint+pool from the universe log.
  const createdAt = new Map<string, number>();
  for (const u of universe) {
    if (!u.poolCreatedAt) continue;
    const t = Date.parse(u.poolCreatedAt);
    if (Number.isFinite(t)) createdAt.set(`${u.mint}|${u.pool}`, t);
  }
  const presets = {} as Record<'safe' | 'balanced' | 'degen', SafetyComparePreset>;
  for (const preset of ['safe', 'balanced', 'degen'] as const) {
    const p2 = bucket();
    const kept = bucket();
    const dropped = bucket();
    const reasons = new Map<string, number>();
    const min = cfg.presets[preset].safetyMin;
    for (const f of flags) {
      if (f.preset !== preset || f.kind !== 'flag') continue;
      if ((f.scoring ?? 'full') !== 'full') continue;
      if (f.safetyVersion && f.safetyVersion.includes('+screen')) continue; // already p3
      if (f.safety === null || f.safetyConfidence === null) continue;
      const o = outcomesByFlagId.get(f.flagId);
      add(p2, o);
      const base: SafetyResult = { score: f.safety, confidence: f.safetyConfidence, dangers: [], reasons: [], unavailable: [] };
      const created = f.pool ? createdAt.get(`${f.mint}|${f.pool}`) : undefined;
      const s = applySafetyScreen(
        base,
        {
          phase: f.phase,
          ageHours: created !== undefined ? (Date.parse(f.ts) - created) / 3_600_000 : null,
          holderCount: f.holders,
          liquidityUsd: f.liquidityUsd,
          honeypot: null,
          devHoldingPct: null,
        },
        cfg.safetyScreen,
      );
      if (s.score >= min && s.dangers.length === 0) {
        add(kept, o);
      } else {
        add(dropped, o);
        // The step that pushed it under: the last cap, else the last penalty.
        const why = s.caps.length > 0 ? s.caps[s.caps.length - 1] : s.reasons[s.reasons.length - 1] ?? 'penalty';
        const k = reasonKey(why);
        reasons.set(k, (reasons.get(k) ?? 0) + 1);
      }
    }
    presets[preset] = {
      p2,
      kept,
      dropped,
      dropReasons: [...reasons.entries()].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n),
    };
  }
  return {
    fromVersion,
    toVersion: cfg.version,
    notReplayed: ['honeypot flag (CoinGecko token info, not fetched before p3-v1)', 'developer holding (same)'],
    presets,
  };
}
