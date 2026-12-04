/**
 * Guardian AI v2 — Compare tests (Stage E1, E-P1-1).
 *
 * Baseline: Technical Specification v1.4 §6.1, P0 Implementation
 * Plan v1.1 (Stage E1, AD-13, AD-17, AD-21), and Stage E
 * Implementation Plan §5.2 E-P1-1.
 *
 * All CoinGecko + RPC + Jupiter access goes through fakes — no
 * network is touched. History and the quota counter live in temp
 * dirs. The CLAUDIA dataset below is a LOCAL fake modeled on the
 * real Gate 3 fixture (see the CLAUDIA_DATASET notes) — never
 * present it as fetched live data.
 *
 * Proven here:
 * - compare() runs both analyses with the SAME window + parameters
 *   (same `now`, same amount/cluster/config; recorded + asserted).
 * - Invalid mint on either side is explicit (DATA BELUM CUKUP +
 *   NOT_A_MINT); the other side is still analyzed.
 * - Insufficient data (mcap null) is explicit (AD-01), not a
 *   success.
 * - Both tokens unqualified → the exact verdict "Belum ada satu
 *   pun yang layak dipantau"; no forced winner.
 * - Evidence differences come from actual data (liquidity,
 *   volume, momentum, risk, scoring, status).
 * - Quote evidence appears ONLY when a quote was actually taken
 *   (fake Jupiter); a nominal without quote opts yields AD-20 on
 *   both sides (inherited, not worked around).
 * - The CLI `compare` command (parse + run + --json + missing
 *   mintB + fixture labeling) via runCompareCommand.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PublicKey } from '@solana/web3.js';
import {
  buildDifferences,
  compare,
  compareVerdict,
  NO_QUALIFIED_VERDICT,
  qualifies,
  type CompareResult,
} from '../src/analysis/compare';
import { parseArgs, runCompareCommand } from '../src/analysis/cli';
import { loadAnalysisConfig } from '../src/analysis/config';
import { TOKEN_PROGRAM_ID } from '../src/analysis/allowlist';
import type { AccountInfoReader } from '../src/analysis/validate';
import {
  TEST_MINT,
  defaultHandler,
  fakeClient,
  holdersChartBody,
  ohlcvBody,
  poolsBody,
  randomAddress,
  tokenBody,
  topHoldersBody,
  validMintData,
  type FakePool,
} from './fake-coingecko';
import {
  GUARDIAN_WALLET_ADDRESS,
  makeOrderFetch,
  makeQuoteOrder,
  PLACEHOLDER_TAKER,
} from './fake-jupiter';

const NOW_MS = Date.parse('2026-12-03T13:00:00.000Z');
const NOW = new Date(NOW_MS);

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-compare-'));
}

function configPath(): string {
  return path.join(__dirname, '..', '..', 'config', 'analysis.json');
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

// The forbidden-takers list is read from WALLET_PUBLIC_KEY, which
// loadForbiddenTakers() requires when a quote is attempted. The
// quote test below needs it; set it file-wide like
// quote-integration.test.ts does (restored afterwards).
const PREV_WALLET_PUBLIC_KEY = process.env.WALLET_PUBLIC_KEY;
process.env.WALLET_PUBLIC_KEY = GUARDIAN_WALLET_ADDRESS;
after(() => {
  if (PREV_WALLET_PUBLIC_KEY === undefined) delete process.env.WALLET_PUBLIC_KEY;
  else process.env.WALLET_PUBLIC_KEY = PREV_WALLET_PUBLIC_KEY;
});

// =================================================================
// CLAUDIA fake dataset (exported for the offline demo driver).
// =================================================================

/** CLAUDIA mint (real, from the Gate 3 fixture state-demo/intelligence.json). */
export const CLAUDIA_MINT = '2j5SaS7xy776qCBpyPQbZjyQSAtKiFgrwjfErthnW2ZM';

/** CLAUDIA primary pool (real, from the Gate 3 fixture). */
export const CLAUDIA_PRIMARY_POOL = 'Fe7bpDYCs74GqiCUF14HwgUMToPKV1d9mDYVX5BTohFr';

