/**
 * Guardian AI v2 — P3 radar chat tools.
 *
 * Four read-only tools the chat model may call to explain WHY a
 * token is dangerous or interesting, before the user buys:
 *   get_token        — one token (by symbol or mint address): the
 *                      latest Safety + safetyConfidence + Opportunity
 *                      + per-signal reasons.
 *   get_trending     — the latest Solana trending list, with rank,
 *                      Safety, Opportunity.
 *   get_radar        — tokens passing one preset right now; the
 *                      thresholds are read from the locked p2-v2
 *                      config (config/radar.json), never hardcoded.
 *   get_flag_history — a token's flags/blocks plus their outcomes
 *                      (RUN / RUG / PENDING / EXPIRED).
 *
 * Local-first: everything reads the radar's own files
 * (intelligence.json, snapshots/, universe/, flags/, outcomes/).
 * Only get_token has a live fallback: when the token is NOT in the
 * latest snapshot, the latest flag/block row for it (last 24h) is
 * used first — it carries the last computed Safety/Opportunity —
 * and only when there is no flag row either, ONE CoinGecko call
 * (tokens/{mint}) is allowed, and only when the last known monthly
 * usage — state/quota-counter.json, written by the radar cycle's
 * /key check and at most 15 minutes stale — is at or below the 70%
 * slow ceiling. Above it, or when the usage is unknown, the tool
 * reports UNAVAILABLE and the model must say the data is not
 * available. The live fallback returns market facts only (price,
 * mcap, reserve, volume); Safety and Opportunity are never computed
 * live — they come only from the radar's own files, so a
 * live-fallback token is always lowConfidence.
 *
 * Import discipline: this module reads local files and (for the
 * one live fallback) the injected CoinGecko client. It never
 * imports execution, wallet, approval, or strategy material.
 */
import * as fs from 'fs';
import * as path from 'path';
import bs58 from 'bs58';
import { QUOTA_SLOW_CEILING_PCT } from '../analysis/quota';
import { CoinGeckoClient } from '../intelligence/coingecko';
import { fetchToken } from '../intelligence/fetch';
import { readFlagRows, FLAG_PRESETS, type FlagPreset, type FlagRow } from '../intelligence/flags';
import { readOutcomesForFlagIds, type OutcomeRow } from '../intelligence/outcomes';
import { DEFAULT_RADAR_CONFIG, loadRadarConfig, type RadarConfig } from '../intelligence/radar-scores';
import { validateSnapshot } from '../intelligence/snapshot';
import type { RadarSnapshot, ScoredToken } from '../intelligence/types';
import type { UniverseRow } from '../intelligence/universe';

/** Everything a radar tool needs: local dirs, the locked config, and the optional live client. */
export interface RadarToolContext {
  stateDir: string;
  /** Path to config/radar.json (p2-v2, locked). Defaults apply when the file is absent. */
  radarConfigPath: string;
  /**
   * Live CoinGecko client for the one-call get_token fallback.
   * Null = no live fallback (the tool reports NOT_FOUND /
   * UNAVAILABLE instead). Injected by the caller — this module
   * never reads credentials itself.
   */
  liveClient: CoinGeckoClient | null;
}

export type RadarToolName = 'get_token' | 'get_trending' | 'get_radar' | 'get_flag_history';

export interface RadarTool {
  name: RadarToolName;
  description: string;
  /** JSON Schema (object) for the function's arguments. */
  parameters: Record<string, unknown>;
  /** Validate the raw input and return the typed input. Throws on invalid input. */
  inputSchema: (input: unknown) => Record<string, unknown>;
  call: (input: Record<string, unknown>, ctx: RadarToolContext) => Promise<unknown>;
}

/** Confidence below this is "Low confidence · not enough data" (owner 2026-12-05). */
export const LOW_CONFIDENCE_MAX = 50;

/** The Low-confidence label — empty when confidence is 50 or above. */
export const LOW_CONFIDENCE_LABEL = 'Low confidence · not enough data';

export function confidenceLabelFor(lowConfidence: boolean): string {
  return lowConfidence ? LOW_CONFIDENCE_LABEL : '';
}

export type PresetVerdictValue = 'pass' | 'fail' | 'unknown';
export interface PresetVerdict {
  verdict: PresetVerdictValue;
  reason: string;
  /**
   * Which side failed the preset ('safety' when the Safety score
   * is below the preset minimum, 'opportunity' when only the
   * Opportunity score is). Absent on a pass or an unknown. The
   * decision engine uses it for the d1-v2 low-confidence guard:
   * a Safety failure is a measured danger and still blocks on
   * thin data; an Opportunity-only failure does not outrank
   * "Not enough data".
   */
  failedOn?: 'safety' | 'opportunity';
}
export type PresetVerdicts = Record<FlagPreset, PresetVerdict>;

/**
 * The scorer's "unavailable" labels (safety signals + opportunity
 * components) in plain words, for the "Not checked:" line on the
 * decision card and in chat. Unknown labels pass through as-is —
 * a missing part is never silently dropped. Duplicates collapse
 * (top-holder share and top-10 share are both "holder
 * concentration"). Order is preserved: safety labels first, then
 * opportunity components.
 */
