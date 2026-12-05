/**
 * P6 — read-only dashboard data (Guardian UI).
 *
 * Thin reads over the state files the radar already writes
 * (snapshots, flags, outcomes, universe, decision records,
 * flag anchors, quota counter) plus the locked radar config.
 * No writes, no API calls, no keys: nothing returned here ever
 * contains a secret, a key, or an env value — only public
 * addresses, scores, and counts.
 *
 * Day files are UTC-named (YYYY-MM-DD.jsonl). "Today" is the
 * UTC day of the caller's nowMs (injectable for tests).
 */
import { safeImageUrl } from '../intelligence/token-image';
import { devLaunchCounts, readHot5m, readTokenInfo, readTrendingWindows, type Hot5m, type TokenInfo, type TrendItem } from '../intelligence/token-info';
import type { MarketPulse } from '../intelligence/fetch';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FlagRow } from '../intelligence/flags';
import type { OutcomeRow } from '../intelligence/outcomes';
import type { SnapshotRow } from '../intelligence/snapshots';
import type { UniverseRow } from '../intelligence/universe';
import type { StoredDecisionRecord } from '../decision/decision';
import type { FlagAnchorRow } from '../decision/memo';
import { DEFAULT_RADAR_CONFIG, loadRadarConfig, type RadarConfig } from '../intelligence/radar-scores';
import { presetVerdicts, type PresetVerdicts } from '../chat/radar-tools';
import { displayName } from './display-name';
import { buildTokenBrief, type TokenBrief } from './token-brief';
import { readTokenPages, type TokenPage } from '../intelligence/token-page';

/** One token as the Radar screen shows it (latest snapshot row per mint). */
export interface RadarToken {
  mint: string;
  symbol: string | null;
  pool: string | null;
  phase: 'bonding-curve' | 'migrated' | 'other';
  graduationPct: number | null;
  priceUsd: number | null;
  volumeH24Usd: number | null;
  liquidityUsd: number | null;
  holders: number | null;
  safety: number | null;
  safetyConfidence: number | null;
  opportunity: number | null;
  opportunityConfidence: number | null;
  scoring: 'full' | 'light';
  trendingRank: number | null;
  /** Token logo (https, CoinGecko/GeckoTerminal hosts only); null when none. */
  imageUrl: string | null;
  /** Primary-pool pulse from CoinGecko (5m/1h/24h change, 1h buyers vs sellers). Display only. */
  market: MarketPulse | null;
  /** CoinGecko token info (GT score, holders, dev holding, authorities, socials). Display only. */
  info: TokenInfo | null;
  /**
   * Tokens launched by this token's developer wallet among the tokens
   * Guardian read in the last 48 hours (this one included); null when
   * CoinGecko gives no developer wallet. Display only.
   */
  devLaunchesSeen?: number | null;
  /** Position in CoinGecko's 5-minute trending list when read within 30 min of this snapshot; else null. */
  hot5mRank: number | null;
  /** Score flags (e.g. PRICE_SOURCE_MISMATCH) — shown in Radar's Why column. */
  flags?: string[];
  /** Pool age in hours at snapshot time (from the universe log), null when unknown. */
  ageHours: number | null;
  /** Times Guardian read this token today (a second look comes 20+ min later, up to 3; see recheck.ts). */
  looks?: number;
  /** First read today (ISO). */
  firstSeenAt?: string;
  /** Safety danger signals from the latest full radar snapshot (intelligence.json); [] when none or unknown. */
  dangers?: string[];
  /** Safety reasons (plain words) from the latest full radar snapshot; [] when unknown. */
  safetyReasons?: string[];
  /** Signals that could not be checked (lower confidence, never Safety). */
  notChecked?: string[];
  /**
   * Engine-computed preset verdicts (same rule as the chat's
   * get_token: thresholds of the locked config + no danger). The
   * dashboard never re-derives a verdict.
   */
  presets?: PresetVerdicts;
  /**
   * Safety or Opportunity confidence below 50: the decision for
   * this token is "Not enough data" (d1-v2), so the dashboard
   * greys the row out instead of ranking it.
   */
  lowConfidence?: boolean;
  /** Display-safe name (bidi/control chars stripped, profanity masked, short mint fallback). */
  name?: string;
  /** True when the symbol was missing or had to be cleaned (shown as "Unverified ticker"). */
  nameUnverified?: boolean;
  /** Facts from the latest full snapshot (CoinGecko onchain), null when absent. */
  top10Pct?: number | null;
  top1Pct?: number | null;
  marketCapUsd?: number | null;
  uniqueTradersH24?: number | null;
  holderTrend7dPct?: number | null;
  /** p2 Safety before the p3 screen, and the caps the screen applied. */
  safetyRaw?: { score: number; confidence: number } | null;
  safetyCaps?: string[];
  opportunityParts?: { key: string; score: number; reason: string }[];
  fading?: boolean | null;
  /** When the token page's pool stats were read (null = no page yet). */
  pageAt?: string | null;
  /** Guardian brief: reds/greens with sources, what would change it, peers, watch, all details. */
  brief?: TokenBrief;
  ts: string;
}

