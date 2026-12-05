/**
 * AI Chat provider boundary — the ONLY place an LLM is ever called.
 *
 * The chat engine talks to a `ChatProvider`, never to a concrete API.
 * The one implementation here is OpenAI-compatible (Chat Completions):
 * it works with OpenAI, Groq, OpenRouter, Mistral, or any other
 * endpoint that speaks the same protocol — the owner chooses the
 * provider by setting env vars, no code change needed.
 *
 * Configuration is env-only (same pattern as COINGECKO_API_KEY and
 * JUPITER_API_KEY elsewhere in this repo):
 *   CHAT_API_KEY       — REQUIRED. No key => no provider (the engine
 *                        falls back to the rule-based responder).
 *                        Never committed, never logged, never printed.
 *   CHAT_API_BASE_URL  — default https://api.openai.com/v1
 *                        (Groq: https://api.groq.com/openai/v1,
 *                        OpenRouter: https://openrouter.ai/api/v1)
 *   CHAT_MODEL         — default gemini-3.1-flash-lite (the
 *                        configured deployment is Gemini's
 *                        OpenAI-compatible endpoint:
 *                        CHAT_API_BASE_URL=
 *                        https://generativelanguage.googleapis.com/v1beta/openai/
 *                        with CHAT_MODEL=gemini-3.1-flash-lite; the
 *                        provider stays generic — the base URL and
 *                        model come from env, never hardcoded here)
 *   CHAT_TIMEOUT_MS    — default 30000
 *
 * Safety by construction: the provider receives TEXT ONLY (system
 * prompt + Guardian context + the user's question) and returns TEXT.
 * It is never given tools, function calling, a wallet, a key to any
 * other service, or any ability to execute, approve, or sign
 * anything. The API key is sent ONLY as the Authorization header to
 * the configured base URL, and is never included in a request body
 * or in any error message.
 */
import { envInt, envOr } from '../util/env';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Assistant message that requested tool calls (echoed back so the model sees its own calls). */
  tool_calls?: ChatToolCall[];
  /** Tool-result message: the id of the call this result answers. */
  tool_call_id?: string;
}

/** One function call the model requested. `arguments` is the raw JSON string (validated by the engine). */
export interface ChatToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** A read-only function the model may call (OpenAI function-calling shape). */
export interface ChatToolDefinition {
  name: string;
  description: string;
  /** JSON Schema (object) for the function's arguments. */
  parameters: Record<string, unknown>;
}

/** Result of one tool-enabled completion: final text, or tool calls to execute. */
export interface ToolCompletion {
  /** Final answer text (null when the model asked for tool calls instead). */
  text: string | null;
  toolCalls: ChatToolCall[];
  completionTokens: number | null;
}

export interface ChatProvider {
  readonly model: string;
  complete(messages: ChatMessage[]): Promise<string>;
  /** Detailed completion (text + reported usage); optional so legacy providers can omit it. */
  completeDetailed?: (messages: ChatMessage[]) => Promise<ChatCompletion>;
  /**
   * Tool-enabled completion; optional so legacy providers (and the
   * rule-based fallback) can omit it. When absent, the engine uses
   * the text-only path and tools are never called.
   */
  completeWithTools?: (messages: ChatMessage[], tools: ChatToolDefinition[]) => Promise<ToolCompletion>;
}

/** Text plus the provider-reported completion token count (null when unreported). */
export interface ChatCompletion {
  text: string;
  completionTokens: number | null;
}

export type ChatProviderErrorKind = 'config' | 'http' | 'timeout' | 'network' | 'response' | 'rate_limited';

export class ChatProviderError extends Error {
  readonly kind: ChatProviderErrorKind;
  /** HTTP status when the error came from an HTTP response (e.g. 429, 500). */
  readonly status?: number;

  constructor(kind: ChatProviderErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'ChatProviderError';
    this.kind = kind;
    this.status = status;
  }
  /** A short, key-free reason from the provider's error body (e.g. "API key not valid"). */
  reason?: string;
}