const NOT_CHECKED_PLAIN_WORDS: Record<string, string> = {
  // Safety signals (scoreSafety check labels).
  'mint authority': 'mint authority',
  'freeze authority': 'freeze authority',
  'liquidity reserve': 'liquidity',
  'top holder share': 'holder concentration',
  'top-10 holder share': 'holder concentration',
  'LP lock/burn state': 'LP lock status',
  'early buyer concentration': 'early-buyer concentration',
  // Opportunity components (scoreOpportunity component keys).
  age: 'pool age',
  holderGrowth: 'holder growth',
  uniqueBuyers: 'buyer wallets',
  volumeTrend: 'volume trend',
  txTrend: 'transaction trend',
  buySellRatio: 'buy/sell ratio',
  liquidityTrend: 'liquidity trend',
  trending: 'trending status',
  // Flag-log fallback (tokenOutputFromFlag): the flag row stores
  // only the summary reason, not the per-signal breakdown — the
  // display says the breakdown was not available, without
  // inventing which parts were missing.
  'per-signal breakdown — the flag row stores only the summary reason': 'signal breakdown',
  'component breakdown — the flag row stores only the summary reason': 'component breakdown',
};

export function notCheckedPlainWords(safetyUnavailable: string[], opportunityUnavailable: string[]): string[] {
  const out: string[] = [];
  for (const label of [...safetyUnavailable, ...opportunityUnavailable]) {
    const plain = NOT_CHECKED_PLAIN_WORDS[label] ?? label;
    if (!out.includes(plain)) out.push(plain);
  }
  return out;
}

/**
 * The engine-computed preset verdicts for one token (P3 cleanup
 * 2026-12-05): the model states these lines and must NOT compare
 * numbers itself. Same pass rule as get_radar (opportunity >=
 * oppMin AND safety >= safetyMin AND no danger signal); a token
 * below the Opportunity minimum is a fail here — get_radar omits
 * it from both lists, but the verdict for the token in question
 * must still say why. Confidence never gates a preset; it is
 * shown separately as the confidence label.
 *
 * d1-v2: a Safety/Opportunity number is never shown bare — its
 * confidence always stands next to it in the reason.
 */
export function presetVerdicts(
  safety: { score: number | null; confidence: number | null; dangers: string[] } | null,
  opportunity: { score: number | null; confidence: number | null } | null,
  cfg: RadarConfig,
): PresetVerdicts {
  const out = {} as PresetVerdicts;
  for (const preset of FLAG_PRESETS) {
    const p = cfg.presets[preset];
    const saf = safety?.score ?? null;
    const safConf = safety?.confidence ?? null;
    const opp = opportunity?.score ?? null;
    const oppConf = opportunity?.confidence ?? null;
    const dangers = safety?.dangers ?? [];
    if (saf === null) {
      out[preset] = { verdict: 'unknown', reason: 'Safety unavailable' };
    } else if (opp === null) {
      out[preset] = { verdict: 'unknown', reason: 'Opportunity unavailable' };
    } else if (dangers.length > 0) {
      out[preset] = { verdict: 'fail', reason: `Danger: ${dangers.join(', ')}` };
    } else if (saf < p.safetyMin) {
      out[preset] = { verdict: 'fail', reason: `Safety ${saf} (confidence ${safConf ?? '?'}) < ${p.safetyMin}`, failedOn: 'safety' };
    } else if (opp < p.opportunityMin) {
      out[preset] = { verdict: 'fail', reason: `Opportunity ${opp} (confidence ${oppConf ?? '?'}) < ${p.opportunityMin}`, failedOn: 'opportunity' };
    } else {
      out[preset] = {
        verdict: 'pass',
        reason: `Safety ${saf} (confidence ${safConf ?? '?'}) >= ${p.safetyMin}, Opportunity ${opp} (confidence ${oppConf ?? '?'}) >= ${p.opportunityMin}`,
      };
    }
  }
  return out;
}

function notFound(what: string): Error {
  return new Error(`NOT_FOUND: ${what}`);
}

function unavailable(what: string): Error {
  return new Error(`UNAVAILABLE: ${what}`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function requireRecord(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) throw new Error('INVALID_INPUT: input must be an object');
  return input;
}

/** A mint must be base58 decoding to exactly 32 bytes. */
export function isValidMint(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return bs58.decode(value).length === 32;
  } catch {
    return false;
  }
}

/** A token query is a mint address or a symbol (1-32 chars, no path tricks). */
function requireQuery(input: Record<string, unknown>): string {
  const v = input.query;
  if (typeof v !== 'string' || v.trim().length === 0 || v.trim().length > 44) {
    throw new Error('INVALID_INPUT: query must be a non-empty token symbol or mint address');
  }
  const q = v.trim();
  if (q.includes('/') || q.includes('..')) throw new Error('INVALID_INPUT: query must not contain "/" or ".."');
  return q;
}

