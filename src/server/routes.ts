/**
 * Guardian AI v2 — HTTP routes (Stage D1).
 *
 * node:http only, no new dependencies, same-origin only (no CORS
 * headers anywhere). No generic proxy endpoint. No response ever
 * includes an API key or an env value.
 *
 * Rate limit (POST /api/analyze): 6 requests per minute per server
 * process, in-memory sliding window (see AnalyzeRateLimiter).
 * Body cap: 64 KiB on every JSON POST body.
 */
import { maskSymbols } from './mask-names';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import bs58 from 'bs58';
import { AnswerCache, answerQuestion, ProviderCooldown, type ChatTools } from '../chat/engine';
import { decisionServiceFromEnv } from '../decision/service';
import type { ChatProvider } from '../chat/provider';
import { callTool, toolDefinitions, TOOL_REGISTRY, type ToolContext } from './tools';
import { callRadarTool, radarToolDefinitions, type RadarToolContext } from '../chat/radar-tools';
import { ChatLimits } from '../chat/limits';
import { analyzeToken } from '../analysis/analyze';
import { buildClient, resolveClient } from '../intelligence/cli';
import { computeBacktest } from '../intelligence/backtest';
import { readDiscovery } from '../intelligence/discovery-v2';
import { readDecisions, readPages, readPriceHistory, readRadar, readRadarConfig, readReplayFlags } from './dashboard';
import { envString } from '../util/env';
import type { CoinGeckoClient } from '../intelligence/coingecko';
import type { AccountInfoReader } from '../analysis/validate';
import { Cache } from '../analysis/cache';
import { loadAnalysisConfig } from '../analysis/config';
import { findAnalysisByRunId, findLatestAnalysisByMint, type AnalysisRecord } from '../analysis/history';
import { QuotaGuard } from '../analysis/quota';
import { QuotaStore } from '../analysis/quota-store';
import type { Cluster } from '../analysis/types';
import { buildWatchSnapshot } from '../watch/export';
import { buildRealVolumeSnapshot, readScoreboard } from '../scoreboard/export';
import { HOLDINGS_CONFIG_PATH, SOLANA_ADDRESS_RE, loadHoldingsConfig, readWallet } from '../holdings/status';
import { lockedAt, readRulesLock } from '../scoreboard/rules-lock';

/** Maximum JSON body size: 64 KiB. Larger bodies get 413. */
export const MAX_BODY_BYTES = 64 * 1024;

/** POST /api/analyze limit: 6 requests per minute per server process. */
export const ANALYZE_RATE_LIMIT_PER_MINUTE = 6;

/** POST /api/chat limit when enabled: 10 requests per minute per IP. */
export const CHAT_RATE_LIMIT_PER_MINUTE = 10;

/** Sliding window for one minute, in milliseconds. */
const ANALYZE_RATE_WINDOW_MS = 60 * 1000;

/**
 * In-memory sliding-window rate limiter. The clock is injectable
 * so tests can drive the window without waiting a real minute.
 */
export class AnalyzeRateLimiter {
  private readonly hits: number[] = [];
  constructor(private readonly nowFn: () => number = () => Date.now()) {}

  /** True when this request is within the limit (and counts it). */
  allow(): boolean {
    const now = this.nowFn();
    while (this.hits.length > 0 && this.hits[0] <= now - ANALYZE_RATE_WINDOW_MS) {
      this.hits.shift();
    }
    if (this.hits.length >= ANALYZE_RATE_LIMIT_PER_MINUTE) return false;
    this.hits.push(now);
    return true;
  }
}

/**
 * Per-IP sliding-window rate limiter for POST /api/chat (owner
 * 2026-12-05, public tunnel): while the dashboard is exposed
 * through a public tunnel, each visitor IP gets at most
 * CHAT_RATE_LIMIT_PER_MINUTE chat requests per minute, so one
 * visitor cannot drain the Gemini quota. A limit of 0 disables
 * it (local use). The clock is injectable so tests can drive the
 * window without waiting a real minute.
 */
