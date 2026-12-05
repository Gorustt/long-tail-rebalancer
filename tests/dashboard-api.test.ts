/**
 * P6 — Guardian dashboard API tests.
 *
 * Starts the real server on 127.0.0.1 port 0 (ephemeral) with a
 * temp state dir seeded with synthetic demo data (demoMode: true).
 * No live CoinGecko / Jupiter / Gemini calls; no real keys. The
 * string 'test-key-not-real' is a fake key used only to prove it
 * never leaks into any response.
 *
 * Covers the six thin read-only endpoints (/api/radar, /api/flags,
 * /api/backtest, /api/decisions, /api/config, /api/status), the
 * extended decision card's structured fields, and the no-secret
 * check on the dashboard's own static assets.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import bs58 from 'bs58';
import { createGuardianServer } from '../src/server/api';
import { ChatLimits } from '../src/chat/limits';
import { appendFlagRows, flagIdFor, type FlagRow } from '../src/intelligence/flags';
import { DEFAULT_RADAR_CONFIG } from '../src/intelligence/radar-scores';
import { DecisionService } from '../src/decision/service';
import type { Connection } from '@solana/web3.js';

const FAKE_KEY = 'test-key-not-real';

function mint(fill: number): string {
  return bs58.encode(Buffer.alloc(32, fill));
}

const MINT_A = mint(11);
const MINT_B = mint(12);
const MINT_C = mint(13);
const MINT_D = mint(14);

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(file: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

interface Started {
  server: http.Server;
  port: number;
  stateDir: string;
  close: () => Promise<void>;
}

async function startServer(stateDir: string): Promise<Started> {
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
  const server = createGuardianServer({
    stateDir,
    policyPath,
    analysisConfigPath,
    chatLimits: limits,
    provider: null,
    demoMode: true,
    analyzeOrigin: 'fixture',
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object', 'server must be listening');
  return {
    server,
    port: (address as { port: number }).port,
    stateDir,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function get(port: number, pathname: string): Promise<{ status: number; text: string; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try {
          json = JSON.parse(text) as unknown;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode ?? 0, text, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

/** The secret patterns check-no-secrets.sh scans for (values, not bare names). */
const SECRET_PATTERN =
  /(COINGECKO_API_KEY|WALLET_SECRET_KEY|TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID)["']?\s*[=:]\s*(["'][^"',\s]{8,}["']|[A-Za-z0-9_/${}:]{16,})|CG-[A-Za-z0-9_-]{8,}|gho_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/;

function assertNoSecrets(text: string, where: string): void {
  assert.ok(!SECRET_PATTERN.test(text), `${where} must not contain a secret value`);
  assert.ok(!text.includes(FAKE_KEY), `${where} must not contain the fake key`);
}

/**
 * Seed a fixture state dir with synthetic demo data. All times are
 * relative to now (the endpoints read today + yesterday, UTC).
 * Returns the flagIds the outcome rows link to.
 */
function seedState(stateDir: string): { flagA: string; flagB: string; flagD: string } {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const iso = (ms: number): string => new Date(ms).toISOString();
  const flagTs = iso(now - 2 * 3_600_000);
  const anchorTs = iso(now - 3_600_000);
  const snapTs = iso(now - 30 * 60_000);
  const decisionTs = iso(now - 3_600_000);

  const flagRows: Omit<FlagRow, 'prevHash' | 'hash'>[] = [
    {
      flagId: flagIdFor(MINT_A, 'balanced', 'flag', flagTs),
      kind: 'flag',
      ts: flagTs,
      preset: 'balanced',
      mint: MINT_A,
      symbol: 'TOKA',
      pool: mint(21),
      phase: 'migrated',
      graduationPct: null,
      priceUsd: 0.001,
      marketCapUsd: 100000,
      liquidityUsd: 50000,
      holders: 1200,
      safety: 80,
      safetyConfidence: 83.3,
      opportunity: 62.7,
      opportunityConfidence: 100,
      confidence: 90,
      reason: 'Opportunity rising, holders growing',
      earlyTrades: null,
      scoring: 'full',
      safetyVersion: 'safety-v1',
      opportunityVersion: 'opportunity-v1',
      configHash: '00'.repeat(32),
    },
    {
      flagId: flagIdFor(MINT_B, 'degen', 'flag', flagTs),
      kind: 'flag',
      ts: flagTs,
      preset: 'degen',
      mint: MINT_B,
      symbol: 'TOKB',
      pool: mint(22),
      phase: 'bonding-curve',
      graduationPct: 40,
      priceUsd: 0.00001,
      marketCapUsd: 10000,
      liquidityUsd: null,
      holders: null,
      safety: 100,
      safetyConfidence: 42.9,
      opportunity: 55,
      opportunityConfidence: 45,
      confidence: 30,
      reason: 'Early runner, thin data',
      earlyTrades: null,
      scoring: 'full',
      safetyVersion: 'safety-v1',
      opportunityVersion: 'opportunity-v1',
      configHash: '00'.repeat(32),
    },
    {
      flagId: flagIdFor(MINT_C, 'safe', 'block', flagTs),
      kind: 'block',
      ts: flagTs,
      preset: 'safe',
      mint: MINT_C,
      symbol: 'TOKC',
      pool: mint(23),
      phase: 'bonding-curve',
      graduationPct: 10,
      priceUsd: 0.000001,
      marketCapUsd: 1000,
      liquidityUsd: null,
      holders: null,
      safety: 20,
      safetyConfidence: 83.3,
      opportunity: 80,
      opportunityConfidence: 100,
      confidence: 90,
      reason: 'Mint authority still active',
      earlyTrades: null,
      scoring: 'full',
      safetyVersion: 'safety-v1',
      opportunityVersion: 'opportunity-v1',
      configHash: '00'.repeat(32),
    },
    {
      flagId: flagIdFor(MINT_D, 'balanced', 'flag', iso(now)),
      kind: 'flag',
      ts: iso(now),
      preset: 'balanced',
      mint: MINT_D,
      symbol: 'TOKD',
      pool: mint(24),
      phase: 'migrated',
      graduationPct: null,
      priceUsd: 0.002,
      marketCapUsd: 200000,
      liquidityUsd: 80000,
      holders: 900,
      safety: 75,
      safetyConfidence: 83.3,
      opportunity: 65,
      opportunityConfidence: 100,
      confidence: 90,
      reason: 'Steady growth',
      earlyTrades: null,
      scoring: 'full',
      safetyVersion: 'safety-v1',
      opportunityVersion: 'opportunity-v1',
      configHash: '00'.repeat(32),
    },
  ];
  const written = appendFlagRows(stateDir, flagRows, DEFAULT_RADAR_CONFIG, now);
  assert.equal(written.written, 4, 'all four fixture flags are written');

  writeJsonl(path.join(stateDir, 'outcomes', `${day}.jsonl`), [
    {
      flagId: flagIdFor(MINT_A, 'balanced', 'flag', flagTs),
      ts: iso(now - 3_600_000),
      checkpoint: '+1h',
      status: 'RUN',
      leadTimeMin: 95,
      peakMultiple: 2.2,
      late: false,
      runAtMin: 95,
      rugAtMin: null,
      reason: 'reached 2.2x',
      checkerVersion: 'v2',
      pool: mint(21),
      liquidityMinUsd: 50000,
      candlesChecked: 4,
    },
    {
      flagId: flagIdFor(MINT_B, 'degen', 'flag', flagTs),
      ts: iso(now - 3_600_000),
      checkpoint: '+1h',
      status: 'PENDING',
      leadTimeMin: null,
      peakMultiple: 1.1,
      late: false,
      runAtMin: null,
      rugAtMin: null,
      reason: 'no crossing yet',
      checkerVersion: 'v2',
      pool: mint(22),
      liquidityMinUsd: null,
      candlesChecked: 4,
    },
  ]);

  writeJsonl(path.join(stateDir, 'snapshots', `${day}.jsonl`), [
    {
      ts: snapTs,
      runId: 'radar-test-1',
      mint: MINT_A,
      symbol: 'TOKA',
      pool: mint(21),
      phase: 'migrated',
      graduationPct: null,
      priceUsd: 0.001,
      volumeH24Usd: 100000,
      liquidityUsd: 50000,
      holders: 1200,
      safety: 80,
      safetyConfidence: 83.3,
      opportunity: 62.7,
      opportunityConfidence: 100,
      confidence: 90,
      tradeVolumeUsd: 5000,
      tradeCount: 100,
      trendingRank: 1,
      scoring: 'full',
    },
    {
      ts: snapTs,
      runId: 'radar-test-1',
      mint: MINT_B,
      symbol: 'TOKB',
      pool: mint(22),
      phase: 'bonding-curve',
      graduationPct: 40,
      priceUsd: 0.00001,
      volumeH24Usd: null,
      liquidityUsd: null,
      holders: null,
      safety: 100,
      safetyConfidence: 42.9,
      opportunity: 55,
      opportunityConfidence: 45,
      confidence: 30,
      tradeVolumeUsd: 900,
      tradeCount: 20,
      trendingRank: null,
      scoring: 'light',
    },
  ]);

  writeJsonl(path.join(stateDir, 'universe', `${day}.jsonl`), [
    { ts: snapTs, runId: 'radar-test-1', mint: MINT_A, symbol: 'TOKA', pool: mint(21), dexId: 'raydium', priceUsd: 0.001, liquidityUsd: 50000, volumeH24Usd: 100000, poolCreatedAt: iso(now - 5 * 24 * 3_600_000), ageHours: 120 },
    { ts: snapTs, runId: 'radar-test-1', mint: MINT_B, symbol: 'TOKB', pool: mint(22), dexId: 'pump-fun', priceUsd: 0.00001, liquidityUsd: null, volumeH24Usd: null, poolCreatedAt: iso(now - 2 * 3_600_000), ageHours: 2 },
    { ts: snapTs, runId: 'radar-test-1', mint: MINT_C, symbol: 'TOKC', pool: mint(23), dexId: 'pump-fun', priceUsd: 0.000001, liquidityUsd: null, volumeH24Usd: null, poolCreatedAt: iso(now - 3_600_000), ageHours: 1 },
  ]);

  writeJsonl(path.join(stateDir, 'decision-records', `${day}.jsonl`), [
    {
      schemaVersion: 1,
      recordType: 'decision',
      mint: MINT_A,
      symbol: 'TOKA',
      preset: 'balanced',
      safetyScore: 80,
      safetyConfidence: 83.3,
      opportunityScore: 62.7,
      opportunityConfidence: 100,
      verdict: 'allow',
      reasons: [],
      quote: {
        inAmountLamports: 500000000,
        outAmountRaw: '162500652306',
        priceImpactPct: -0.033,
        quotedAt: decisionTs,
        routeLabels: ['Raydium CP'],
        router: 'metis',
      },
      priceImpactLimitPct: 2,
      configVersion: 'p2-v2/d1-v2',
      decidedAt: decisionTs,
      memoTx: '5T7ZjvZaEqPkn185VH7gHLFhdF9rPCod9Jsd6Qc43duPM6xKuPtavbCHL5mtMA41S3TBUpgrZHZLw2b6go1ekjhE',
      proofStatus: 'anchored',
      recordHash: 'aa'.repeat(32),
    },
  ]);

  writeJsonl(path.join(stateDir, 'flag-anchors', `${day}.jsonl`), [
    {
      schemaVersion: 1,
      recordType: 'flag-anchor',
      anchoredAt: anchorTs,
      tipHash: 'bb'.repeat(32),
      proofStatus: 'anchored',
      memoTx: '4GVmjgGh4QcBjASEdMFSexAZmaKmZ8q9qwAznkyuh2vbS9A2tAxyLEVMZGLuL58KmaDESAhYuK4BfpVXKVrV15AN',
    },
  ]);

  fs.writeFileSync(path.join(stateDir, 'quota-counter.json'), JSON.stringify({ lastKeyUsed: 1000, monthlyLimit: 500000 }));
  return {
    flagA: flagIdFor(MINT_A, 'balanced', 'flag', flagTs),
    flagB: flagIdFor(MINT_B, 'degen', 'flag', flagTs),
    flagD: flagIdFor(MINT_D, 'balanced', 'flag', iso(now)),
  };
}

test('dashboard: GET /api/radar returns tokens with scores+confidence and counts', async () => {
  const stateDir = tmpDir('lt-dash-');
  seedState(stateDir);
  const s = await startServer(stateDir);
  try {
    const res = await get(s.port, '/api/radar');
    assert.equal(res.status, 200);
    const body = res.json as {
      day: string;
      generatedAt: string | null;
      tokens: { mint: string; symbol: string | null; safety: number | null; safetyConfidence: number | null; opportunity: number | null; opportunityConfidence: number | null; scoring: string; trendingRank: number | null; ageHours: number | null }[];
      counts: { tracked: number; runners: number; blocks: number };
    };
    assert.equal(body.tokens.length, 2, 'latest row per mint');
    const toka = body.tokens.find((t) => t.symbol === 'TOKA');
    assert.ok(toka);
    // A Safety number is never bare — its confidence stands next to it.
    assert.equal(toka.safety, 80);
    assert.equal(toka.safetyConfidence, 83.3);
    assert.equal(toka.opportunity, 62.7);
    assert.equal(toka.opportunityConfidence, 100);
    assert.equal(toka.scoring, 'full');
    assert.equal(toka.trendingRank, 1);
    assert.equal(toka.ageHours, 120);
    const tokb = body.tokens.find((t) => t.symbol === 'TOKB');
    assert.ok(tokb);
    assert.equal(tokb.scoring, 'light');
    assert.equal(tokb.safety, 100);
    assert.equal(tokb.safetyConfidence, 42.9);
    assert.equal(body.counts.tracked, 3);
    assert.equal(body.counts.runners, 3);
    assert.equal(body.counts.blocks, 1);
    assertNoSecrets(res.text, '/api/radar');
  } finally {
    await s.close();
  }
});

test('dashboard: GET /api/radar carries engine preset verdicts, low-confidence and a display-safe name', async () => {
  const stateDir = tmpDir('lt-dash-presets-');
  seedState(stateDir);
  const s = await startServer(stateDir);
  try {
    const res = await get(s.port, '/api/radar');
    assert.equal(res.status, 200);
    type V = { verdict: string; reason: string };
    const body = res.json as { tokens: { symbol: string | null; name?: string; nameUnverified?: boolean; lowConfidence?: boolean; presets?: Record<string, V> }[] };
    const toka = body.tokens.find((t) => t.symbol === 'TOKA');
    assert.ok(toka && toka.presets);
    // Safety 80 < Safe's 85; Balanced 60/70 and Degen 50/50 pass (locked p2-v2).
    assert.equal(toka.presets.safe.verdict, 'fail');
    assert.match(toka.presets.safe.reason, /Safety 80 .* < 85/);
    assert.equal(toka.presets.balanced.verdict, 'pass');
    assert.equal(toka.presets.degen.verdict, 'pass');
    assert.equal(toka.lowConfidence, false);
    assert.equal(toka.name, 'TOKA');
    assert.equal(toka.nameUnverified, false);
    // Safety confidence 42.9 < 50: the decision is "Not enough data", so the row is greyed out.
    const tokb = body.tokens.find((t) => t.symbol === 'TOKB');
    assert.ok(tokb);
    assert.equal(tokb.lowConfidence, true);
  } finally {
    await s.close();
  }
});

test('dashboard: GET /api/prices returns each mint\'s logged price series in time order', async () => {
  const stateDir = tmpDir('lt-dash-prices-');
  seedState(stateDir);
  const s = await startServer(stateDir);
  try {
    const res = await get(s.port, '/api/prices');
    assert.equal(res.status, 200);
    const body = res.json as { prices: Record<string, [number, number][]> };
    assert.ok(body.prices[MINT_A], 'TOKA has a series');
    for (const series of Object.values(body.prices)) {
      for (let i = 1; i < series.length; i++) assert.ok(series[i][0] > series[i - 1][0]);
      for (const [, p] of series) assert.ok(p > 0);
    }
    assertNoSecrets(res.text, '/api/prices');
  } finally {
    await s.close();
  }
});

test('dashboard: GET /api/radar on an empty state returns no tokens (empty state, not a placeholder)', async () => {
  const stateDir = tmpDir('lt-dash-empty-');
  const s = await startServer(stateDir);
  try {
    const res = await get(s.port, '/api/radar');
    assert.equal(res.status, 200);
    const body = res.json as { tokens: unknown[]; counts: { tracked: number; runners: number; blocks: number } };
    assert.deepEqual(body.tokens, []);
    assert.deepEqual(body.counts, { tracked: 0, runners: 0, blocks: 0 });
  } finally {
    await s.close();
  }
});

test('dashboard: GET /api/flags returns outcomes and the hourly devnet anchor', async () => {
  const stateDir = tmpDir('lt-dash-');
  const ids = seedState(stateDir);
  const s = await startServer(stateDir);
  try {
    const res = await get(s.port, '/api/flags');
    assert.equal(res.status, 200);
    const body = res.json as {
      flags: {
        flagId: string;
        kind: string;
        symbol: string | null;
        reason: string;
        outcome: { status: string; leadTimeMin: number | null; peakMultiple: number | null; late: boolean } | null;
        anchor: { memoTx: string; explorerUrl: string; anchoredAt: string } | null;
      }[];
    };
    const a = body.flags.find((f) => f.flagId === ids.flagA);
    assert.ok(a, 'flag A is in the replay');
    assert.equal(a.outcome?.status, 'RUN');
    assert.equal(a.outcome?.leadTimeMin, 95);
    assert.equal(a.outcome?.peakMultiple, 2.2);
    assert.equal(a.outcome?.late, false);
    // The flag reason travels with the row (the Radar "Why" column shows it).
    assert.equal(a.reason, 'Opportunity rising, holders growing');
    // The first hourly anchor after the flag covers it.
    assert.ok(a.anchor !== null, 'flag A has an anchor');
    assert.equal(a.anchor?.memoTx, '4GVmjgGh4QcBjASEdMFSexAZmaKmZ8q9qwAznkyuh2vbS9A2tAxyLEVMZGLuL58KmaDESAhYuK4BfpVXKVrV15AN');
    assert.match(a.anchor?.explorerUrl ?? '', /^https:\/\/explorer\.solana\.com\/tx\/4GVmjgGh4QcBjASEdMFSexAZmaKmZ8q9qwAznkyuh2vbS9A2tAxyLEVMZGLuL58KmaDESAhYuK4BfpVXKVrV15AN\?cluster=devnet$/);
    const b = body.flags.find((f) => f.flagId === ids.flagB);
    assert.ok(b);
    assert.equal(b.outcome?.status, 'PENDING');
    // Flag D was written after the last anchor — its anchor is still pending, not faked.
    const d = body.flags.find((f) => f.flagId === ids.flagD);
    assert.ok(d);
    assert.equal(d.anchor, null);
    assertNoSecrets(res.text, '/api/flags');
  } finally {
    await s.close();
  }
});

test('dashboard: GET /api/backtest returns the shared computation (chain, presets, caught early)', async () => {
  const stateDir = tmpDir('lt-dash-');
  seedState(stateDir);
  const s = await startServer(stateDir);
  try {
    const res = await get(s.port, '/api/backtest');
    assert.equal(res.status, 200);
    const body = res.json as {
      chainOk: boolean;
      flagRows: number;
      checkerVersions: { version: string; n: number }[];
      presets: Record<string, { full: { nFlags: number; nResolved: number; precision: number | null }; runs: number; rugs: number }>;
      caughtEarly: { symbol: string; flagId: string; leadTimeMin: number | null; peakMultiple: number | null }[];
      quota: { monthUsed: number | null; projectedPct: number; underCap: boolean };
    };
    assert.equal(body.chainOk, true, 'the fixture flag chain verifies');
    assert.equal(body.flagRows, 4);
    assert.deepEqual(body.checkerVersions, [{ version: 'v2', n: 2 }]);
    // Balanced: 2 flags (TOKA + TOKD), 1 resolved (TOKA RUN) → precision 100, but N<30 so the UI shows Collecting data.
    assert.equal(body.presets.balanced.full.nFlags, 2);
    assert.equal(body.presets.balanced.full.nResolved, 1);
    assert.equal(body.presets.balanced.runs, 1);
    assert.equal(body.presets.balanced.full.precision, 100);
    // Caught early: TOKA only (full scoring, RUN, not late). TOKB is PENDING, TOKD has no outcome yet.
    assert.equal(body.caughtEarly.length, 1);
    assert.equal(body.caughtEarly[0].symbol, 'TOKA');
    assert.equal(body.caughtEarly[0].leadTimeMin, 95);
    assert.equal(body.caughtEarly[0].peakMultiple, 2.2);
    assert.equal(body.quota.monthUsed, 1000);
    assert.equal(body.quota.underCap, true);
    assertNoSecrets(res.text, '/api/backtest');
  } finally {
    await s.close();
  }
});

test('dashboard: GET /api/decisions returns records with Explorer links', async () => {
  const stateDir = tmpDir('lt-dash-');
  seedState(stateDir);
  const s = await startServer(stateDir);
  try {
    const res = await get(s.port, '/api/decisions');
    assert.equal(res.status, 200);
    const body = res.json as {
      decisions: {
        symbol: string | null;
        preset: string;
        verdict: string;
        configVersion: string;
        explorerUrl: string | null;
        proofStatus: string;
      }[];
    };
    assert.equal(body.decisions.length, 1);
    assert.equal(body.decisions[0].symbol, 'TOKA');
    assert.equal(body.decisions[0].preset, 'balanced');
    assert.equal(body.decisions[0].verdict, 'allow');
    assert.equal(body.decisions[0].configVersion, 'p2-v2/d1-v2');
    assert.equal(body.decisions[0].proofStatus, 'anchored');
    assert.match(body.decisions[0].explorerUrl ?? '', /^https:\/\/explorer\.solana\.com\/tx\/5T7ZjvZa/);
    assertNoSecrets(res.text, '/api/decisions');
  } finally {
    await s.close();
  }
});

test('dashboard: GET /api/config returns the locked presets and decision limits', async () => {
  const stateDir = tmpDir('lt-dash-');
  const s = await startServer(stateDir);
  try {
    const res = await get(s.port, '/api/config');
    assert.equal(res.status, 200);
    const body = res.json as {
      version: string;
      decisionVersion: string;
      presets: Record<string, { opportunityMin: number; safetyMin: number; solPerTrade: number }>;
      priceImpactLimitsPct: Record<string, number>;
    };
    assert.equal(body.version, 'p3-v1');
    assert.equal(body.decisionVersion, 'd1-v2');
    assert.deepEqual(body.presets.balanced, { opportunityMin: 60, safetyMin: 70, solPerTrade: 0.5, takeProfitPct: 100, stopLossPct: -30, timeoutHours: 24 });
    assert.deepEqual(body.priceImpactLimitsPct, { safe: 1, balanced: 2, degen: 5 });
    assertNoSecrets(res.text, '/api/config');
  } finally {
    await s.close();
  }
});

test('dashboard: GET /api/status reports keys as yes/no only, never values', async () => {
  const stateDir = tmpDir('lt-dash-');
  const s = await startServer(stateDir);
  try {
    const res = await get(s.port, '/api/status');
    assert.equal(res.status, 200);
    const body = res.json as {
      tier: string | null;
      keys: { coingecko: boolean; gemini: boolean; jupiter: boolean };
      chatModel: string | null;
      chatEngine: string;
      demoMode: boolean;
      devnetWallet: { address: string | null; balanceSol: number | null };
    };
    // Keys are booleans — the response carries no key value at all.
    assert.equal(typeof body.keys.coingecko, 'boolean');
    assert.equal(typeof body.keys.gemini, 'boolean');
    assert.equal(typeof body.keys.jupiter, 'boolean');
    assert.equal(body.chatEngine, 'rules', 'no provider injected in this test server');
    assert.equal(body.chatModel, null);
    assert.equal(body.demoMode, true);
    // No devnet keypair in the test env: the wallet is null, not a fake address.
    assert.equal(body.devnetWallet.address, null);
    assert.equal(body.devnetWallet.balanceSol, null);
    assertNoSecrets(res.text, '/api/status');
  } finally {
    await s.close();
  }
});

test('dashboard: the decision card carries the structured fields the UI shows', async () => {
  const stateDir = tmpDir('lt-dash-card-');
  const calls: { url: string }[] = [];
  const fakeFetch = (async (url: unknown) => {
    calls.push({ url: String(url) });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        gasless: false,
        outAmount: '29132935344',
        priceImpactPct: '-0.010876562218546947',
        requestId: 'test-request',
        routePlan: [{ percent: 100, swapInfo: { ammKey: 'x', inputMint: 'So11111111111111111111111111111111111111112', label: 'Meteora DLMM', outAmount: '29132935344', outputMint: 'BB84mint11111111111111111111111111111111' } }],
        router: 'metis',
        transaction: null,
      }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  const fakeConnection = { getBalance: async () => 0 } as unknown as Connection;
  const svc = new DecisionService({
    connection: fakeConnection,
    devnetRpcUrl: 'https://api.devnet.solana.com',
    fetchFn: fakeFetch,
    keypairPath: undefined,
    repoRoot: tmpDir('lt-dash-repo-'),
    stateDir,
  });
  const outcome = await svc.decide({
    dangers: [],
    mint: 'BB84mint11111111111111111111111111111111',
    notChecked: ['holder concentration', 'holder growth'],
    opportunityConfidence: 45,
    opportunityScore: 55,
    preset: 'balanced',
    presetVerdict: { reason: 'Safety 80 >= 70, Opportunity 55 < 60', verdict: 'fail' },
    safetyConfidence: 42.9,
    safetyScore: 100,
    scoring: 'light',
    symbol: 'BB84',
  });
  const card = outcome.card;
  // The low-confidence guard fires (confidence < 50): never an allow.
  assert.equal(card.verdict, 'not_enough_data');
  // Structured fields — the UI renders these, never the note string.
  assert.equal(card.preset, 'balanced');
  assert.equal(card.symbol, 'BB84');
  assert.equal(card.mint, 'BB84mint11111111111111111111111111111111');
  assert.equal(card.safetyScore, 100);
  assert.equal(card.safetyConfidence, 42.9);
  assert.equal(card.opportunityScore, 55);
  assert.equal(card.opportunityConfidence, 45);
  assert.deepEqual(card.notChecked, ['holder concentration', 'holder growth']);
  assert.equal(card.scoring, 'light');
  assert.equal(card.configVersion, 'p3-v1/d1-v2');
  assert.equal(card.priceImpactLimitPct, 2);
  assert.ok(card.decidedAt.length > 0, 'the card carries its time');
  assert.ok(card.quote !== null, 'the quote is on the card');
  assert.equal(card.proofStatus, 'pending');
});

test('dashboard: the served static assets contain no secret values', async () => {
  const stateDir = tmpDir('lt-dash-');
  const s = await startServer(stateDir);
  try {
    for (const pathname of ['/', '/app.js', '/style.css']) {
      const res = await get(s.port, pathname);
      assert.equal(res.status, 200, `${pathname} serves`);
      assertNoSecrets(res.text, `served ${pathname}`);
    }
    // The new dashboard is the P6 UI, not the old one.
    const root = await get(s.port, '/');
    assert.match(root.text, /Guardian AI/);
    assert.ok(!root.text.includes('ILLUSTRATIVE SNAPSHOT'), 'the old illustrative banner is gone');
    assert.ok(!root.text.includes('Composite'), 'the single composite score is gone');
  } finally {
    await s.close();
  }
});

test('dashboard: the Caught-early hero is all-time, newest first, with an extreme-move note', async () => {
  // Owner decision (2026-12-05): the hero shows EVERY caught-early
  // row under the locked rules, newest first — no 24h window. The
  // header says "N caught early since <first flag date>". A peak
  // over 100x is shown with "verify: extreme move" (display only).
  const stateDir = tmpDir('lt-dash-');
  const s = await startServer(stateDir);
  try {
    const res = await get(s.port, '/app.js');
    assert.equal(res.status, 200);
    const js = res.text;
    // No 24h filter on the caught-early rows.
    assert.ok(!js.includes('24 * 3600 * 1000'), 'no 24h window on the hero');
    // All-time, newest first.
    assert.match(js, /before they doubled, since/, 'the header says since when');
    assert.match(js, /sort\(function \(a, b\) \{ return Date\.parse\(b\.ts\) - Date\.parse\(a\.ts\); \}\)/, 'newest first');
    assert.match(js, /windowStart/, 'the since-date comes from the backtest window');
    // Extreme peaks get the verify note, never hidden.
    assert.match(js, /peakMultiple > 100/, 'the extreme-peak threshold is 100x');
    assert.match(js, /unusually big, double-check/, 'the extreme-move note');
  } finally {
    await s.close();
  }
});