function requirePreset(input: Record<string, unknown>): FlagPreset {
  const v = input.preset;
  if (typeof v !== 'string' || !(FLAG_PRESETS as string[]).includes(v)) {
    throw new Error(`INVALID_INPUT: preset must be one of ${FLAG_PRESETS.join(', ')}`);
  }
  return v as FlagPreset;
}

function optionalCount(input: Record<string, unknown>, field: string, def: number, max: number): number {
  const v = input[field];
  if (v === undefined || v === null) return def;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) {
    throw new Error(`INVALID_INPUT: ${field} must be an integer from 1 to ${max}`);
  }
  return v;
}

/** Read + validate the radar snapshot, or throw UNAVAILABLE. */
function readSnapshot(stateDir: string): RadarSnapshot {
  const file = path.join(stateDir, 'intelligence.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    throw unavailable('radar snapshot is missing or unreadable');
  }
  const check = validateSnapshot(parsed);
  if (!check.ok) throw unavailable(`radar snapshot failed validation: ${check.errors.join('; ')}`);
  return parsed as RadarSnapshot;
}

/** Load the locked radar config; defaults when the file is absent or corrupt. */
function readRadarConfig(radarConfigPath: string): { cfg: RadarConfig; fromFile: boolean } {
  try {
    if (fs.existsSync(radarConfigPath)) return { cfg: loadRadarConfig(radarConfigPath), fromFile: true };
  } catch {
    // A corrupt config must not break the chat — fall back to the
    // compiled defaults and say so in the output (see get_radar).
  }
  return { cfg: DEFAULT_RADAR_CONFIG, fromFile: false };
}

/** Last known monthly usage from the radar cycle's quota file (0 API calls). Null when unknown. */
function readLastKnownQuota(stateDir: string): { used: number; limit: number } | null {
  const file = path.join(stateDir, 'quota-counter.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const monthlyLimit = parsed.monthlyLimit;
  const lastKeyUsed = parsed.lastKeyUsed;
  const used = parsed.used;
  if (monthlyLimit !== null && (typeof monthlyLimit !== 'number' || !Number.isFinite(monthlyLimit) || monthlyLimit <= 0)) return null;
  if (lastKeyUsed !== null && (typeof lastKeyUsed !== 'number' || !Number.isFinite(lastKeyUsed) || lastKeyUsed < 0)) return null;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null;
  if (monthlyLimit === null) return null; // No known limit — the ceiling cannot be established.
  const effectiveUsed = Math.max(used, typeof lastKeyUsed === 'number' ? lastKeyUsed : 0);
  return { limit: monthlyLimit, used: effectiveUsed };
}

/** True when the last known usage is above the 70% slow ceiling (or unknown — fail closed). */
function isGuardActive(stateDir: string): boolean {
  const quota = readLastKnownQuota(stateDir);
  if (quota === null) return true;
  return quota.used > (QUOTA_SLOW_CEILING_PCT / 100) * quota.limit;
}

/** Read one JSONL day file, skipping malformed lines. */
function readJsonlFile<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const rows: T[] = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as T);
    } catch {
      // Skip a malformed line.
    }
  }
  return rows;
}

function dayFile(stateDir: string, dir: string, day: string): string {
  return path.join(stateDir, dir, `${day}.jsonl`);
}

function todayAndYesterday(): string[] {
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  return [yesterday, today];
}

/**
 * Find a token named in a question: a base58 mint address first,
 * else a known symbol (from the snapshot, the flag log, or the
 * universe log) matched as a whole word, case-insensitive. Null
 * when the question names no token we know. The engine uses this
 * for the grounding pre-fetch (P3): the model does not reliably
 * call the radar tools on its own (verified live 2026-12-05 with
 * gemini-3.1-flash-lite — it answered from the static context
 * instead), so the token's data is fetched before the provider is
 * called and handed to it with the question.
 */
