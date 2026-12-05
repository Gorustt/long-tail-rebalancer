/**
 * Short AI explanations for the public demo (Pages has no server, so
 * the collector writes them ahead of time).
 *
 * Each cycle the collector picks the top tokens of the latest radar
 * snapshot (today's trending first, then the ones with enough data),
 * and asks the configured chat model (CHAT_API_KEY, the owner's
 * Gemini key as an Actions secret) for two plain sentences built ONLY
 * from the facts Guardian already shows on the page. The model gets
 * text only: no tools, no wallet, no other key. It never gives the
 * verdict: the Buy now / Wait / Skip and preset lines stay computed by
 * the engine, so the AI line can't contradict them.
 *
 * Free-tier friendly: an explanation is reused for an hour, at most
 * MAX_NEW_PER_RUN new calls run per cycle, spaced out, and a rate
 * limit stops the cycle early (the rest waits for the next one).
 */
import type { ChatMessage, ChatProvider } from './provider';
import { ChatProviderError } from './provider';

export const EXPLAIN_MAX_TOKENS = 15;
export const EXPLAIN_MAX_NEW_PER_RUN = 8;
export const EXPLAIN_REUSE_MS = 60 * 60_000;
export const EXPLAIN_MAX_CHARS = 420;

export interface ExplainLine {
  text: string;
}

/** The radar.json token fields the explanation reads. */
export interface ExplainToken {
  mint: string;
  symbol: string | null;
  name?: string | null;
  trendingRank: number | null;
  ageHours: number | null;
  safety: number | null;
  safetyConfidence: number | null;
  opportunity: number | null;
  opportunityConfidence: number | null;
  lowConfidence?: boolean;
  brief?: { reds?: ExplainLine[]; greens?: ExplainLine[] } | null;
  notChecked?: string[];
}

export interface Explanation {
  text: string;
  at: string;
  model: string;
  symbol: string | null;
}

