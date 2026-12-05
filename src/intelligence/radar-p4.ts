/**
 * Radar p4-v1 (TEST MODE, owner 2026-12-05 "Bangun sekarang"): the four
 * fixes from the radar audit, as a new versioned config beside the
 * locked radar. See config/radar-p4.json (rules + changelog) and
 * docs/radar-p4.md (method).
 *
 * 1. Candidates: the Guardian list (discovery dsc-v1, passing tokens,
 *    top N by its pre-rank) plus the live radar's own scored tokens;
 *    rows are ordered by Opportunity, then Safety.
 * 2. Confidence guard: Safety or Opportunity confidence under 50 is
 *    never a flag ("not enough data", recorded as a block).
 * 3. Holder, developer and launch (sniper / bundle) checks per preset.
 * 4. Presets differ in kind: phase, age, LP and reserve decide which
 *    tokens a preset looks at at all.
 *
 * Everything here writes under state/discovery/p4 only: its own
 * hash-chained flag log (flags/), outcomes (outcomes/), snapshot rows
 * (snapshots/) for the Opportunity trend inputs, and the launch cache.
 * It never touches the locked flag log, Safety scores or decisions.
 * Flags are written only once this exact config is anchored on devnet
 * (rules lock '<version>' with the current sha256: p4-v1, now p4-v2).
 */
import * as fs from 'fs';
import * as path from 'path';
import { sha256Hex, flagIdFor, FlagRow, FlagPreset, FLAG_PRESETS, EarlyTradeSummary } from './flags';
import { SAFETY_VERSION, OPPORTUNITY_VERSION, SafetyInput } from './radar-scores';
import type { ScoredToken } from './types';
import type { TrendingCandidate, PoolData } from './fetch';
import type { TokenInfo } from './token-info';
import type { LaunchFeatures, LaunchRules } from './launch-trades';
import type { SnapshotRow } from './snapshots';
import { checkFunnelConfig, readFunnelLatest, type FunnelConfig } from './funnel';

export const P4_CONFIG_PATH = path.join('config', 'radar-p4.json');

export interface P4Preset {
  opportunityMin: number;
  safetyMin: number;
  phases: ('bonding-curve' | 'migrated' | 'other')[];
  minAgeHours: number;
  requireLpBurnedOrLocked: boolean;
  minReserveUsd: number;
  maxTop10Pct: number;
  maxTopHolderPct: number;
  minHolders: number;
  maxDevHoldingPct: number;
  maxSniperBuySharePct: number;
  maxBundledBlocks: number;
  /** false, or 'bonding-curve' = the launch check must be measured and pass for a bonding-curve token. */
  launchCheckRequired: false | 'bonding-curve';
}

export interface P4Config {
  version: string;
  status: string;
  note: string;
  changelog: string[];
  universe: { guardianListMaxAgeMinutes: number; guardianListTop: number; funnelMaxAgeMinutes: number; funnelTop: number; includeLiveRadar: boolean };
  order: ['opportunity', 'safety'];
  confidenceMin: { safety: number; opportunity: number };
  launch: LaunchRules;
  /** The new-pair funnel (src/intelligence/funnel.ts). */
  funnel: FunnelConfig;
  presets: Record<FlagPreset, P4Preset>;
}

export function loadP4Config(file: string = P4_CONFIG_PATH): { cfg: P4Config; sha256: string } {
  const raw = fs.readFileSync(file, 'utf8');
  const cfg = JSON.parse(raw) as P4Config;
  if (!cfg.version || !cfg.presets || !cfg.confidenceMin || !cfg.launch) throw new Error(`${file}: not a radar p4 config`);
  for (const p of FLAG_PRESETS) if (!cfg.presets[p]) throw new Error(`${file}: preset ${p} missing`);
  checkFunnelConfig(cfg.funnel);
  return { cfg, sha256: sha256Hex(raw) };
}

export function p4Dir(stateDir: string): string {
  return path.join(stateDir, 'discovery', 'p4');
}

// ---------------------------------------------------------------- candidates