export function findTokenInQuestion(
  stateDir: string,
  question: string,
): { mint: string; symbol: string | null; strong: boolean } | null {
  const mintMatch = question.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/g) ?? [];
  for (const candidate of mintMatch) {
    if (isValidMint(candidate)) return { mint: candidate, symbol: null, strong: true };
  }
  // A symbol is STRONG when the Guardian scored or flagged the token
  // (snapshot or flag log) and WEAK when the token was only ever seen
  // in the universe log. The distinction matters because the universe
  // holds every pool the discovery step saw — including tokens whose
  // symbol is an ordinary English word ('right', 'wind', 'moon').
  // A weak match must never hijack a list question: "What's trending
  // on Solana right now?" contains the word 'right', and grounding
  // that question on the 'right' token dropped the trending list
  // the user actually asked for (live 2026-12-05). See
  // prefetchGrounding in engine.ts, which lets an explicit list
  // intent win over a weak match. First source wins per symbol, so
  // a strong source is never demoted by a later weak one.
  const symbols = new Map<string, { mint: string; symbol: string | null; strong: boolean }>();
  const addSymbol = (symbol: string | null, mint: string, strong: boolean): void => {
    if (symbol === null || symbol.trim().length < 2) return;
    const key = symbol.toLowerCase();
    if (!symbols.has(key)) symbols.set(key, { mint, symbol, strong });
  };
  try {
    const snapshot = readSnapshot(stateDir);
    for (const t of snapshot.tokens) addSymbol(t.symbol, t.mint, true);
  } catch {
    // No snapshot — the logs below may still know the token.
  }
  const nowMs = Date.now();
  for (const f of readFlagRows(stateDir, nowMs - 48 * 3_600_000, nowMs)) addSymbol(f.symbol, f.mint, true);
  for (const day of todayAndYesterday()) {
    for (const r of readJsonlFile<UniverseRow>(dayFile(stateDir, 'universe', day))) addSymbol(r.symbol, r.mint, false);
  }
  if (symbols.size === 0) return null;
  // Whole-word match, earliest position in the question wins;
  // on a tie the longer symbol wins ('BB84' before 'BB').
  let best: { index: number; length: number; found: { mint: string; symbol: string | null; strong: boolean } } | null = null;
  for (const [key, found] of symbols) {
    const re = new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    const m = re.exec(question);
    if (m === null) continue;
    if (best === null || m.index < best.index || (m.index === best.index && key.length > best.length)) {
      best = { index: m.index, length: key.length, found };
    }
  }
  return best === null ? null : best.found;
}
function resolveMint(stateDir: string, query: string): string | null {
  // NOTE: isValidMint is a type guard (`value is string`) — using it
  // in an if on an already-string value narrows the false branch to
  // never. Check the bytes directly here instead.
  try {
    if (bs58.decode(query).length === 32) return query;
  } catch {
    // Not a mint address — treat the query as a symbol below.
  }
  const symbol = query.toLowerCase();
  try {
    const snapshot = readSnapshot(stateDir);
    const matches = snapshot.tokens.filter((t) => t.symbol !== null && t.symbol.toLowerCase() === symbol);
    if (matches.length === 1) return matches[0].mint;
    if (matches.length > 1) {
      // Ambiguous symbol: prefer the most recently fetched token.
      const sorted = [...matches].sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt));
      return sorted[0].mint;
    }
  } catch {
    // No snapshot — fall through to the logs.
  }
  const nowMs = Date.now();
  const flags = readFlagRows(stateDir, nowMs - 48 * 3_600_000, nowMs);
  const flagMatch = flags.find((f) => f.symbol !== null && f.symbol.toLowerCase() === symbol);
  if (flagMatch) return flagMatch.mint;
  for (const day of todayAndYesterday()) {
    const rows = readJsonlFile<UniverseRow>(dayFile(stateDir, 'universe', day));
    const row = rows.find((r) => r.symbol !== null && r.symbol.toLowerCase() === symbol);
    if (row) return row.mint;
  }
  return null;
}

export interface TokenSafetyOutput {
  score: number;
  confidence: number;
  dangers: string[];
  reasons: string[];
  unavailable: string[];
}

export interface TokenOpportunityOutput {
  score: number;
  confidence: number;
  fading: boolean;
  reasons: string[];
  unavailable: string[];
  components: Array<{ key: string; score: number | null; reason: string }>;
}

export interface GetTokenOutput {
  mint: string;
  symbol: string | null;
  name: string | null;
  pool: string | null;
  phase: 'bonding-curve' | 'migrated' | 'other';
  graduationPct: number | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  volumeH24Usd: number | null;
  liquidityUsd: number | null;
  holders: number | null;
  safety: TokenSafetyOutput | null;
  opportunity: TokenOpportunityOutput | null;
  trendingRank: number | null;
  /** True when Safety is missing or its confidence is below 50 — the token must never be called safe. */
  lowConfidence: boolean;
  /** Engine-computed Low-confidence label ('' when confidence is 50 or above). */
  confidenceLabel: string;
  /** Engine-computed preset verdicts (thresholds from the locked p2-v2 config). The model states these, never compares numbers itself. */
  presets: PresetVerdicts;
  /** 'full' = the full signal set, 'light' = holder / early-buyer signals missing. Absent for live-fallback tokens (no scores at all). */
  scoring?: 'full' | 'light';
  fetchedAt: string;
  source: 'snapshot' | 'flag-log' | 'live';
  note?: string;
}

/** A get_token result before the engine verdict is attached (the three builders below). */
type TokenOutputBase = Omit<GetTokenOutput, 'confidenceLabel' | 'presets'>;

