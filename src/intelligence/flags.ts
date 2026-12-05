/**
 * Flag / block log (P2-4) — the "Caught early" dataset.
 *
 * A FLAG is the first time a token meets a preset's thresholds:
 *   Opportunity >= preset.opportunityMin AND Safety >= preset.safetyMin
 *   AND no danger signal (a clear scam sign is never flagged, even
 *   for Degen).
 * A BLOCK is a token whose Opportunity meets a preset's minimum but
 * whose Safety does not (or which carries a danger signal) — recorded
 * with the reason, because a block that later RUGS is a "rug avoided"
 * and a block that later RUNS is a "false block".
 *
 * Append-only, chained hash: each row carries prevHash (the previous
 * row's hash, '' for the first) and hash = sha256(prevHash + the
 * canonical JSON of the row without its hash). The log is never edited
 * or recomputed — a flag keeps the scorer version it was written
 * with (see safetyVersion / opportunityVersion / configHash).
 *
 * Cooldown: one flag (or block) per token per preset per 24h.
 *
 * Storage: state/flags/YYYY-MM-DD.jsonl (gitignored, never committed).
 * A failed append never fails the cycle.
 */
import * as crypto from 'node:crypto';
import * as fs from 'fs';
import * as path from 'path';
import { RadarConfig, PresetConfig, SAFETY_VERSION, OPPORTUNITY_VERSION } from './radar-scores';
import { ScoredToken } from './types';

export type FlagPreset = 'safe' | 'balanced' | 'degen';
export const FLAG_PRESETS: FlagPreset[] = ['safe', 'balanced', 'degen'];

export interface EarlyTradeSummary {
  uniqueBuyers: number | null;
  buySellRatio: number | null;
  top3BuyerConcentrationPct: number | null;
}

export interface FlagRow {
  flagId: string;
  kind: 'flag' | 'block';
  ts: string;
  preset: FlagPreset;
  mint: string;
  symbol: string | null;
  pool: string | null;
  phase: 'bonding-curve' | 'migrated' | 'other';
  graduationPct: number | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  holders: number | null;
  safety: number | null;
  safetyConfidence: number | null;
  opportunity: number | null;
  opportunityConfidence: number | null;
  confidence: number;
  reason: string;
  earlyTrades: EarlyTradeSummary | null;
  /**
   * How the token was scored when this row was written (owner
   * 2026-12-05, light-scoring fix): 'full' = the full signal set,
   * 'light' = scored from the trending response + RPC with holder /
   * early-buyer signals missing. Absent on rows written before this
   * change — those are all full-path rows, so readers treat an
   * absent field as 'full'. Light rows are still written (the event
   * happened) but are tagged and excluded from the main metrics
   * and from the "Caught early" card (see computePresetMetrics).
   */
  scoring?: 'full' | 'light';
  safetyVersion: string;
  opportunityVersion: string;
  configHash: string;
  prevHash: string;
  hash: string;
}

export function sha256Hex(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

export function flagIdFor(mint: string, preset: FlagPreset, kind: 'flag' | 'block', ts: string): string {
  return `${kind}-${mint.slice(0, 8)}-${preset}-${Date.parse(ts)}`;
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

/**
 * Decide flags/blocks for one scored token, per preset. Pure — no I/O.
 * Returns rows WITHOUT prevHash/hash (chaining happens at append time).
 */
export function evaluateFlagsForToken(
  scored: ScoredToken,
  cfg: RadarConfig,
  configHash: string,
  nowIso: string,
  earlyTrades: EarlyTradeSummary | null,
): Omit<FlagRow, 'prevHash' | 'hash'>[] {
  const opp = scored.opportunity?.score ?? null;
  const oppConf = scored.opportunity?.confidence ?? null;
  const saf = scored.safety?.score ?? null;
  const safConf = scored.safety?.confidence ?? null;
  if (opp === null) return [];
  const out: Omit<FlagRow, 'prevHash' | 'hash'>[] = [];
  const base = {
    mint: scored.mint,
    symbol: scored.symbol,
    pool: scored.primaryPool,
    phase: scored.phase ?? 'other',
    graduationPct: scored.graduationPct ?? null,
    priceUsd: scored.facts.priceUsd,
    marketCapUsd: scored.facts.marketCapUsd,
    liquidityUsd: scored.facts.totalReserveUsd,
    holders: scored.facts.holderCount,
    safety: saf,
    safetyConfidence: safConf,
    opportunity: opp,
    opportunityConfidence: oppConf,
    confidence: scored.confidencePct,
    scoring: scored.scoring ?? 'full',
    earlyTrades,
    safetyVersion: scored.safety?.screen ? `${SAFETY_VERSION}+${scored.safety.screen}` : SAFETY_VERSION,
    opportunityVersion: OPPORTUNITY_VERSION,
    configHash,
  };
  for (const preset of FLAG_PRESETS) {
    const p: PresetConfig = cfg.presets[preset];
    if (opp < p.opportunityMin) continue;
    const dangers = scored.safety?.dangers ?? [];
    if (saf !== null && saf >= p.safetyMin && dangers.length === 0) {
      out.push({
        ...base,
        flagId: flagIdFor(scored.mint, preset, 'flag', nowIso),
        kind: 'flag',
        ts: nowIso,
        preset,
        reason: `opportunity ${round1(opp)} >= ${p.opportunityMin}, safety ${round1(saf)} >= ${p.safetyMin}`,
      });
    } else {
      const why =
        dangers.length > 0
          ? `danger: ${dangers.join(', ')}`
          : saf === null
            ? 'safety unavailable'
            : `safety ${round1(saf)} < ${p.safetyMin}`;
      out.push({
        ...base,
        flagId: flagIdFor(scored.mint, preset, 'block', nowIso),
        kind: 'block',
        ts: nowIso,
        preset,
        reason: `opportunity ${round1(opp)} >= ${p.opportunityMin} but ${why}`,
      });
    }
  }
  return out;
}

export function flagsRowsPath(stateDir: string, ts: string): string {
  const day = new Date(ts).toISOString().slice(0, 10);
  return path.join(stateDir, 'flags', `${day}.jsonl`);
}

/** Read flag rows from the day files covering [fromMs, toMs]. Malformed lines are skipped. */
export function readFlagRows(stateDir: string, fromMs: number, toMs: number): FlagRow[] {
  const rows: FlagRow[] = [];
  const startDay = new Date(fromMs).toISOString().slice(0, 10);
  const endDay = new Date(toMs).toISOString().slice(0, 10);
  const days: string[] = [startDay];
  if (endDay !== startDay) days.push(endDay);
  for (const day of days) {
    const filePath = path.join(stateDir, 'flags', `${day}.jsonl`);
    if (!fs.existsSync(filePath)) continue;
    for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as FlagRow;
        const t = Date.parse(row.ts);
        if (Number.isFinite(t) && t >= fromMs && t <= toMs) rows.push(row);
      } catch {
        // Skip a malformed line; the log is append-only and the rest stands.
      }
    }
  }
  return rows;
}