export class ChatRateLimiter {
  private readonly byIp = new Map<string, number[]>();
  constructor(
    private readonly limitPerMin: number,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  /** True when this IP is within the limit (and counts the request). */
  allow(ip: string): boolean {
    if (this.limitPerMin <= 0) return true;
    const now = this.nowFn();
    const hits = this.byIp.get(ip) ?? [];
    while (hits.length > 0 && hits[0] <= now - ANALYZE_RATE_WINDOW_MS) {
      hits.shift();
    }
    if (hits.length >= this.limitPerMin) return false;
    hits.push(now);
    this.byIp.set(ip, hits);
    // Bound the map: drop IPs whose window is empty (they are done).
    if (this.byIp.size > 10_000) {
      for (const [k, v] of this.byIp) {
        if (v.length === 0) this.byIp.delete(k);
      }
    }
    return true;
  }
}

/**
 * The client IP for rate limiting.
 *
 * Cloudflare sets CF-Connecting-IP itself (not spoofable by the
 * visitor), so it is trusted whenever present. Otherwise the
 * first X-Forwarded-For entry is used when the direct peer is
 * not loopback (an intermediate proxy set it).
 *
 * Exception: when the direct peer is a loopback address and
 * there is no CF-Connecting-IP, the request arrived through a
 * LOCAL tunnel/proxy (e.g. an SSH remote-forward, which does not
 * set a trustworthy XFF — Pinggy sets none, or one that varies
 * per request). A visitor could spoof XFF to escape the bucket,
 * so loopback peers are keyed by the peer address itself: all
 * tunnel traffic shares one bucket (10/min total), which is the
 * safe limit for the Gemini quota.
 */
export function clientIp(req: http.IncomingMessage): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim().length > 0) return cf.trim();
  const peer = req.socket.remoteAddress ?? 'unknown';
  if (peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1') {
    return peer;
  }
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string') {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return peer;
}

export interface ServerDeps {
  stateDir: string;
  analysisDir: string;
  policyPath: string;
  analysisConfigPath: string;
  chatLimits: ChatLimits;
  provider: ChatProvider | null;
  /** Server-scoped provider cooldown after a rate_limited answer (owner 2026-12-05). Absent = none. */
  chatCooldown?: ProviderCooldown;
  /** Server-scoped answer cache (owner 2026-12-05). Absent = no caching. */
  answerCache?: AnswerCache;
  analyzeLimiter: AnalyzeRateLimiter;
  chatLimiter: ChatRateLimiter;
  dashboardDir: string;
  /**
   * Explicit demo mode for the chat privacy guard (Stage D
   * follow-up): true only when the operator asserted the state
   * dir holds synthetic demo data (GUARDIAN_DEMO_MODE). Never
   * inferred from a path. Default false.
   */
  demoMode: boolean;
  /**
   * Lazily resolved CoinGecko client for the chat's radar tools
   * (owner 2026-12-05, judge fix): resolveClient() (tier
   * auto-detect) runs once, on the first chat request, and the
   * resolved client is reused — a per-request resolve would spend
   * 1-2 /ping calls on every question. `liveClientResolved` is
   * set only on success; a failed resolve (no credentials, /ping
   * failed on both bases, network down) leaves it unset, so the
   * next request retries instead of permanently disabling the
   * live fallback. Tests constructing deps directly leave both
   * unset, so the first chat request resolves like production.
   */
  liveClient?: CoinGeckoClient | null;
  liveClientResolved?: boolean;
  /**
   * Explicit record provenance (P0-5b) for POST /api/analyze.
   * REQUIRED, no default, never inferred from the injected client
   * or connection: the caller declares 'live' (production) or
   * 'fixture' (test/seam) when the server is constructed.
   */
  analyzeOrigin: 'live' | 'fixture';
  /**
   * Test-only injection for POST /api/analyze (Stage D
   * follow-up): a CoinGecko client and RPC reader supplied by
   * tests. When undefined, production behavior is unchanged
   * (buildClient() + live RPC via analyzeToken defaults).
   */
  analyzeClient?: CoinGeckoClient | null;
  analyzeConnection?: AccountInfoReader | null;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(text);
}