export interface RadarData {
  /** UTC day the tokens come from. */
  day: string;
  /** Latest snapshot timestamp (ISO), null when there are no rows. */
  generatedAt: string | null;
  tokens: RadarToken[];
  counts: { tracked: number; runners: number; blocks: number };
  /**
   * GeckoTerminal's trending lists for 5m, 1h, 6h and 24h, in its order,
   * as read this cycle (without a 24h list the Radar falls back to the
   * tokens' trendingRank). A token
   * Guardian scored is matched by mint on the client; the rest show
   * GeckoTerminal's numbers with "Not scored yet".
   */
  trending?: Partial<Record<'m5' | 'h1' | 'h6' | 'h24', { fetchedAt: string; items: (TrendItem & { name: string; nameUnverified: boolean })[] }>>;
}

/** One flag (or block) in the 24h Replay, with its outcome and its hourly devnet anchor. */
export interface ReplayFlag {
  flagId: string;
  kind: 'flag' | 'block';
  ts: string;
  preset: string;
  mint: string;
  symbol: string | null;
  pool: string | null;
  phase: 'bonding-curve' | 'migrated' | 'other';
  safety: number | null;
  safetyConfidence: number | null;
  opportunity: number | null;
  opportunityConfidence: number | null;
  scoring: 'full' | 'light';
  /** Why the token was flagged/blocked (the threshold rule that fired). */
  reason: string;
  outcome: {
    status: string;
    leadTimeMin: number | null;
    peakMultiple: number | null;
    late: boolean;
    runAtMin: number | null;
    rugAtMin: number | null;
  } | null;
  /** The first hourly flag-log anchor after the flag (its tip covers this flag), or null while it waits. */
  anchor: { memoTx: string; explorerUrl: string; anchoredAt: string } | null;
}

/** One decision record as the Strategy screen shows it. */
export interface DecisionEntry {
  mint: string;
  symbol: string | null;
  preset: string;
  safetyScore: number | null;
  safetyConfidence: number | null;
  opportunityScore: number | null;
  opportunityConfidence: number | null;
  verdict: 'allow' | 'block' | 'not_enough_data';
  reasons: string[];
  quote: {
    inAmountLamports: number;
    outAmountRaw: string;
    priceImpactPct: number | null;
    router: string;
    routeLabels: string[];
    quotedAt: string;
  } | null;
  priceImpactLimitPct: number;
  configVersion: string;
  decidedAt: string;
  memoTx: string | null;
  proofStatus: 'anchored' | 'pending';
  explorerUrl: string | null;
  recordHash: string;
}

/** The locked preset + decision limits the Strategy screen reads from config/radar.json. */
export interface RadarConfigData {
  version: string;
  decisionVersion: string;
  presets: Record<
    string,
    {
      opportunityMin: number;
      safetyMin: number;
      solPerTrade: number;
      takeProfitPct: number;
      stopLossPct: number;
      timeoutHours: number;
    }
  >;
  priceImpactLimitsPct: Record<string, number>;
}