export interface ExplainFile {
  version: 'ex1';
  generatedAt: string;
  model: string | null;
  tokens: Record<string, Explanation>;
  /** Why nothing new was written this cycle, when that happened. */
  note?: string;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Today's trending first (by rank), then tokens with enough data (busiest Opportunity first). */
export function pickExplainTokens(tokens: ExplainToken[], max = EXPLAIN_MAX_TOKENS): ExplainToken[] {
  const seen = new Set<string>();
  const out: ExplainToken[] = [];
  const add = (t: ExplainToken) => {
    if (out.length >= max || seen.has(t.mint)) return;
    seen.add(t.mint);
    out.push(t);
  };
  tokens
    .filter((t) => isNum(t.trendingRank))
    .sort((a, b) => (a.trendingRank as number) - (b.trendingRank as number))
    .forEach(add);
  tokens
    .filter((t) => !t.lowConfidence && !isNum(t.trendingRank))
    .sort((a, b) => (b.opportunity ?? -1) - (a.opportunity ?? -1))
    .forEach(add);
  return out;
}

export const EXPLAIN_SYSTEM =
  'You explain one Solana token\'s Guardian check to a beginner in plain English. ' +
  'Use ONLY the facts given; never add a number, name or claim that is not in them. ' +
  'Write exactly two short sentences, under 45 words in all: the biggest risk first, then the strongest point in its favour ' +
  '(or what Guardian could not check). ' +
  'Never tell the reader to buy, sell, wait, hold or skip, never say a token is safe, and give no price prediction. ' +
  'No greeting, no lists, no markdown, no footer.';

export function explainMessages(t: ExplainToken): ChatMessage[] {
  const lines: string[] = [];
  lines.push(`Token: ${t.symbol ?? 'unknown'}${t.name && t.name !== t.symbol ? ` (${t.name})` : ''}`);
  if (isNum(t.trendingRank)) lines.push(`Trending on CoinGecko today: #${t.trendingRank}`);
  if (isNum(t.ageHours)) lines.push(`Pool age: ${t.ageHours < 48 ? `${Math.round(t.ageHours)} hours` : `${Math.round(t.ageHours / 24)} days`}`);
  if (isNum(t.safetyConfidence) && t.safetyConfidence < 50) lines.push('Safety: not enough data to judge');
  else if (isNum(t.safety)) lines.push(`Safety score: ${Math.round(t.safety)} of 100`);
  if (isNum(t.opportunityConfidence) && t.opportunityConfidence < 50) lines.push('Momentum: not enough data to judge');
  else if (isNum(t.opportunity)) lines.push(`Momentum score: ${Math.round(t.opportunity)} of 100`);
  const reds = (t.brief?.reds ?? []).slice(0, 4).map((r) => r.text);
  const greens = (t.brief?.greens ?? []).slice(0, 4).map((g) => g.text);
  if (reds.length) lines.push(`Risks Guardian found: ${reds.join('; ')}`);
  if (greens.length) lines.push(`Good signs Guardian found: ${greens.join('; ')}`);
  if (t.notChecked?.length) lines.push(`Could not check: ${t.notChecked.slice(0, 4).join(', ')}`);
  return [
    { role: 'system', content: EXPLAIN_SYSTEM },
    { role: 'user', content: lines.join('\n') },
  ];
}

/** Plain text only: no markdown, no footer line, one paragraph, capped. Null when nothing usable is left. */
export function cleanExplanation(raw: string): string | null {
  let s = String(raw ?? '')
    .split('\n')
    .filter((l) => !/simulation only|not financial advice|data by coingecko/i.test(l))
    .join(' ')
    .replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return null;
  // The rules hold even if the model drifts: no verdict words, no "safe".
  if (/\b(you should|buy now|sell now|is safe|guaranteed?)\b/i.test(s)) return null;
  if (s.length > EXPLAIN_MAX_CHARS) {
    const cut = s.slice(0, EXPLAIN_MAX_CHARS);
    const end = cut.lastIndexOf('. ');
    s = end > 80 ? cut.slice(0, end + 1) : cut.trimEnd() + '…';
  }
  return s;
}

export interface ExplainOptions {
  nowMs: number;
  maxNew?: number;
  /** Pause between calls (ms); free tiers allow only a few requests a minute. */
  spacingMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Refreshes the explanations for the picked tokens. Keeps a fresh one
 * (under an hour), asks the model for the rest up to `maxNew`, and
 * drops tokens that left the pick list.
 */
export async function refreshExplanations(
  provider: ChatProvider,
  tokens: ExplainToken[],
  prev: ExplainFile | null,
  opts: ExplainOptions,
): Promise<ExplainFile> {
  const nowIso = new Date(opts.nowMs).toISOString();
  const maxNew = opts.maxNew ?? EXPLAIN_MAX_NEW_PER_RUN;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const picks = pickExplainTokens(tokens);
  const out: Record<string, Explanation> = {};
  let made = 0;
  let note: string | undefined;
  let rejected = 0;
  const errors: Record<string, number> = {};
  for (const t of picks) {
    const old = prev?.tokens?.[t.mint];
    const fresh = old && opts.nowMs - Date.parse(old.at) < EXPLAIN_REUSE_MS;
    if (fresh || made >= maxNew || note) {
      if (old && opts.nowMs - Date.parse(old.at) < 3 * EXPLAIN_REUSE_MS) out[t.mint] = old;
      continue;
    }
    if (made > 0 && opts.spacingMs) await sleep(opts.spacingMs);
    made += 1;
    try {
      const text = cleanExplanation(await provider.complete(explainMessages(t)));
      if (text) out[t.mint] = { text, at: nowIso, model: provider.model, symbol: t.symbol };
      else {
        rejected += 1;
        if (old) out[t.mint] = old;
      }
    } catch (e) {
      if (old) out[t.mint] = old;
      const kind = e instanceof ChatProviderError ? `${e.kind}${e.status && e.kind !== 'rate_limited' ? ` ${e.status}` : ''}` : 'error';
      errors[kind] = (errors[kind] ?? 0) + 1;
      if (e instanceof ChatProviderError && (e.kind === 'rate_limited' || e.kind === 'config')) note = `stopped early: ${e.kind}`;
      // A 4xx other than 429 (wrong model name, bad key) will not fix itself this cycle.
      else if (e instanceof ChatProviderError && e.kind === 'http' && e.status && e.status >= 400 && e.status < 500) note = `stopped early: http ${e.status}${e.reason ? ` (${e.reason})` : ''}`;
    }
  }
  const failed = Object.entries(errors).map(([k, n]) => `${k} x${n}`);
  if (!note && (failed.length || rejected)) note = [...failed, ...(rejected ? [`rejected x${rejected}`] : [])].join(', ');
  return { version: 'ex1', generatedAt: nowIso, model: provider.model, tokens: out, ...(note ? { note } : {}) };
}