interface ListToken {
  mint?: string;
  symbol?: string | null;
  name?: string | null;
  imageUrl?: string | null;
  pool?: string;
  dexId?: string | null;
  priceUsd?: number | null;
  reserveUsd?: number | null;
  createdAt?: string | null;
  sources?: { tag?: string; rank?: number | null }[];
  pass?: boolean;
  score?: number | null;
}

/**
 * The Guardian list's top passing tokens, from the discovery shadow's
 * latest.json (written by the previous cycle). Empty when the file is
 * missing or older than the config allows.
 */
export function guardianListCandidates(stateDir: string, cfg: P4Config, nowMs: number): { candidates: TrendingCandidate[]; note: string } {
  let latest: { fetchedAt?: string; tokens?: ListToken[] };
  try {
    latest = JSON.parse(fs.readFileSync(path.join(stateDir, 'discovery', 'shadow', 'latest.json'), 'utf8'));
  } catch {
    return { candidates: [], note: 'no Guardian list yet' };
  }
  const t = latest.fetchedAt ? Date.parse(latest.fetchedAt) : NaN;
  if (!Number.isFinite(t) || nowMs - t > cfg.universe.guardianListMaxAgeMinutes * 60_000) {
    return { candidates: [], note: `Guardian list older than ${cfg.universe.guardianListMaxAgeMinutes} min` };
  }
  const nowIso = new Date(nowMs).toISOString();
  const passing = (latest.tokens ?? [])
    .filter((x) => x.pass === true && typeof x.score === 'number' && typeof x.mint === 'string' && typeof x.pool === 'string')
    .sort((a, b) => (b.score as number) - (a.score as number))
    .slice(0, cfg.universe.guardianListTop);
  const candidates = passing.map((x) => listTokenCandidate(x, latest.fetchedAt ?? nowIso, nowIso));
  return { candidates, note: `${candidates.length} from the Guardian list` };
}

/**
 * The new-pair funnel's short list (written by the previous cycle),
 * top N. Empty when missing or older than the config allows.
 */
export function funnelCandidates(stateDir: string, cfg: P4Config, nowMs: number): { candidates: TrendingCandidate[]; note: string } {
  const l = readFunnelLatest(stateDir, nowMs, cfg.universe.funnelMaxAgeMinutes * 60_000);
  if (!l) return { candidates: [], note: 'no fresh funnel short list' };
  const nowIso = new Date(nowMs).toISOString();
  const candidates = l.shortList
    .filter((x) => typeof x.mint === 'string' && typeof x.pool === 'string')
    .slice(0, cfg.universe.funnelTop)
    .map((x) => listTokenCandidate({ ...x, pass: true }, l.at, nowIso));
  return { candidates, note: `${candidates.length} from the new-pair funnel` };
}

/** p4 lane candidates: the funnel's top N, then the Guardian list's top N (one per mint), with where each came from. */
export function p4LaneCandidates(stateDir: string, cfg: P4Config, nowMs: number): { candidates: TrendingCandidate[]; sources: Map<string, 'funnel' | 'guardian'>; note: string } {
  const f = funnelCandidates(stateDir, cfg, nowMs);
  const g = guardianListCandidates(stateDir, cfg, nowMs);
  const sources = new Map<string, 'funnel' | 'guardian'>();
  const candidates: TrendingCandidate[] = [];
  for (const [list, src] of [[f.candidates, 'funnel'], [g.candidates, 'guardian']] as const) {
    for (const c of list) {
      if (sources.has(c.mint)) continue;
      sources.set(c.mint, src);
      candidates.push(c);
    }
  }
  return { candidates, sources, note: `${f.note}; ${g.note}` };
}