function tokenOutputFromScored(token: ScoredToken): TokenOutputBase {
  const safety = token.safety ?? null;
  // Same-pool rule (2026-12-05): a price source mismatch is a
  // data-quality caveat — it is surfaced in the decision card's
  // "Not checked" list (via unavailable, deduped by
  // notCheckedPlainWords) and in the reasons, so the card never
  // presents a mismatched price as fully checked.
  const priceMismatch = token.flags.includes('PRICE_SOURCE_MISMATCH');
  const mismatchNote = 'price source mismatch (pool vs token endpoint differ by >2x)';
  const safetyUnavailable = safety === null ? [] : [...safety.unavailable];
  const oppUnavailable = token.opportunity === undefined ? [] : [...token.opportunity.unavailable];
  if (priceMismatch) {
    if (!safetyUnavailable.includes(mismatchNote)) safetyUnavailable.push(mismatchNote);
    if (!oppUnavailable.includes(mismatchNote)) oppUnavailable.push(mismatchNote);
  }
  return {
    mint: token.mint,
    symbol: token.symbol,
    name: token.name,
    pool: token.primaryPool,
    phase: token.phase ?? 'other',
    graduationPct: token.graduationPct ?? null,
    priceUsd: token.facts.priceUsd,
    marketCapUsd: token.facts.marketCapUsd,
    volumeH24Usd: token.facts.volumeH24Usd,
    liquidityUsd: token.facts.totalReserveUsd,
    holders: token.facts.holderCount,
    safety:
      safety === null
        ? null
        : {
            score: safety.score,
            confidence: safety.confidence,
            dangers: [...safety.dangers],
            reasons: [...safety.reasons],
            unavailable: safetyUnavailable,
          },
    opportunity:
      token.opportunity === undefined
        ? null
        : {
            score: token.opportunity.score,
            confidence: token.opportunity.confidence,
            fading: token.opportunity.fading,
            reasons: [...token.opportunity.reasons],
            unavailable: oppUnavailable,
            components: token.opportunity.components.map((c) => ({ key: c.key, reason: c.reason, score: c.score })),
          },
    trendingRank: token.trendingRank ?? null,
    lowConfidence: safety === null || safety.confidence < LOW_CONFIDENCE_MAX,
    scoring: token.scoring ?? 'full',
    fetchedAt: token.fetchedAt,
    source: 'snapshot',
  };
}

/** The latest flag/block row for a mint in the last 24h (null when none). Carries the last computed scores. */
function latestFlagForMint(stateDir: string, mint: string): FlagRow | null {
  const nowMs = Date.now();
  const rows = readFlagRows(stateDir, nowMs - 24 * 3_600_000, nowMs).filter((f) => f.mint === mint);
  if (rows.length === 0) return null;
  rows.sort((a, b) => b.ts.localeCompare(a.ts));
  return rows[0];
}

/** get_token output from a flag row: the last computed scores, with an honest provenance note. */
function tokenOutputFromFlag(flag: FlagRow): TokenOutputBase {
  const dangers = flag.reason.startsWith('danger: ') ? flag.reason.slice('danger: '.length).split(', ') : [];
  return {
    mint: flag.mint,
    symbol: flag.symbol,
    name: null,
    pool: flag.pool,
    phase: flag.phase,
    graduationPct: flag.graduationPct,
    priceUsd: flag.priceUsd,
    marketCapUsd: flag.marketCapUsd,
    volumeH24Usd: null,
    liquidityUsd: flag.liquidityUsd,
    holders: flag.holders,
    safety:
      flag.safety === null
        ? null
        : {
            score: flag.safety,
            confidence: flag.safetyConfidence ?? 0,
            dangers,
            reasons: [flag.reason],
            unavailable: ['per-signal breakdown — the flag row stores only the summary reason'],
          },
    opportunity:
      flag.opportunity === null
        ? null
        : {
            score: flag.opportunity,
            confidence: flag.opportunityConfidence ?? 0,
            fading: false,
            reasons: [flag.reason],
            unavailable: ['component breakdown — the flag row stores only the summary reason'],
            components: [],
          },
    trendingRank: null,
    lowConfidence: flag.safetyConfidence === null || flag.safetyConfidence < LOW_CONFIDENCE_MAX,
    scoring: flag.scoring ?? 'full',
    fetchedAt: flag.ts,
    source: 'flag-log',
    note: `Last scored at ${flag.ts} — not in the latest snapshot, so these are the last computed scores from the flag log, not fresh data.`,
  };
}