function sendError(res: http.ServerResponse, status: number, error: string, message?: string): void {
  sendJson(res, status, message !== undefined ? { error, message } : { error });
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        reject(Object.assign(new Error('body too large'), { code: 'BODY_TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => reject(err));
  });
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const raw = await readBody(req);
  return JSON.parse(raw.toString('utf-8')) as unknown;
}

/**
 * Drain (consume and discard) the request body. Returns true when the
 * body was fully consumed and a response may still be sent, false
 * when the body exceeded MAX_BODY_BYTES and the socket was destroyed
 * (no response can be sent after that, so the caller must skip it).
 *
 * Why: on Node 20, sending a response for a request whose body was
 * never read destroys the socket, so the client sees ECONNRESET
 * ("socket hang up") instead of the response. The routing test
 * (PUT/DELETE with a body to an unknown route or method) fails in CI
 * on Node 20 for exactly this reason; Node 24 answers the same
 * requests cleanly. Consuming the body first keeps the connection
 * clean on both. The body is discarded — the route is unknown, so
 * nothing reads it. Bounded by the same 64 KiB cap as readBody: a
 * larger body to an unknown route ends the socket instead, which is
 * acceptable for an oversized body sent to a route that does not
 * exist.
 */
async function drainRequestBody(req: http.IncomingMessage): Promise<boolean> {
  return new Promise((resolve) => {
    let total = 0;
    let done = false;
    const finish = (ok: boolean): void => {
      if (!done) {
        done = true;
        resolve(ok);
      }
    };
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        finish(false);
      }
    });
    req.on('end', () => finish(true));
    req.on('error', () => finish(false));
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidMint(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return bs58.decode(value).length === 32;
  } catch {
    return false;
  }
}

function isValidRunId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !value.includes('/') &&
    !value.includes('..')
  );
}

/**
 * Resolve the CoinGecko client once per server (tier auto-detect)
 * and reuse it — a per-request resolve would spend 1-2 /ping calls
 * on every question. `liveClientResolved` is set only on success;
 * a failed resolve (no credentials, /ping failed on both bases,
 * network down) leaves it unset, so the next request retries
 * instead of permanently disabling the live fallback. Tests
 * constructing deps directly leave both unset, so the first chat
 * request resolves like production.
 */
async function resolveLiveClient(deps: ServerDeps): Promise<CoinGeckoClient | null> {
  if (!deps.liveClientResolved) {
    try {
      deps.liveClient = await resolveClient(buildClient());
      deps.liveClientResolved = true;
    } catch {
      deps.liveClient = null;
    }
  }
  return deps.liveClient ?? null;
}

/**
 * GET /api/holdings?address=<Solana wallet>: each token the wallet
 * holds with its h1-v1 status (config/holdings.json). Read-only public
 * data from the CoinGecko API; the address is not stored or logged.
 * Shares the chat's per-IP limit, since each read spends API calls.
 */
async function handleHoldings(req: http.IncomingMessage, res: http.ServerResponse, deps: ServerDeps, address: string): Promise<void> {
  if (!SOLANA_ADDRESS_RE.test(address)) {
    sendError(res, 400, 'BAD_ADDRESS', 'paste a Solana wallet address');
    return;
  }
  if (!deps.chatLimiter.allow(clientIp(req))) {
    sendError(res, 429, 'RATE_LIMITED', 'too many requests — at most 10 per minute');
    return;
  }
  const client = await resolveLiveClient(deps);
  if (!client) {
    sendError(res, 503, 'NO_COINGECKO_KEY', 'reading a wallet needs a CoinGecko API key on the server');
    return;
  }
  const { cfg, sha256 } = loadHoldingsConfig(path.join(process.cwd(), HOLDINGS_CONFIG_PATH));
  const lock = readRulesLock(deps.stateDir);
  try {
    const read = await readWallet(client, address, cfg);
    sendJson(res, 200, { ...read, lockedAt: lockedAt(lock, cfg.version, sha256), lockTx: lock[cfg.version]?.hash === sha256 ? lock[cfg.version].tx : null });
  } catch {
    sendError(res, 502, 'COINGECKO_FAILED', 'CoinGecko did not return this wallet just now');
  }
}