/** Verify the chained hash over a list of rows in file order. */
export function verifyFlagChain(rows: FlagRow[]): boolean {
  let prev = '';
  for (const row of rows) {
    if (row.prevHash !== prev) return false;
    const { hash, ...rest } = row;
    if (sha256Hex(prev + JSON.stringify(rest)) !== hash) return false;
    prev = hash;
  }
  return true;
}

/**
 * Append flag/block rows, chaining each row's hash onto the previous
 * row and enforcing the 24h cooldown per (mint, preset, kind).
 * The cooldown is scoring-aware (owner 2026-12-05): a light row is
 * provisional, so it never blocks a later full row for the same
 * (mint, preset, kind) — the full row records the same event with
 * complete data and enters the main metrics. A full row does block
 * a later light row (the event is already recorded with better
 * data). Rows written before the scoring field existed count as
 * 'full'. The log itself is append-only: old rows are never edited.
 * Returns what was written and what the cooldown skipped.
 */
export function appendFlagRows(
  stateDir: string,
  rows: Omit<FlagRow, 'prevHash' | 'hash'>[],
  cfg: RadarConfig,
  nowMs: number,
): { filePath: string; written: number; skipped: number } {
  const nowIso = new Date(nowMs).toISOString();
  const filePath = flagsRowsPath(stateDir, nowIso);
  const cooldownMs = cfg.flags.cooldownHours * 3_600_000;
  const recent = readFlagRows(stateDir, nowMs - cooldownMs, nowMs);
  const inCooldownAny = new Set(recent.map((r) => `${r.mint}|${r.preset}|${r.kind}`));
  const inCooldownFull = new Set(
    recent.filter((r) => (r.scoring ?? 'full') === 'full').map((r) => `${r.mint}|${r.preset}|${r.kind}`),
  );
  const toWrite = rows.filter((r) => {
    const key = `${r.mint}|${r.preset}|${r.kind}`;
    const isLight = (r.scoring ?? 'full') === 'light';
    // Light rows are blocked by any recent row; full rows only by a
    // recent full row.
    if (isLight ? inCooldownAny.has(key) : inCooldownFull.has(key)) return false;
    inCooldownAny.add(key);
    if (!isLight) inCooldownFull.add(key);
    return true;
  });
  if (toWrite.length === 0) return { filePath, written: 0, skipped: rows.length };
  // Chain onto the LAST row ever written (the whole log, not just
  // the last 48h — a gap in the schedule must not restart the chain).
  const flagsDir = path.join(stateDir, 'flags');
  let prev = '';
  if (fs.existsSync(flagsDir)) {
    const files = fs.readdirSync(flagsDir).filter((f) => f.endsWith('.jsonl')).sort();
    for (let i = files.length - 1; i >= 0; i--) {
      const lines = fs.readFileSync(path.join(flagsDir, files[i]), 'utf8').split('\n').filter((l) => l.trim());
      if (lines.length === 0) continue;
      try {
        const last = JSON.parse(lines[lines.length - 1]) as FlagRow;
        if (typeof last.hash === 'string') prev = last.hash;
      } catch {
        // A malformed tail line: keep prev '' only if nothing else found.
      }
      break;
    }
  }
  const chained: FlagRow[] = toWrite.map((r) => {
    const row = { ...r, prevHash: prev } as FlagRow;
    const { hash: _hash, ...rest } = row;
    void _hash;
    row.hash = sha256Hex(prev + JSON.stringify(rest));
    prev = row.hash;
    return row;
  });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, chained.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return { filePath, written: chained.length, skipped: rows.length - chained.length };
}
