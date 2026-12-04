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
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatProvider {
  readonly model: string;
  complete(messages: ChatMessage[]): Promise<string>;
  /** Detailed completion (text + reported usage); optional so legacy providers can omit it. */
  completeDetailed?: (messages: ChatMessage[]) => Promise<ChatCompletion>;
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
  const timeoutRaw = process.env.CHAT_TIMEOUT_MS;
  const timeoutMs = timeoutRaw !== undefined ? Number.parseInt(timeoutRaw, 10) : DEFAULT_CHAT_TIMEOUT_MS;
  return {
    apiKey,
    baseUrl: (process.env.CHAT_API_BASE_URL ?? DEFAULT_CHAT_BASE_URL).replace(/\/+$/, ''),
    model: process.env.CHAT_MODEL ?? DEFAULT_CHAT_MODEL,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_CHAT_TIMEOUT_MS,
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
      throw new ChatProviderError('http', `chat provider returned HTTP ${res.status}`, res.status);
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
}

/** Null when no provider is configured (no CHAT_API_KEY). */
export function getChatProvider(fetchFn?: FetchFn): ChatProvider | null {
  const config = getChatProviderConfig();
  if (!config) return null;
  return new OpenAICompatibleProvider(config, fetchFn);
}