async function handleChat(req: http.IncomingMessage, res: http.ServerResponse, deps: ServerDeps): Promise<void> {
  // Per-IP rate limit (public tunnel guard): checked before any
  // work, so a flooded IP never reaches the Gemini provider.
  if (!deps.chatLimiter.allow(clientIp(req))) {
    sendError(res, 429, 'CHAT_RATE_LIMITED', 'too many chat requests — at most 10 per minute');
    return;
  }
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'BODY_TOO_LARGE') {
      sendError(res, 413, 'BODY_TOO_LARGE');
      return;
    }
    sendError(res, 400, 'INVALID_REQUEST', 'body must be valid JSON');
    return;
  }
  if (!isRecord(body)) {
    sendError(res, 400, 'INVALID_REQUEST', 'body must be a JSON object');
    return;
  }
  const question = body.question;
  if (typeof question !== 'string' || question.trim().length === 0 || question.length > 2000) {
    sendError(res, 400, 'INVALID_REQUEST', 'question must be a non-empty string of at most 2000 characters');
    return;
  }
  if (body.mint !== undefined && !isValidMint(body.mint)) {
    sendError(res, 400, 'INVALID_REQUEST', 'mint must be a base58 address (32 bytes)');
    return;
  }
  if (body.runId !== undefined && !isValidRunId(body.runId)) {
    sendError(res, 400, 'INVALID_REQUEST', 'runId must be a non-empty string without "/" or ".."');
    return;
  }
  // Resolve the stored record (never recomputed): runId wins, else
  // the latest record for the mint, else no record.
  let record: AnalysisRecord | null = null;
  if (typeof body.runId === 'string') {
    record = findAnalysisByRunId(deps.analysisDir, body.runId);
    if (record === null) {
      sendError(res, 404, 'NOT_FOUND', `no analysis record with runId "${body.runId}"`);
      return;
    }
  } else if (typeof body.mint === 'string') {
    record = findLatestAnalysisByMint(deps.analysisDir, body.mint);
  }
  // Daily limit (Stage D3) is enforced INSIDE answerQuestion via
  // the injected chatLimits: it checks BEFORE the provider is
  // called, and a blocked request returns limitReached: true with
  // a rules-fallback answer. The routes layer must NOT check the
  // limit itself — that would consume two units per request. It
  // only maps limitReached onto HTTP 429 with the same JSON body.
  // P2A: the LLM may call the 10 read-only registry tools through
  // the engine's tool loop. The tool context is built from the
  // same server deps (local files only — no network, no wallet).
  const toolCtx: ToolContext = {
    analysisConfigPath: deps.analysisConfigPath,
    analysisDir: deps.analysisDir,
    policyPath: deps.policyPath,
    stateDir: deps.stateDir,
  };
  // P3: the 4 radar tools join the registry tools, so the model
  // can explain a token from the radar's own data. The live
  // CoinGecko fallback inside get_token is best-effort: without
  // credentials it is null and the tool reports UNAVAILABLE. The
  // client is resolved once per server (tier auto-detect) and
  // reused; a failed resolve retries on the next request.
  const liveClient = await resolveLiveClient(deps);
  const radarCtx: RadarToolContext = {
    liveClient,
    radarConfigPath: path.join(process.cwd(), 'config', 'radar.json'),
    stateDir: deps.stateDir,
  };
  const tools: ChatTools = {
    definitions: [...toolDefinitions(), ...radarToolDefinitions()],
    call: async (name, input) => {
      if ((TOOL_REGISTRY as Record<string, unknown>)[name] !== undefined) return callTool(name, input, toolCtx);
      return callRadarTool(name, input, radarCtx);
    },
  };
  // P4: the decision service (devnet memo wallet). Built from
  // env — SOLANA_RPC_URL is the devnet RPC, DEVNET_KEYPAIR_PATH
  // points at the keypair file outside the repo. When the devnet
  // RPC is not configured there is no service and answers keep
  // the pending decision card; an unfunded wallet still yields
  // decisions, with "devnet proof pending" on the card.
  const decisionService = decisionServiceFromEnv(deps.stateDir, process.cwd());
  const answer = await answerQuestion(question, deps.stateDir, {
    provider: deps.provider,
    chatLimits: deps.chatLimits,
    analysisRecord: record,
    demoMode: deps.demoMode,
    tools,
    decisionService,
    // The tier the resolved CoinGecko client talks to — the answer
    // footer carries it ("CoinGecko: Demo (limited data)" /
    // "CoinGecko: Analyst"). Undefined when no client resolved.
    coinGeckoTier: liveClient?.tier,
    // The viewer's IANA zone (sent by the dashboard) so times in
    // the answer are local; a bad value falls back to WIB.
    timeZone: typeof body.timeZone === 'string' ? body.timeZone : undefined,
    cooldown: deps.chatCooldown,
    answerCache: deps.answerCache,
  });
  const limitReached = answer.limitReached === true;
  // P0-3: explicit "not yet analyzed" marker. A mint was requested
  // but no stored record exists for it: the response carries
  // recordFound: false plus a note saying so. Additive only — the
  // old shape is preserved (old clients ignore recordFound), the
  // record resolution above is unchanged (runId wins, then latest
  // record for the mint, then null), and the status is still
  // verbatim from the stored record. A chat without a mint keeps
  // the old behavior: no not-analyzed note (there is no mint to
  // have analyzed). When the engine also supplied a note (e.g. the
  // privacy note), both are kept, not-analyzed first.
  const notAnalyzedNote =
    typeof body.mint === 'string' && record === null
      ? 'no analysis record for this mint yet — run an analysis first'
      : undefined;
  const note = [notAnalyzedNote, answer.note].filter((n) => n !== undefined).join(' ');
  sendJson(res, limitReached ? 429 : 200, {
    answer: answer.answer,
    engine: answer.engine,
    ...(answer.model !== undefined ? { model: answer.model } : {}),
    ...(answer.toolsUsed !== undefined && answer.toolsUsed.length > 0 ? { toolsUsed: answer.toolsUsed } : {}),
    ...(answer.decisionCard !== undefined ? { decisionCard: answer.decisionCard } : {}),
    ...(note.length > 0 ? { note } : {}),
    status: record?.status ?? null,
    runId: record?.runId ?? null,
    recordFound: record !== null,
    limitReached,
  });
}