export function devnetExplorerTxUrl(signature: string): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

function readJsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  const rows: T[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      rows.push(JSON.parse(line) as T);
    } catch {
      // A corrupt line never breaks the whole read.
    }
  }
  return rows;
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function dayFile(dir: string, day: string): string {
  return path.join(dir, `${day}.jsonl`);
}

function prevDay(day: string): string {
  return utcDay(new Date(new Date(`${day}T00:00:00.000Z`).getTime() - 86_400_000));
}

/**
 * Today's radar tokens: the latest snapshot row per mint, from
 * today's snapshot file (yesterday's when today is empty), plus
 * today's counts (tracked mints in the universe log, flags and
 * blocks in the flag log). Empty when the radar has not written
 * yet — the UI shows "No data yet", never a placeholder.
 */
function loadConfigOrDefault(configPath?: string): RadarConfig {
  const p = configPath ?? path.join(process.cwd(), 'config', 'radar.json');
  if (fs.existsSync(p)) {
    try {
      return loadRadarConfig(p);
    } catch {
      return DEFAULT_RADAR_CONFIG;
    }
  }
  return DEFAULT_RADAR_CONFIG;
}

function hotRank(hot: Hot5m | null, mint: string, ts: string): number | null {
  if (hot === null) return null;
  if (Math.abs(Date.parse(hot.fetchedAt) - Date.parse(ts)) > 30 * 60_000) return null;
  const i = hot.mints.indexOf(mint);
  return i === -1 ? null : i + 1;
}

