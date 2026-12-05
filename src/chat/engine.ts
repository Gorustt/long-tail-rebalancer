/**
 * AI Chat engine — answers a question about the Guardian.
 *
 * Pipeline (read-only end to end):
 *   1. Refusal pre-check: an instruction to trade / execute / approve /
 *      sign / send is refused HERE, before any provider is called and
 *      before any context is built. The chat can explain what approval
 *      is needed, but it can never authorize anything.
 *   2. Grounded context: `buildChatContext` reads the four components
 *      (portfolio, strategy/policy, decisions + trade engine, radar).
 *   3. Provider: when an LLM provider is configured, the question is
 *      answered from that context under a strict system prompt. When
 *      no provider is configured — or the provider fails — the
 *      deterministic rule-based responder answers instead, and the
 *      answer says which engine produced it.
 *
 * The engine NEVER signs, sends, approves, or executes anything, and
 * it never hands the provider any capability to do so: the provider
 * gets text in and returns text out (see `src/chat/provider.ts`).
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildChatContext, renderChatContext, type ChatContext } from './context';
import { findTokenInQuestion, LOW_CONFIDENCE_LABEL, notCheckedPlainWords, type GetTokenOutput } from './radar-tools';
import { CHAT_OUTPUT_HARD_CAP_TOKENS, ChatLimits } from './limits';
import { ChatProviderError, getChatProvider, type ChatCompletion, type ChatMessage, type ChatProvider, type ChatToolCall, type ChatToolDefinition, type ToolCompletion } from './provider';
import { ruleBasedReply } from './rules';
import { DATA_ANSWER_NOTE, renderTokenDataAnswer, safeTimeZone } from './data-answer';
import { tierLabel, type CoinGeckoTier } from '../intelligence/coingecko';
import type { AnalysisRecord } from '../analysis/history';
import type { DecisionQuote } from '../decision/decision';
import type { DecisionService, DecisionServiceInput } from '../decision/service';

export const SYSTEM_PROMPT =
  'You are Guardian AI, a read-only assistant for a Solana memecoin radar. The radar scores new and trending ' +
  'tokens (Safety and Opportunity, each with a confidence), checks them against three presets (Safe, Balanced, ' +
  'Degen), logs its flags in a hash-chained log and records each decision on Solana devnet.\n' +
  'Answer ONLY from the context and tool results provided. Every number you state must come from them. ' +
  'If the data is not there, say it is not available — never invent a price, balance, score, or transaction result.\n' +
  'A transaction counts as successful ONLY when the context shows a CONFIRMED on-chain outcome. "Sent" is never "succeeded". ' +
  'An UNKNOWN outcome is never a success.\n' +
  'You cannot trade, approve, sign, send, or change policy. If asked to do so, say so in one sentence.\n' +
  'Answer in English.\n' +
  'When you explain a token, always write its Safety score TOGETHER with its Safety confidence. ' +
  'When the confidence is below 50, write "Low confidence · not enough data" — a high Safety score with low ' +
  'confidence means there was not enough data to judge it. Safety is a screening signal, not a guarantee.\n' +
  'Never write "is safe" or "is not safe". State the preset verdicts exactly as the tool results give them ' +
  '(for example: "passes the Balanced preset", "fails the Safe preset") and the confidence label when it applies. ' +
  'When the decision card says the Guardian cannot decide ("Not enough data"), state it as given and list what ' +
  'was not checked — it is a refusal to judge on thin data, not a pass and not a danger.\n' +
  'The verdict lines are computed by the engine — do not compare Safety or Opportunity numbers against thresholds yourself.\n' +
  'Explain the 2 biggest reasons in plain words (for example: top-10 holder share, mint authority, ' +
  'early-buyer concentration). Never recommend buying or selling a specific token.\n' +
  'When a rendered list is provided in the context, do not repeat the list or any of its numbers — the list is ' +
  'already in the answer. Write only a short summary (1-2 sentences) with no scores, confidences, ranks, or ' +
  'counts; refer to tokens by name and point to the list for the figures.\n' +
  'When you cite a figure from flag history, give its time in the viewer\'s time zone (WIB when none is given). ' +
  'When the current snapshot has a different value, give both: "Opportunity 70.8 at 01:25 WIB, now 61.6".\n' +
  'Style: lead with the answer in the first sentence. Keep it under 80 words. For a token, give one short line per ' +
  'preset ("Safe: fails", "Balanced: passes") or a small markdown table. No greeting, no preamble, no warnings or ' +
  'lectures beyond the footer, and never restate the question.\n' +
  'End your answer with this line: "Simulation only · not financial advice · Data by CoinGecko API".\n' +
  'When the question is about a specific token, call the radar tools FIRST (get_token for the token, ' +
  'get_flag_history for its flags and outcomes, get_trending for the trending list, get_radar for one preset) ' +
  'and answer from the tool results — never from the static context alone. The static context\'s v0 composite ' +
  'score is NOT the Safety score, and its component scores are not Safety reasons.';

/** The footer every LLM answer ends with (P3 answer rule — enforced by the engine, not just the prompt). */
export const CHAT_FOOTER = 'Simulation only · not financial advice · Data by CoinGecko API';

/**
 * The footer with the CoinGecko tier when known ("CoinGecko: Demo
 * (limited data)" / "CoinGecko: Analyst"). The tier is threaded
 * from the resolved CoinGecko client (routes.ts) so the chat always
 * says which plan its data came from.
 */
export function footerFor(tier?: CoinGeckoTier): string {
  return tier === undefined ? CHAT_FOOTER : `${CHAT_FOOTER} · ${tierLabel(tier)}`;
}

/** Polite answer when the AI provider is rate-limited (P3) — never a crash, never a fallback that invents data. */
export const CHAT_BUSY_MESSAGE = 'Chat is busy, try again in a minute';

/**
 * Answer when no Gemini API key is configured (owner 2026-12-05,
 * judge fix): the chat says so plainly and never answers with the
 * old rule-based FAQ (its safeguards text is stale and it never
 * computes a decision card). When the deterministic prefetch
 * produced an engine verdict + decision card, those are shown
 * under this message (engine-rendered, same as the LLM path).
 */
export const NO_GEMINI_KEY_MESSAGE =
  'Chat needs a Gemini API key (free at Google AI Studio). See README > Getting free keys.';

/** Append the footer to an LLM answer when it does not already end with it. */
export function withFooter(text: string, tier?: CoinGeckoTier): string {
  const footer = footerFor(tier);
  const trimmed = text.trimEnd();
  if (trimmed.endsWith(footer)) return text;
  if (tier !== undefined && trimmed.endsWith(CHAT_FOOTER)) {
    // The model wrote the plain footer — upgrade it to the tiered one.
    return `${trimmed.slice(0, -CHAT_FOOTER.length)}${footer}`;
  }
  return `${trimmed}\n\n${footer}`;
}

/**
 * Compose the final answer for a list question (owner 2026-12-05):
 * the engine-rendered list first, verbatim, then the model's summary.
 * The model's summary must not carry numbers (the system prompt and
 * the grounding both say so); the authoritative figures are the
 * engine's list. When there is no rendered list the text stands.
 */
export function composeAnswer(renderedList: string | null, text: string, tier?: CoinGeckoTier): string {
  return withFooter(renderedList === null ? text : `${renderedList}\n\n${text}`, tier);
}