/**
 * The provider's own error message, cut short and with anything that looks
 * like a key removed, so it can go in a public note.
 */
export function providerReason(body: unknown): string | undefined {
  const first = Array.isArray(body) ? body[0] : body;
  const err = first && typeof first === 'object' ? (first as { error?: unknown }).error : undefined;
  const msg = err && typeof err === 'object' ? (err as { message?: unknown }).message : typeof err === 'string' ? err : undefined;
  if (typeof msg !== 'string') return undefined;
  const clean = msg
    .replace(/AIza[0-9A-Za-z_-]{6,}|sk-[0-9A-Za-z_-]{6,}|[0-9A-Za-z_-]{32,}/g, '[hidden]')
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
    .slice(0, 120);
  return clean || undefined;
}

export interface ChatProviderConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
}

export const DEFAULT_CHAT_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_CHAT_MODEL = 'gemini-3.1-flash-lite';
export const DEFAULT_CHAT_TIMEOUT_MS = 30_000;

/** Null when no key is configured — the engine then uses the rule-based responder. */
export function getChatProviderConfig(): ChatProviderConfig | null {
  const apiKey = process.env.CHAT_API_KEY;
  if (!apiKey || apiKey.trim().length === 0) return null;
  const timeoutMs = envInt('CHAT_TIMEOUT_MS', DEFAULT_CHAT_TIMEOUT_MS);
  return {
    // A pasted secret can carry a newline or quotes; either breaks the header.
    apiKey: apiKey.trim().replace(/^["']|["']$/g, ''),
    // envOr/envInt (not ??): an empty CHAT_API_BASE_URL="" or
    // CHAT_MODEL="" in .env must mean "unset" (the default), not
    // the empty string — "" would make the provider call a bare
    // "/chat/completions" or send model "" (2026-12-05).
    baseUrl: envOr('CHAT_API_BASE_URL', DEFAULT_CHAT_BASE_URL).replace(/\/+$/, ''),
    model: envOr('CHAT_MODEL', DEFAULT_CHAT_MODEL),
    timeoutMs: timeoutMs > 0 ? timeoutMs : DEFAULT_CHAT_TIMEOUT_MS,
  };
}

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export class OpenAICompatibleProvider implements ChatProvider {
  readonly model: string;
  private readonly config: ChatProviderConfig;
  private readonly fetchFn: FetchFn;

  constructor(config: ChatProviderConfig, fetchFn?: FetchFn) {
    this.config = config;
    this.model = config.model;
    // Default: the Node global fetch (Node >= 20). Tests inject a stub.
    this.fetchFn = fetchFn ?? (fetch as unknown as FetchFn);
  }

  async complete(messages: ChatMessage[]): Promise<string> {
    const { text } = await this.completeDetailed(messages);
    return text;
  }

  async completeDetailed(messages: ChatMessage[]): Promise<ChatCompletion> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    let res: Awaited<ReturnType<FetchFn>>;
    try {
      res = await this.fetchFn(`${this.config.baseUrl}/chat/completions`, {
        body: JSON.stringify({
          max_tokens: 800,
          messages,
          model: this.config.model,
          temperature: 0,
        }),
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
        },
        method: 'POST',
        signal: controller.signal,
      });
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') {
        throw new ChatProviderError('timeout', `chat provider timed out after ${this.config.timeoutMs}ms`);
      }
      throw new ChatProviderError('network', `chat provider request failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      if (res.status === 429) {
        throw new ChatProviderError('rate_limited', `chat provider quota exhausted (HTTP 429)`, 429);
      }
      const err = new ChatProviderError('http', `chat provider returned HTTP ${res.status}`, res.status);
      try {
        err.reason = providerReason(await res.json());
      } catch {
        /* no JSON body */
      }
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      throw new ChatProviderError('response', 'chat provider returned an unparseable response');
    }
    // Parse ONLY choices[0].message.content. Raw thinking is never
    // read or displayed: reasoning_content, thoughts, and any other
    // thinking field are ignored even when the provider returns them.
    const choice = (parsed as { choices?: { message?: { content?: unknown } }[] })?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new ChatProviderError('response', 'chat provider returned an empty answer');
    }
    const usage = (parsed as { usage?: { completion_tokens?: unknown } })?.usage;
    const completionTokens =
      usage !== undefined && usage !== null && typeof usage.completion_tokens === 'number' && Number.isFinite(usage.completion_tokens)
        ? usage.completion_tokens
        : null;
    return { completionTokens, text: content };
  }

  /**
   * Tool-enabled completion. Sends the same request plus the
   * function definitions (`tool_choice: 'auto'`) and returns the
   * model's final text, or the tool calls it requested. Tool
   * arguments are returned as the raw JSON string — the engine
   * parses and validates them before any tool runs. The same
   * error mapping as completeDetailed applies (429 never
   * retried by the caller; HTTP >= 500 / timeout retried once).
   */
  async completeWithTools(messages: ChatMessage[], tools: ChatToolDefinition[]): Promise<ToolCompletion> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    let res: Awaited<ReturnType<FetchFn>>;
    try {
      res = await this.fetchFn(`${this.config.baseUrl}/chat/completions`, {
        body: JSON.stringify({
          max_tokens: 800,
          messages,
          model: this.config.model,
          temperature: 0,
          tool_choice: 'auto',
          tools: tools.map((t) => ({
            function: { description: t.description, name: t.name, parameters: t.parameters },
            type: 'function',
          })),
        }),
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
        },
        method: 'POST',
        signal: controller.signal,
      });
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') {
        throw new ChatProviderError('timeout', `chat provider timed out after ${this.config.timeoutMs}ms`);
      }
      throw new ChatProviderError('network', `chat provider request failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      if (res.status === 429) {
        throw new ChatProviderError('rate_limited', `chat provider quota exhausted (HTTP 429)`, 429);
      }
      throw new ChatProviderError('http', `chat provider returned HTTP ${res.status}`, res.status);
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      throw new ChatProviderError('response', 'chat provider returned an unparseable response');
    }
    const message = (parsed as { choices?: { message?: Record<string, unknown> }[] })?.choices?.[0]?.message;
    if (message === undefined || message === null || typeof message !== 'object') {
      throw new ChatProviderError('response', 'chat provider returned no message');
    }
    const rawCalls = message.tool_calls;
    const toolCalls: ChatToolCall[] = [];
    if (Array.isArray(rawCalls)) {
      for (const raw of rawCalls) {
        if (typeof raw !== 'object' || raw === null) continue;
        const fn = (raw as Record<string, unknown>).function;
        if (typeof fn !== 'object' || fn === null) continue;
        const name = (fn as Record<string, unknown>).name;
        const args = (fn as Record<string, unknown>).arguments;
        if (typeof name !== 'string' || name.length === 0) continue;
        toolCalls.push({
          arguments: typeof args === 'string' ? args : '{}',
          id: typeof (raw as Record<string, unknown>).id === 'string' ? ((raw as Record<string, unknown>).id as string) : `call-${toolCalls.length}`,
          name,
        });
      }
    }
    const content = message.content;
    const text = typeof content === 'string' && content.trim().length > 0 ? content : null;
    if (text === null && toolCalls.length === 0) {
      throw new ChatProviderError('response', 'chat provider returned an empty answer');
    }
    const usage = (parsed as { usage?: { completion_tokens?: unknown } })?.usage;
    const completionTokens =
      usage !== undefined && usage !== null && typeof usage.completion_tokens === 'number' && Number.isFinite(usage.completion_tokens)
        ? usage.completion_tokens
        : null;
    return { completionTokens, text, toolCalls };
  }
}

/** Null when no provider is configured (no CHAT_API_KEY). */
export function getChatProvider(fetchFn?: FetchFn): ChatProvider | null {
  const config = getChatProviderConfig();
  if (!config) return null;
  return new OpenAICompatibleProvider(config, fetchFn);
}