/**
 * CLAUDIA dataset provenance — read before using it anywhere.
 *
 * Source: the REAL Gate 3 fixture record for CLAUDIA
 * (state-demo/intelligence.json, generatedAt 2026-12-02T13:31:06Z,
 * composite 88.6, advice INVESTIGATE, coverage 61.1%).
 *
 * REAL (copied verbatim from that fixture record): mint, name
 * "Claudia", symbol "CLAUDIA", priceUsd 0.01615234909,
 * marketCapUsd 15283545.0234612, totalReserveUsd 402759.43790887407,
 * volumeH24Usd 15887028.1260554, top10SumPct 20.1589, top1Pct
 * 4.4658, holderCount 18587, holderTrend7dPct 23.8,
 * uniqueTradersH24 13699, poolCreatedAt 2026-10-07T01:44:30Z,
 * poolCount 20, M evidence (h1 4.14%, h24 129.26%, candle up),
 * L evidence (reserve $402,759.438, mc/liq 37.9), H evidence,
 * primary pool address.
 *
 * SYNTHETIC (modeled — the snapshot retains no per-pool rows, no
 * holder list, and no OHLCV candles): the 5 individual pool rows
 * (reserves sum to the real total reserve 402,759; h1/h24 descend
 * from the real Pool-1 values 4.14% / 129.26%; volumes sum to the
 * real token volume; traders sum to the real total), the 10 holder
 * addresses + percentages (sum to the real top10 20.1589%), the
 * holders-chart points (end at the real holderCount 18587 with
 * the real 7d trend 23.8%), the OHLCV candle (close = real price,
 * close > open), and fdvUsd (set equal to the real mcap — the
 * snapshot retains mcap only; fdv is never used as an mcap
 * substitute per AD-01, so this choice cannot affect the status).
 *
 * The modeled data is consistent with the real aggregates by
 * construction, so the pipeline scores it near the real fixture
 * composite (88.6) — the tests below assert the ACTUAL pipeline
 * outputs on this dataset, and any drift from 88.6 would be a
 * modeling signal, not a target to tune toward.
 */
export const CLAUDIA_POOLS: FakePool[] = [
  { address: CLAUDIA_PRIMARY_POOL, reserveUsd: 220_000, h1: 4.14, h24: 129.26, volumeH24: 8_000_000, uniqueTradersH24: 6000, createdAt: '2026-10-07T01:44:30Z' },
  { address: 'ClauPool21111111111111111111111111111111111111', reserveUsd: 100_000, h1: 3.5, h24: 110.4, volumeH24: 4_000_000, uniqueTradersH24: 3500, createdAt: '2026-10-07T01:44:30Z' },
  { address: 'ClauPool31111111111111111111111111111111111111', reserveUsd: 50_000, h1: 2.8, h24: 90.2, volumeH24: 2_000_000, uniqueTradersH24: 2200, createdAt: '2026-10-07T01:44:30Z' },
  { address: 'ClauPool41111111111111111111111111111111111111', reserveUsd: 25_000, h1: 2.1, h24: 70.8, volumeH24: 1_200_000, uniqueTradersH24: 1200, createdAt: '2026-10-07T01:44:30Z' },
  { address: 'ClauPool51111111111111111111111111111111111111', reserveUsd: 7_759, h1: 1.4, h24: 50.5, volumeH24: 687_028.1260554, uniqueTradersH24: 799, createdAt: '2026-10-07T01:44:30Z' },
];

const CLAUDIA_HOLDERS = [
  { address: 'ClauHolder111111111111111111111111111111111', percentage: 4.4658 },
  { address: 'ClauHolder211111111111111111111111111111111', percentage: 2.8 },
  { address: 'ClauHolder311111111111111111111111111111111', percentage: 2.4 },
  { address: 'ClauHolder411111111111111111111111111111111', percentage: 2.1 },
  { address: 'ClauHolder511111111111111111111111111111111', percentage: 1.9 },
  { address: 'ClauHolder611111111111111111111111111111111', percentage: 1.7 },
  { address: 'ClauHolder711111111111111111111111111111111', percentage: 1.5 },
  { address: 'ClauHolder811111111111111111111111111111111', percentage: 1.3 },
  { address: 'ClauHolder911111111111111111111111111111111', percentage: 1.1 },
  { address: 'ClauHolder10111111111111111111111111111111', percentage: 0.8931 },
];