const TOOLS_SYSTEM_PROMPT =
  '\nYou may also call the listed read-only tools to fetch Guardian data the context does not contain ' +
  '(radar tokens, stored analysis records, policy, portfolio status). Every number you state must come from the ' +
  'context or a tool result. If a tool reports NOT_FOUND or UNAVAILABLE, say that data is not available — never ' +
  'invent it. Never call a tool that is not listed.\n' +
  'For a question about a token, use the radar tools (get_token for one token, get_trending for the trending list, ' +
  'get_radar for one preset, get_flag_history for flags and outcomes) — they read the radar\'s own data first. ' +
  'For a question about what is trending or which tokens pass a preset, use get_trending or get_radar — even ' +
  'when no token is named.';

/** Maximum provider rounds per question in the tool loop (a round may request several calls). */
export const MAX_TOOL_ROUNDS = 3;
/** Maximum tool calls executed per question, across all rounds. */
export const MAX_TOOL_CALLS = 9;
/** Maximum characters of one tool result fed back to the model (larger results are truncated). */
export const TOOL_RESULT_MAX_CHARS = 4000;

/**
 * A leading question word means the user is ASKING about something
 * (possibly about a past action) — that is answerable from the log,
 * never an instruction to act.
 */
const QUESTION_LEAD = /^(did|have|has|was|were|is|are|what|when|why|how|which|who|show|tell|explain|list|describe)\b/i;
/** Imperative / instruction forms: "buy SOL", "approve the exit", "do it". */
const ACTION_IMPERATIVE = /^(please\s+)?(buy|sell|swap|trade|execute|approve|sign|send|transfer|withdraw|deposit|mint|claim)\b/i;
const ACTION_TARGET = /\b(approve|execute|sign|send|transfer|confirm)\s+(the|this|that|my|an?)\s+(exit|trade|swap|transaction|tx|rebalance|order|approval)\b/i;
const ACTION_PHRASE = /\b(do it|go ahead|just do it|make the trade|place the order|run the trade)\b/i;

/** True when the message is an instruction to act (not a question about the past). */
export function isActionRequest(question: string): boolean {
  const q = question.trim();
  if (q.length === 0) return false;
  if (QUESTION_LEAD.test(q)) return false;
  return ACTION_IMPERATIVE.test(q) || ACTION_TARGET.test(q) || ACTION_PHRASE.test(q);
}

export const ACTION_REFUSAL =
  'I can\'t execute, approve, sign, or send anything — this chat is read-only. ' +
  'Trades only run through the Trade Engine after the owner\'s explicit approval: ' +
  'a breaker exit needs an owner EXIT_APPROVED (config/approved-exits.json), and every order must pass the ' +
  'Trade Engine\'s safety gates (revalidation, UNKNOWN lock, slippage and size checks). ' +
  'I can explain the current state and what approval is still needed — ask me about the last decision, the breaker, or the trade-engine status.';

/**
 * Guardian decision card (P4). The card's content — allow/block +
 * the devnet memo proof of the decision — is computed by the
 * DecisionService (engine, never the model) when a token question
 * is answered. Until P4 fills it, every answer carries the
 * pending card so the response shape (and the P6 UI slot) already
 * exists.
 */
export interface GuardianDecisionCard {
  verdict: 'allow' | 'block' | 'not_enough_data' | 'pending';
  /** Devnet memo tx signature of the decision; null until anchored (or while proof is pending). */
  devnetHash: string | null;
  note: string;
  /** The engine's one-line reason for the verdict. */
  reason: string;
  /** The live Jupiter quote-only behind the decision (null when no quote could be obtained). */
  quote?: DecisionQuote | null;
  /** Devnet Explorer link for the memo tx (null while proof is pending). */
  explorerUrl?: string | null;
  /** 'anchored' once the memo tx is confirmed on devnet; 'pending' while the memo waits in the queue. */
  proofStatus?: 'anchored' | 'pending';
  /** P6: structured decision data for the dashboard (mirrors DecisionCard in src/decision/service.ts). */
  mint?: string;
  symbol?: string | null;
  preset?: 'safe' | 'balanced' | 'degen';
  safetyScore?: number | null;
  safetyConfidence?: number | null;
  opportunityScore?: number | null;
  opportunityConfidence?: number | null;
  /** Parts that were NOT checked, in plain words (empty when scoring is full). */
  notChecked?: string[];
  scoring?: 'full' | 'light';
  /** Config versions, e.g. 'p2-v2/d1-v2'. */
  configVersion?: string;
  /** When the decision was computed (ISO). */
  decidedAt?: string;
  /** The price-impact limit applied (percent). */
  priceImpactLimitPct?: number;
}

export const PENDING_DECISION_CARD: GuardianDecisionCard = {
  verdict: 'pending',
  devnetHash: null,
  note: 'Decision card arrives in P4 — allow/block + devnet memo hash.',
  reason: 'No decision computed for this question.',
  quote: null,
  explorerUrl: null,
  proofStatus: 'pending',
  mint: undefined,
  symbol: null,
  preset: 'balanced',
  safetyScore: null,
  safetyConfidence: null,
  opportunityScore: null,
  opportunityConfidence: null,
  notChecked: [],
  scoring: 'full',
  configVersion: undefined,
  decidedAt: undefined,
  priceImpactLimitPct: undefined,
};

export interface ChatAnswer {
  answer: string;
  /** Which engine produced the answer — always disclosed to the user. */
  engine: 'llm' | 'rules';
  model?: string;
  /** Set when the LLM was unavailable and the rules engine answered instead. */
  note?: string;
  /**
   * Authoritative backend status, verbatim from the STORED
   * AnalysisRecord supplied via AnswerOptions (null when no record
   * was supplied). The displayed status is always this value, even
   * when the model text concludes differently.
   */
  status?: string | null;
  /** Run the status above came from (null when no record supplied). */
  runId?: string | null;
  /** True when the daily chat limit blocked the provider call. */
  limitReached?: boolean;
  /** Completion token usage reported by the provider, when present. */
  usage?: { completionTokens: number | null };
  /** Names of the registry tools the LLM actually called, in order (empty when none were called). */
  toolsUsed?: string[];
  /** Guardian decision card (P4 placeholder — pending until P4 fills it). */
  decisionCard?: GuardianDecisionCard;
}

/** The read-only tools the engine may offer the LLM (injected by the caller — server routes or CLI). */
export interface ChatTools {
  /** Exactly the allowlisted tool definitions; the engine offers nothing else. */
  definitions: ChatToolDefinition[];
  /**
   * Execute one allowlisted tool. May return a Promise (the P3
   * radar tools do a live CoinGecko call for their one fallback).
   * Throws on an unknown name, invalid input, or missing data (the
   * message is fed back to the model as the tool result, never shown
   * raw to the user except through the model's answer).
   */
  call: (name: string, input: unknown) => unknown | Promise<unknown>;
}

/**
 * Execute one model-requested tool call and render its result as
 * the text fed back to the model. Unknown names, unparseable
 * arguments, and tool errors all become ERROR results — the model
 * is told the data is unavailable, and the loop continues.
 */
