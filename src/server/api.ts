/**
 * Guardian AI v2 — local backend server (Stage D1).
 *
 * Creates a node:http server wired to the Stage D1 routes. The
 * server binds only to 127.0.0.1 (see main.ts) and serves
 * same-origin only — no CORS headers, no proxy endpoint.
 */
import * as http from 'http';
import * as path from 'path';
import { ChatLimits } from '../chat/limits';
import { AnswerCache, ProviderCooldown } from '../chat/engine';
import { getChatProvider, type ChatProvider } from '../chat/provider';
import type { CoinGeckoClient } from '../intelligence/coingecko';
import type { AccountInfoReader } from '../analysis/validate';
import { valueOr, envInt } from '../util/env';
import { AnalyzeRateLimiter, ChatRateLimiter, CHAT_RATE_LIMIT_PER_MINUTE, handleRequest, type ServerDeps } from './routes';

export interface GuardianServerOptions {
  stateDir?: string;
  policyPath?: string;
  analysisConfigPath?: string;
  chatLimits?: ChatLimits;
  /** Overrides the env-configured provider (null forces rules mode). */
  provider?: ChatProvider | null;
  /**
   * Explicit demo mode for the chat privacy guard (Stage D
   * follow-up): an operator assertion that the state dir holds
   * synthetic demo data. Default false. See src/chat/engine.ts.
   */
  demoMode?: boolean;
  /**
   * Explicit record provenance (P0-5b) for POST /api/analyze.
   * REQUIRED on every construction — no default. Production
   * (main.ts) declares 'live'; tests declare 'fixture'.
   */
  analyzeOrigin: 'live' | 'fixture';
  /**
   * Test-only injection for POST /api/analyze (Stage D
   * follow-up). When undefined, production behavior is
   * unchanged (buildClient() + live RPC).
   */
  analyzeClient?: CoinGeckoClient | null;
  analyzeConnection?: AccountInfoReader | null;
  /**
   * Per-IP POST /api/chat limit (requests/minute). Overrides the
   * CHAT_RATE_LIMIT_PER_MIN env var when set. 0 disables the
   * limiter. Default: env CHAT_RATE_LIMIT_PER_MIN, else 0 (off).
   */
  chatRateLimitPerMin?: number;
}

/**
 * Create the Guardian server. Defaults resolve against the working
 * directory: stateDir <cwd>/state, policy config/policy.json,
 * analysis config config/analysis.json, a default ChatLimits
 * counter, and the env-configured chat provider (null = rules mode).
 */
export function createGuardianServer(opts: GuardianServerOptions): http.Server {
  // valueOr (not ??): an empty GUARDIAN_STATE_DIR="" must mean
  // "unset" (the default), not the empty string — "" broke the
  // chat's state lookup in the judge fresh-clone test (2026-12-05).
  const stateDir = valueOr(opts.stateDir, path.join(process.cwd(), 'state'));
  const policyPath = valueOr(opts.policyPath, path.join(process.cwd(), 'config', 'policy.json'));
  const analysisConfigPath = valueOr(
    opts.analysisConfigPath,
    path.join(process.cwd(), 'config', 'analysis.json'),
  );
  const chatLimits = opts.chatLimits ?? new ChatLimits();
  const provider = opts.provider !== undefined ? opts.provider : getChatProvider();
  const demoMode = opts.demoMode ?? false;
  // Per-IP chat rate limit (public tunnel guard, owner 2026-12-05):
  // env CHAT_RATE_LIMIT_PER_MIN, default 0 (off). The tunnel server
  // runs with 10; local use is unaffected.
  const chatRateLimitPerMin = opts.chatRateLimitPerMin ?? envInt('CHAT_RATE_LIMIT_PER_MIN', 0);
  const deps: ServerDeps = {
    stateDir,
    analysisDir: path.join(stateDir, 'analysis'),
    policyPath,
    analysisConfigPath,
    chatLimits,
    provider,
    chatCooldown: new ProviderCooldown(),
    answerCache: new AnswerCache(),
    analyzeLimiter: new AnalyzeRateLimiter(),
    chatLimiter: new ChatRateLimiter(
      Number.isInteger(chatRateLimitPerMin) && chatRateLimitPerMin > 0
        ? chatRateLimitPerMin
        : 0,
    ),
    dashboardDir: path.join(process.cwd(), 'src', 'dashboard', 'site'),
    demoMode,
    analyzeOrigin: opts.analyzeOrigin,
    analyzeClient: opts.analyzeClient ?? undefined,
    analyzeConnection: opts.analyzeConnection ?? undefined,
  };
  return http.createServer((req, res) => {
    void handleRequest(req, res, deps);
  });
}