async function handleAnalyze(req: http.IncomingMessage, res: http.ServerResponse, deps: ServerDeps): Promise<void> {
  // P0-5b fail-closed (defense in depth): a server built without an
  // explicit analyzeOrigin declaration must never run an analysis.
  // Unreachable in typed code (the field is required), but it
  // closes JS callers and future drift. No record is written.
  if (deps.analyzeOrigin === undefined) {
    sendError(res, 500, 'ANALYSIS_FAILED', 'analysis origin is not declared');
    return;
  }
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'BODY_TOO_LARGE') {
      sendError(res, 413, 'BODY_TOO_LARGE');
      return;
    }
    sendError(res, 400, 'INVALID_REQUEST', 'body must be valid JSON');
    return;
  }
  if (!isRecord(body)) {
    sendError(res, 400, 'INVALID_REQUEST', 'body must be a JSON object');
    return;
  }
  if (!isValidMint(body.mint)) {
    sendError(res, 400, 'INVALID_REQUEST', 'mint must be a base58 address (32 bytes)');
    return;
  }
  if (body.amountUsdc !== undefined) {
    if (
      typeof body.amountUsdc !== 'string' ||
      !/^\d+(\.\d+)?$/.test(body.amountUsdc) ||
      Number(body.amountUsdc) <= 0
    ) {
      sendError(res, 400, 'INVALID_REQUEST', 'amountUsdc must be a decimal string greater than zero');
      return;
    }
  }
  if (body.cluster !== undefined && body.cluster !== 'mainnet-beta' && body.cluster !== 'devnet') {
    sendError(res, 400, 'INVALID_REQUEST', "cluster must be 'mainnet-beta' or 'devnet'");
    return;
  }
  if (!deps.analyzeLimiter.allow()) {
    sendError(res, 429, 'ANALYZE_RATE_LIMITED', 'too many analyze requests — at most 6 per minute');
    return;
  }
  let client: CoinGeckoClient;
  if (deps.analyzeClient !== undefined && deps.analyzeClient !== null) {
    // Test-only injection (Stage D follow-up): the injected client
    // replaces buildClient() entirely; no credentials are read.
    client = deps.analyzeClient;
  } else {
    try {
      client = buildClient();
    } catch {
      sendError(res, 503, 'COINGECKO_UNAVAILABLE', 'no CoinGecko credentials are configured');
      return;
    }
  }
  let config;
  try {
    config = loadAnalysisConfig(deps.analysisConfigPath);
  } catch (err) {
    sendError(res, 500, 'ANALYSIS_FAILED', (err as Error).message);
    return;
  }
  try {
    const quotaStore = new QuotaStore(path.join(deps.stateDir, 'quota-counter.json'));
    const quotaGuard = new QuotaGuard(async () => {
      const u = await client.usage();
      return { used: u.total_call_used, limit: u.monthly_call_credit };
    }, quotaStore);
    const result = await analyzeToken(body.mint as string, {
      client,
      origin: deps.analyzeOrigin,
      cluster: (body.cluster as Cluster | undefined) ?? 'mainnet-beta',
      amountUsdc: typeof body.amountUsdc === 'string' ? body.amountUsdc : undefined,
      // Test-only RPC injection (Stage D follow-up): undefined
      // keeps the production default (live RPC via validateMint).
      connection: deps.analyzeConnection ?? undefined,
      ...(config.jupiterTaker !== null
        ? {
            quote: {
              taker: config.jupiterTaker,
              apiKey: process.env.JUPITER_API_KEY,
            },
          }
        : {}),
      cache: new Cache(),
      quotaGuard,
      config,
      stateDir: deps.analysisDir,
    });
    sendJson(res, 200, result);
  } catch {
    sendError(res, 500, 'ANALYSIS_FAILED', 'analysis failed');
  }
}