function listTokenCandidate(x: ListToken, fetchedAt: string, nowIso: string): TrendingCandidate {
  const pool: PoolData = {
    address: x.pool as string,
    name: null,
    dexId: x.dexId ?? null,
    createdAt: x.createdAt ?? null,
    priceUsd: x.priceUsd ?? null,
    reserveUsd: x.reserveUsd ?? null,
    marketCapUsd: null,
    fdvUsd: null,
    priceChangeH1: null,
    priceChangeH24: null,
    volumeH24: null,
    uniqueTradersH24: null,
    buysH24: null,
    sellsH24: null,
  };
  const trending = (x.sources ?? []).some((s) => typeof s.tag === 'string' && s.tag.startsWith('trend-'));
  return {
    mint: x.mint as string,
    symbol: x.symbol ?? null,
    name: x.name ?? null,
    discoveryPool: pool,
    discoverySource: trending ? 'trending_pools' : 'new_pools',
    discoveryFetchedAt: fetchedAt,
    discoveryPoolAddress: x.pool as string,
    alsoInOtherSource: false,
    trendingRank: null,
    imageUrl: x.imageUrl ?? null,
    firstSeenAt: nowIso,
  };
}

// ---------------------------------------------------------------- evaluation

export interface P4Inputs {
  token: ScoredToken;
  safetyInput: SafetyInput | null;
  early: EarlyTradeSummary | null;
  oldest: { address: string; createdAt: string | null } | null;
  info: TokenInfo | null;
  launch: LaunchFeatures | null;
  /** 'funnel' = the new-pair funnel's short list, 'guardian' = the Guardian list, 'live' = the live radar's own token. */
  source: 'funnel' | 'guardian' | 'live';
}

export interface P4Check {
  name: string;
  /** true = passed, false = failed, null = not checked (input missing). */
  ok: boolean | null;
  detail: string;
}

export interface P4Verdict {
  preset: FlagPreset;
  /** 'out' = not in this preset's kind of token (phase, age, LP, reserve); no row. */
  kind: 'flag' | 'block' | 'out' | 'below';
  checks: P4Check[];
  reason: string;
}

const r1 = (x: number): number => Math.round(x * 10) / 10;

export function ageHoursOf(i: P4Inputs, nowMs: number): number | null {
  const at = i.oldest?.createdAt ?? i.token.facts.poolCreatedAt ?? null;
  const t = at ? Date.parse(at) : NaN;
  return Number.isFinite(t) ? (nowMs - t) / 3_600_000 : null;
}

function reserveOf(i: P4Inputs): number | null {
  return i.safetyInput?.totalReserveUsd ?? i.token.facts.totalReserveUsd ?? null;
}