export function readRadar(stateDir: string, nowMs: number = Date.now(), configPath?: string): RadarData {
  const cfg = loadConfigOrDefault(configPath);
  const today = utcDay(new Date(nowMs));
  let day = today;
  let rows = readJsonl<SnapshotRow>(dayFile(path.join(stateDir, 'snapshots'), day));
  if (rows.length === 0) {
    day = prevDay(today);
    rows = readJsonl<SnapshotRow>(dayFile(path.join(stateDir, 'snapshots'), day));
  }
  const byMint = new Map<string, SnapshotRow>();
  // Logo: the newest row that carried one (a rescoring path may not).
  const imgByMint = new Map<string, { ts: string; url: string }>();
  const looks = new Map<string, { n: number; first: string }>();
  for (const row of rows) {
    const prev = byMint.get(row.mint);
    if (prev === undefined || row.ts >= prev.ts) byMint.set(row.mint, row);
    const l = looks.get(row.mint);
    if (l === undefined) looks.set(row.mint, { n: 1, first: row.ts });
    else {
      l.n += 1;
      if (row.ts < l.first) l.first = row.ts;
    }
    const url = safeImageUrl((row as { imageUrl?: unknown }).imageUrl);
    const seen = imgByMint.get(row.mint);
    if (url !== null && (seen === undefined || row.ts >= seen.ts)) imgByMint.set(row.mint, { ts: row.ts, url });
  }
  // Pool age comes from the universe log (the snapshot has no
  // createdAt): latest universe row per mint.
  const universe = readJsonl<UniverseRow>(dayFile(path.join(stateDir, 'universe'), today));
  const universeByMint = new Map<string, UniverseRow>();
  for (const u of universe) {
    const prev = universeByMint.get(u.mint);
    if (prev === undefined || u.ts >= prev.ts) universeByMint.set(u.mint, u);
  }
  const detail = readTokenDetail(stateDir);
  const infoByMint = readTokenInfo(stateDir);
  const launches = devLaunchCounts(infoByMint);
  const hot = readHot5m(stateDir);
  const tokens: RadarToken[] = [...byMint.values()]
    .map((r) => ({
      mint: r.mint,
      symbol: r.symbol,
      pool: r.pool,
      phase: r.phase,
      graduationPct: r.graduationPct,
      priceUsd: r.priceUsd,
      volumeH24Usd: r.volumeH24Usd,
      liquidityUsd: r.liquidityUsd,
      holders: r.holders,
      safety: r.safety,
      safetyConfidence: r.safetyConfidence,
      opportunity: r.opportunity,
      opportunityConfidence: r.opportunityConfidence,
      scoring: (r as { scoring?: 'full' | 'light' }).scoring ?? 'full',
      trendingRank: r.trendingRank ?? null,
      imageUrl: imgByMint.get(r.mint)?.url ?? infoByMint[r.mint]?.imageUrl ?? null,
      market: (r as { market?: MarketPulse }).market ?? null,
      info: infoByMint[r.mint] ?? null,
      devLaunchesSeen: infoByMint[r.mint]?.devAddress ? launches.get(infoByMint[r.mint]!.devAddress as string) ?? null : null,
      hot5mRank: hotRank(hot, r.mint, r.ts),
      flags: (r as { flags?: string[] }).flags ?? undefined,
      ageHours: universeByMint.get(r.mint)?.ageHours ?? null,
      looks: looks.get(r.mint)?.n ?? 1,
      firstSeenAt: looks.get(r.mint)?.first ?? r.ts,
      dangers: detail.get(r.mint)?.dangers ?? [],
      safetyReasons: detail.get(r.mint)?.reasons ?? [],
      notChecked: detail.get(r.mint)?.unavailable ?? [],
      presets: presetVerdicts(
        { score: r.safety, confidence: r.safetyConfidence, dangers: detail.get(r.mint)?.dangers ?? [] },
        { score: r.opportunity, confidence: r.opportunityConfidence },
        cfg,
      ),
      lowConfidence:
        (r.safetyConfidence !== null && r.safetyConfidence < 50) ||
        (r.opportunityConfidence !== null && r.opportunityConfidence < 50),
      ...displayName(r.symbol, r.mint),
      top10Pct: detail.get(r.mint)?.top10Pct ?? null,
      top1Pct: detail.get(r.mint)?.top1Pct ?? null,
      marketCapUsd: detail.get(r.mint)?.marketCapUsd ?? null,
      uniqueTradersH24: detail.get(r.mint)?.uniqueTradersH24 ?? null,
      holderTrend7dPct: detail.get(r.mint)?.holderTrend7dPct ?? null,
      safetyRaw: detail.get(r.mint)?.safetyRaw ?? null,
      safetyCaps: detail.get(r.mint)?.safetyCaps ?? [],
      opportunityParts: detail.get(r.mint)?.opportunityParts ?? [],
      fading: detail.get(r.mint)?.fading ?? null,
      ts: r.ts,
    }))
    .sort((a, b) => (b.opportunity ?? -1) - (a.opportunity ?? -1));
  // The brief compares each token with the others of the same snapshot,
  // and reads the token page (pool stats per window, top holders).
  const pages = readTokenPages(stateDir);
  for (const t of tokens as RadarToken[]) {
    const pg = pages[t.mint];
    t.pageAt = pg?.pool?.fetchedAt ?? null;
    t.brief = buildTokenBrief(t, tokens, cfg, pg);
  }
  const generatedAt = rows.length > 0 ? rows.reduce((m, r) => (r.ts > m ? r.ts : m), rows[0].ts) : null;

  const tracked = new Set(universe.map((u) => u.mint)).size;
  const flagsToday = readJsonl<FlagRow>(dayFile(path.join(stateDir, 'flags'), today));
  const runners = flagsToday.filter((f) => f.kind === 'flag').length;
  const blocks = flagsToday.filter((f) => f.kind === 'block').length;
  const trending: RadarData['trending'] = {};
  for (const [k, l] of Object.entries(readTrendingWindows(stateDir)) as [keyof NonNullable<RadarData['trending']>, { fetchedAt: string; items: TrendItem[] }][]) {
    // Lists older than 2h are stale: not shown.
    if (!l || nowMs - Date.parse(l.fetchedAt) > 2 * 3_600_000) continue;
    trending[k] = { fetchedAt: l.fetchedAt, items: l.items.map((i) => ({ ...i, ...displayName(i.symbol, i.mint) })) };
  }
  return { day, generatedAt, tokens, counts: { tracked, runners, blocks }, trending };
}