/** Handler for the CLAUDIA dataset (see provenance note above). */
export function claudiaHandler(path: string): unknown {
  if (path === `/onchain/networks/solana/tokens/${CLAUDIA_MINT}`) {
    return tokenBody({
      address: CLAUDIA_MINT,
      name: 'Claudia',
      symbol: 'CLAUDIA',
      priceUsd: 0.01615234909,
      marketCapUsd: 15283545.0234612,
      fdvUsd: 15283545.0234612,
      totalReserveUsd: 402759.43790887407,
      volumeH24: 15887028.1260554,
    });
  }
  if (path === `/onchain/networks/solana/tokens/${CLAUDIA_MINT}/pools`) return poolsBody(CLAUDIA_POOLS);
  if (path === `/onchain/networks/solana/tokens/${CLAUDIA_MINT}/top_holders`) {
    return topHoldersBody(CLAUDIA_HOLDERS);
  }
  if (path === `/onchain/networks/solana/tokens/${CLAUDIA_MINT}/holders_chart`) {
    return holdersChartBody([
      ['2026-11-26T00:00:00.000Z', 15015],
      ['2026-12-03T00:00:00.000Z', 18587],
    ]);
  }
  if (path === `/onchain/networks/solana/pools/${CLAUDIA_PRIMARY_POOL}/ohlcv/day`) {
    // Close = real CLAUDIA price, close > open (candle up, M evidence).
    return ohlcvBody([[1_765_000_000, 0.014, 0.017, 0.0135, 0.01615234909, 120_000]]);
  }
  return null;
}

/**
 * Fake RPC reader: the given mints are valid mint accounts; anything
 * else does not exist. Same 82-byte mint layout as
 * tests/fake-coingecko.ts validMintData().
 */
export function twoMintReader(mints: string[]): { reader: AccountInfoReader; calls: string[] } {
  const calls: string[] = [];
  const set = new Set(mints);
  const reader: AccountInfoReader = {
    getAccountInfo: async (pubkey: PublicKey) => {
      calls.push(pubkey.toBase58());
      if (!set.has(pubkey.toBase58())) return null;
      return {
        executable: false,
        lamports: 1,
        owner: new PublicKey(TOKEN_PROGRAM_ID),
        data: validMintData(),
        rentEpoch: 0,
      };
    },
  };
  return { reader, calls };
}

/** Combined handler: /key + SI (default) + CLAUDIA. */
function combinedHandler(path: string): unknown {
  if (path === '/key') {
    return { plan: 'Analyst', monthly_call_credit: 500_000, total_call_used: 100 };
  }
  return claudiaHandler(path) ?? defaultHandler(path);
}

