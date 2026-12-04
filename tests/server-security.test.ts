/**
 * Guardian AI v2 — Server security tests (Stage D1).
 *
 * Static source checks (host binding, no CORS, no proxy, body cap)
 * plus a live rate-limit check against the real server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import bs58 from 'bs58';
import { createGuardianServer } from '../src/server/api';
import { AnalyzeRateLimiter, MAX_BODY_BYTES, ANALYZE_RATE_LIMIT_PER_MINUTE } from '../src/server/routes';
import { ChatLimits } from '../src/chat/limits';

const REPO = path.join(__dirname, '..', '..');
const SERVER_DIR = path.join(REPO, 'src', 'server');

function readServerSources(): Array<{ file: string; content: string }> {
  return fs
    .readdirSync(SERVER_DIR)
    .filter((n) => n.endsWith('.ts'))
    .map((n) => ({ file: `src/server/${n}`, content: fs.readFileSync(path.join(SERVER_DIR, n), 'utf-8') }));
}

test('security: host is fixed to 127.0.0.1, never 0.0.0.0', () => {
  const main = fs.readFileSync(path.join(SERVER_DIR, 'main.ts'), 'utf-8');
  assert.ok(main.includes("'127.0.0.1'"), 'main.ts must bind 127.0.0.1');
  assert.ok(!main.includes('0.0.0.0'), 'main.ts must never mention 0.0.0.0');
  assert.ok(!/process\.env\.(HOST|BIND|LISTEN)/.test(main), 'host must not be overridable via env');
});

test('security: no CORS headers anywhere in src/server/*', () => {
  for (const { file, content } of readServerSources()) {
    assert.ok(!content.includes('Access-Control-Allow-Origin'), `${file} must not set CORS headers`);
    assert.ok(!content.includes('Access-Control-Allow-'), `${file} must not set any CORS header`);
  }
});

test('security: no proxy handler, no outbound request to an arbitrary URL', () => {
  const routes = fs.readFileSync(path.join(SERVER_DIR, 'routes.ts'), 'utf-8');
  assert.ok(!routes.includes('/api/proxy'), 'routes.ts must not expose a proxy endpoint');
  assert.ok(!routes.includes('http.request'), 'routes.ts must not make outbound http requests');
  assert.ok(!routes.includes('https.request'), 'routes.ts must not make outbound https requests');
  assert.ok(!/fetch\s*\(/.test(routes), 'routes.ts must not fetch an arbitrary URL');
  for (const { file, content } of readServerSources()) {
    assert.ok(!content.includes('/api/proxy'), `${file} must not expose a proxy endpoint`);
  }
});

test('security: body cap is 64 KiB and analyze limit is 6/min', () => {
  assert.equal(MAX_BODY_BYTES, 64 * 1024);
  assert.equal(ANALYZE_RATE_LIMIT_PER_MINUTE, 6);
  const routes = fs.readFileSync(path.join(SERVER_DIR, 'routes.ts'), 'utf-8');
  assert.ok(routes.includes('64 * 1024'), 'the 64 KiB cap must be a named constant in routes.ts');
  assert.ok(routes.includes('6 requests per minute'), 'the 6/min limit must be documented in routes.ts');
});

test('security: AnalyzeRateLimiter enforces 6/min with an injectable clock', () => {
  let now = 1_000_000;
  const limiter = new AnalyzeRateLimiter(() => now);
  for (let i = 0; i < 6; i++) assert.equal(limiter.allow(), true, `call ${i + 1} allowed`);
  assert.equal(limiter.allow(), false, '7th call within the minute is denied');
  assert.equal(limiter.allow(), false, 'still denied without time passing');
  now += 61 * 1000;
  assert.equal(limiter.allow(), true, 'a new minute re-opens the window');
});

test('security: /api/analyze rate limit fires live (7 rapid calls -> a 429)', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-sec-state-'));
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
  const savedKey = process.env.COINGECKO_API_KEY;
  const savedHelper = process.env.COINGECKO_HELPER;
  delete process.env.COINGECKO_API_KEY;
  delete process.env.COINGECKO_HELPER;
  const server = createGuardianServer({
    stateDir,
    policyPath,
    analysisConfigPath,
    chatLimits: new ChatLimits(path.join(stateDir, 'chat-limits.json')),
    provider: null,
    analyzeOrigin: 'fixture',
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  const port = (address as { port: number }).port;
  try {
    const mint = bs58.encode(Buffer.alloc(32, 1));
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: '/api/analyze', method: 'POST', headers: { 'Content-Type': 'application/json' } },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ mint }));
      });
      statuses.push(status);
    }
    assert.ok(statuses.includes(429), `at least one of 7 rapid calls must be 429, got ${statuses.join(',')}`);
    assert.ok(statuses.filter((s) => s === 429).length >= 1);
  } finally {
    if (savedKey === undefined) delete process.env.COINGECKO_API_KEY;
    else process.env.COINGECKO_API_KEY = savedKey;
    if (savedHelper === undefined) delete process.env.COINGECKO_HELPER;
    else process.env.COINGECKO_HELPER = savedHelper;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
