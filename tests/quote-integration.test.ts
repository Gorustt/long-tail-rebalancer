/**
 * Guardian AI v2 — Stage C integration tests (I1–I9).
 *
 * Baseline: P0 Stage C Implementation Plan v1.2 §5.2.
 * All CoinGecko + RPC + Jupiter access goes through fakes — no
 * network is touched. History is written to a temp dir per test.
 *
 * NOTE on nominals: the plan's I1/I5 were written when
 * maxQuoteNominalUsdc was undecided (null) and named a nominal of
 * "100". The owner has since decided the bound is 5 USDC
 * ("5000000" raw), so a "100" nominal is now over-bound and the
 * quote is rejected before any request. These tests use "5" — the
 * maximum allowed nominal — which preserves each test's intent
 * (I5 still proves the raw string reaches quoteOnly without a
 * Number() conversion).
 *
 * The forbidden-takers list is read from WALLET_PUBLIC_KEY, which
 * this file sets to the guardian test address for its whole run
 * (restored afterwards).
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { analyzeToken } from '../src/analysis/analyze';
import { getMintDecimals } from '../src/analysis/validate';
import { DEFAULT_ANALYSIS_CONFIG } from '../src/analysis/config';
import { Cache } from '../src/analysis/cache';
import { QuotaGuard } from '../src/analysis/quota';
import { QuotaStore } from '../src/analysis/quota-store';
import { parseArgs, runAnalyzeCommand } from '../src/analysis/cli';
import { fetchToken } from '../src/intelligence/fetch';
import {
  TEST_MINT,
  defaultHandler,
  fakeClient,
  fakeMintReader,
  tokenBody,
} from './fake-coingecko';
import {
  PLACEHOLDER_TAKER,
  GUARDIAN_WALLET_ADDRESS,
  makeQuoteOrder,
  makeOrderFetch,
} from './fake-jupiter';

const TAKER = PLACEHOLDER_TAKER.publicKey.toBase58();
const NOW = new Date('2026-12-03T13:00:00.000Z');
const NOW_MS = NOW.getTime();

// The forbidden-takers list for every test in this file.
const PREV_WALLET_PUBLIC_KEY = process.env.WALLET_PUBLIC_KEY;
process.env.WALLET_PUBLIC_KEY = GUARDIAN_WALLET_ADDRESS;
after(() => {
  if (PREV_WALLET_PUBLIC_KEY === undefined) delete process.env.WALLET_PUBLIC_KEY;
  else process.env.WALLET_PUBLIC_KEY = PREV_WALLET_PUBLIC_KEY;
});

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-quote-int-'));
}

function readHistory(dir: string): Record<string, unknown>[] {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  const out: Record<string, unknown>[] = [];
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf-8').trim().split('\n')) {
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

function okGuard(dir: string): QuotaGuard {
  const store = new QuotaStore(path.join(dir, 'quota-counter.json'));
  return new QuotaGuard(async () => ({ used: 100, limit: 500_000 }), store);
}

/** Handler for the /key endpoint (quota guard) + the default dataset. */
function keyHandler(p: string): unknown {
  if (p === '/key') {
    return { plan: 'Analyst', monthly_call_credit: 500_000, total_call_used: 100 };
  }
  return defaultHandler(p);
}

/** Capture console.log / console.error output during a function. */
async function capture(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => {
    out.push(a.map(String).join(' '));
  };
  console.error = (...a: unknown[]) => {
    err.push(a.map(String).join(' '));
  };
  try {
    const code = await fn();
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

/** Write a temp analysis config with the placeholder taker. */
function tempConfigPath(dir: string): string {
  const file = path.join(dir, 'analysis.json');
  fs.writeFileSync(
    file,
    JSON.stringify({ ...DEFAULT_ANALYSIS_CONFIG, jupiterTaker: TAKER }, null, 2),
  );
  return file;
}

// --- I1: full path with quote ---

test('quote-integration I1: nominal + taker + fake Jupiter → status with quote, history has quote', async () => {
  const dir = tmpDir();
  const { client } = fakeClient(defaultHandler);
  const { reader } = fakeMintReader();
  // TEST_MINT decimals are 6 (fake mint account): 5 USDC at $0.50
  // buys 10 tokens; the fake quotes 10.3 tokens (+300 bps, not a
  // red flag), so the status is the Stage B outcome (TUNGGU on
  // RO-02) — now computed WITH the quote instead of AD-20.
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER, { outAmount: '10300000' }));
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    amountUsdc: '5',
    quote: { taker: TAKER, fetchFn },
    quotaGuard: okGuard(dir),
    stateDir: dir,
    now: NOW,
  });
  assert.equal(result.status, 'TUNGGU');
  assert.match(result.reasons[0], /RO-02/);
  assert.equal(result.liquidity.quoteLayer.status, 'pass');
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).searchParams.get('amount'), '5000000');
  const records = readHistory(dir);
  assert.equal(records.length, 1);
  assert.equal(records[0].runId, result.runId);
  const quote = records[0].quote as Record<string, unknown>;
  assert.equal(quote.deviationBps, 300);
  assert.equal(quote.referencePrice, 0.5);
  assert.equal(quote.quotePrice, 5 / 10.3);
  assert.equal(quote.inputAmount, 5);
  assert.equal(quote.deviationMode, 'absolute');
});