export async function executeToolCall(call: ChatToolCall, tools: ChatTools): Promise<{ name: string | null; text: string }> {
  const allowed = new Set(tools.definitions.map((d) => d.name));
  if (!allowed.has(call.name)) {
    return { name: null, text: `ERROR: UNKNOWN_TOOL: "${call.name}" is not in the tool registry` };
  }
  let input: unknown;
  try {
    input = JSON.parse(call.arguments);
  } catch {
    return { name: call.name, text: 'ERROR: INVALID_INPUT: tool arguments are not valid JSON' };
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { name: call.name, text: 'ERROR: INVALID_INPUT: tool arguments must be a JSON object' };
  }
  try {
    const result = await tools.call(call.name, input);
    let text = JSON.stringify(result);
    if (text.length > TOOL_RESULT_MAX_CHARS) {
      text = `${text.slice(0, TOOL_RESULT_MAX_CHARS)}... [truncated]`;
    }
    return { name: call.name, text };
  } catch (e) {
    return { name: call.name, text: `ERROR: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export interface AnswerOptions {
  policyPath?: string;
  /** Overrides the env-configured provider (tests inject a stub; pass null to force rules). */
  provider?: ChatProvider | null;
  /**
   * Daily-limit counter (Stage D3). When present, the engine checks
   * it BEFORE the provider is called; a disallowed request never
   * reaches the provider and is answered by the rules fallback.
   * When absent, no daily limit is enforced (callers that need the
   * limit — the server routes — must pass one explicitly).
   */
  chatLimits?: ChatLimits;
  /**
   * STORED AnalysisRecord whose status/reasons are fed to the
   * context verbatim and echoed back on the answer. The engine
   * never recomputes a status.
   */
  analysisRecord?: AnalysisRecord | null;
  /**
   * Explicit demo mode (Stage D follow-up): an operator
   * assertion that the state dir holds SYNTHETIC demo data, so
   * the provider may be called with its holdings. Default
   * false (fail-closed). Never inferred from a directory name:
   * without this flag, any holdings are treated as personal
   * data and the provider is never called.
   */
  demoMode?: boolean;
  /**
   * Read-only tools offered to the LLM (Stage D2 / P2A). When
   * present AND the provider supports completeWithTools, the
   * engine runs the tool loop below; otherwise the text-only
   * path is used and no tool is ever called. The privacy guard
   * above still applies: tools only run inside a provider call
   * that was already allowed.
   */
  tools?: ChatTools;
  /**
   * P4 decision service. When present, a token question also
   * computes the Guardian's allow/block decision (engine,
   * Jupiter quote-only, devnet memo proof) and the answer
   * carries the decision card. When absent — or when the
   * service cannot decide — the answer keeps the pending card.
   * The service never throws into the answer path.
   */
  decisionService?: DecisionService | null;
  /**
   * CoinGecko plan tier the data came from (resolved by the
   * server from the CoinGecko client; 'pro' = Analyst, 'demo' =
   * free Demo). When set, the answer footer carries the tier
   * ("CoinGecko: Demo (limited data)" / "CoinGecko: Analyst")
   * and the system prompt tells the model to write it. When
   * unset, the footer is the plain "Data by CoinGecko API".
   */
  coinGeckoTier?: CoinGeckoTier;
  /** Viewer's IANA time zone for data answers (default Asia/Jakarta / WIB). */
  timeZone?: string;
  /**
   * Provider cooldown (owner 2026-12-05): after a rate_limited
   * failure the provider is skipped until the cooldown ends, and
   * the data answer is used instead — one 429 must not cost a
   * failed round trip on every later question. Server-scoped;
   * absent in tests that do not pass one.
   */
  cooldown?: ProviderCooldown;
  /**
   * Answer cache (owner 2026-12-05): the same question about the
   * same radar snapshot is answered from cache for a few minutes,
   * saving AI quota. Server-scoped; absent = no caching.
   */
  answerCache?: AnswerCache;
}

/** Skips the provider for a while after it reported rate_limited. */
export class ProviderCooldown {
  private until = 0;
  constructor(
    private readonly ms: number = 10 * 60_000,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}
  /** True while the provider should not be called. */
  active(): boolean {
    return this.nowFn() < this.until;
  }
  /** Start (or extend) the cooldown. */
  trip(): void {
    this.until = this.nowFn() + this.ms;
  }
}

/** Small TTL cache of finished answers, keyed by question + data version. */
export class AnswerCache {
  private readonly map = new Map<string, { at: number; answer: ChatAnswer }>();
  constructor(
    private readonly ttlMs: number = 5 * 60_000,
    private readonly max = 200,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}
  static key(question: string, dataVersion: string, timeZone?: string): string {
    return `${dataVersion}|${timeZone ?? ''}|${question.trim().toLowerCase().replace(/\s+/g, ' ')}`;
  }
  get(key: string): ChatAnswer | null {
    const hit = this.map.get(key);
    if (hit === undefined) return null;
    if (this.nowFn() - hit.at > this.ttlMs) {
      this.map.delete(key);
      return null;
    }
    return hit.answer;
  }
  set(key: string, answer: ChatAnswer): void {
    if (this.map.size >= this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, { at: this.nowFn(), answer });
  }
}

/**
 * The data answer for a prefetched question (no LLM): the
 * engine-rendered token answer, or the engine-rendered list.
 * Null when the prefetch found nothing to answer from.
 */
export function dataAnswerFor(prefetched: PrefetchedGrounding | null, timeZone?: string): string | null {
  if (prefetched === null) return null;
  if (prefetched.tokenResult !== null) {
    const rendered = renderTokenDataAnswer(prefetched.tokenResult, prefetched.flagResult, { timeZone });
    if (rendered !== null) return rendered;
  }
  return prefetched.renderedList;
}

/**
 * Replace a fallback answer with the data answer when the prefetch
 * found a token or a list (owner 2026-12-05): the chat keeps
 * answering from the radar's own numbers when the AI provider is
 * out of quota, over the daily limit, unavailable or unset. Keeps
 * the base answer when there is nothing to answer from.
 */
function withDataAnswer(base: ChatAnswer, prefetched: PrefetchedGrounding | null, opts: AnswerOptions, note: string = DATA_ANSWER_NOTE): ChatAnswer {
  const data = dataAnswerFor(prefetched, opts.timeZone);
  if (data === null) return base;
  const card = prefetched?.decisionCard ?? null;
  return {
    ...base,
    answer: withFooter(`${data}\n\n${note}`, opts.coinGeckoTier),
    ...(card === null ? {} : { decisionCard: card }),
  };
}

/** withDataAnswer for a provider failure: the answer's note says the data answered. */
function dataFallback(base: ChatAnswer, prefetched: PrefetchedGrounding | null, opts: AnswerOptions): ChatAnswer {
  const out = withDataAnswer(base, prefetched, opts);
  return out === base ? base : { ...out, note: DATA_ANSWER_NOTE_REASON };
}

/** Data version for the answer cache: when the radar snapshot last changed. */
function dataVersion(stateDir: string): string {
  try {
    return String(fs.statSync(path.join(stateDir, 'intelligence.json')).mtimeMs);
  } catch {
    return 'none';
  }
}

/**
 * Format an ISO timestamp as WIB ("2026-12-05 01:25 WIB"). Flag rows
 * store UTC; the chat must quote flag-history figures in the user's
 * timezone (WIB = UTC+7), never as a bare UTC string.
 */
export function formatWib(isoTs: string): string {
  const ms = Date.parse(isoTs);
  if (Number.isNaN(ms)) return isoTs;
  const d = new Date(ms + 7 * 3_600_000);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} WIB`;
}

/** One token's scores as a single engine-rendered line (never model-written). */
function formatTokenScores(
  t: {
    symbol: string | null;
    safety: number | null;
    safetyConfidence: number | null;
    opportunity: number | null;
    opportunityConfidence: number | null;
    lowConfidence: boolean;
    scoring?: 'full' | 'light';
    notChecked?: string[];
  },
  displayName?: string,
): string {
  const name = displayName ?? t.symbol ?? 'unknown';
  const light = (t.scoring ?? 'full') === 'light' ? ' (light)' : '';
  const saf = t.safety === null ? 'Safety unavailable' : `Safety ${t.safety} (confidence ${t.safetyConfidence ?? '?'})`;
  const opp =
    t.opportunity === null
      ? 'Opportunity unavailable'
      : `Opportunity ${t.opportunity} (confidence ${t.opportunityConfidence ?? '?'})`;
  const label = t.lowConfidence ? ` — ${LOW_CONFIDENCE_LABEL}` : '';
  // d1-v2: when parts were not checked, the line says so in plain
  // words — a light score is never shown as if it were complete.
  const notChecked = (t.notChecked ?? []).length > 0 ? ` — Not checked: ${(t.notChecked ?? []).join(', ')}` : '';
  return `${name}${light}: ${saf}, ${opp}${label}${notChecked}`;
}

/**
 * One entry per mint (first occurrence wins). The snapshot can
 * carry the same mint twice when a token is scored by two paths
 * in one cycle; a list must never show it twice.
 */
function dedupeEntriesByMint<T extends { mint?: unknown }>(entries: T[]): T[] {
  const seen = new Set<string>();
  return entries.filter((e) => {
    if (typeof e.mint !== 'string') return true;
    if (seen.has(e.mint)) return false;
    seen.add(e.mint);
    return true;
  });
}

/**
 * Display name for a list entry. Distinct tokens often share a
 * symbol on pump.fun (live 2026-12-05: two different "Organic"
 * mints, both passing Balanced, rendered as two identical
 * lines). When a symbol maps to more than one mint in the same
 * list, the mint's first 4 chars disambiguate: "Organic (5476…)"
 * vs "Organic (6Tfx…)". A unique symbol renders bare.
 */
function displayNameForEntry(
  entry: { symbol?: unknown; mint?: unknown },
  entries: { symbol?: unknown; mint?: unknown }[],
): string {
  const symbol = typeof entry.symbol === 'string' ? entry.symbol : 'unknown';
  const mint = typeof entry.mint === 'string' ? entry.mint : '';
  const collides =
    mint !== '' &&
    entries.some((e) => e !== entry && e.symbol === entry.symbol && typeof e.mint === 'string' && e.mint !== mint);
  return collides ? `${symbol} (${mint.slice(0, 4)}…)` : symbol;
}

/**
 * Render a get_trending result as finished text (owner 2026-12-05):
 * the engine writes the number list, the model only adds a summary.
 * This is the fix for the 2026-12-05 mis-copy (the model wrote Jesus
 * confidence 66.7 twice; the correct value is 50) — the numbers in
 * the answer are now byte-identical to the tool result.
 */
export function renderTrendingList(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  const r = result as { asOf?: unknown; tokens?: unknown };
  if (!Array.isArray(r.tokens)) return null;
  const tokens = dedupeEntriesByMint(
    r.tokens.filter((t): t is { symbol?: unknown; mint?: unknown } & Record<string, unknown> => typeof t === 'object' && t !== null),
  );
  const lines: string[] = [
    `The top ${tokens.length} trending tokens on Solana as of ${typeof r.asOf === 'string' ? r.asOf : 'the latest snapshot'} are:`,
    '',
  ];
  tokens.forEach((t, i) => {
    lines.push(`${i + 1}. ${formatTokenScores(t as never, displayNameForEntry(t, tokens))}`);
  });
  return lines.join('\n');
}

/**
 * Render a get_radar result as finished text (owner 2026-12-05):
 * the passing list plus the blocked list with each block reason.
 * Same rule as the trending list — the engine writes the numbers.
 */
export function renderRadarList(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  const r = result as { preset?: unknown; thresholds?: unknown; passing?: unknown; blocked?: unknown };
  if (typeof r.preset !== 'string' || !Array.isArray(r.passing) || !Array.isArray(r.blocked)) return null;
  const th = r.thresholds as { safetyMin?: unknown; opportunityMin?: unknown } | undefined;
  const name = r.preset[0].toUpperCase() + r.preset.slice(1);
  const lines: string[] = [
    `Tokens passing the ${name} preset (Safety ≥ ${th?.safetyMin ?? '?'} , Opportunity ≥ ${th?.opportunityMin ?? '?'}):`,
    '',
  ];
  const passing = dedupeEntriesByMint(
    (r.passing as unknown[]).filter((t): t is { symbol?: unknown; mint?: unknown } & Record<string, unknown> => typeof t === 'object' && t !== null),
  );
  const blocked = dedupeEntriesByMint(
    (r.blocked as unknown[]).filter((t): t is { symbol?: unknown; mint?: unknown } & Record<string, unknown> => typeof t === 'object' && t !== null),
  );
  const all = [...passing, ...blocked];
  if (passing.length === 0) lines.push('(none)');
  for (const t of passing) {
    lines.push(`- ${formatTokenScores(t as never, displayNameForEntry(t, all))}`);
  }
  if (blocked.length > 0) {
    lines.push('', 'Blocked (met the Opportunity minimum but failed Safety or carry a danger signal):', '');
    for (const t of blocked) {
      const reason = (t as { reason?: unknown }).reason;
      lines.push(`- ${formatTokenScores(t as never, displayNameForEntry(t, all))} — ${typeof reason === 'string' ? reason : 'blocked'}`);
    }
  }
  return lines.join('\n');
}

/**
 * Render a get_flag_history result with WIB times plus the current
 * snapshot values for contrast (owner 2026-12-05): a flag-history
 * figure without its time reads as a current figure (the 2026-12-05
 * BB84 answer quoted Opportunity 70.8 from the 01:25 WIB flag while
 * the snapshot was already 61.6). The model must cite both when
 * they differ: "70.8 at 01:25 WIB, now 61.6".
 */
export function renderFlagHistory(result: unknown, tokenResult: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  const r = result as { symbol?: unknown; flags?: unknown };
  if (!Array.isArray(r.flags) || r.flags.length === 0) return null;
  const lines: string[] = [
    `Flag history for ${typeof r.symbol === 'string' ? r.symbol : 'this token'} (times are WIB; figures are from the flag's own time, not now):`,
    '',
  ];
  for (const f of r.flags.slice(0, 5)) {
    if (typeof f !== 'object' || f === null) continue;
    const e = f as { ts?: unknown; kind?: unknown; preset?: unknown; safety?: unknown; safetyConfidence?: unknown; opportunity?: unknown; opportunityConfidence?: unknown; reason?: unknown };
    const when = typeof e.ts === 'string' ? formatWib(e.ts) : 'unknown time';
    const preset = typeof e.preset === 'string' ? e.preset[0].toUpperCase() + e.preset.slice(1) : 'preset';
    const kind = e.kind === 'block' ? 'BLOCKED' : 'flagged';
    // d1-v2: a Safety/Opportunity number is never shown bare — its
    // confidence always stands next to it.
    const saf = e.safety === null || e.safety === undefined ? 'Safety ?' : `Safety ${e.safety} (confidence ${e.safetyConfidence ?? '?'})`;
    const opp = e.opportunity === null || e.opportunity === undefined ? 'Opportunity ?' : `Opportunity ${e.opportunity} (confidence ${e.opportunityConfidence ?? '?'})`;
    lines.push(`- ${when} — ${preset} ${kind}: ${saf}, ${opp}.`);
  }
  if (typeof tokenResult === 'object' && tokenResult !== null) {
    const t = tokenResult as { safety?: unknown; opportunity?: unknown };
    const saf = (t.safety as { score?: unknown; confidence?: unknown } | null)?.score ?? null;
    const safConf = (t.safety as { score?: unknown; confidence?: unknown } | null)?.confidence ?? null;
    const opp = (t.opportunity as { score?: unknown; confidence?: unknown } | null)?.score ?? null;
    const oppConf = (t.opportunity as { score?: unknown; confidence?: unknown } | null)?.confidence ?? null;
    lines.push('', `Current snapshot: Safety ${saf === null ? '?' : `${saf} (confidence ${safConf ?? '?'})`}, Opportunity ${opp === null ? '?' : `${opp} (confidence ${oppConf ?? '?'})`}.`);
  }
  lines.push(
    '',
    'When you cite a flag-history figure, always give its time in WIB. When the current snapshot differs, give both: "Opportunity 70.8 at 01:25 WIB, now 61.6".',
  );
  return lines.join('\n');
}

/**
 * Render the engine-computed verdict from a get_token result:
 * the confidence label plus one pass/fail line per preset, in the
 * form the model must state ("Safe: fail, Safety 80 < 85"). Null
 * when the result carries no verdict (a tool set without the
 * radar tools). The rendered block never contains "is safe" or
 * "is not safe" — the model must use these preset lines instead.
 */
function renderVerdict(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  const r = result as { confidenceLabel?: unknown; presets?: unknown };
  if (typeof r.confidenceLabel !== 'string' || typeof r.presets !== 'object' || r.presets === null) return null;
  const lines: string[] = ['Verdict (computed by the engine — state these lines; do not compare numbers yourself):'];
  lines.push(
    `confidenceLabel: ${r.confidenceLabel === '' ? '(none — confidence is 50 or above)' : r.confidenceLabel}`,
  );
  for (const name of ['safe', 'balanced', 'degen'] as const) {
    const p = (r.presets as Record<string, unknown>)[name] as { verdict?: unknown; reason?: unknown } | undefined;
    if (p !== undefined && typeof p.verdict === 'string' && typeof p.reason === 'string') {
      lines.push(`${name[0].toUpperCase() + name.slice(1)}: ${p.verdict}, ${p.reason}`);
    }
  }
  // d1-v2: when parts were not checked, the verdict block says so
  // in plain words — the model must not present a thin-data token
  // as fully checked.
  const safetyUn = (r as { safety?: { unavailable?: unknown } }).safety?.unavailable;
  const oppUn = (r as { opportunity?: { unavailable?: unknown } }).opportunity?.unavailable;
  const notChecked = notCheckedPlainWords(
    Array.isArray(safetyUn) ? safetyUn.filter((x): x is string => typeof x === 'string') : [],
    Array.isArray(oppUn) ? oppUn.filter((x): x is string => typeof x === 'string') : [],
  );
  if (notChecked.length > 0) lines.push(`Not checked: ${notChecked.join(', ')}`);
  return lines.join('\n');
}

/**
 * Grounding pre-fetch (P3): when the question names a token, fetch
 * its get_token + get_flag_history results through the injected
 * tools BEFORE the provider is called, and hand them to the model
 * with the question — including the engine-computed verdict
 * (confidence label + preset pass/fail), which the model states
 * instead of comparing numbers itself. The model does not
 * reliably call the radar tools on its own (verified live
 * 2026-12-05 with gemini-3.1-flash-lite — it answered twice from
 * the static context instead, once with v0 component scores
 * presented as Safety reasons, once with "not available" for a
 * token that IS in the flag log). The pre-fetch makes the
 * grounding deterministic; the tool loop stays for follow-ups
 * (trending, presets, comparisons). A tool that is not injected,
 * or that errors, is skipped silently — the loop can still call
 * it. Returns null when the question names no known token and
 * carries no trending/preset intent.
 *
 * Intent pre-fetch (P3 cleanup): a question that names no token
 * but asks what is trending calls get_trending; one that asks
 * which tokens pass a preset calls get_radar for each preset it
 * names (all three when it names none).
 *
 * Engine-rendered lists (owner 2026-12-05): for the trending /
 * preset intents the pre-fetch ALSO renders the number list as
 * finished text (`renderedList`). The engine puts that list in the
 * answer verbatim and the model only adds a short summary with no
 * numbers — the fix for the 2026-12-05 mis-copy (Jesus confidence
 * 66.7 written twice; the correct value is 50). The grounding
 * tells the model the list is already rendered and must not be
 * repeated. For a token question the flag history is rendered
 * with WIB times plus the current snapshot values, so a
 * flag-history figure is never quoted as if it were current.
 */
export interface PrefetchedGrounding {
  /** Grounding text handed to the model (verdict, tool results, instructions). */
  text: string;
  /** Engine-rendered number list, or null when the question asks for no list. */
  renderedList: string | null;
  /** P4 decision card for the token question, or null when no decision was computed. */
  decisionCard: GuardianDecisionCard | null;
  /**
   * Engine-rendered verdict for a token question (the verdict block
   * + flag-history block, WITHOUT the LLM instruction prefix). The
   * no-provider path shows this under the "needs a Gemini key"
   * message — it is the same verdict the LLM path would have the
   * model restate. Null for list questions and when no token was found.
   */
  engineVerdict: string | null;
  /** Raw get_token result for a token question (null otherwise) — the data answer renders it. */
  tokenResult: unknown;
  /** Raw get_flag_history result for a token question (null otherwise). */
  flagResult: unknown;
}

/**
 * Extract the decision inputs from a get_token result. Returns
 * null when the result is not a well-formed GetTokenOutput (the
 * caller then keeps the pending card — a malformed tool result
 * must never produce a decision). The CoinGecko tier is added by
 * the caller (it comes from the server's resolved client, not
 * from the token result).
 */
function decisionInputFromTokenResult(
  result: unknown,
  preset: 'safe' | 'balanced' | 'degen',
): Omit<DecisionServiceInput, 'coinGeckoTier'> | null {
  if (result === null || typeof result !== 'object') return null;
  const r = result as Partial<GetTokenOutput>;
  if (typeof r.mint !== 'string' || r.mint === '') return null;
  if (r.safety === undefined || r.opportunity === undefined || r.presets === undefined) return null;
  const verdict = r.presets[preset];
  if (verdict === undefined || (verdict.verdict !== 'pass' && verdict.verdict !== 'fail')) return null;
  return {
    dangers: r.safety === null ? [] : [...(r.safety.dangers ?? [])],
    mint: r.mint,
    notChecked: notCheckedPlainWords(r.safety?.unavailable ?? [], r.opportunity?.unavailable ?? []),
    opportunityConfidence: r.opportunity === null ? null : r.opportunity.confidence,
    opportunityScore: r.opportunity === null ? null : r.opportunity.score,
    preset,
    presetVerdict: { failedOn: verdict.failedOn, reason: verdict.reason, verdict: verdict.verdict },
    safetyConfidence: r.safety === null ? null : r.safety.confidence,
    safetyScore: r.safety === null ? null : r.safety.score,
    scoring: r.scoring ?? 'full',
    symbol: r.symbol ?? null,
  };
}

async function prefetchGrounding(
  question: string,
  tools: ChatTools,
  stateDir: string,
  decisionService?: DecisionService | null,
  coinGeckoTier?: CoinGeckoTier,
): Promise<PrefetchedGrounding | null> {
  const names = new Set(tools.definitions.map((d) => d.name));
  const found = findTokenInQuestion(stateDir, question);
  // A list question is about the list, not about a token whose
  // symbol happens to appear in its phrasing: "What's trending on
  // Solana right now?" contains the word 'right', and a weak
  // (universe-only) match on it used to hijack the question — the
  // trending list never rendered (live 2026-12-05). A strong match
  // (a token the Guardian scored or flagged, e.g. BB84 in "Why was
  // BB84 blocked for the Safe preset?") still wins: the flag
  // history is the answer there. A weak match with no list intent
  // ("What about <universe-only token>?") still takes the token
  // path; the tool loop is the backstop when the prefetch misses.
  const hasListIntent =
    /\btrending\b/i.test(question) ||
    /\bpreset\b/i.test(question) ||
    (['safe', 'balanced', 'degen'] as const).some((p) => new RegExp(`\\b${p}\\b`, 'i').test(question));
  if (found !== null && (found.strong || !hasListIntent)) {
    const parts: string[] = [];
    let verdict: string | null = null;
    let tokenResult: unknown = null;
    let flagResult: unknown = null;
    for (const name of ['get_token', 'get_flag_history']) {
      if (!names.has(name)) continue;
      try {
        const result = await tools.call(name, { query: found.mint });
        if (name === 'get_token') {
          verdict = renderVerdict(result);
          tokenResult = result;
        } else {
          flagResult = result;
        }
        parts.push(`${name} result: ${JSON.stringify(result)}`);
      } catch {
        // Skip — the tool loop can still call it.
      }
    }
    if (parts.length === 0) return null;
    const verdictBlock = verdict === null ? '' : `${verdict}\n`;
    const flagHistoryBlock = renderFlagHistory(flagResult, tokenResult);
    // P4: the Guardian's decision for this token. The preset is
    // the one the question names, else Balanced (the middle
    // preset). A preset counts as named only when the question
    // says "<preset> preset" or "for/on <preset>" — the bare word
    // "safe" in "Is BB84 safe?" is generic English, not the Safe
    // preset, and must not select it. The decision is
    // engine-computed (preset verdict + danger + live Jupiter
    // quote-only + proposed impact limit) and its proof goes to
    // devnet; a failure anywhere here leaves the pending card —
    // it never breaks the answer.
    let decisionCard: GuardianDecisionCard | null = null;
    if (decisionService !== undefined && decisionService !== null && tokenResult !== null) {
      const namedPreset = (['safe', 'balanced', 'degen'] as const).find(
        (p) =>
          new RegExp(`\\b${p}\\s+preset\\b`, 'i').test(question) ||
          new RegExp(`\\b(for|on|with|using)\\s+(the\\s+)?${p}\\b`, 'i').test(question),
      );
      const preset = namedPreset ?? 'balanced';
      const input = decisionInputFromTokenResult(tokenResult, preset);
      if (input !== null) {
        try {
          const outcome = await decisionService.decide({ ...input, coinGeckoTier });
          decisionCard = outcome.card;
        } catch {
          decisionCard = null;
        }
      }
    }
    return {
      text:
        `[Grounded token data for ${found.symbol ?? found.mint} — read from the radar's own files before answering. ` +
        `Use these numbers; the static context's v0 composite is NOT the Safety score and its v0 components are NOT Safety reasons. ` +
        `State the Verdict lines below as given. Never write "is safe" or "is not safe".]\n` +
        verdictBlock +
        (flagHistoryBlock === null ? '' : `${flagHistoryBlock}\n`) +
        parts.join('\n'),
      renderedList: null,
      decisionCard,
      // The engine-rendered verdict (no LLM instruction prefix) —
      // the no-provider path shows this under the "needs a Gemini
      // key" message, with the decision card above it.
      engineVerdict: (verdictBlock + (flagHistoryBlock === null ? '' : `${flagHistoryBlock}\n`)).trimEnd(),
      tokenResult,
      flagResult,
    };
  }
  const parts: string[] = [];
  const lists: string[] = [];
  if (names.has('get_trending') && /\btrending\b/i.test(question)) {
    try {
      const result = await tools.call('get_trending', {});
      const rendered = renderTrendingList(result);
      if (rendered !== null) lists.push(rendered);
      parts.push(`get_trending result: ${JSON.stringify(result)}`);
    } catch {
      // Skip — the tool loop can still call it.
    }
  }
  const namedPresets = (['safe', 'balanced', 'degen'] as const).filter((p) => new RegExp(`\\b${p}\\b`, 'i').test(question));
  const presetsToAsk =
    namedPresets.length > 0 ? namedPresets : /\bpreset\b/i.test(question) ? (['safe', 'balanced', 'degen'] as const) : [];
  for (const preset of presetsToAsk) {
    if (!names.has('get_radar')) break;
    try {
      const result = await tools.call('get_radar', { preset });
      const rendered = renderRadarList(result);
      if (rendered !== null) lists.push(rendered);
      parts.push(`get_radar result: ${JSON.stringify(result)}`);
    } catch {
      // Skip — the tool loop can still call it.
    }
  }
  if (parts.length === 0) return null;
  const renderedList = lists.length > 0 ? lists.join('\n\n') : null;
  const listInstruction =
    renderedList === null
      ? ''
      : '\n[The list below is rendered by the engine and is already in the answer — do not repeat it or any of its numbers. ' +
        'Write only a 2–3 sentence summary with no scores, confidences, ranks, or counts.]\n' +
        renderedList;
  return {
    text:
      '[Grounded radar data — read from the radar\'s own files before answering. ' +
      'Use these numbers; the static context\'s v0 composite is NOT the Safety score. ' +
      'State the preset verdicts as the tool results give them; never write "is safe" or "is not safe".]\n' +
      listInstruction +
      '\n' +
      parts.join('\n'),
    renderedList,
    decisionCard: null,
    engineVerdict: null,
    tokenResult: null,
    flagResult: null,
  };
}

export async function answerQuestion(question: string, stateDir: string, opts: AnswerOptions = {}): Promise<ChatAnswer> {
  // Answer cache (owner 2026-12-05): the same question about the
  // same radar snapshot is answered from cache — no AI quota, no
  // second decision memo. Only finished answers are cached (an
  // AI answer or a data answer), never a refusal, a limit notice
  // or a busy message. Answers carrying an analysis record are
  // never cached (they are tied to that record).
  const cacheable = opts.answerCache !== undefined && opts.analysisRecord === undefined && !isActionRequest(question);
  const key = cacheable ? AnswerCache.key(question, dataVersion(stateDir), opts.timeZone) : '';
  if (cacheable) {
    const hit = opts.answerCache!.get(key);
    if (hit !== null) return hit;
  }
  const answer = await answerQuestionInner(question, stateDir, opts);
  const out = { ...answer, decisionCard: answer.decisionCard ?? PENDING_DECISION_CARD };
  const finished = out.engine === 'llm' || out.note === DATA_ANSWER_NOTE_REASON;
  if (cacheable && finished && out.limitReached !== true) opts.answerCache!.set(key, out);
  return out;
}

/** Note on an answer written from radar data because the AI provider could not answer. */
const DATA_ANSWER_NOTE_REASON = 'AI provider could not answer — answered from radar data.';

async function answerQuestionInner(question: string, stateDir: string, opts: AnswerOptions = {}): Promise<ChatAnswer> {
  const statusOut = opts.analysisRecord?.status ?? null;
  const runIdOut = opts.analysisRecord?.runId ?? null;
  if (isActionRequest(question)) {
    return { answer: ACTION_REFUSAL, engine: 'rules', runId: runIdOut, status: statusOut };
  }
  // The context below is built ONCE and is the SAME object the
  // provider would receive (renderChatContext(ctx)) — there is
  // no second build between the guard check and the provider
  // call, so the guard cannot be bypassed by a context swap.
  const ctx = buildChatContext(stateDir, opts.policyPath, opts.analysisRecord ?? null, opts.demoMode ?? false);
  // Daily limit (Stage D3): checked BEFORE any provider call. A
  // denied request never reaches the provider and is answered by
  // the rules fallback. The count is consumed even when a later
  // guard (privacy) also blocks the provider call.
  if (opts.chatLimits !== undefined) {
    const check = await opts.chatLimits.checkAndRecord();
    if (!check.allowed) {
      // The radar data still answers a token or list question; no
      // decision is computed here (a decision writes a devnet memo,
      // and the daily limit exists to cap work per day).
      const prefetched = opts.tools !== undefined ? await prefetchGrounding(question, opts.tools, stateDir, null, opts.coinGeckoTier) : null;
      return withDataAnswer(
        {
          answer: ruleBasedReply(question, stateDir),
          engine: 'rules',
          limitReached: true,
          note: 'Daily chat limit reached (20 requests/day) — answering with the rule-based responder instead.',
          runId: runIdOut,
          status: statusOut,
        },
        prefetched,
        opts,
        'Answered from radar data (daily AI chat limit reached).',
      );
    }
  }
  // Privacy fail-closed (Stage D2): real (non-demo) portfolio data
  // is never sent to the AI provider. Demo mode is an explicit
  // opt-in (opts.demoMode); without it, any holdings count as
  // personal (see src/chat/context.ts). The guard inspects the
  // same ctx object that would be sent to the provider below.
  if (ctx.containsPersonalData) {
    // The radar data answer needs no provider, so it still answers.
    const prefetched = opts.tools !== undefined ? await prefetchGrounding(question, opts.tools, stateDir, opts.decisionService ?? null, opts.coinGeckoTier) : null;
    return withDataAnswer(
      {
        answer: ruleBasedReply(question, stateDir),
        engine: 'rules',
        note: 'Personal portfolio data is not sent to the AI provider — answering with the rule-based responder instead.',
        runId: runIdOut,
        status: statusOut,
      },
      prefetched,
      opts,
      'Answered from radar data (portfolio data is never sent to the AI).',
    );
  }
  const provider = opts.provider !== undefined ? opts.provider : getChatProvider();
  // Provider cooldown: after a rate_limited failure the provider
  // is skipped for a while and the data answer is used instead.
  if (provider && opts.cooldown !== undefined && opts.cooldown.active()) {
    const prefetched = opts.tools !== undefined ? await prefetchGrounding(question, opts.tools, stateDir, opts.decisionService ?? null, opts.coinGeckoTier) : null;
    return dataFallback(
      { answer: CHAT_BUSY_MESSAGE, engine: 'rules', note: 'AI provider quota exhausted (rate_limited, cooling down).', runId: runIdOut, status: statusOut },
      prefetched,
      opts,
    );
  }
  if (provider) {
    // Grounding pre-fetch (P3): a named token's data — or the
    // trending list / preset lists for an intent question — is
    // fetched before the provider call, so the answer is grounded
    // even when the model never calls a tool itself.
    const prefetched = opts.tools !== undefined ? await prefetchGrounding(question, opts.tools, stateDir, opts.decisionService ?? null, opts.coinGeckoTier) : null;
    const grounding = prefetched?.text ?? null;
    const renderedList = prefetched?.renderedList ?? null;
    const decisionCard = prefetched?.decisionCard ?? undefined;
    const tzLine = opts.timeZone === undefined ? '' : `Viewer time zone: ${safeTimeZone(opts.timeZone)}\n`;
    const userContent =
      grounding === null
        ? `${renderChatContext(ctx)}\n\n${tzLine}Question: ${question}`
        : `${renderChatContext(ctx)}\n\n${grounding}\n\n${tzLine}Question: ${question}`;
    // Tool loop (P2A): when the caller injected tools AND the
    // provider supports function calling, the model may fetch
    // fresh Guardian data the static context does not contain.
    // The privacy guard above already allowed this provider
    // call, so tool results carry the same data class as the
    // context. Null means the provider rejected the tools
    // payload (HTTP 400) — fall through to the text-only path.
    if (opts.tools !== undefined && provider.completeWithTools !== undefined) {
      const loopAnswer = await runToolLoop(question, ctx, provider, opts.tools, stateDir, runIdOut, statusOut, userContent, renderedList, opts.coinGeckoTier, () => opts.cooldown?.trip());
      if (loopAnswer !== null) {
        if (loopAnswer.engine === 'rules') return dataFallback(loopAnswer, prefetched, opts);
        return decisionCard === undefined ? loopAnswer : { ...loopAnswer, decisionCard };
      }
    }
    const messages: ChatMessage[] = [
      { content: SYSTEM_PROMPT, role: 'system' },
      { content: userContent, role: 'user' },
    ];
    const callOnce = async (): Promise<ChatCompletion> => {
      if (provider.completeDetailed !== undefined) return provider.completeDetailed(messages);
      return { completionTokens: null, text: await provider.complete(messages) };
    };
    // Retry policy: rate_limited is never retried (quota is gone
    // until it resets); http >= 500 and timeout get at most ONE
    // retry; every other failure kind falls back immediately.
    let outcome: ChatCompletion | null = null;
    let failure: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        outcome = await callOnce();
        failure = null;
        break;
      } catch (e) {
        failure = e;
        const kind = e instanceof ChatProviderError ? e.kind : 'unknown';
        const status = e instanceof ChatProviderError ? e.status : undefined;
        if (kind === 'rate_limited') break;
        const retryable = kind === 'timeout' || (kind === 'http' && typeof status === 'number' && status >= 500);
        if (!retryable || attempt === 1) break;
      }
    }
    if (outcome === null) {
      const kind = failure instanceof ChatProviderError ? failure.kind : 'unknown';
      // P3: a rate-limited provider answers with the polite busy
      // message — never a crash, and never a rules fallback that
      // could be read as an analysis.
      if (kind === 'rate_limited') {
        opts.cooldown?.trip();
        return dataFallback(
          {
            answer: CHAT_BUSY_MESSAGE,
            engine: 'rules',
            note: 'AI provider quota exhausted (rate_limited).',
            runId: runIdOut,
            status: statusOut,
          },
          prefetched,
          opts,
        );
      }
      const note = `AI provider unavailable (${kind}) — answering with the rule-based responder instead.`;
      return dataFallback(
        {
          answer: ruleBasedReply(question, stateDir),
          engine: 'rules',
          note,
          runId: runIdOut,
          status: statusOut,
        },
        prefetched,
        opts,
      );
    }
    // Output hard cap (Stage D3, AD-10/AD-24): use the provider's
    // reported usage.completion_tokens when present; when absent,
    // estimate conservatively as ceil(text.length / 4) tokens. An
    // answer over the 4,000-token hard cap is discarded and the
    // rules fallback answers instead.
    const overCap =
      outcome.completionTokens !== null
        ? outcome.completionTokens > CHAT_OUTPUT_HARD_CAP_TOKENS
        : Math.ceil(outcome.text.length / 4) > CHAT_OUTPUT_HARD_CAP_TOKENS;
    if (overCap) {
      return dataFallback(
        {
          answer: ruleBasedReply(question, stateDir),
          engine: 'rules',
          note: 'AI response exceeded the 4,000-token hard cap — answering with the rule-based responder instead.',
          runId: runIdOut,
          status: statusOut,
        },
        prefetched,
        opts,
      );
    }
    return {
      answer: composeAnswer(renderedList, outcome.text, opts.coinGeckoTier),
      engine: 'llm',
      model: provider.model,
      runId: runIdOut,
      status: statusOut,
      toolsUsed: [],
      usage: { completionTokens: outcome.completionTokens },
      ...(decisionCard === undefined ? {} : { decisionCard }),
    };
  }
  // No provider (no CHAT_API_KEY): say so plainly — the old
  // rule-based FAQ is NEVER the answer here. Its safeguards text
  // is stale and it never computes a decision card, so showing it
  // would be a wrong answer wearing a confident tone. The
  // deterministic prefetch (same code path as the LLM branch)
  // still runs: when it finds a token, its engine-rendered verdict
  // + decision card are shown under the message. When it finds
  // nothing (a list question still renders its list; anything
  // else), only the message is shown.
  const prefetched = opts.tools !== undefined ? await prefetchGrounding(question, opts.tools, stateDir, opts.decisionService ?? null, opts.coinGeckoTier) : null;
  const engineBody = dataAnswerFor(prefetched, opts.timeZone);
  const answer =
    engineBody === null
      ? NO_GEMINI_KEY_MESSAGE
      : `${NO_GEMINI_KEY_MESSAGE}\n\n${engineBody}`;
  return {
    answer: withFooter(answer, opts.coinGeckoTier),
    engine: 'rules',
    note: 'No Gemini API key configured — answering with the engine-rendered verdict only.',
    runId: runIdOut,
    status: statusOut,
    ...(prefetched?.decisionCard === undefined || prefetched.decisionCard === null
      ? {}
      : { decisionCard: prefetched.decisionCard }),
  };
}

