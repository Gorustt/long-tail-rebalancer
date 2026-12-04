/**
 * Stage D follow-up — POST /api/analyze end-to-end offline.
 *
 * The route's only external dependencies are injected here:
 * a fake CoinGecko client (tests/fake-coingecko.ts) and a fake
 * RPC reader. The REAL analyzeToken runs through its normal
 * path — mint validation, Analysis Engine status, freshness,
 * cache, quota, and Analysis History recording are all exercised.
 * No internet, no real API key, no live RPC.
 *
 * The fake handler also answers GET /key (CoinGecko usage): the
 * route's real QuotaGuard calls client.usage() before fetching,
 * and without a valid /key body it would fall back to an empty
 * persistent counter (no known monthly limit) and block all
 * fetches. The /key body below is fake data, like the rest.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { createGuardianServer } from '../src/server/api';
import { defaultHandler, fakeClient, fakeMintReader, randomAddress, TEST_MINT } from './fake-coingecko';
import type { AnalysisRecord } from '../src/analysis/history';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-analyze-e2e-'));
}

function e2eHandler(path: string): unknown {
  if (path === '/key') {
    return { plan: 'Other', monthly_call_credit: 500000, total_call_used: 0, current_total_monthly_calls: 0 };
  }
  return defaultHandler(path);
}

interface Started {
  server: http.Server;
  port: number;
  stateDir: string;
  analysisDir: string;
  clientCalls: string[];
  rpcCalls: string[];
  close: () => Promise<void>;
}

async function startServer(opts: { analyzeOrigin: 'live' | 'fixture' }): Promise<Started> {
  const stateDir = tmpDir();
  const analysisDir = path.join(stateDir, 'analysis');
  fs.mkdirSync(analysisDir, { recursive: true });
  const { client, calls: clientCalls } = fakeClient(e2eHandler);
  const { reader, calls: rpcCalls } = fakeMintReader();
  const server = createGuardianServer({
    stateDir,
    policyPath: path.join(process.cwd(), 'config', 'policy.json'),
    analysisConfigPath: path.join(process.cwd(), 'config', 'analysis.json'),
    provider: null,
    // P0-5b (final correction): NO fallback. Every caller declares
    // analyzeOrigin explicitly; this server always runs with fake RPC +
    // fake CoinGecko, so callers declare 'fixture'. An explicit undefined
    // via cast (guard test §5.2.3) is forwarded as-is to the route guard.
    analyzeOrigin: opts.analyzeOrigin,
    analyzeClient: client,
    analyzeConnection: reader,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object', 'server must be listening');
  return {
    server,
    port: (address as { port: number }).port,
    stateDir,
    analysisDir,
    clientCalls,
    rpcCalls,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function call(port: number, method: string, p: string, body?: unknown): Promise<{ status: number; text: string; json: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: p, method, headers: { 'Content-Type': 'application/json' } },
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
    req.end(body !== undefined ? JSON.stringify(body) : undefined);
  });
}

/** Read every AnalysisRecord stored under the analysis dir. */
function readHistory(analysisDir: string): AnalysisRecord[] {
  const out: AnalysisRecord[] = [];
  for (const f of fs.readdirSync(analysisDir)) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(analysisDir, f), 'utf-8').split('\n')) {
      if (line.trim().length === 0) continue;
      out.push(JSON.parse(line) as AnalysisRecord);
    }
  }
  return out;
}

/** Run a block with no CoinGecko credentials available at all. */
async function withoutCredentials<T>(fn: () => Promise<T>): Promise<T> {
  const savedKey = process.env.COINGECKO_API_KEY;
  const savedHelper = process.env.COINGECKO_HELPER;
  delete process.env.COINGECKO_API_KEY;
  delete process.env.COINGECKO_HELPER;
  try {
    return await fn();
  } finally {
    if (savedKey === undefined) delete process.env.COINGECKO_API_KEY;
    else process.env.COINGECKO_API_KEY = savedKey;
    if (savedHelper === undefined) delete process.env.COINGECKO_HELPER;
    else process.env.COINGECKO_HELPER = savedHelper;
  }
}