// --- I2: nominal without taker ---

test('quote-integration I2: nominal without taker → DATA BELUM CUKUP (AD-20), 0 Jupiter calls', async () => {
  const dir = tmpDir();
  const { client, calls } = fakeClient(defaultHandler);
  const { reader } = fakeMintReader();
  const { fetchFn, calls: jupiterCalls } = makeOrderFetch(makeQuoteOrder(TAKER));
  void fetchFn;
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    amountUsdc: '5',
    quotaGuard: okGuard(dir),
    stateDir: dir,
    now: NOW,
  });
  // Market data is still fetched (for the record), but the status
  // is DATA BELUM CUKUP because the quote is unavailable.
  assert.equal(calls.length, 5);
  assert.equal(result.status, 'DATA BELUM CUKUP');
  assert.match(result.reasons[0], /AD-20/);
  assert.equal(jupiterCalls.length, 0);
});

// --- I3: Jupiter fails ---

test('quote-integration I3: fake Jupiter 500 → DATA BELUM CUKUP (AD-20)', async () => {
  const dir = tmpDir();
  const { client } = fakeClient(defaultHandler);
  const { reader } = fakeMintReader();
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER), { failStatuses: [500, 500, 500] });
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    amountUsdc: '5',
    quote: { taker: TAKER, fetchFn },
    quotaGuard: okGuard(dir),
    stateDir: dir,
    now: NOW,
  });
  assert.equal(result.status, 'DATA BELUM CUKUP');
  assert.match(result.reasons[0], /AD-20/);
  assert.match(result.reasons[0], /quote/);
  assert.equal(calls.length, 3);
});

// --- I4: no nominal ---

test('quote-integration I4: no nominal → 0 Jupiter calls, Stage B market analysis', async () => {
  const dir = tmpDir();
  const { client } = fakeClient(defaultHandler);
  const { reader } = fakeMintReader();
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  void fetchFn;
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    quotaGuard: okGuard(dir),
    stateDir: dir,
    now: NOW,
  });
  assert.equal(calls.length, 0);
  assert.equal(result.status, 'TUNGGU');
  assert.equal(result.composite, 89.1);
});

// --- I5: CLI with nominal ---

test('quote-integration I5: CLI --amount-usdc 5 --json passes the string unchanged, exit 0', async () => {
  const dir = tmpDir();
  const stateDir = path.join(dir, 'analysis');
  const quotaStorePath = path.join(dir, 'quota-counter.json');
  const { client } = fakeClient(keyHandler);
  const { reader } = fakeMintReader();
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER, { outAmount: '10300000' }));
  const { code, stdout } = await capture(() =>
    runAnalyzeCommand(client, parseArgs(['analyze', TEST_MINT, '--amount-usdc', '5', '--json']), {
      stateDir,
      quotaStorePath,
      configPath: tempConfigPath(dir),
      connection: reader,
      nowMs: NOW_MS,
      jupiterFetchFn: fetchFn,
    }),
  );
  assert.equal(code, 0);
  // The /order query carries the nominal as raw units derived from
  // the STRING "5" — never through Number().
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).searchParams.get('amount'), '5000000');
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  assert.equal(parsed.status, 'TUNGGU');
  assert.ok(typeof parsed.runId === 'string' && parsed.runId.length > 0);
  const records = readHistory(stateDir);
  assert.equal(records.length, 1);
  assert.equal(records[0].runId, parsed.runId);
  assert.equal((records[0].quote as Record<string, unknown>).deviationBps, 300);
});

