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
import { buildChatContext, renderChatContext, type ChatContext } from './context';
import { findTokenInQuestion } from './radar-tools';
import { CHAT_OUTPUT_HARD_CAP_TOKENS, ChatLimits } from './limits';
import { ChatProviderError, getChatProvider, type ChatCompletion, type ChatMessage, type ChatProvider, type ChatToolCall, type ChatToolDefinition, type ToolCompletion } from './provider';
import { ruleBasedReply } from './rules';
import type { AnalysisRecord } from '../analysis/history';

export const SYSTEM_PROMPT =
  'You are the Guardian AI Chat, a read-only assistant for the Solana portfolio Guardian ' +
  '(rebalancer + DCA + circuit breaker, Token Radar, Jupiter trade engine).\n' +
  'Answer ONLY from the Guardian context provided below. Every number you state must come from that context. ' +
  'If the data is not in the context, say it is not available — never invent a price, balance, score, or transaction result.\n' +
  'A transaction counts as successful ONLY when the context shows a CONFIRMED on-chain outcome. "Sent" is never "succeeded". ' +
  'An UNKNOWN outcome is never a success.\n' +
  'You cannot trade, approve, sign, send, or change policy. If asked to do so, refuse briefly and explain that execution ' +
  'needs the owner\'s explicit approval through the Trade Engine\'s approval gates.\n' +
  'Answer in English.\n' +
  'When you explain a token, always write its Safety score TOGETHER with its Safety confidence. ' +
  'When the confidence is below 50, write "Low confidence · not enough data" — a high Safety score with low ' +
  'confidence means there was not enough data to judge it.\n' +
  'Never write "is safe" or "is not safe". State the preset verdicts exactly as the tool results give them ' +
  '(for example: "passes the Balanced preset", "fails the Safe preset") and the confidence label when it applies. ' +
  'The verdict lines are computed by the engine — do not compare Safety or Opportunity numbers against thresholds yourself.\n' +
  'Explain the 2-3 biggest reasons in simple language (for example: top-10 holder share, mint authority, ' +
  'early-buyer concentration). Never recommend buying or selling a specific token.\n' +
  'End your answer with this line: "Simulation only · not financial advice · Data by CoinGecko API".\n' +
  'When the question is about a specific token, call the radar tools FIRST (get_token for the token, ' +
  'get_flag_history for its flags and outcomes, get_trending for the trending list, get_radar for one preset) ' +
  'and answer from the tool results — never from the static context alone. The static context\'s v0 composite ' +
  'score is NOT the Safety score, and its component scores are not Safety reasons.\n' +
  'Be concise. Cite the numbers you use.';

/** The footer every LLM answer ends with (P3 answer rule — enforced by the engine, not just the prompt). */
export const CHAT_FOOTER = 'Simulation only · not financial advice · Data by CoinGecko API';

/** Polite answer when the AI provider is rate-limited (P3) — never a crash, never a fallback that invents data. */
export const CHAT_BUSY_MESSAGE = 'Chat is busy, try again in a minute';