test('POST /api/analyze success end-to-end offline (fake RPC + fake CoinGecko)', async () => {
  const s = await startServer({ analyzeOrigin: 'fixture' });
  try {
    const r = await withoutCredentials(() =>
      call(s.port, 'POST', '/api/analyze', { mint: TEST_MINT }),
    );
    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${r.text.slice(0, 300)}`);
    assert.ok(r.json);
    const runId = r.json.runId;
    assert.equal(typeof runId, 'string');
    assert.ok((runId as string).startsWith('analysis-'));
    assert.equal(r.json.mint, TEST_MINT);
    // The default fake dataset is the same one the analyze-fetch
    // tests pin: RO-01 + RO-02 unset → momentum unconfirmed → TUNGGU.
    assert.equal(r.json.status, 'TUNGGU');
    assert.match(String((r.json.reasons as string[])[0]), /RO-02/);
    // Values that exist only in the fake dataset: the response
    // provably came from the injected fake, not from any live API.
    assert.equal(r.json.referencePrice, 0.5);
    assert.equal(r.json.marketCap, 16_368_676);
    assert.equal(r.json.composite, 89.1);
    assert.equal(r.json.coveragePct, 61.1);
    assert.equal(r.json.radarAdvice, 'INVESTIGATE');
    assert.equal((r.json.poolTable as { validPoolCount: number }).validPoolCount, 5);
    assert.equal(r.json.historyError, null);
    assert.ok(typeof r.json.historyFile === 'string' && (r.json.historyFile as string).length > 0);
    const provenance = r.json.provenance as { endpoint: string; freshness: string; timeSource: string }[];
    assert.equal(provenance.length, 5);
    assert.ok(provenance.every((p) => p.freshness === 'fresh' && p.timeSource === 'receipt'));

    // (6) Analysis History recorded the runId + provenance …
    const records = readHistory(s.analysisDir);
    assert.equal(records.length, 1);
    assert.equal(records[0].runId, runId);
    assert.equal(records[0].status, 'TUNGGU');
    assert.equal(records[0].mint, TEST_MINT);
    assert.equal(records[0].validPoolCount, 5);
    // P0-5b §5.2.1: the stored record carries the declared origin.
    assert.equal(records[0].origin, 'fixture');
    assert.equal(records[0].scorerVersion, 'tahap2-s8-v0');
    assert.equal(records[0].analysisRuleVersion, 'v1.4');
    assert.equal(records[0].policyVersion, '1.0.0');

    // (7) … and GET /api/analysis/:runId reads it back.
    const byRun = await call(s.port, 'GET', `/api/analysis/${runId as string}`);
    assert.equal(byRun.status, 200);
    assert.equal(byRun.json?.runId, runId);
    assert.equal(byRun.json?.status, 'TUNGGU');
    assert.equal(byRun.json?.mint, TEST_MINT);
    // P0-5b §5.2.1: the GET re-read returns the origin too.
    assert.equal(byRun.json?.origin, 'fixture');

    // (8) No external network: the only CoinGecko requests are the
    // fake transport's — /key (quota) + the 5 dataset paths — and
    // the only RPC read is the fake reader's TEST_MINT lookup.
    assert.deepEqual(
      [...s.clientCalls].sort(),
      [
        '/key',
        `/onchain/networks/solana/tokens/${TEST_MINT}`,
        `/onchain/networks/solana/tokens/${TEST_MINT}/pools`,
        `/onchain/networks/solana/tokens/${TEST_MINT}/top_holders`,
        `/onchain/networks/solana/tokens/${TEST_MINT}/holders_chart`,
        `/onchain/networks/solana/pools/Pool1111111111111111111111111111111111111111/ohlcv/day`,
      ].sort(),
    );
    assert.deepEqual(s.rpcCalls, [TEST_MINT]);
  } finally {
    await s.close();
  }
});

test('POST /api/analyze failure end-to-end: non-mint account → DATA BELUM CUKUP, 0 CoinGecko calls', async () => {
  const s = await startServer({ analyzeOrigin: 'fixture' });
  try {
    // randomAddress() does not exist in the fake RPC reader, so
    // validateMint returns NOT_A_MINT before any CoinGecko call.
    const mint = randomAddress();
    const r = await withoutCredentials(() =>
      call(s.port, 'POST', '/api/analyze', { mint }),
    );
    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${r.text.slice(0, 300)}`);
    assert.ok(r.json);
    assert.equal(r.json.status, 'DATA BELUM CUKUP');
    assert.match(String((r.json.reasons as string[])[0]), /mint not validated \(NOT_A_MINT\)/);
    // Fail-closed: mint validation happens before any fetch (B1:
    // 0 calls for an invalid mint), and the failure is recorded.
    assert.equal(s.clientCalls.length, 0, 'no CoinGecko call may happen for an invalid mint');
    assert.deepEqual(s.rpcCalls, [mint]);
    const runId = r.json.runId as string;
    const records = readHistory(s.analysisDir);
    assert.equal(records.length, 1);
    assert.equal(records[0].runId, runId);
    assert.equal(records[0].status, 'DATA BELUM CUKUP');
    assert.match(records[0].failureReason ?? '', /mint validation: NOT_A_MINT/);
    // P0-5b §5.2.2: the failure record still carries the origin.
    assert.equal(records[0].origin, 'fixture');
    const byRun = await call(s.port, 'GET', `/api/analysis/${runId}`);
    assert.equal(byRun.status, 200);
    assert.equal(byRun.json?.status, 'DATA BELUM CUKUP');
    assert.equal(byRun.json?.origin, 'fixture');
  } finally {
    await s.close();
  }
});

test('POST /api/analyze fail-closed (P0-5b §5.2.3): server without analyzeOrigin → 500 before analysis, no record', async () => {
  // The type system already rejects this at compile time; the cast
  // reaches the runtime route guard in handleAnalyze.
  const s = await startServer({
    analyzeOrigin: undefined as unknown as 'fixture',
  });
  try {
    const r = await withoutCredentials(() =>
      call(s.port, 'POST', '/api/analyze', { mint: TEST_MINT }),
    );
    assert.equal(r.status, 500, `expected 500, got ${r.status}: ${r.text.slice(0, 300)}`);
    assert.equal(r.json?.error, 'ANALYSIS_FAILED');
    // No analysis ran: no CoinGecko call, no RPC read, no record.
    assert.equal(s.clientCalls.length, 0, 'analyzeToken must not run when origin is undeclared');
    assert.equal(s.rpcCalls.length, 0);
    assert.equal(readHistory(s.analysisDir).length, 0);
  } finally {
    await s.close();
  }
});