function handleAnalysisByRunId(res: http.ServerResponse, deps: ServerDeps, runId: string): void {
  if (!isValidRunId(runId)) {
    sendError(res, 400, 'INVALID_REQUEST', 'runId must be a non-empty string without "/" or ".."');
    return;
  }
  const record = findAnalysisByRunId(deps.analysisDir, runId);
  if (record === null) {
    sendError(res, 404, 'NOT_FOUND', `no analysis record with runId "${runId}"`);
    return;
  }
  sendJson(res, 200, record);
}

/** Serve one dashboard file, only when it exists inside the dashboard dir. */
function handleStatic(res: http.ServerResponse, deps: ServerDeps, fileName: string, contentType: string): void {
  const resolved = path.resolve(deps.dashboardDir, fileName);
  const root = path.resolve(deps.dashboardDir);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    sendError(res, 404, 'NOT_FOUND');
    return;
  }
  if (!fs.existsSync(resolved)) {
    sendError(res, 404, 'NOT_FOUND');
    return;
  }
  try {
    const body = fs.readFileSync(resolved);
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(body);
  } catch {
    sendError(res, 404, 'NOT_FOUND');
  }
}

/**
 * P6 — dashboard read endpoints. Each one is a thin read over
 * state files the radar already writes (or the locked config);
 * none writes, none calls an API, none returns a secret. The
 * UI calls these for Radar, Strategy, Docs and Settings.
 */
function handleRadar(res: http.ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, readRadar(deps.stateDir));
}

/** 24h price points per mint for the token drawer's sparkline (owner 2026-12-05). */
function handlePrices(res: http.ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, { prices: readPriceHistory(deps.stateDir) });
}

function handlePages(res: http.ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, readPages(deps.stateDir));
}

function handleRealVolume(res: http.ServerResponse, deps: ServerDeps): void {
  try {
    sendJson(res, 200, buildRealVolumeSnapshot(deps.stateDir, path.join(process.cwd(), 'config', 'real-volume.json')));
  } catch {
    sendJson(res, 404, { error: 'NO_REAL_VOLUME_DATA' });
  }
}