/** Pure: one token against one preset. */
export function evaluateP4(i: P4Inputs, p: P4Preset, preset: FlagPreset, cfg: P4Config, nowMs: number): P4Verdict {
  const t = i.token;
  const phase = t.phase ?? 'other';
  const age = ageHoursOf(i, nowMs);
  const reserve = reserveOf(i);
  // 4. Kind of token: outside the preset's kind, no row at all.
  const kind: P4Check[] = [
    { name: 'phase', ok: p.phases.includes(phase), detail: phase },
    { name: 'age', ok: p.minAgeHours <= 0 ? true : age === null ? false : age >= p.minAgeHours, detail: age === null ? 'age unknown' : `${r1(age)}h` },
    { name: 'reserve', ok: reserve === null ? false : reserve >= p.minReserveUsd, detail: reserve === null ? 'reserve unknown' : `$${Math.round(reserve)}` },
  ];
  if (p.requireLpBurnedOrLocked) {
    const lp = i.safetyInput?.lpCreatorHeldUnlocked;
    kind.push({ name: 'lp', ok: lp === false, detail: lp === false ? 'LP burned/locked or not held by the creator' : lp === true ? 'creator holds unlocked LP' : 'LP status unknown' });
  }
  const outFail = kind.find((c) => c.ok !== true);
  if (outFail) return { preset, kind: 'out', checks: kind, reason: `not a ${preset} token: ${outFail.name} ${outFail.detail}` };

  const opp = t.opportunity?.score ?? null;
  if (opp === null || opp < p.opportunityMin) {
    return { preset, kind: 'below', checks: kind, reason: `opportunity ${opp === null ? 'n/a' : r1(opp)} < ${p.opportunityMin}` };
  }
  const oppConf = t.opportunity?.confidence ?? 0;
  const saf = t.safety?.score ?? null;
  const safConf = t.safety?.confidence ?? 0;
  const dangers = t.safety?.dangers ?? [];

  // 3. Holder, developer and launch checks.
  const top10 = i.safetyInput?.top10Pct ?? null;
  const top1 = i.safetyInput?.topHolderPctExclPoolBurn ?? null;
  const holders = t.facts.holderCount ?? i.info?.holdersCount ?? null;
  const dev = i.info?.devHoldingPct ?? null;
  const L = i.launch;
  const launchMeasured = L !== null && L.measured;
  const checks: P4Check[] = [
    ...kind,
    { name: 'confidence', ok: safConf >= cfg.confidenceMin.safety && oppConf >= cfg.confidenceMin.opportunity, detail: `Safety ${r1(safConf)}%, Opportunity ${r1(oppConf)}%` },
    { name: 'safety', ok: saf !== null && saf >= p.safetyMin && dangers.length === 0, detail: dangers.length ? `danger: ${dangers.join(', ')}` : saf === null ? 'Safety unavailable' : `Safety ${r1(saf)} vs ${p.safetyMin}` },
    { name: 'top10', ok: top10 === null ? null : top10 <= p.maxTop10Pct, detail: top10 === null ? 'not checked' : `${r1(top10)}% vs ${p.maxTop10Pct}%` },
    { name: 'topHolder', ok: top1 === null ? null : top1 <= p.maxTopHolderPct, detail: top1 === null ? 'not checked' : `${r1(top1)}% vs ${p.maxTopHolderPct}%` },
    { name: 'holders', ok: holders === null ? null : holders >= p.minHolders, detail: holders === null ? 'not checked' : `${holders} vs ${p.minHolders}` },
    { name: 'dev', ok: dev === null ? null : dev <= p.maxDevHoldingPct, detail: dev === null ? 'not checked' : `${r1(dev)}% vs ${p.maxDevHoldingPct}%` },
  ];
  const launchRequired = p.launchCheckRequired === 'bonding-curve' && phase === 'bonding-curve';
  if (!launchMeasured) {
    checks.push({ name: 'launch', ok: launchRequired ? false : null, detail: L ? `not measured (${L.why})` : 'not checked' });
  } else {
    const share = L.sniperBuySharePct;
    const bundles = L.bundledBlocks ?? 0;
    const okShare = share === null ? null : share <= p.maxSniperBuySharePct;
    const okBundles = bundles <= p.maxBundledBlocks;
    checks.push({
      name: 'launch',
      ok: okShare === false || !okBundles ? false : okShare === null && launchRequired ? false : true,
      detail: `first ${cfg.launch.earlyBlocks} blocks ${share === null ? 'n/a' : `${share}%`} of buys vs ${p.maxSniperBuySharePct}%, ${bundles} bundled block(s) vs ${p.maxBundledBlocks}`,
    });
  }
  const failed = checks.filter((c) => c.ok === false);
  const notChecked = checks.filter((c) => c.ok === null).map((c) => c.name);
  const tail = notChecked.length ? `; not checked: ${notChecked.join(', ')}` : '';
  if (failed.length === 0) {
    return { preset, kind: 'flag', checks, reason: `p4 ${preset}: opportunity ${r1(opp)} >= ${p.opportunityMin}, ${checks.find((c) => c.name === 'safety')!.detail}, all checks passed${tail}` };
  }
  const why = failed.map((c) => (c.name === 'confidence' ? `not enough data (${c.detail})` : `${c.name} ${c.detail}`)).join('; ');
  return { preset, kind: 'block', checks, reason: `p4 ${preset}: opportunity ${r1(opp)} >= ${p.opportunityMin} but ${why}${tail}` };
}