function readHistory(dir: string): Record<string, unknown>[] {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  const out: Record<string, unknown>[] = [];
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf-8').trim().split('\n')) {
      if (line.length > 0) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

// =================================================================
// compare() tests
// =================================================================

test('compare: same window + same parameters (SI vs CLAUDIA)', async () => {
  const dir = tmpDir();
  const { client, calls } = fakeClient(combinedHandler);
  const { reader, calls: rpcCalls } = twoMintReader([TEST_MINT, CLAUDIA_MINT]);
  const config = loadAnalysisConfig(configPath());
  const r = await compare(TEST_MINT, CLAUDIA_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
    config,
  });
  // Same time window: one `now` → identical generatedAt on both sides.
  assert.equal(r.a.result.generatedAt, NOW.toISOString());
  assert.equal(r.b.result.generatedAt, NOW.toISOString());
  assert.equal(r.window.now, NOW.toISOString());
  assert.equal(r.window.momentumWindowH, 24);
  // Same parameters, recorded on the result (not hidden).
  assert.equal(r.amountUsdc, null);
  assert.equal(r.cluster, 'mainnet-beta');
  assert.equal(r.origin, 'fixture');
  // Both provenance arrays are fresh against the shared window.
  for (const side of [r.a, r.b]) {
    assert.ok(side.result.provenance.length >= 5, 'expected 5 fetched sources per side');
    for (const p of side.result.provenance) assert.equal(p.freshness, 'fresh');
  }
  // Both analyses recorded, both origin fixture.
  const recs = readHistory(dir);
  assert.equal(recs.length, 2);
  assert.deepEqual(recs.map((x) => x.mint).sort(), [TEST_MINT, CLAUDIA_MINT].sort());
  assert.ok(recs.every((x) => x.origin === 'fixture'));
  // 5 fake CoinGecko calls per mint (token, pools, holders, chart, ohlcv); no /key.
  assert.equal(calls.length, 10);
  assert.deepEqual(rpcCalls.sort(), [TEST_MINT, CLAUDIA_MINT].sort());
  // No nominal → no quote attempted on either side (nothing invented).
  assert.equal(r.a.quote.attempted, false);
  assert.equal(r.b.quote.attempted, false);
  assert.equal(r.a.quote.available, false);
  assert.equal(r.b.quote.available, false);
  assert.equal(r.a.quote.deviationBps, null);
  assert.equal(r.b.quote.deviationBps, null);
});

test('compare: invalid mint on side A is explicit, side B still analyzed', async () => {
  const dir = tmpDir();
  const bad = randomAddress();
  const { client, calls } = fakeClient(combinedHandler);
  const { reader } = twoMintReader([TEST_MINT, CLAUDIA_MINT]);
  const r = await compare(bad, TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
    config: loadAnalysisConfig(configPath()),
  });
  assert.equal(r.a.result.status, 'DATA BELUM CUKUP');
  assert.match(r.a.result.reasons[0], /NOT_A_MINT/);
  assert.equal(r.b.result.status, 'TUNGGU');
  assert.equal(r.verdict, NO_QUALIFIED_VERDICT);
  assert.deepEqual(r.qualified, []);
  // Invalid mint: 0 CoinGecko calls for side A (validation first).
  assert.equal(calls.length, 5);
  // Both outcomes recorded.
  assert.equal(readHistory(dir).length, 2);
});

test('compare: invalid mint on side B is explicit, side A still analyzed', async () => {
  const dir = tmpDir();
  const bad = randomAddress();
  const { client, calls } = fakeClient(combinedHandler);
  const { reader } = twoMintReader([TEST_MINT, CLAUDIA_MINT]);
  const r = await compare(TEST_MINT, bad, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
    config: loadAnalysisConfig(configPath()),
  });
  assert.equal(r.a.result.status, 'TUNGGU');
  assert.equal(r.b.result.status, 'DATA BELUM CUKUP');
  assert.match(r.b.result.reasons[0], /NOT_A_MINT/);
  assert.equal(r.verdict, NO_QUALIFIED_VERDICT);
  assert.equal(calls.length, 5);
});

test('compare: mcap null on one side → DATA BELUM CUKUP (AD-01), other side unaffected', async () => {
  const dir = tmpDir();
  const handler = (path: string): unknown => {
    if (path === '/key') {
      return { plan: 'Analyst', monthly_call_credit: 500_000, total_call_used: 100 };
    }
    if (path === `/onchain/networks/solana/tokens/${CLAUDIA_MINT}`) {
      return tokenBody({
        address: CLAUDIA_MINT,
        name: 'Claudia',
        symbol: 'CLAUDIA',
        priceUsd: 0.01615234909,
        marketCapUsd: null,
        totalReserveUsd: 402759.43790887407,
        volumeH24: 15887028.1260554,
      });
    }
    return claudiaHandler(path) ?? defaultHandler(path);
  };
  const { client } = fakeClient(handler);
  const { reader } = twoMintReader([TEST_MINT, CLAUDIA_MINT]);
  const r = await compare(TEST_MINT, CLAUDIA_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
    config: loadAnalysisConfig(configPath()),
  });
  assert.equal(r.a.result.status, 'TUNGGU');
  assert.equal(r.b.result.status, 'DATA BELUM CUKUP');
  assert.match(r.b.result.reasons[0], /AD-01/);
  assert.equal(r.verdict, NO_QUALIFIED_VERDICT);
  assert.deepEqual(r.qualified, []);
});

