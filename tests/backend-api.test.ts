/**
 * Guardian AI v2 — Backend API tests (Stage D1).
 *
 * Starts the real server on 127.0.0.1 port 0 (ephemeral) with temp
 * dirs and a stub ChatProvider injected via createGuardianServer
 * opts (never via an env key). No live CoinGecko / Jupiter /
 * Gemini calls; no real keys. The string 'test-key-not-real' is a
 * fake key used only to prove it never leaks into any response.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import bs58 from 'bs58';
import { createGuardianServer } from '../src/server/api';
import { CHAT_FOOTER } from '../src/chat/engine';
import { ChatLimits } from '../src/chat/limits';
import { saveAgentState } from '../src/agent/state';
import { DecisionLog } from '../src/agent/decision-log';
import type { AnalysisRecord } from '../src/analysis/history';
import { defaultHandler, fakeClient, fakeMintReader, TEST_MINT } from './fake-coingecko';
import type { CoinGeckoClient } from '../src/intelligence/coingecko';
import type { AccountInfoReader } from '../src/analysis/validate';

const FAKE_KEY = 'test-key-not-real';

function mint(fill: number): string {
  return bs58.encode(Buffer.alloc(32, fill));
}

const MINT_A = mint(1);
const RUN_ID = 'analysis-2026-12-02T13:31:06.691Z-aaaaaa';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface Started {
  server: http.Server;
  port: number;
  stateDir: string;
  analysisDir: string;
  limits: ChatLimits;
  close: () => Promise<void>;
}

async function startServer(opts: { providerText?: string; analyzeClient?: CoinGeckoClient | null; analyzeConnection?: AccountInfoReader | null; chatRateLimitPerMin?: number } = {}): Promise<Started> {
  // The fixture state is synthetic demo data, so the server is
  // created with explicit demoMode: true (Stage D follow-up) —
  // the directory name is incidental and classifies nothing.
  const base = tmpDir('lt-api-');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const analysisDir = path.join(stateDir, 'analysis');
  fs.mkdirSync(analysisDir, { recursive: true });
  const rec: AnalysisRecord = {
    endpoint: `/onchain/networks/solana/tokens/${MINT_A}`,
    fetchedAt: '2026-12-02T13:31:06.691Z',
    freshness: 'fresh',
    policyVersion: '1.0.0',
    reasons: ['stored verdict: TUNGGU because the stored cycle saw a thin-pool-only momentum pattern'],
    runId: RUN_ID,
    mint: MINT_A,
    scorerVersion: 'v0',
    analysisRuleVersion: 'v1.4',
    source: 'coingecko-pro',
    status: 'TUNGGU',
    timestamp: '2026-12-02T13:31:06.691Z',
    validPoolCount: 3,
    // P0-5b: this seeded record is fixture data.
    origin: 'fixture',
  };
  fs.writeFileSync(path.join(analysisDir, '2026-12-02.jsonl'), `${JSON.stringify(rec)}\n`);
  saveAgentState(stateDir, { cycleSeq: 1, lastDcaAtMs: null, lastTxSignature: null, pendingUnknownTx: [], totalUsd: 100, version: 1 });
  new DecisionLog(stateDir).append({
    breakerTrips: [],
    decision: 'hold',
    details: {},
    execution: 'dry-run',
    mode: 'demo',
    reason: 'All holdings within drift threshold.',
    smartMoneySignals: [],
    trades: [],
    txConfirmed: [],
    txOutcomes: [],
    txSignatures: [],
    totalUsd: 100,
    timestamp: '2026-12-02T13:31:06.691Z',
  });
  const policyPath = path.join(stateDir, 'policy.json');
  fs.writeFileSync(
    policyPath,
    JSON.stringify({
      version: 1,
      targets: { SOL: { coinId: 'solana', targetPct: 50 }, USDC: { coinId: 'usd-coin', targetPct: 30 }, JUP: { coinId: 'jupiter-exchange-solana', targetPct: 20 } },
      driftThresholdPct: 5,
      minTradeUsd: 1,
      maxSlippageBps: 50,
      dca: { enabled: true, buyCoin: 'SOL', amountUsd: 5, intervalHours: 24, payWith: 'USDC' },
      circuitBreaker: { enabled: true, priceDrop15mPct: -25, priceDrop1hPct: -40 },
      smartMoney: { enabled: false, watchWallets: [], minPnl30dPct: 0, maxMirrorUsd: 0 },
    }),
  );
  const analysisConfigPath = path.join(stateDir, 'analysis.json');
  fs.writeFileSync(
    analysisConfigPath,
    JSON.stringify({
      version: '1.0.0',
      analysisRuleVersion: 'v1.4',
      minPools: 3,
      maxPools: 5,
      thinPoolPct: 10,
      momentumWindowH: 24,
      quoteDeviationBps: 300,
      jupiterTaker: null,
      deviationMode: 'absolute',
      maxQuoteNominalUsdc: '5000000',
      absoluteLiquidityThresholdUsd: null,
      momentum: { minPools: 3, windowH: 24, poolScope: null, minChangePct: null },
    }),
  );
  const limits = new ChatLimits(path.join(stateDir, 'chat-limits.json'));
  const provider = {
    model: 'fake-test-model',
    complete: async () => opts.providerText ?? 'fake provider answer',
  };
  const server = createGuardianServer({ stateDir, policyPath, analysisConfigPath, chatLimits: limits, provider, demoMode: true, analyzeOrigin: 'fixture', analyzeClient: opts.analyzeClient ?? undefined, analyzeConnection: opts.analyzeConnection ?? undefined, chatRateLimitPerMin: opts.chatRateLimitPerMin });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object', 'server must be listening');
  return {
    server,
    port: (address as { port: number }).port,
    stateDir,
    analysisDir,
    limits,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function call(port: number, method: string, p: string, body?: unknown, rawBody?: string, extraHeaders?: Record<string, string>): Promise<{ status: number; text: string; json: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    // Node's http client does not set Content-Length automatically
    // for DELETE, so a DELETE with a body arrives unframed: the
    // server's parser treats the body bytes as a new request and
    // answers 400 (HPE_INVALID_METHOD) instead of the route's 404.
    // Set it explicitly so every request with a body is well-formed
    // and the server can read (and drain) it.
    const payload = rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined;
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) };
    if (payload !== undefined) headers['Content-Length'] = String(Buffer.byteLength(payload));
    const req = http.request(
      { host: '127.0.0.1', port, path: p, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let json: Record<string, unknown> | null = null;
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

test('POST /api/chat: happy path echoes the STORED status, not the provider text', async () => {
  const s = await startServer({ providerText: 'the provider claims status LAYAK DIPANTAU' });
  try {
    const prevKey = process.env.COINGECKO_API_KEY;
    process.env.COINGECKO_API_KEY = FAKE_KEY;
    try {
      const r = await call(s.port, 'POST', '/api/chat', { question: 'What is the status?', mint: MINT_A });
      assert.equal(r.status, 200);
      assert.ok(r.json);
      assert.equal(r.json.status, 'TUNGGU', 'response status must be the stored record status');
      assert.equal(r.json.runId, RUN_ID);
      assert.equal(r.json.limitReached, false);
      assert.equal(r.json.answer, `the provider claims status LAYAK DIPANTAU\n\n${CHAT_FOOTER}`);
      assert.equal(r.json.model, 'fake-test-model');
      assert.ok(!r.text.includes(FAKE_KEY), 'no response may contain the fake key');
    } finally {
      if (prevKey === undefined) delete process.env.COINGECKO_API_KEY;
      else process.env.COINGECKO_API_KEY = prevKey;
    }
    const byRun = await call(s.port, 'POST', '/api/chat', { question: 'Explain.', runId: RUN_ID });
    assert.equal(byRun.status, 200);
    assert.equal(byRun.json?.status, 'TUNGGU');
    const noRecord = await call(s.port, 'POST', '/api/chat', { question: 'Hello.' });
    assert.equal(noRecord.status, 200);
    assert.equal(noRecord.json?.status, null);
    assert.equal(noRecord.json?.runId, null);
  } finally {
    await s.close();
  }
});

test('POST /api/chat: recordFound marker (P0-3) — mint without record, mint with record, no mint', async () => {
  const s = await startServer({ providerText: 'fake provider answer' });
  try {
    // (a) Mint requested, no stored record -> recordFound false + note.
    const noRecord = await call(s.port, 'POST', '/api/chat', { question: 'What is the status?', mint: mint(2) });
    assert.equal(noRecord.status, 200);
    assert.equal(noRecord.json?.recordFound, false);
    assert.equal(noRecord.json?.status, null);
    assert.equal(noRecord.json?.runId, null);
    assert.equal(noRecord.json?.note, 'no analysis record for this mint yet — run an analysis first');
    assert.equal(noRecord.json?.answer, `fake provider answer\n\n${CHAT_FOOTER}`);
    // (b) Mint with a stored record -> recordFound true, status verbatim.
    const withRecord = await call(s.port, 'POST', '/api/chat', { question: 'What is the status?', mint: MINT_A });
    assert.equal(withRecord.status, 200);
    assert.equal(withRecord.json?.recordFound, true);
    assert.equal(withRecord.json?.status, 'TUNGGU');
    assert.equal(withRecord.json?.runId, RUN_ID);
    assert.equal(withRecord.json?.note, undefined);
    // (c) No mint -> old behavior: record null, no misleading note.
    const noMint = await call(s.port, 'POST', '/api/chat', { question: 'Hello.' });
    assert.equal(noMint.status, 200);
    assert.equal(noMint.json?.recordFound, false);
    assert.equal(noMint.json?.status, null);
    assert.equal(noMint.json?.runId, null);
    assert.equal(noMint.json?.note, undefined);
  } finally {
    await s.close();
  }
});

test('POST /api/chat: invalid bodies -> 400; unknown runId -> 404', async () => {
  const s = await startServer();
  try {
    for (const bad of [
      {},
      { question: '' },
      { question: '   ' },
      { question: 'x'.repeat(2001) },
      { question: 42 },
      { question: 'hi', mint: 'not-a-mint' },
      { question: 'hi', runId: '../escape' },
    ]) {
      const r = await call(s.port, 'POST', '/api/chat', bad);
      assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(bad).slice(0, 60)}`);
      assert.equal(r.json?.error, 'INVALID_REQUEST');
    }
    const malformed = await call(s.port, 'POST', '/api/chat', undefined, '{not json');
    assert.equal(malformed.status, 400);
    const unknownRun = await call(s.port, 'POST', '/api/chat', { question: 'hi', runId: 'analysis-nope' });
    assert.equal(unknownRun.status, 404);
    assert.equal(unknownRun.json?.error, 'NOT_FOUND');
  } finally {
    await s.close();
  }
});

test('POST /api/chat: limit reached -> 429 with a fallback answer', async () => {
  const s = await startServer({ providerText: 'provider answer (must NOT appear when limited)' });
  try {
    for (let i = 0; i < 20; i++) {
      const c = await s.limits.checkAndRecord();
      assert.equal(c.allowed, true, `drive to the limit: call ${i + 1} must be allowed`);
    }
    const r = await call(s.port, 'POST', '/api/chat', { question: 'What is my portfolio?', mint: MINT_A });
    assert.equal(r.status, 429);
    assert.ok(r.json);
    assert.equal(r.json.limitReached, true);
    assert.equal(r.json.status, 'TUNGGU');
    assert.equal(r.json.runId, RUN_ID);
    assert.ok(typeof r.json.answer === 'string' && (r.json.answer as string).length > 0, 'fallback answer included');
    assert.ok(!(r.json.answer as string).includes('must NOT appear when limited'), 'limited answer must come from the rules fallback, not the provider');
    assert.equal(r.json.engine, 'rules');
  } finally {
    await s.close();
  }
});

test('POST /api/chat: per-IP rate limit (public tunnel guard) — 2/min/IP, other IP unaffected', async () => {
  // A small limit (2) keeps the test fast; production runs with 10
  // while the public tunnel is up (CHAT_RATE_LIMIT_PER_MIN=10).
  // Distinct visitors are simulated with CF-Connecting-IP, the
  // header Cloudflare sets itself (not spoofable by the visitor).
  const s = await startServer({ providerText: 'provider answer', chatRateLimitPerMin: 2 });
  try {
    const ipA = { 'CF-Connecting-IP': '1.2.3.4' };
    const ipB = { 'CF-Connecting-IP': '5.6.7.8' };
    const q = { question: 'What is the status?', mint: MINT_A };
    const first = await call(s.port, 'POST', '/api/chat', q, undefined, ipA);
    assert.equal(first.status, 200, 'first request from IP A is allowed');
    const second = await call(s.port, 'POST', '/api/chat', q, undefined, ipA);
    assert.equal(second.status, 200, 'second request from IP A is allowed');
    const third = await call(s.port, 'POST', '/api/chat', q, undefined, ipA);
    assert.equal(third.status, 429, 'third request from IP A in the same minute is rate-limited');
    assert.equal(third.json?.error, 'CHAT_RATE_LIMITED');
    // A different IP has its own bucket.
    const other = await call(s.port, 'POST', '/api/chat', q, undefined, ipB);
    assert.equal(other.status, 200, 'a different IP is not affected by IP A hitting the limit');
  } finally {
    await s.close();
  }
});

test('POST /api/chat: loopback peer without CF-Connecting-IP shares one bucket (SSH tunnel)', async () => {
  // An SSH remote-forward (e.g. Pinggy) does not set a trustworthy
  // XFF, so a visitor could spoof XFF to escape the bucket. A
  // loopback peer without CF-Connecting-IP is therefore keyed by
  // the peer address itself: all tunnel traffic shares one bucket.
  const s = await startServer({ providerText: 'provider answer', chatRateLimitPerMin: 2 });
  try {
    const q = { question: 'What is the status?', mint: MINT_A };
    const spoofA = { 'X-Forwarded-For': '1.2.3.4' };
    const spoofB = { 'X-Forwarded-For': '5.6.7.8' };
    const first = await call(s.port, 'POST', '/api/chat', q, undefined, spoofA);
    assert.equal(first.status, 200, 'first request is allowed');
    const second = await call(s.port, 'POST', '/api/chat', q, undefined, spoofB);
    assert.equal(second.status, 200, 'second request (different spoofed XFF) is allowed');
    const third = await call(s.port, 'POST', '/api/chat', q, undefined, spoofA);
    assert.equal(third.status, 429, 'third request is rate-limited: loopback peers share one bucket regardless of XFF');
    assert.equal(third.json?.error, 'CHAT_RATE_LIMITED');
  } finally {
    await s.close();
  }
});

test('POST /api/chat: no rate limit when CHAT_RATE_LIMIT_PER_MIN is unset (local use)', async () => {
  const s = await startServer({ providerText: 'provider answer' });
  try {
    for (let i = 0; i < 5; i++) {
      const r = await call(s.port, 'POST', '/api/chat', { question: 'What is the status?', mint: MINT_A });
      assert.equal(r.status, 200, `request ${i + 1} is allowed with the limiter off`);
    }
  } finally {
    await s.close();
  }
});

test('POST /api/chat: 429 for a no-record mint still carries the not-analyzed note (P0-3 correction)', async () => {
  const s = await startServer({ providerText: 'provider answer (must NOT appear when limited)' });
  try {
    for (let i = 0; i < 20; i++) {
      const c = await s.limits.checkAndRecord();
      assert.equal(c.allowed, true, `drive to the limit: call ${i + 1} must be allowed`);
    }
    // No-record mint + exhausted limit: the backend must give the
    // dashboard BOTH facts — 429/limitReached AND the not-analyzed note.
    const r = await call(s.port, 'POST', '/api/chat', { question: 'What is the status?', mint: mint(2) });
    assert.equal(r.status, 429);
    assert.ok(r.json);
    assert.equal(r.json.limitReached, true);
    assert.equal(r.json.recordFound, false);
    assert.equal(r.json.status, null);
    assert.equal(r.json.runId, null);
    assert.match(String(r.json.note), /no analysis record for this mint yet/);
    assert.ok(typeof r.json.answer === 'string' && (r.json.answer as string).length > 0, 'fallback answer included');
    assert.ok(!(r.json.answer as string).includes('must NOT appear when limited'), 'limited answer must come from the rules fallback, not the provider');
    assert.equal(r.json.engine, 'rules');
  } finally {
    await s.close();
  }
});

test('GET /api/analysis/:runId: found + 404', async () => {
  const s = await startServer();
  try {
    const found = await call(s.port, 'GET', `/api/analysis/${RUN_ID}`);
    assert.equal(found.status, 200);
    assert.equal(found.json?.runId, RUN_ID);
    assert.equal(found.json?.status, 'TUNGGU');
    const missing = await call(s.port, 'GET', '/api/analysis/analysis-nope');
    assert.equal(missing.status, 404);
    assert.equal(missing.json?.error, 'NOT_FOUND');
    const bad = await call(s.port, 'GET', '/api/analysis/..%2fetc');
    assert.equal(bad.status, 404);
  } finally {
    await s.close();
  }
});

test('POST /api/analyze: validation 400, no-credentials 503, rate limit 429', async () => {
  const s = await startServer();
  const savedKey = process.env.COINGECKO_API_KEY;
  const savedHelper = process.env.COINGECKO_HELPER;
  delete process.env.COINGECKO_API_KEY;
  delete process.env.COINGECKO_HELPER;
  try {
    const badMint = await call(s.port, 'POST', '/api/analyze', { mint: 'nope' });
    assert.equal(badMint.status, 400);
    assert.equal(badMint.json?.error, 'INVALID_REQUEST');
    const badAmount = await call(s.port, 'POST', '/api/analyze', { mint: MINT_A, amountUsdc: 'abc' });
    assert.equal(badAmount.status, 400);
    const badCluster = await call(s.port, 'POST', '/api/analyze', { mint: MINT_A, cluster: 'testnet' });
    assert.equal(badCluster.status, 400);
    // 6 valid calls: each passes the limiter, then fails to build a
    // client (no key/helper) -> 503. The 7th must hit the limiter.
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      const r = await call(s.port, 'POST', '/api/analyze', { mint: MINT_A });
      statuses.push(r.status);
      assert.ok(!r.text.includes(FAKE_KEY), 'no response may contain the fake key');
    }
    assert.deepEqual(statuses.slice(0, 6), [503, 503, 503, 503, 503, 503]);
    assert.equal(statuses[6], 429);
    const limited = await call(s.port, 'POST', '/api/analyze', { mint: MINT_A });
    assert.equal(limited.status, 429);
    assert.equal(limited.json?.error, 'ANALYZE_RATE_LIMITED');
  } finally {
    if (savedKey === undefined) delete process.env.COINGECKO_API_KEY;
    else process.env.COINGECKO_API_KEY = savedKey;
    if (savedHelper === undefined) delete process.env.COINGECKO_HELPER;
    else process.env.COINGECKO_HELPER = savedHelper;
    await s.close();
  }
});

test('POST /api/analyze: UI success contract (P0-1) — 200 with runId/status/reasons matching the stored record', async () => {
  // The dashboard renders the STORED record (GET re-read by runId);
  // this pins the exact fields it reads from the POST response.
  const e2eHandler = (p: string): unknown => {
    if (p === '/key') {
      return { plan: 'Other', monthly_call_credit: 500000, total_call_used: 0, current_total_monthly_calls: 0 };
    }
    return defaultHandler(p);
  };
  const { client, calls: clientCalls } = fakeClient(e2eHandler);
  const { reader, calls: rpcCalls } = fakeMintReader();
  const s = await startServer({ analyzeClient: client, analyzeConnection: reader });
  const savedKey = process.env.COINGECKO_API_KEY;
  const savedHelper = process.env.COINGECKO_HELPER;
  delete process.env.COINGECKO_API_KEY;
  delete process.env.COINGECKO_HELPER;
  try {
    const r = await call(s.port, 'POST', '/api/analyze', { mint: TEST_MINT });
    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${r.text.slice(0, 300)}`);
    assert.ok(r.json);
    const runId = r.json.runId;
    assert.equal(typeof runId, 'string');
    assert.ok((runId as string).startsWith('analysis-'));
    assert.equal(r.json.mint, TEST_MINT);
    assert.equal(r.json.status, 'TUNGGU');
    assert.match(String((r.json.reasons as string[])[0]), /RO-02/);
    // Fake-dataset pins: the response provably came from the injected fake.
    assert.equal(r.json.referencePrice, 0.5);
    assert.equal(r.json.composite, 89.1);
    assert.equal(r.json.coveragePct, 61.1);
    // GET re-read returns the same status/reasons/runId + fixture origin.
    const byRun = await call(s.port, 'GET', `/api/analysis/${runId as string}`);
    assert.equal(byRun.status, 200);
    assert.equal(byRun.json?.runId, runId);
    assert.equal(byRun.json?.status, r.json.status);
    assert.equal(byRun.json?.mint, TEST_MINT);
    assert.deepEqual(byRun.json?.reasons, r.json.reasons);
    assert.equal(byRun.json?.origin, 'fixture');
    // No live provider: only the fake transport's paths + fake RPC.
    assert.deepEqual(
      [...clientCalls].sort(),
      [
        '/key',
        `/onchain/networks/solana/tokens/${TEST_MINT}`,
        `/onchain/networks/solana/tokens/${TEST_MINT}/pools`,
        `/onchain/networks/solana/tokens/${TEST_MINT}/top_holders`,
        `/onchain/networks/solana/tokens/${TEST_MINT}/holders_chart`,
        '/onchain/networks/solana/pools/Pool1111111111111111111111111111111111111111/ohlcv/day',
      ].sort(),
    );
    assert.deepEqual(rpcCalls, [TEST_MINT]);
  } finally {
    if (savedKey === undefined) delete process.env.COINGECKO_API_KEY;
    else process.env.COINGECKO_API_KEY = savedKey;
    if (savedHelper === undefined) delete process.env.COINGECKO_HELPER;
    else process.env.COINGECKO_HELPER = savedHelper;
    await s.close();
  }
});

test('routing: unknown route 404, wrong method 404, body >64KB 413', async () => {
  const s = await startServer();
  try {
    const unknown = await call(s.port, 'GET', '/api/nope');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json?.error, 'NOT_FOUND');
    const wrongMethod = await call(s.port, 'DELETE', '/api/chat', { question: 'hi' });
    assert.equal(wrongMethod.status, 404);
    const putAnalysis = await call(s.port, 'PUT', `/api/analysis/${RUN_ID}`, {});
    assert.equal(putAnalysis.status, 404);
    const big = await call(s.port, 'POST', '/api/chat', undefined, JSON.stringify({ question: 'x'.repeat(70 * 1024) }));
    assert.equal(big.status, 413);
    assert.equal(big.json?.error, 'BODY_TOO_LARGE');
  } finally {
    await s.close();
  }
});

test('static: GET / serves the dashboard HTML, /app.js serves JS, traversal 404', async () => {
  const s = await startServer();
  try {
    const root = await call(s.port, 'GET', '/');
    assert.equal(root.status, 200);
    assert.ok(root.text.includes('<title>Guardian AI'), 'dashboard HTML served');
    const js = await call(s.port, 'GET', '/app.js');
    assert.equal(js.status, 200);
    assert.ok(js.text.length > 0);
    const css = await call(s.port, 'GET', '/style.css');
    assert.equal(css.status, 200);
    const wallet = await call(s.port, 'GET', '/wallet.js');
    assert.equal(wallet.status, 200);
    assert.ok(wallet.text.includes('GuardianWallet'), 'wallet.js served');
    const watch = await call(s.port, 'GET', '/api/watch');
    assert.ok(watch.status === 200 || watch.status === 404, 'watch API answers');
    const traversal = await call(s.port, 'GET', '/..%2fsecret');
    assert.equal(traversal.status, 404);
    const traversal2 = await call(s.port, 'GET', '/%2e%2e/%2e%2e/package.json');
    assert.equal(traversal2.status, 404);
  } finally {
    await s.close();
  }
});