async function getTokenCallInner(input: Record<string, unknown>, ctx: RadarToolContext): Promise<TokenOutputBase> {
  const query = input.query as string;
  const mint = resolveMint(ctx.stateDir, query);
  if (mint !== null) {
    try {
      const snapshot = readSnapshot(ctx.stateDir);
      const token = snapshot.tokens.find((t) => t.mint === mint);
      if (token) return tokenOutputFromScored(token);
    } catch {
      // No usable snapshot — the mint is known (from the logs) but
      // has no scored data: fall through to the flag log below.
    }
    // Not in the latest snapshot: the latest flag/block row carries
    // the last computed Safety/Opportunity (local data first).
    const flag = latestFlagForMint(ctx.stateDir, mint);
    if (flag !== null) return tokenOutputFromFlag(flag);
    // No flag row either: fall through to the live fallback below.
  }
  // Live fallback — exactly ONE CoinGecko call, under the 70% guard.
  if (mint === null) throw notFound(`no token "${query}" in the radar snapshot or recent logs`);
  if (ctx.liveClient === null) {
    throw unavailable(`token "${query}" (${mint}) is not in the radar snapshot and no live CoinGecko client is configured`);
  }
  if (isGuardActive(ctx.stateDir)) {
    throw unavailable(
      'CoinGecko quota is above the 70% slow ceiling — live data is not available right now; the token is not in the radar snapshot',
    );
  }
  let fetched;
  try {
    fetched = await fetchToken(ctx.liveClient, mint);
  } catch (e) {
    if (e instanceof Error && /404|rejected/i.test(e.message)) throw notFound(`token "${mint}" was not found on CoinGecko`);
    throw unavailable(`live CoinGecko fetch failed for "${mint}": ${e instanceof Error ? e.message : String(e)}`);
  }
  const d = fetched.data;
  return {
    mint,
    symbol: d.symbol,
    name: d.name,
    pool: null,
    phase: d.launchpad == null ? 'other' : d.launchpad.completed === false ? 'bonding-curve' : 'migrated',
    graduationPct: d.launchpad?.graduationPct ?? null,
    priceUsd: d.priceUsd,
    marketCapUsd: d.marketCapUsd,
    volumeH24Usd: d.volumeH24,
    liquidityUsd: d.totalReserveUsd,
    holders: null,
    safety: null,
    opportunity: null,
    trendingRank: null,
    lowConfidence: true,
    fetchedAt: fetched.fetchedAt,
    source: 'live',
    note: 'Live market facts only — Safety and Opportunity are not computed for this token yet (it is not in the radar snapshot). Do not call it safe.',
  };
}

/**
 * get_token entry point: the inner call plus the engine-computed
 * verdict (confidence label + preset pass/fail). The verdict is
 * attached here so every path — snapshot, flag log, live fallback
 * — carries it, and the model never has to compare numbers itself.
 */
async function getTokenCall(input: Record<string, unknown>, ctx: RadarToolContext): Promise<GetTokenOutput> {
  const out = await getTokenCallInner(input, ctx);
  const { cfg } = readRadarConfig(ctx.radarConfigPath);
  return {
    ...out,
    confidenceLabel: confidenceLabelFor(out.lowConfidence),
    presets: presetVerdicts(out.safety, out.opportunity, cfg),
  };
}

export interface TrendingTokenOutput {
  mint: string;
  symbol: string | null;
  trendingRank: number;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volumeH24Usd: number | null;
  ageHours: number | null;
  safety: number | null;
  safetyConfidence: number | null;
  opportunity: number | null;
  opportunityConfidence: number | null;
  lowConfidence: boolean;
  /** 'full' = the full signal set, 'light' = holder / early-buyer signals missing (owner 2026-12-05). */
  scoring: 'full' | 'light';
  /** The parts that were NOT checked, in plain words (empty when everything was checked). */
  notChecked: string[];
}

async function getTrendingCall(input: Record<string, unknown>, ctx: RadarToolContext): Promise<unknown> {
  const n = input.n as number;
  let latestTs = '';
  const byMint = new Map<string, UniverseRow>();
  for (const day of todayAndYesterday()) {
    for (const row of readJsonlFile<UniverseRow>(dayFile(ctx.stateDir, 'universe', day))) {
      if (row.source !== 'trending_pools') continue;
      if (row.ts > latestTs) latestTs = row.ts;
      const prev = byMint.get(row.mint);
      if (prev === undefined || row.ts > prev.ts) byMint.set(row.mint, row);
    }
  }
  if (byMint.size === 0) throw unavailable('no trending pools in the universe log yet');
  const ranked = [...byMint.values()]
    .filter((r) => r.trendingRank !== null && r.trendingRank !== undefined)
    .sort((a, b) => (a.trendingRank as number) - (b.trendingRank as number))
    .slice(0, n);
  let scoredByMint = new Map<string, ScoredToken>();
  try {
    const snapshot = readSnapshot(ctx.stateDir);
    scoredByMint = new Map(snapshot.tokens.map((t) => [t.mint, t]));
  } catch {
    // No snapshot — trending rows still stand, without scores.
  }
  const tokens: TrendingTokenOutput[] = ranked.map((r) => {
    const scored = scoredByMint.get(r.mint);
    const safConf = scored?.safety?.confidence ?? null;
    return {
      mint: r.mint,
      symbol: r.symbol,
      trendingRank: r.trendingRank as number,
      priceUsd: r.priceUsd,
      liquidityUsd: r.liquidityUsd,
      volumeH24Usd: r.volumeH24Usd,
      ageHours: r.ageHours,
      safety: scored?.safety?.score ?? null,
      safetyConfidence: safConf,
      opportunity: scored?.opportunity?.score ?? null,
      opportunityConfidence: scored?.opportunity?.confidence ?? null,
      lowConfidence: safConf === null || safConf < LOW_CONFIDENCE_MAX,
      scoring: scored?.scoring ?? 'full',
      notChecked:
        scored === undefined
          ? []
          : notCheckedPlainWords(scored.safety?.unavailable ?? [], scored.opportunity?.unavailable ?? []),
    };
  });
  return { asOf: latestTs, tokens };
}