test('compare: both unqualified → exact verdict, no forced winner', async () => {
  const dir = tmpDir();
  const { client } = fakeClient(combinedHandler);
  const { reader } = twoMintReader([TEST_MINT, CLAUDIA_MINT]);
  const r = await compare(TEST_MINT, CLAUDIA_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
    config: loadAnalysisConfig(configPath()),
  });
  assert.equal(r.a.result.status, 'TUNGGU');
  assert.equal(r.b.result.status, 'TUNGGU');
  assert.deepEqual(r.qualified, []);
  assert.equal(r.verdict, 'Belum ada satu pun yang layak dipantau');
  assert.equal(r.verdict, NO_QUALIFIED_VERDICT);
});

test('compare: evidence differences come from actual data (SI vs CLAUDIA)', async () => {
  const dir = tmpDir();
  const { client } = fakeClient(combinedHandler);
  const { reader } = twoMintReader([TEST_MINT, CLAUDIA_MINT]);
  const r = await compare(TEST_MINT, CLAUDIA_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
    config: loadAnalysisConfig(configPath()),
  });
  const d = r.differences;
  // Volume: SI fake 500k vs CLAUDIA real Gate 3 fact 15,887,028.1260554.
  assert.equal(d.volume.aVolumeH24, 500_000);
  assert.equal(d.volume.bVolumeH24, 15887028.1260554);
  assert.ok((d.volume.delta as number) < 0);
  // Liquidity: combined pool liquidity = sum of the 5 analyzed pools.
  assert.equal(d.liquidity.aCombinedUsd, 363_000);
  assert.equal(d.liquidity.bCombinedUsd, 402_759);
  assert.equal(d.liquidity.aValidPools, 5);
  assert.equal(d.liquidity.bValidPools, 5);
  // Scoring: SI fake pins 89.1; CLAUDIA modeled data reproduces the
  // real Gate 3 composite 88.6 (M 85 / L 100 / H 79.8 on the real
  // aggregates) — a pipeline prediction, not a tuned target.
  assert.equal(d.scoring.aComposite, 89.1);
  assert.equal(d.scoring.bComposite, 88.6);
  assert.equal(d.scoring.aCoveragePct, 61.1);
  assert.equal(d.scoring.bCoveragePct, 61.1);
  // Market: real mcap facts from the Gate 3 fixture (SI fake mcap matches SI's real mcap).
  assert.equal(d.market.aMarketCap, 16_368_676);
  assert.equal(d.market.bMarketCap, 15283545.0234612);
  // Momentum unconfirmed on both sides (RO-02) — same reason, honestly shown.
  assert.equal(d.momentum.aConfirmed, false);
  assert.equal(d.momentum.bConfirmed, false);
  assert.match(d.momentum.aReason, /RO-02/);
  // Risk: both INVESTIGATE advice, different confidence bands may apply.
  assert.equal(d.risk.aAdvice, 'INVESTIGATE');
  assert.equal(d.risk.bAdvice, 'INVESTIGATE');
  // Statuses verbatim per side.
  assert.equal(d.status.aStatus, 'TUNGGU');
  assert.equal(d.status.bStatus, 'TUNGGU');
});