/**
 * The 24h Replay: flags and blocks from the last 24 hours (today
 * + yesterday), newest first, each with its latest outcome and
 * its hourly devnet anchor. A flag whose anchor has not run yet
 * carries anchor: null ("anchor pending").
 */
export function readReplayFlags(stateDir: string, nowMs: number = Date.now()): ReplayFlag[] {
  const today = utcDay(new Date(nowMs));
  const yesterday = prevDay(today);
  const flags = [
    ...readJsonl<FlagRow>(dayFile(path.join(stateDir, 'flags'), today)),
    ...readJsonl<FlagRow>(dayFile(path.join(stateDir, 'flags'), yesterday)),
  ].filter((f) => Date.parse(f.ts) >= nowMs - 24 * 3_600_000);
  const outcomes = [
    ...readJsonl<OutcomeRow>(dayFile(path.join(stateDir, 'outcomes'), today)),
    ...readJsonl<OutcomeRow>(dayFile(path.join(stateDir, 'outcomes'), yesterday)),
  ].sort((a, b) => a.ts.localeCompare(b.ts));
  const latestByFlag = new Map<string, OutcomeRow>();
  for (const o of outcomes) latestByFlag.set(o.flagId, o);
  const anchors = [
    ...readJsonl<FlagAnchorRow>(dayFile(path.join(stateDir, 'flag-anchors'), today)),
    ...readJsonl<FlagAnchorRow>(dayFile(path.join(stateDir, 'flag-anchors'), yesterday)),
  ]
    .filter((a) => a.proofStatus === 'anchored' && a.memoTx !== null)
    .sort((a, b) => a.anchoredAt.localeCompare(b.anchoredAt));
  const anchorFor = (flagTs: string): ReplayFlag['anchor'] => {
    const a = anchors.find((x) => x.anchoredAt >= flagTs);
    if (a === undefined || a.memoTx === null) return null;
    return { memoTx: a.memoTx, explorerUrl: devnetExplorerTxUrl(a.memoTx), anchoredAt: a.anchoredAt };
  };
  return flags
    .sort((a, b) => b.ts.localeCompare(a.ts))
    .slice(0, 200)
    .map((f) => {
      const o = latestByFlag.get(f.flagId) ?? null;
      return {
        flagId: f.flagId,
        kind: f.kind,
        ts: f.ts,
        preset: f.preset,
        mint: f.mint,
        symbol: f.symbol,
        pool: f.pool,
        phase: f.phase,
        safety: f.safety,
        safetyConfidence: f.safetyConfidence,
        opportunity: f.opportunity,
        opportunityConfidence: f.opportunityConfidence,
        scoring: (f.scoring ?? 'full') as 'full' | 'light',
        reason: f.reason,
        outcome:
          o === null
            ? null
            : {
                status: o.status,
                leadTimeMin: o.leadTimeMin,
                peakMultiple: o.peakMultiple,
                late: o.late,
                runAtMin: o.runAtMin,
                rugAtMin: o.rugAtMin,
              },
        anchor: anchorFor(f.ts),
      };
    });
}

/** The most recent decision records (today + yesterday), newest first. */
export function readDecisions(stateDir: string, nowMs: number = Date.now()): DecisionEntry[] {
  const today = utcDay(new Date(nowMs));
  const yesterday = prevDay(today);
  const rows = [
    ...readJsonl<StoredDecisionRecord>(dayFile(path.join(stateDir, 'decision-records'), today)),
    ...readJsonl<StoredDecisionRecord>(dayFile(path.join(stateDir, 'decision-records'), yesterday)),
  ];
  return rows
    .sort((a, b) => b.decidedAt.localeCompare(a.decidedAt))
    .slice(0, 50)
    .map((r) => ({
      mint: r.mint,
      symbol: r.symbol,
      preset: r.preset,
      safetyScore: r.safetyScore,
      safetyConfidence: r.safetyConfidence,
      opportunityScore: r.opportunityScore,
      opportunityConfidence: r.opportunityConfidence,
      verdict: r.verdict,
      reasons: r.reasons,
      quote:
        r.quote === null
          ? null
          : {
              inAmountLamports: r.quote.inAmountLamports,
              outAmountRaw: r.quote.outAmountRaw,
              priceImpactPct: r.quote.priceImpactPct,
              router: r.quote.router,
              routeLabels: r.quote.routeLabels,
              quotedAt: r.quote.quotedAt,
            },
      priceImpactLimitPct: r.priceImpactLimitPct,
      configVersion: r.configVersion,
      decidedAt: r.decidedAt,
      memoTx: r.memoTx,
      proofStatus: r.proofStatus,
      explorerUrl: r.memoTx === null ? null : devnetExplorerTxUrl(r.memoTx),
      recordHash: r.recordHash,
    }));
}

