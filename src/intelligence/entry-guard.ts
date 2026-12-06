/**
 * Entry guard g1 (config/entry-guard.json): a layer over the locked radar,
 * applied to snapshot/radar.json after its devnet lock, like the Token-2022
 * scan and the deployer book. It never rewrites a locked score, flag or log
 * row; it changes the entry verdict that the site, the chat and the
 * practice portfolio read (row.presets).
 *
 * 1. Overextension: up chg24hMinPct or more in 24h -> a passing preset waits.
 * 2. Falling knife: down chg24hMaxPct or more in 24h -> a passing preset waits.
 * 3. Exchange wallets: a listed exchange hot wallet is left out of the
 *    top-holder and top-10 checks, as pools are, and the Safety penalties
 *    are recomputed with the locked radar's own thresholds.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import type { Holding } from './holder-pills';

export const GUARD_CONFIG_PATH = 'config/entry-guard.json';
export const GUARD_SOURCE = 'Guardian entry guard';

export interface GuardConfig {
  version: string;
  changelog: string[];
  overextension: { chg24hMinPct: number };
  fallingKnife: { chg24hMaxPct: number };
  exchangeWallets: Record<string, string>;
  holders: { maxReadsPerRun: number; ttlMin: number };
}

export function loadGuardConfig(filePath: string): { cfg: GuardConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as GuardConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

/** The locked radar's preset bars and holder checks (config/radar.json). */
export interface RadarRules {
  presets: Record<string, { safetyMin: number; opportunityMin: number }>;
  thresholds: { topHolderDangerPct: number; topHolderHighPct: number; topHolderMediumPct: number; top10HighPct: number };
  penalties: { topHolderPctOver25: number; topHolderPctOver15: number; top10PctOver50: number };
  minConfidence: number;
}

export function radarRulesFrom(radarCfg: {
  presets: Record<string, unknown>;
  safety: { thresholds: RadarRules['thresholds']; penalties: RadarRules['penalties'] };
}): RadarRules {
  const presets: RadarRules['presets'] = {};
  for (const [k, v] of Object.entries(radarCfg.presets)) {
    const p = v as { safetyMin?: unknown; opportunityMin?: unknown };
    if (typeof p.safetyMin === 'number' && typeof p.opportunityMin === 'number') presets[k] = { safetyMin: p.safetyMin, opportunityMin: p.opportunityMin };
  }
  return { presets, thresholds: radarCfg.safety.thresholds, penalties: radarCfg.safety.penalties, minConfidence: 50 };
}

export interface PresetVerdict {
  verdict?: string;
  reason?: string;
  failedOn?: string;
}

export interface GuardRow {
  mint: string;
  symbol?: string | null;
  safety?: number | null;
  safetyConfidence?: number | null;
  opportunity?: number | null;
  opportunityConfidence?: number | null;
  safetyRaw?: { score?: number; confidence?: number } | null;
  safetyCaps?: string[] | null;
  safetyReasons?: string[] | null;
  top1Pct?: number | null;
  top10Pct?: number | null;
  dangers?: string[] | null;
  lowConfidence?: boolean;
  market?: { chg24h?: number | null } | null;
  presets?: Record<string, PresetVerdict> | null;
  brief?: { reds?: { text: string; source: string }[] } & Record<string, unknown>;
  guard?: GuardNote;
}

export interface GuardNote {
  version: string;
  codes: ('overextended' | 'fallingKnife' | 'exchangeHolder')[];
  text: string[];
}

const r1 = (n: number): number => Math.round(n * 10) / 10;
const pctText = (n: number): string => `${n > 0 ? '+' : ''}${Math.round(n)}%`;

/** Overextension or falling knife from the 24h price change; null when neither, or the change is unknown. */
export function timingCheck(row: GuardRow, cfg: GuardConfig): { code: 'overextended' | 'fallingKnife'; text: string } | null {
  const c = row.market?.chg24h;
  if (typeof c !== 'number' || !Number.isFinite(c)) return null;
  if (c >= cfg.overextension.chg24hMinPct) return { code: 'overextended', text: `Up ${pctText(c).slice(1)} in 24h, too late to chase` };
  if (c <= cfg.fallingKnife.chg24hMaxPct) return { code: 'fallingKnife', text: `Down ${pctText(c).slice(1)} in 24h, a falling knife: let it settle` };
  return null;
}

/** Top-holder and top-10 penalty with the locked radar's thresholds. */
export function holderPenalty(top1: number | null, top10: number | null, r: RadarRules): { penalty: number; danger: boolean } {
  let penalty = 0;
  let danger = false;
  if (typeof top1 === 'number') {
    if (top1 > r.thresholds.topHolderDangerPct) {
      danger = true;
      penalty += r.penalties.topHolderPctOver25;
    } else if (top1 > r.thresholds.topHolderHighPct) penalty += r.penalties.topHolderPctOver25;
    else if (top1 > r.thresholds.topHolderMediumPct) penalty += r.penalties.topHolderPctOver15;
  }
  if (typeof top10 === 'number' && top10 > r.thresholds.top10HighPct) penalty += r.penalties.top10PctOver50;
  return { penalty, danger };
}