test('compare: quote with fake Jupiter → both sides show real quote evidence', async () => {
  const dir = tmpDir();
  const TAKER = PLACEHOLDER_TAKER.publicKey.toBase58();
  const { fetchFn, calls: jupiterCalls } = makeOrderFetch(makeQuoteOrder(TAKER, { outAmount: '10300000' }));
  const { client } = fakeClient(combinedHandler);
  const { reader } = twoMintReader([TEST_MINT, CLAUDIA_MINT]);
  const r = await compare(TEST_MINT, CLAUDIA_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
    config: loadAnalysisConfig(configPath()),
    amountUsdc: '5',
    quote: { taker: TAKER, fetchFn },
  });
  assert.equal(r.amountUsdc, '5');
  assert.equal(r.a.quote.attempted, true);
  assert.equal(r.b.quote.attempted, true);
  assert.equal(r.a.quote.available, true);
  assert.equal(r.b.quote.available, true);
  assert.equal(typeof r.a.quote.deviationBps, 'number');
  assert.equal(typeof r.b.quote.deviationBps, 'number');
  // Same fake order for both mints, different reference prices → the
  // deviations genuinely differ (SI ref 0.5 vs CLAUDIA ref 0.01615).
  assert.notEqual(r.a.quote.deviationBps, r.b.quote.deviationBps);
  // 2 /order calls (one per side), never /execute (the fake throws on it).
  assert.equal(jupiterCalls.filter((c) => c.url.includes('/order')).length, 2);
  assert.ok(jupiterCalls.every((c) => !c.url.includes('/execute')));
  // Stored records carry the quote metadata.
  const recs = readHistory(dir);
  assert.equal(recs.length, 2);
  for (const rec of recs) {
    const q = rec.quote as { deviationBps?: unknown } | undefined;
    assert.ok(q !== undefined && typeof q.deviationBps === 'number');
  }
});

test('compare: nominal without quote opts → both DATA BELUM CUKUP (AD-20)', async () => {
  const dir = tmpDir();
  const { client } = fakeClient(combinedHandler);
  const { reader } = twoMintReader([TEST_MINT, CLAUDIA_MINT]);
  const r = await compare(TEST_MINT, CLAUDIA_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
    config: loadAnalysisConfig(configPath()),
    amountUsdc: '5',
    // No quote opts: no taker configured (RO-08). AD-20 is inherited,
    // not worked around — this documents why the CLI passes no nominal
    // when no taker is configured.
  });
  assert.equal(r.a.result.status, 'DATA BELUM CUKUP');
  assert.equal(r.b.result.status, 'DATA BELUM CUKUP');
  assert.match(r.a.result.reasons[0], /AD-20/);
  assert.match(r.b.result.reasons[0], /AD-20/);
  assert.equal(r.a.quote.attempted, false);
  assert.equal(r.b.quote.attempted, false);
  assert.equal(r.verdict, NO_QUALIFIED_VERDICT);
});

test('compare: qualifies + compareVerdict across all statuses (pure)', () => {
  assert.equal(qualifies('LAYAK DIPANTAU'), true);
  assert.equal(qualifies('TUNGGU'), false);
  assert.equal(qualifies('SKIP'), false);
  assert.equal(qualifies('DATA BELUM CUKUP'), false);
  assert.equal(compareVerdict([]), 'Belum ada satu pun yang layak dipantau');
  assert.equal(compareVerdict(['MINT-A']), 'Layak dipantau: MINT-A');
  // Two qualifiers are both listed — never a forced single winner.
  assert.equal(compareVerdict(['MINT-A', 'MINT-B']), 'Layak dipantau: MINT-A, MINT-B');
});

test('compare: buildDifferences is pure (same inputs → same output)', async () => {
  const dir = tmpDir();
  const { client } = fakeClient(combinedHandler);
  const { reader } = twoMintReader([TEST_MINT, CLAUDIA_MINT]);
  const r = await compare(TEST_MINT, CLAUDIA_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
    config: loadAnalysisConfig(configPath()),
  });
  const again = buildDifferences(r.a.result, r.b.result);
  assert.deepEqual(again, r.differences);
});

// =================================================================
// CLI `compare` command tests
// =================================================================

test('cli: parseArgs parses compare command', () => {
  const a = parseArgs(['compare', TEST_MINT, CLAUDIA_MINT, '--amount-usdc', '100', '--json']);
  assert.equal(a.command, 'compare');
  assert.equal(a.mint, TEST_MINT);
  assert.equal(a.mintB, CLAUDIA_MINT);
  assert.equal(a.amountUsdc, '100');
  assert.equal(a.json, true);
  const b = parseArgs(['analyze', TEST_MINT]);
  assert.equal(b.command, 'analyze');
  assert.equal(b.mint, TEST_MINT);
  assert.equal(b.mintB, null);
  assert.equal(b.amountUsdc, null);
  assert.equal(b.json, false);
});