/**
 * The locked preset + decision limits, read from
 * config/radar.json (falling back to the compiled defaults when
 * the file is unreadable). Only the display fields are returned
 * — no comments, no credit internals.
 */
export function readRadarConfig(configPath: string): RadarConfigData {
  let cfg = DEFAULT_RADAR_CONFIG;
  if (fs.existsSync(configPath)) {
    try {
      cfg = loadRadarConfig(configPath);
    } catch {
      cfg = DEFAULT_RADAR_CONFIG;
    }
  }
  return {
    version: cfg.version,
    decisionVersion: cfg.decision.version,
    presets: {
      safe: { ...cfg.presets.safe },
      balanced: { ...cfg.presets.balanced },
      degen: { ...cfg.presets.degen },
    },
    priceImpactLimitsPct: { ...cfg.decision.priceImpactLimitsPct },
  };
}

/** Safety detail for one mint, from the latest full radar snapshot. */
export interface TokenDetail {
  dangers: string[];
  reasons: string[];
  unavailable: string[];
  /** Facts from the same full snapshot (CoinGecko onchain), null when absent. */
  top10Pct?: number | null;
  top1Pct?: number | null;
  marketCapUsd?: number | null;
  uniqueTradersH24?: number | null;
  holderTrend7dPct?: number | null;
  /** p2-v2 Safety before the p3 screen, and the caps the screen applied. */
  safetyRaw?: { score: number; confidence: number } | null;
  safetyCaps?: string[];
  /** Opportunity components (key, 0-100 score, plain reason) and the fade flag. */
  opportunityParts?: { key: string; score: number; reason: string }[];
  fading?: boolean | null;
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function stringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * Safety detail (dangers, reasons, unavailable signals) per mint
 * from <stateDir>/intelligence.json — the latest full radar
 * snapshot. The compact snapshot rows carry only the scores; the
 * Radar screen needs the reasons too ("why is this dangerous").
 * Missing or malformed file: an empty map (the UI then shows the
 * scores without reasons, never invented ones).
 */
export function readTokenDetail(stateDir: string): Map<string, TokenDetail> {
  const out = new Map<string, TokenDetail>();
  const file = path.join(stateDir, 'intelligence.json');
  if (!fs.existsSync(file)) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return out;
  }
  const main = (parsed as { tokens?: unknown }).tokens;
  if (!Array.isArray(main)) return out;
  // Second-look tokens (recheck.ts) come after, so a token in both keeps the main row.
  const again = (parsed as { recheck?: unknown }).recheck;
  const tokens = Array.isArray(again) ? [...again, ...main] : main;
  for (const t of tokens) {
    if (typeof t !== 'object' || t === null) continue;
    const mint = (t as { mint?: unknown }).mint;
    const safety = (t as { safety?: unknown }).safety;
    const opp = (t as { opportunity?: unknown }).opportunity;
    if (typeof mint !== 'string') continue;
    const s = (typeof safety === 'object' && safety !== null ? safety : {}) as Record<string, unknown>;
    const o = (typeof opp === 'object' && opp !== null ? opp : {}) as Record<string, unknown>;
    const facts = ((t as { facts?: unknown }).facts ?? {}) as Record<string, unknown>;
    const raw = (s.raw ?? null) as Record<string, unknown> | null;
    const comps = Array.isArray(o.components) ? (o.components as unknown[]) : [];
    out.set(mint, {
      dangers: stringArray(s.dangers),
      reasons: stringArray(s.reasons),
      unavailable: [...new Set([...stringArray(s.unavailable), ...stringArray(o.unavailable)])],
      top10Pct: numOrNull(facts.top10SumPct),
      top1Pct: numOrNull(facts.top1Pct),
      marketCapUsd: numOrNull(facts.marketCapUsd),
      uniqueTradersH24: numOrNull(facts.uniqueTradersH24),
      holderTrend7dPct: numOrNull(facts.holderTrend7dPct),
      safetyRaw:
        raw && numOrNull(raw.score) !== null && numOrNull(raw.confidence) !== null
          ? { score: raw.score as number, confidence: raw.confidence as number }
          : null,
      safetyCaps: stringArray(s.caps),
      opportunityParts: comps
        .filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null)
        .filter((c) => typeof c.key === 'string' && numOrNull(c.score) !== null)
        .map((c) => ({ key: c.key as string, score: c.score as number, reason: typeof c.reason === 'string' ? c.reason : '' })),
      fading: typeof o.fading === 'boolean' ? o.fading : null,
    });
  }
  return out;
}