export interface RadarListEntry {
  mint: string;
  symbol: string | null;
  safety: number | null;
  safetyConfidence: number | null;
  opportunity: number | null;
  opportunityConfidence: number | null;
  lowConfidence: boolean;
  reason?: string;
  /** 'full' = the full signal set, 'light' = holder / early-buyer signals missing (owner 2026-12-05). */
  scoring: 'full' | 'light';
  /** The parts that were NOT checked, in plain words (empty when everything was checked). */
  notChecked: string[];
}

async function getRadarCall(input: Record<string, unknown>, ctx: RadarToolContext): Promise<unknown> {
  const preset = input.preset as FlagPreset;
  const { cfg, fromFile } = readRadarConfig(ctx.radarConfigPath);
  const p = cfg.presets[preset];
  const snapshot = readSnapshot(ctx.stateDir);
  const passing: RadarListEntry[] = [];
  const blocked: RadarListEntry[] = [];
  for (const token of snapshot.tokens) {
    const opp = token.opportunity?.score ?? null;
    const saf = token.safety?.score ?? null;
    if (opp === null || opp < p.opportunityMin) continue;
    const safConf = token.safety?.confidence ?? null;
    const entry: RadarListEntry = {
      mint: token.mint,
      symbol: token.symbol,
      safety: saf,
      safetyConfidence: safConf,
      opportunity: opp,
      opportunityConfidence: token.opportunity?.confidence ?? null,
      lowConfidence: saf === null || safConf === null || safConf < LOW_CONFIDENCE_MAX,
      scoring: token.scoring ?? 'full',
      notChecked: notCheckedPlainWords(token.safety?.unavailable ?? [], token.opportunity?.unavailable ?? []),
    };
    const dangers = token.safety?.dangers ?? [];
    if (saf !== null && saf >= p.safetyMin && dangers.length === 0) {
      passing.push(entry);
    } else {
      entry.reason =
        dangers.length > 0
          ? `danger: ${dangers.join(', ')}`
          : saf === null
            ? 'safety unavailable'
            : `safety ${saf} < ${p.safetyMin}`;
      blocked.push(entry);
    }
  }
  // One entry per mint (first occurrence wins). The snapshot can
  // carry the same mint twice when a token is scored by two paths
  // in one cycle; the list must never show it twice. Distinct
  // mints sharing a symbol (live 2026-12-05: two "Organic"
  // tokens) are NOT deduped — they are different tokens, and the
  // renderer disambiguates them by mint.
  const dedupeByMint = <T extends { mint: string }>(entries: T[]): T[] => {
    const seen = new Set<string>();
    return entries.filter((e) => {
      if (seen.has(e.mint)) return false;
      seen.add(e.mint);
      return true;
    });
  };
  return {
    preset,
    thresholds: {
      opportunityMin: p.opportunityMin,
      safetyMin: p.safetyMin,
      solPerTrade: p.solPerTrade,
      takeProfitPct: p.takeProfitPct,
      stopLossPct: p.stopLossPct,
      timeoutHours: p.timeoutHours,
    },
    configVersion: cfg.version,
    ...(fromFile ? {} : { configFallback: 'config file missing or corrupt — using compiled p2-v2 defaults' }),
    generatedAt: snapshot.generatedAt,
    passing: dedupeByMint(passing).slice(0, 10),
    blocked: dedupeByMint(blocked).slice(0, 10),
  };
}

export interface FlagHistoryEntry {
  flagId: string;
  kind: 'flag' | 'block';
  ts: string;
  preset: FlagPreset;
  reason: string;
  safety: number | null;
  safetyConfidence: number | null;
  opportunity: number | null;
  opportunityConfidence: number | null;
  /** 'full' = the full signal set, 'light' = holder / early-buyer signals missing (owner 2026-12-05). */
  scoring: 'full' | 'light';
  outcome: {
    status: OutcomeRow['status'];
    checkpoint: string | null;
    leadTimeMin: number | null;
    peakMultiple: number | null;
    late: boolean;
    reason: string;
  } | null;
}

async function getFlagHistoryCall(input: Record<string, unknown>, ctx: RadarToolContext): Promise<unknown> {
  const query = input.query as string;
  const mint = resolveMint(ctx.stateDir, query);
  if (mint === null) throw notFound(`no token "${query}" in the radar snapshot or recent logs`);
  const nowMs = Date.now();
  const flags = readFlagRows(ctx.stateDir, nowMs - 48 * 3_600_000, nowMs).filter((f) => f.mint === mint);
  let symbol: string | null = null;
  try {
    const snapshot = readSnapshot(ctx.stateDir);
    symbol = snapshot.tokens.find((t) => t.mint === mint)?.symbol ?? null;
  } catch {
    // No snapshot — symbol comes from the flag rows below.
  }
  if (symbol === null && flags.length > 0) symbol = flags[flags.length - 1].symbol;
  const outcomes = readOutcomesForFlagIds(
    ctx.stateDir,
    new Set(flags.map((f) => f.flagId)),
  );
  const latestByFlag = new Map<string, OutcomeRow>();
  for (const o of outcomes) latestByFlag.set(o.flagId, o); // rows are ts-sorted, so the last wins
  const entries: FlagHistoryEntry[] = flags
    .slice()
    .sort((a, b) => b.ts.localeCompare(a.ts))
    .map((f: FlagRow) => {
      const o = latestByFlag.get(f.flagId) ?? null;
      return {
        flagId: f.flagId,
        kind: f.kind,
        ts: f.ts,
        preset: f.preset,
        reason: f.reason,
        safety: f.safety,
        safetyConfidence: f.safetyConfidence,
        opportunity: f.opportunity,
        opportunityConfidence: f.opportunityConfidence,
        scoring: f.scoring ?? 'full',
        outcome:
          o === null
            ? null
            : {
                status: o.status,
                checkpoint: o.checkpoint,
                leadTimeMin: o.leadTimeMin,
                peakMultiple: o.peakMultiple,
                late: o.late,
                reason: o.reason,
              },
      };
    });
  return {
    mint,
    symbol,
    flags: entries,
    note: entries.length === 0 ? 'no flags or blocks recorded for this token yet' : undefined,
  };
}