/** Append the footer to an LLM answer when it does not already end with it. */
export function withFooter(text: string): string {
  const trimmed = text.trimEnd();
  if (trimmed.endsWith(CHAT_FOOTER)) return text;
  return `${trimmed}\n\n${CHAT_FOOTER}`;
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
 * Guardian decision card (P4 placeholder). The card's content —
 * allow/block + the devnet memo hash of the decision — arrives in
 * P4. Until then every answer carries this pending card so the
 * response shape (and the P6 UI slot) already exists.
 */
export interface GuardianDecisionCard {
  verdict: 'allow' | 'block' | 'pending';
  /** Devnet memo tx hash of the decision (P4); null until then. */
  devnetHash: string | null;
  note: string;
}

export const PENDING_DECISION_CARD: GuardianDecisionCard = {
  verdict: 'pending',
  devnetHash: null,
  note: 'Decision card arrives in P4 — allow/block + devnet memo hash.',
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
 */
async function prefetchGrounding(question: string, tools: ChatTools, stateDir: string): Promise<string | null> {
  const names = new Set(tools.definitions.map((d) => d.name));
  const found = findTokenInQuestion(stateDir, question);
  if (found !== null) {
    const parts: string[] = [];
    let verdict: string | null = null;
    for (const name of ['get_token', 'get_flag_history']) {
      if (!names.has(name)) continue;
      try {
        const result = await tools.call(name, { query: found.mint });
        if (name === 'get_token') verdict = renderVerdict(result);
        parts.push(`${name} result: ${JSON.stringify(result)}`);
      } catch {
        // Skip — the tool loop can still call it.
      }
    }
    if (parts.length === 0) return null;
    const verdictBlock = verdict === null ? '' : `${verdict}\n`;
    return (
      `[Grounded token data for ${found.symbol ?? found.mint} — read from the radar's own files before answering. ` +
      `Use these numbers; the static context's v0 composite is NOT the Safety score and its v0 components are NOT Safety reasons. ` +
      `State the Verdict lines below as given. Never write "is safe" or "is not safe".]\n` +
      verdictBlock +
      parts.join('\n')
    );
  }
  const parts: string[] = [];
  if (names.has('get_trending') && /\btrending\b/i.test(question)) {
    try {
      const result = await tools.call('get_trending', {});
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
      parts.push(`get_radar result: ${JSON.stringify(result)}`);
    } catch {
      // Skip — the tool loop can still call it.
    }
  }
  if (parts.length === 0) return null;
  return (
    '[Grounded radar data — read from the radar\'s own files before answering. ' +
    'Use these numbers; the static context\'s v0 composite is NOT the Safety score. ' +
    'State the preset verdicts as the tool results give them; never write "is safe" or "is not safe".]\n' +
    parts.join('\n')
  );
}

export async function answerQuestion(question: string, stateDir: string, opts: AnswerOptions = {}): Promise<ChatAnswer> {
  const answer = await answerQuestionInner(question, stateDir, opts);
  return { ...answer, decisionCard: answer.decisionCard ?? PENDING_DECISION_CARD };
}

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
      return {
        answer: ruleBasedReply(question, stateDir),
        engine: 'rules',
        limitReached: true,
        note: 'Daily chat limit reached (20 requests/day) — answering with the rule-based responder instead.',
        runId: runIdOut,
        status: statusOut,
      };
    }
  }
  // Privacy fail-closed (Stage D2): real (non-demo) portfolio data
  // is never sent to the AI provider. Demo mode is an explicit
  // opt-in (opts.demoMode); without it, any holdings count as
  // personal (see src/chat/context.ts). The guard inspects the
  // same ctx object that would be sent to the provider below.
  if (ctx.containsPersonalData) {
    return {
      answer: ruleBasedReply(question, stateDir),
      engine: 'rules',
      note: 'Personal portfolio data is not sent to the AI provider — answering with the rule-based responder instead.',
      runId: runIdOut,
      status: statusOut,
    };
  }
  const provider = opts.provider !== undefined ? opts.provider : getChatProvider();
  if (provider) {
    // Grounding pre-fetch (P3): a named token's data — or the
    // trending list / preset lists for an intent question — is
    // fetched before the provider call, so the answer is grounded
    // even when the model never calls a tool itself.
    const grounding = opts.tools !== undefined ? await prefetchGrounding(question, opts.tools, stateDir) : null;
    const userContent =
      grounding === null
        ? `${renderChatContext(ctx)}\n\nQuestion: ${question}`
        : `${renderChatContext(ctx)}\n\n${grounding}\n\nQuestion: ${question}`;
    // Tool loop (P2A): when the caller injected tools AND the
    // provider supports function calling, the model may fetch
    // fresh Guardian data the static context does not contain.
    // The privacy guard above already allowed this provider
    // call, so tool results carry the same data class as the
    // context. Null means the provider rejected the tools
    // payload (HTTP 400) — fall through to the text-only path.
    if (opts.tools !== undefined && provider.completeWithTools !== undefined) {
      const loopAnswer = await runToolLoop(question, ctx, provider, opts.tools, stateDir, runIdOut, statusOut, userContent);
      if (loopAnswer !== null) return loopAnswer;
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
        return {
          answer: CHAT_BUSY_MESSAGE,
          engine: 'rules',
          note: 'AI provider quota exhausted (rate_limited).',
          runId: runIdOut,
          status: statusOut,
        };
      }
      const note = `AI provider unavailable (${kind}) — answering with the rule-based responder instead.`;
      return {
        answer: ruleBasedReply(question, stateDir),
        engine: 'rules',
        note,
        runId: runIdOut,
        status: statusOut,
      };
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
      return {
        answer: ruleBasedReply(question, stateDir),
        engine: 'rules',
        note: 'AI response exceeded the 4,000-token hard cap — answering with the rule-based responder instead.',
        runId: runIdOut,
        status: statusOut,
      };
    }
    return {
      answer: withFooter(outcome.text),
      engine: 'llm',
      model: provider.model,
      runId: runIdOut,
      status: statusOut,
      toolsUsed: [],
      usage: { completionTokens: outcome.completionTokens },
    };
  }
  return { answer: ruleBasedReply(question, stateDir), engine: 'rules', runId: runIdOut, status: statusOut };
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
): Promise<ChatAnswer | null> {
  const messages: ChatMessage[] = [
    { content: SYSTEM_PROMPT + TOOLS_SYSTEM_PROMPT, role: 'system' },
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
        answer: withFooter(text),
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