/** One price point for a token's 24h sparkline: [unix ms, priceUsd]. */
export type PricePoint = [number, number];

/**
 * 24h price history per mint from the snapshot rows (today +
 * yesterday, rows newer than nowMs - 24h), oldest first, at most
 * `maxPoints` per mint (evenly thinned, the newest always kept).
 * Only the radar's own recorded prices — 0 API calls.
 */
export function readPriceHistory(
  stateDir: string,
  nowMs: number = Date.now(),
  maxPoints = 48,
): Record<string, PricePoint[]> {
  const today = utcDay(new Date(nowMs));
  const rows = [
    ...readJsonl<SnapshotRow>(dayFile(path.join(stateDir, 'snapshots'), prevDay(today))),
    ...readJsonl<SnapshotRow>(dayFile(path.join(stateDir, 'snapshots'), today)),
  ];
  const byMint = new Map<string, PricePoint[]>();
  const cutoff = nowMs - 24 * 3_600_000;
  for (const r of rows) {
    const ms = Date.parse(r.ts);
    if (!Number.isFinite(ms) || ms < cutoff || ms > nowMs) continue;
    if (typeof r.priceUsd !== 'number' || !Number.isFinite(r.priceUsd) || r.priceUsd <= 0) continue;
    const list = byMint.get(r.mint) ?? [];
    list.push([ms, r.priceUsd]);
    byMint.set(r.mint, list);
  }
  const out: Record<string, PricePoint[]> = {};
  for (const [mint, list] of byMint) {
    list.sort((a, b) => a[0] - b[0]);
    // One point per timestamp (a mint scored twice in one cycle).
    const dedup = list.filter((p, i) => i === 0 || p[0] !== list[i - 1][0]);
    if (dedup.length <= maxPoints) {
      out[mint] = dedup;
      continue;
    }
    const step = (dedup.length - 1) / (maxPoints - 1);
    const thinned: PricePoint[] = [];
    for (let i = 0; i < maxPoints; i += 1) thinned.push(dedup[Math.round(i * step)]);
    out[mint] = thinned;
  }
  return out;
}

/**
 * Token pages for the Radar drawer and the chat (GeckoTerminal-standard
 * details): pool stats per window, top holders and the hourly chart,
 * each with the time it was read. Pages older than 24h are left out.
 */
export function readPages(stateDir: string, nowMs: number = Date.now()): { pages: Record<string, TokenPage> } {
  const all = readTokenPages(stateDir);
  const pages: Record<string, TokenPage> = {};
  for (const [mint, p] of Object.entries(all)) {
    const newest = Math.max(...[p.pool?.fetchedAt, p.holders?.fetchedAt, p.chart?.fetchedAt].map((t) => (t ? Date.parse(t) : 0)));
    if (nowMs - newest <= 24 * 3_600_000) pages[mint] = p;
  }
  return { pages };
}