test('cli: compare returns 0 and prints verdict + both statuses', async () => {
  const dir = tmpDir();
  const { client } = fakeClient(combinedHandler);
  const { reader } = twoMintReader([TEST_MINT, CLAUDIA_MINT]);
  const { code, stdout } = await capture(() =>
    runCompareCommand(client, parseArgs(['compare', TEST_MINT, CLAUDIA_MINT]), {
      stateDir: path.join(dir, 'analysis'),
      quotaStorePath: path.join(dir, 'quota-counter.json'),
      configPath: configPath(),
      connection: reader,
      nowMs: NOW_MS,
      origin: 'fixture',
    }),
  );
  assert.equal(code, 0);
  assert.match(stdout, /Belum ada satu pun yang layak dipantau/);
  assert.match(stdout, /TUNGGU/);
  assert.match(stdout, new RegExp(TEST_MINT));
  assert.match(stdout, new RegExp(CLAUDIA_MINT));
  assert.match(stdout, /FIXTURE/);
  const recs = readHistory(path.join(dir, 'analysis'));
  assert.equal(recs.length, 2);
  assert.ok(recs.every((x) => x.origin === 'fixture'));
});

test('cli: compare --json prints a structured result', async () => {
  const dir = tmpDir();
  const { client } = fakeClient(combinedHandler);
  const { reader } = twoMintReader([TEST_MINT, CLAUDIA_MINT]);
  const { code, stdout } = await capture(() =>
    runCompareCommand(client, parseArgs(['compare', TEST_MINT, CLAUDIA_MINT, '--json']), {
      stateDir: path.join(dir, 'analysis'),
      quotaStorePath: path.join(dir, 'quota-counter.json'),
      configPath: configPath(),
      connection: reader,
      nowMs: NOW_MS,
      origin: 'fixture',
    }),
  );
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout) as CompareResult;
  assert.equal(parsed.verdict, 'Belum ada satu pun yang layak dipantau');
  assert.deepEqual(parsed.qualified, []);
  assert.equal(parsed.a.result.status, 'TUNGGU');
  assert.equal(parsed.b.result.status, 'TUNGGU');
  assert.equal(parsed.origin, 'fixture');
});

test('cli: compare missing mintB → exit 1', async () => {
  const { client } = fakeClient(combinedHandler);
  const { code, stderr } = await capture(() =>
    runCompareCommand(client, parseArgs(['compare', TEST_MINT]), {
      stateDir: tmpDir(),
      configPath: configPath(),
    }),
  );
  assert.equal(code, 1);
  assert.match(stderr, /FATAL/);
});

test('cli: compare without fixture origin defaults to live (never silent fixture)', async () => {
  const dir = tmpDir();
  const { client } = fakeClient(combinedHandler);
  const { reader } = twoMintReader([TEST_MINT, CLAUDIA_MINT]);
  const { code, stdout } = await capture(() =>
    runCompareCommand(client, parseArgs(['compare', TEST_MINT, CLAUDIA_MINT]), {
      stateDir: path.join(dir, 'analysis'),
      quotaStorePath: path.join(dir, 'quota-counter.json'),
      configPath: configPath(),
      connection: reader,
      nowMs: NOW_MS,
      // No origin override → default 'live'; the output must NOT
      // claim fixture.
      // History recording OFF: the fake analyses must not be
      // stored with the default 'live' label (P0-5b). The
      // default-origin assertions below are unaffected.
      recordHistory: false,
    }),
  );
  assert.equal(code, 0);
  assert.match(stdout, /origin: live/);
  assert.doesNotMatch(stdout, /FIXTURE DATA/);
  // Nothing stored: no fake record labeled 'live' exists anywhere.
  const analysisDir = path.join(dir, 'analysis');
  assert.deepEqual(fs.existsSync(analysisDir) ? fs.readdirSync(analysisDir) : [], []);
});