export const RADAR_TOOL_REGISTRY: Record<RadarToolName, RadarTool> = {
  get_token: {
    name: 'get_token',
    description:
      'Read one token by symbol (e.g. BB84) or mint address: latest Safety + safetyConfidence + Opportunity + per-signal reasons from the radar snapshot. When the token is not in the snapshot, the latest flag/block row (last 24h) is used; only when there is no flag row either, one live CoinGecko call is made (subject to the 70% quota guard) and returns market facts only — Safety and Opportunity stay null. The result also carries the engine-computed confidence label and the preset verdicts (Safe/Balanced/Degen pass/fail with the numeric reason) — state those lines, never compare numbers yourself.',
    parameters: {
      additionalProperties: false,
      properties: { query: { description: 'Token symbol or base58 mint address', type: 'string' } },
      required: ['query'],
      type: 'object',
    },
    inputSchema: (input) => {
      const rec = requireRecord(input);
      return { query: requireQuery(rec) };
    },
    call: getTokenCall,
  },

  get_trending: {
    name: 'get_trending',
    description:
      'Latest Solana trending list from the universe log, with rank, Safety and Opportunity (joined from the latest snapshot when the token was scored).',
    parameters: {
      additionalProperties: false,
      properties: {
        n: { description: 'How many trending tokens to return (default 10, max 20)', maximum: 20, minimum: 1, type: 'integer' },
      },
      required: [],
      type: 'object',
    },
    inputSchema: (input) => {
      const rec = requireRecord(input);
      return { n: optionalCount(rec, 'n', 10, 20) };
    },
    call: getTrendingCall,
  },

  get_radar: {
    name: 'get_radar',
    description:
      'Tokens passing one preset right now (Safe, Balanced, or Degen). Thresholds are read from the locked p2-v2 radar config. Also lists the tokens that met the Opportunity minimum but were blocked (Safety too low or a danger signal).',
    parameters: {
      additionalProperties: false,
      properties: {
        preset: { description: 'Preset name: safe, balanced, or degen', enum: ['safe', 'balanced', 'degen'], type: 'string' },
      },
      required: ['preset'],
      type: 'object',
    },
    inputSchema: (input) => {
      const rec = requireRecord(input);
      return { preset: requirePreset(rec) };
    },
    call: getRadarCall,
  },

  get_flag_history: {
    name: 'get_flag_history',
    description:
      'A token\'s flags and blocks from the flag log (latest 48h), each with its outcome when checked (RUN / RUG / PENDING / EXPIRED, lead time, peak multiple). Empty list when the token was never flagged or blocked.',
    parameters: {
      additionalProperties: false,
      properties: { query: { description: 'Token symbol or base58 mint address', type: 'string' } },
      required: ['query'],
      type: 'object',
    },
    inputSchema: (input) => {
      const rec = requireRecord(input);
      return { query: requireQuery(rec) };
    },
    call: getFlagHistoryCall,
  },
};

/**
 * The radar tool definitions sent to the LLM: exactly the 4 P3
 * tools, nothing else. The engine never offers any other tool
 * from this registry, and any tool call naming something outside
 * it is rejected before it runs.
 */
export function radarToolDefinitions(): { description: string; name: RadarToolName; parameters: Record<string, unknown> }[] {
  return (Object.keys(RADAR_TOOL_REGISTRY) as RadarToolName[]).map((name) => {
    const tool = RADAR_TOOL_REGISTRY[name];
    return { description: tool.description, name: tool.name, parameters: tool.parameters };
  });
}

/**
 * Call one radar tool by name. Unknown names are rejected with an
 * Error whose message contains UNKNOWN_TOOL.
 */
export async function callRadarTool(name: string, input: unknown, ctx: RadarToolContext): Promise<unknown> {
  const tool = (RADAR_TOOL_REGISTRY as Record<string, RadarTool | undefined>)[name];
  if (tool === undefined) throw new Error(`UNKNOWN_TOOL: "${name}" is not in the radar tool registry`);
  const validated = tool.inputSchema(input);
  return tool.call(validated, ctx);
}