function handleScoreboard(res: http.ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, maskSymbols({ exportedAt: new Date().toISOString(), scoreboard: readScoreboard(deps.stateDir) }));
}

/** Discovery v2 (dsc-v1, shadow): latest ranked universe and the basket test so far. */
function handleDiscovery(res: http.ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, maskSymbols(readDiscovery(deps.stateDir)));
}

/** The latest recorded Guardian run (scripts/record-run.ts), for the Chat screen. */
function handleRun(res: http.ServerResponse, deps: ServerDeps): void {
  try {
    sendJson(res, 200, maskSymbols(JSON.parse(fs.readFileSync(path.join(deps.stateDir, 'runs', 'latest.json'), 'utf8'))));
  } catch {
    sendJson(res, 404, { error: 'NO_RUN' });
  }
}

function handleWatch(res: http.ServerResponse, deps: ServerDeps): void {
  try {
    sendJson(res, 200, maskSymbols(buildWatchSnapshot(deps.stateDir, path.join(process.cwd(), 'config', 'watch.json'))));
  } catch {
    sendJson(res, 404, { error: 'NO_WATCH_DATA' });
  }
}

function handleReplayFlags(res: http.ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, maskSymbols({ flags: readReplayFlags(deps.stateDir) }));
}

function handleBacktest(res: http.ServerResponse, deps: ServerDeps): void {
  // Same computation `npm run backtest` prints (computeBacktest),
  // as JSON. The UI shows the chain status and never quotes a
  // number when chainOk is false.
  sendJson(res, 200, maskSymbols(computeBacktest(deps.stateDir)));
}

function handleDecisions(res: http.ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, maskSymbols({ decisions: readDecisions(deps.stateDir) }));
}

function handleConfig(res: http.ServerResponse): void {
  sendJson(res, 200, readRadarConfig(path.join(process.cwd(), 'config', 'radar.json')));
}

/**
 * Settings data: which keys are set (yes/no only, never values),
 * the CoinGecko tier, the chat model, and the devnet memo wallet
 * (public address + SOL balance). No key entry happens in the
 * browser — keys live in .env only.
 */
async function handleStatus(res: http.ServerResponse, deps: ServerDeps): Promise<void> {
  const liveClient = await resolveLiveClient(deps);
  const service = decisionServiceFromEnv(deps.stateDir, process.cwd());
  let walletAddress: string | null = null;
  let walletBalanceSol: number | null = null;
  if (service !== null) {
    try {
      walletAddress = service.publicKey();
    } catch {
      walletAddress = null;
    }
    if (walletAddress !== null) {
      try {
        const lamports = await service.balanceLamports();
        walletBalanceSol = lamports === null ? null : lamports / 1_000_000_000;
      } catch {
        walletBalanceSol = null;
      }
    }
  }
  sendJson(res, 200, {
    tier: liveClient?.tier ?? null,
    keys: {
      coingecko: envString('COINGECKO_API_KEY') !== undefined,
      gemini: envString('CHAT_API_KEY') !== undefined,
      jupiter: envString('JUPITER_API_KEY') !== undefined,
    },
    chatModel: deps.provider?.model ?? null,
    chatEngine: deps.provider !== null ? 'llm' : 'rules',
    demoMode: deps.demoMode,
    devnetWallet: { address: walletAddress, balanceSol: walletBalanceSol },
  });
}

/**
 * Route one request. Unknown methods and routes get 404; bodies
 * over the cap get 413; malformed JSON gets 400. No response body
 * ever contains an API key or env value.
 */