// --- I6: getMintDecimals ---

test('quote-integration I6: getMintDecimals — valid mint → 6; non-mint / RPC failure → null', async () => {
  const { reader } = fakeMintReader();
  assert.equal(await getMintDecimals(TEST_MINT, 'mainnet-beta', reader), 6);
  assert.equal(await getMintDecimals('11111111111111111111111111111111', 'mainnet-beta', reader), null);
  assert.equal(await getMintDecimals('not-an-address', 'mainnet-beta', reader), null);
  const failingReader = {
    getAccountInfo: async () => {
      throw new Error('fake RPC failure');
    },
  };
  assert.equal(await getMintDecimals(TEST_MINT, 'mainnet-beta', failingReader), null);
});

// --- I7: reference price null ---

test('quote-integration I7: price_usd null → DATA BELUM CUKUP (reference price missing, G-C4)', async () => {
  const dir = tmpDir();
  const handler = (p: string): unknown => {
    if (p === `/onchain/networks/solana/tokens/${TEST_MINT}`) {
      return tokenBody({ priceUsd: null });
    }
    return defaultHandler(p);
  };
  const { client } = fakeClient(handler);
  const { reader } = fakeMintReader();
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    amountUsdc: '5',
    quote: { taker: TAKER, fetchFn },
    quotaGuard: okGuard(dir),
    stateDir: dir,
    now: NOW,
  });
  assert.equal(result.status, 'DATA BELUM CUKUP');
  assert.match(result.reasons[0], /critical data missing/);
  assert.match(result.reasons[0], /reference price/);
  // The quote is not attempted when the reference is missing.
  assert.equal(calls.length, 0);
});

// --- I8: stale token freshness ---

test('quote-integration I8: stale token freshness → DATA BELUM CUKUP (criticalDataStale, G-C4)', async () => {
  const dir = tmpDir();
  const { client } = fakeClient(defaultHandler);
  const { reader } = fakeMintReader();
  // Seed the cache with a token entry fetched 6 minutes ago. The
  // entry is stored under the holder kind so the cache still serves
  // it as a fallback (1h holder limit) while the analysis freshness
  // rule for price data (5 min) marks it stale. The cache never
  // serves a price entry past its own 5-min limit, so this seeding
  // is the only way stale token data reaches the analysis — which
  // is exactly the G-C4 case under test.
  const cache = new Cache();
  const fetched = await fetchToken(client, TEST_MINT);
  const old = new Date(NOW.getTime() - 6 * 60_000).toISOString();
  cache.set(
    `/onchain/networks/solana/tokens/${TEST_MINT}`,
    { ...fetched, fetchedAt: old },
    'holder',
    new Date(old),
  );
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    cache,
    amountUsdc: '5',
    quote: { taker: TAKER, fetchFn },
    quotaGuard: okGuard(dir),
    stateDir: dir,
    now: NOW,
  });
  assert.equal(result.status, 'DATA BELUM CUKUP');
  assert.match(result.reasons[0], /critical data stale/);
  assert.equal(calls.length, 0);
});

// --- I9: CLI devnet cluster ---

test('quote-integration I9: CLI --cluster devnet → DATA BELUM CUKUP (INVALID_CLUSTER), 0 Jupiter calls', async () => {
  const dir = tmpDir();
  const stateDir = path.join(dir, 'analysis');
  const quotaStorePath = path.join(dir, 'quota-counter.json');
  const { client } = fakeClient(keyHandler);
  const { reader } = fakeMintReader();
  const { fetchFn, calls } = makeOrderFetch(makeQuoteOrder(TAKER));
  const { code, stdout } = await capture(() =>
    runAnalyzeCommand(
      client,
      parseArgs(['analyze', TEST_MINT, '--amount-usdc', '5', '--cluster', 'devnet', '--json']),
      {
        stateDir,
        quotaStorePath,
        configPath: tempConfigPath(dir),
        connection: reader,
        nowMs: NOW_MS,
        jupiterFetchFn: fetchFn,
      },
    ),
  );
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  assert.equal(parsed.status, 'DATA BELUM CUKUP');
  assert.match(String((parsed.reasons as string[])[0]), /AD-20/);
  assert.equal(calls.length, 0);
});