/** Rows for the p4 flag log, ordered by Opportunity, then Safety. */
export function p4FlagRows(
  inputs: P4Inputs[],
  cfg: P4Config,
  configSha256: string,
  nowMs: number,
): { rows: Omit<FlagRow, 'prevHash' | 'hash'>[]; verdicts: { mint: string; source: string; verdicts: P4Verdict[] }[] } {
  const nowIso = new Date(nowMs).toISOString();
  const sorted = [...inputs].sort(
    (a, b) =>
      (b.token.opportunity?.score ?? -1) - (a.token.opportunity?.score ?? -1) ||
      (b.token.safety?.score ?? -1) - (a.token.safety?.score ?? -1),
  );
  const rows: Omit<FlagRow, 'prevHash' | 'hash'>[] = [];
  const verdicts: { mint: string; source: string; verdicts: P4Verdict[] }[] = [];
  for (const i of sorted) {
    const t = i.token;
    const vs = FLAG_PRESETS.map((preset) => evaluateP4(i, cfg.presets[preset], preset, cfg, nowMs));
    verdicts.push({ mint: t.mint, source: i.source, verdicts: vs });
    for (const v of vs) {
      if (v.kind !== 'flag' && v.kind !== 'block') continue;
      rows.push({
        flagId: `p4-${flagIdFor(t.mint, v.preset, v.kind, nowIso)}`,
        kind: v.kind,
        ts: nowIso,
        preset: v.preset,
        mint: t.mint,
        symbol: t.symbol,
        pool: t.primaryPool,
        phase: t.phase ?? 'other',
        graduationPct: t.graduationPct ?? null,
        priceUsd: t.facts.priceUsd,
        marketCapUsd: t.facts.marketCapUsd,
        liquidityUsd: reserveOf(i),
        holders: t.facts.holderCount ?? i.info?.holdersCount ?? null,
        safety: t.safety?.score ?? null,
        safetyConfidence: t.safety?.confidence ?? null,
        opportunity: t.opportunity?.score ?? null,
        opportunityConfidence: t.opportunity?.confidence ?? null,
        confidence: t.confidencePct,
        reason: v.reason,
        earlyTrades: i.early,
        scoring: t.scoring ?? 'full',
        safetyVersion: t.safety?.screen ? `${SAFETY_VERSION}+${t.safety.screen}` : SAFETY_VERSION,
        opportunityVersion: OPPORTUNITY_VERSION,
        configHash: `${cfg.version}:${configSha256}`,
      });
    }
  }
  return { rows, verdicts };
}

/** Which tokens need a launch check this cycle: not cached, a launch pool known, Opportunity at the lowest preset minimum or more. */
export function launchTodo(inputs: P4Inputs[], cache: Record<string, LaunchFeatures>, cfg: P4Config): P4Inputs[] {
  const minOpp = Math.min(...FLAG_PRESETS.map((p) => cfg.presets[p].opportunityMin));
  return inputs.filter(
    (i) =>
      !cache[i.token.mint] &&
      i.oldest?.address &&
      i.oldest.createdAt &&
      (i.token.opportunity?.score ?? -1) >= minOpp,
  );
}

/** Snapshot rows for the p4 lane's own tokens (Guardian list only), so the Opportunity trend inputs have history next cycle. */
export function p4SnapshotPath(stateDir: string, ts: string): string {
  return path.join(p4Dir(stateDir), 'snapshots', `${ts.slice(0, 10)}.jsonl`);
}

export function appendP4Snapshots(stateDir: string, rows: SnapshotRow[], ts: string): void {
  if (rows.length === 0) return;
  const f = p4SnapshotPath(stateDir, ts);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.appendFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

/** Past p4 snapshot rows for the given mints (today and the 2 days before). */
export function readP4History(stateDir: string, mints: Set<string>, nowMs: number): Map<string, SnapshotRow[]> {
  const out = new Map<string, SnapshotRow[]>();
  for (let d = 2; d >= 0; d--) {
    const day = new Date(nowMs - d * 86_400_000).toISOString().slice(0, 10);
    const f = path.join(p4Dir(stateDir), 'snapshots', `${day}.jsonl`);
    if (!fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as SnapshotRow;
        if (!mints.has(r.mint)) continue;
        const l = out.get(r.mint) ?? [];
        l.push(r);
        out.set(r.mint, l);
      } catch {
        // torn line: skipped, never repaired
      }
    }
  }
  return out;
}

/** The p4 lane's state for the app: last cycle's verdicts (display only). */
export function writeP4Latest(stateDir: string, body: unknown): void {
  const dir = p4Dir(stateDir);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, 'latest.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify(body) + '\n', 'utf8');
  fs.renameSync(tmp, path.join(dir, 'latest.json'));
}