export async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: ServerDeps,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const pathname = url.pathname;
  const method = req.method ?? 'GET';
  try {
    if (method === 'POST' && pathname === '/api/chat') {
      await handleChat(req, res, deps);
      return;
    }
    if (method === 'POST' && pathname === '/api/analyze') {
      await handleAnalyze(req, res, deps);
      return;
    }
    if (method === 'GET' && pathname.startsWith('/api/analysis/')) {
      const runId = decodeURIComponent(pathname.slice('/api/analysis/'.length));
      if (runId.length === 0 || runId.includes('/')) {
        sendError(res, 404, 'NOT_FOUND');
        return;
      }
      handleAnalysisByRunId(res, deps, runId);
      return;
    }
    if (method === 'GET' && pathname === '/api/holdings') {
      await handleHoldings(req, res, deps, (url.searchParams.get('address') ?? '').trim());
      return;
    }
    if (method === 'GET' && pathname === '/api/radar') {
      handleRadar(res, deps);
      return;
    }
    if (method === 'GET' && pathname === '/api/prices') {
      handlePrices(res, deps);
      return;
    }
    if (method === 'GET' && pathname === '/api/pages') {
      handlePages(res, deps);
      return;
    }
    if (method === 'GET' && pathname === '/api/discovery') {
      handleDiscovery(res, deps);
      return;
    }
    if (method === 'GET' && pathname === '/api/run') {
      handleRun(res, deps);
      return;
    }
    if (method === 'GET' && pathname === '/api/watch') {
      handleWatch(res, deps);
      return;
    }
    if (method === 'GET' && pathname === '/api/real-volume') {
      handleRealVolume(res, deps);
      return;
    }
    if (method === 'GET' && pathname === '/api/scoreboard') {
      handleScoreboard(res, deps);
      return;
    }
    if (method === 'GET' && pathname === '/api/flags') {
      handleReplayFlags(res, deps);
      return;
    }
    if (method === 'GET' && pathname === '/api/backtest') {
      handleBacktest(res, deps);
      return;
    }
    if (method === 'GET' && pathname === '/api/decisions') {
      handleDecisions(res, deps);
      return;
    }
    if (method === 'GET' && pathname === '/api/config') {
      handleConfig(res);
      return;
    }
    if (method === 'GET' && pathname === '/api/status') {
      await handleStatus(res, deps);
      return;
    }
    if (method === 'GET' && pathname === '/chat') {
      // P6: the standalone chat page is gone — the SPA at / opens
      // on Chat. /chat still serves the same page for old links.
      handleStatic(res, deps, 'index.html', 'text/html; charset=utf-8');
      return;
    }
    if (method === 'GET' && pathname === '/') {
      handleStatic(res, deps, 'index.html', 'text/html; charset=utf-8');
      return;
    }
    if (method === 'GET' && pathname === '/wallet.js') {
      handleStatic(res, deps, 'wallet.js', 'text/javascript; charset=utf-8');
      return;
    }
    if (method === 'GET' && pathname === '/practice.js') {
      handleStatic(res, deps, 'practice.js', 'text/javascript; charset=utf-8');
      return;
    }
    if (method === 'GET' && pathname === '/position.js') {
      handleStatic(res, deps, 'position.js', 'text/javascript; charset=utf-8');
      return;
    }
    if (method === 'GET' && pathname === '/vault.js') {
      handleStatic(res, deps, 'vault.js', 'text/javascript; charset=utf-8');
      return;
    }
    if (method === 'GET' && pathname === '/pnlcard.js') {
      handleStatic(res, deps, 'pnlcard.js', 'text/javascript; charset=utf-8');
      return;
    }
    if (method === 'GET' && pathname === '/text.js') {
      handleStatic(res, deps, 'text.js', 'text/javascript; charset=utf-8');
      return;
    }
    if (method === 'GET' && pathname === '/app.js') {
      handleStatic(res, deps, 'app.js', 'text/javascript; charset=utf-8');
      return;
    }
    if (method === 'GET' && pathname === '/style.css') {
      handleStatic(res, deps, 'style.css', 'text/css; charset=utf-8');
      return;
    }
    // Unknown route or method. Drain the request body first (see
    // drainRequestBody): answering before the body is read resets
    // the connection on Node 20, so the client would see ECONNRESET
    // instead of this 404.
    if (await drainRequestBody(req)) {
      sendError(res, 404, 'NOT_FOUND');
    }
  } catch {
    if (!res.headersSent) sendError(res, 500, 'ANALYSIS_FAILED', 'request failed');
  }
}