/** Same verdict and reason shape as the locked decision step (d1-v2). */
export function presetVerdict(row: GuardRow, bar: { safetyMin: number; opportunityMin: number }, r: RadarRules): PresetVerdict {
  const s = row.safety, sc = row.safetyConfidence, o = row.opportunity, oc = row.opportunityConfidence;
  if (row.dangers && row.dangers.length) return { verdict: 'fail', reason: `Danger: ${row.dangers[0]}` };
  if (typeof s !== 'number' || typeof o !== 'number' || typeof sc !== 'number' || typeof oc !== 'number' || sc < r.minConfidence || oc < r.minConfidence) {
    return { verdict: 'unknown', reason: 'Confidence under 50' };
  }
  if (s < bar.safetyMin) return { verdict: 'fail', reason: `Safety ${s} (confidence ${sc}) < ${bar.safetyMin}`, failedOn: 'safety' };
  if (o < bar.opportunityMin) return { verdict: 'fail', reason: `Opportunity ${o} (confidence ${oc}) < ${bar.opportunityMin}`, failedOn: 'opportunity' };
  return { verdict: 'pass', reason: `opportunity ${o} >= ${bar.opportunityMin}, safety ${s} >= ${bar.safetyMin}` };
}

/**
 * Exchange-wallet re-check. Only when the row carries the top-holder danger
 * and its largest holder (pools left out) is a listed exchange wallet.
 * Returns the new top-holder share, top-10 share, Safety and danger, or null.
 */
export function exchangeRecheck(row: GuardRow, holders: Holding[] | undefined, cfg: GuardConfig, r: RadarRules): {
  label: string;
  exchangePct: number;
  top1: number | null;
  top10: number | null;
  safety: number;
  danger: boolean;
} | null {
  if (!holders || holders.length === 0 || !(row.dangers ?? []).includes('topHolderPctOver30')) return null;
  const sorted = [...holders].sort((a, b) => b.pct - a.pct);
  const label = cfg.exchangeWallets[sorted[0].address];
  if (!label) return null;
  const kept = sorted.filter((h) => !cfg.exchangeWallets[h.address]);
  const exchangePct = r1(sorted.filter((h) => cfg.exchangeWallets[h.address]).reduce((s, h) => s + h.pct, 0));
  const top1 = kept.length ? kept[0].pct : null;
  const top10 = kept.length ? kept.slice(0, 10).reduce((s, h) => s + h.pct, 0) : null;
  const before = holderPenalty(row.top1Pct ?? null, row.top10Pct ?? null, r);
  const after = holderPenalty(top1, top10, r);
  const caps = (row.safetyCaps ?? []).map((c) => Number(/Capped at ([\d.]+)/.exec(c)?.[1])).filter((n) => Number.isFinite(n));
  const base = typeof row.safetyRaw?.score === 'number' ? row.safetyRaw.score : typeof row.safety === 'number' ? row.safety : 0;
  const raw = Math.max(0, Math.min(100, base + before.penalty - after.penalty));
  const safety = r1(Math.min(raw, ...caps));
  return { label, exchangePct, top1: top1 === null ? null : r1(top1), top10: top10 === null ? null : r1(top10), safety, danger: after.danger };
}

/**
 * Applies g1 to the radar rows in place. holdersByMint holds the top-holder
 * reads (pools left out). Returns how many rows each rule changed.
 */
export function applyGuard(tokens: GuardRow[], cfg: GuardConfig, r: RadarRules, holdersByMint: Record<string, Holding[]>): { overextended: number; fallingKnife: number; exchangeHolder: number } {
  const n = { overextended: 0, fallingKnife: 0, exchangeHolder: 0 };
  for (const t of tokens) {
    const note: GuardNote = { version: cfg.version, codes: [], text: [] };
    const reds: { text: string; source: string }[] = [];
    const ex = exchangeRecheck(t, holdersByMint[t.mint], cfg, r);
    if (ex) {
      const text = `Top holder is ${ex.label}'s exchange wallet (${ex.exchangePct}%), left out like pools`;
      t.dangers = (t.dangers ?? []).filter((d) => d !== 'topHolderPctOver30');
      if (ex.danger) t.dangers.push('topHolderPctOver30');
      t.safety = ex.safety;
      t.safetyReasons = [
        text,
        ...(t.safetyReasons ?? []).filter((x) => !/^Top holder [\d.]+% of supply|^Top 10 holders [\d.]+%/.test(x)),
        ...(ex.top1 !== null ? [`Top holder after exchange wallets ${ex.top1}%`] : []),
        ...(ex.top10 !== null ? [`Top 10 after exchange wallets ${ex.top10}%`] : []),
      ];
      const presets: Record<string, PresetVerdict> = {};
      for (const [k, bar] of Object.entries(r.presets)) presets[k] = presetVerdict(t, bar, r);
      t.presets = presets;
      note.codes.push('exchangeHolder');
      note.text.push(text);
      n.exchangeHolder += 1;
    }
    const tm = timingCheck(t, cfg);
    if (tm) {
      let changed = false;
      for (const [k, v] of Object.entries(t.presets ?? {})) {
        if (v.verdict !== 'pass') continue;
        t.presets![k] = { verdict: 'fail', reason: `Timing: ${tm.text}`, failedOn: 'timing' };
        changed = true;
      }
      reds.push({ text: tm.text, source: GUARD_SOURCE });
      note.codes.push(tm.code);
      note.text.push(tm.text);
      if (changed) n[tm.code] += 1;
    }
    if (note.codes.length === 0) continue;
    t.guard = note;
    if (reds.length) {
      const old = (t.brief?.reds ?? []).filter((x) => x.source !== GUARD_SOURCE);
      t.brief = { ...(t.brief ?? {}), reds: [...reds, ...old] };
    }
  }
  return n;
}