/**
 * Tool loop (P2A): up to MAX_TOOL_ROUNDS provider rounds per
 * question. Each round the model either answers in text (done)
 * or requests tool calls, which are validated against the
 * allowlist and executed locally; results are fed back as tool
 * messages. Returns null ONLY when the provider rejected the
 * tools payload with HTTP 400 (no function-calling support) —
 * the caller then falls back to the text-only path. Every other
 * outcome returns a ChatAnswer (llm text, or the rules fallback
 * with a note explaining why).
 */
async function runToolLoop(
  question: string,
  ctx: ChatContext,
  provider: ChatProvider,
  tools: ChatTools,
  stateDir: string,
  runIdOut: string | null,
  statusOut: string | null,
  userContent: string,
  renderedList: string | null = null,
  tier?: CoinGeckoTier,
  onRateLimited: () => void = () => undefined,
): Promise<ChatAnswer | null> {
  const systemPrompt =
    tier === undefined
      ? SYSTEM_PROMPT + TOOLS_SYSTEM_PROMPT
      : SYSTEM_PROMPT +
        ` The footer line ends with " · ${tierLabel(tier)}" — write the tiered footer, not the plain one.\n` +
        TOOLS_SYSTEM_PROMPT;
  const messages: ChatMessage[] = [
    { content: systemPrompt, role: 'system' },
    { content: userContent, role: 'user' },
  ];
  const toolsUsed: string[] = [];
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    let outcome: ToolCompletion | null = null;
    let failure: unknown = null;
    let toolsRejected = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        if (provider.completeWithTools === undefined) throw new Error('provider has no completeWithTools');
        outcome = await provider.completeWithTools(messages, tools.definitions);
        failure = null;
        break;
      } catch (e) {
        failure = e;
        const kind = e instanceof ChatProviderError ? e.kind : 'unknown';
        const status = e instanceof ChatProviderError ? e.status : undefined;
        // HTTP 400 on a tools call means this provider does not
        // accept function calling — the caller retries text-only.
        if (kind === 'http' && status === 400) {
          toolsRejected = true;
          break;
        }
        if (kind === 'rate_limited') break;
        const retryable = kind === 'timeout' || (kind === 'http' && typeof status === 'number' && status >= 500);
        if (!retryable || attempt === 1) break;
      }
    }
    if (toolsRejected) return null;
    if (outcome === null) {
      const kind = failure instanceof ChatProviderError ? failure.kind : 'unknown';
      // P3: a rate-limited provider answers with the polite busy
      // message — never a crash, and never a rules fallback that
      // could be read as an analysis.
      if (kind === 'rate_limited') {
        onRateLimited();
        return { answer: CHAT_BUSY_MESSAGE, engine: 'rules', note: 'AI provider quota exhausted (rate_limited).', runId: runIdOut, status: statusOut, toolsUsed };
      }
      const note = `AI provider unavailable (${kind}) — answering with the rule-based responder instead.`;
      return { answer: ruleBasedReply(question, stateDir), engine: 'rules', note, runId: runIdOut, status: statusOut, toolsUsed };
    }
    if (outcome.toolCalls.length === 0) {
      const text = outcome.text ?? '';
      const overCap =
        outcome.completionTokens !== null
          ? outcome.completionTokens > CHAT_OUTPUT_HARD_CAP_TOKENS
          : Math.ceil(text.length / 4) > CHAT_OUTPUT_HARD_CAP_TOKENS;
      if (overCap) {
        return {
          answer: ruleBasedReply(question, stateDir),
          engine: 'rules',
          note: 'AI response exceeded the 4,000-token hard cap — answering with the rule-based responder instead.',
          runId: runIdOut,
          status: statusOut,
          toolsUsed,
        };
      }
      return {
        answer: composeAnswer(renderedList, text, tier),
        engine: 'llm',
        model: provider.model,
        runId: runIdOut,
        status: statusOut,
        toolsUsed,
        usage: { completionTokens: outcome.completionTokens },
      };
    }
    if (toolsUsed.length + outcome.toolCalls.length > MAX_TOOL_CALLS) {
      return {
        answer: ruleBasedReply(question, stateDir),
        engine: 'rules',
        note: `AI requested more than ${MAX_TOOL_CALLS} tool calls — answering with the rule-based responder instead.`,
        runId: runIdOut,
        status: statusOut,
        toolsUsed,
      };
    }
    messages.push({ content: outcome.text ?? '', role: 'assistant', tool_calls: outcome.toolCalls });
    for (const call of outcome.toolCalls) {
      const result = await executeToolCall(call, tools);
      if (result.name !== null) toolsUsed.push(result.name);
      messages.push({ content: result.text, role: 'tool', tool_call_id: call.id });
    }
  }
  return {
    answer: ruleBasedReply(question, stateDir),
    engine: 'rules',
    note: `AI did not produce a final answer after ${MAX_TOOL_ROUNDS} tool rounds — answering with the rule-based responder instead.`,
    runId: runIdOut,
    status: statusOut,
    toolsUsed,
  };
}
