/**
 * Guardian AI v2 — E2 Regression Baseline tests (Stage E2, E-P1-2).
 *
 * Baseline: Technical Specification v1.4 §13.1 (AD-26), P0
 * Implementation Plan v1.1 §13.1, Stage E Implementation Plan
 * §5.2 E-P1-2, and the E2 Preparation Report (PREPARATION
 * ACCEPTED WITH CLARIFICATIONS, 2026-12-04).
 *
 * What this file does:
 * - Loads the nine §13.1 cases from tests/analysis-baseline/
 *   (one JSON file per case: dataset + expected outcome, with
 *   explicit REAL / SYNTHETIC provenance).
 * - Runs every variant TWICE against the REAL analyzeToken
 *   pipeline (determinism as a harness property, owner decision
 *   G1) — same input, same conditions, fresh cache/quota/state
 *   per run — and asserts the two runs agree on status, reasons,
 *   and the relevant decision results (never runId/timestamp).
 * - Asserts status + reasons EXACTLY as derived from the AD rules
 *   in the JSON files (written before any pipeline run). A
 *   mismatch is a finding, never a reason to edit the JSON.
 * - Asserts the stored record for every run (P0-5b): runId,
 *   timestamp, origin 'fixture', status, reasons, and — where
 *   the case requires it — quote deviation or failureReason.
 * - Asserts the fake-transport evidence: the number of CoinGecko
 *   calls, the number of Jupiter /order calls, and that /execute
 *   is never called.
 *
 * What this file never does:
 * - No runtime file is touched (no src/*, no config/* change).
 * - No status logic is re-implemented in the harness: the
 *   expected outcomes come from the JSON files, and the status
 *   comes only from analyzeToken/decideStatus.
 * - No live request: CoinGecko, RPC, and Jupiter all go through
 *   fakes. The fake Jupiter throws on any /execute URL.
 * - No Compare test (owner decision G2 — E1 is FINAL ACCEPTED
 *   and has its own tests). No 10th case, no provider-staleness
 *   case (owner decision G4 — recorded as a separate gap).
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PublicKey } from '@solana/web3.js';
import { analyzeToken, type AnalysisResult } from '../src/analysis/analyze';
import { loadAnalysisConfig, type AnalysisConfig } from '../src/analysis/config';
import { Cache } from '../src/analysis/cache';
import { QuotaGuard } from '../src/analysis/quota';
import { QuotaStore } from '../src/analysis/quota-store';
import { TOKEN_PROGRAM_ID } from '../src/analysis/allowlist';
import type { AccountInfoReader } from '../src/analysis/validate';
import { CoinGeckoError } from '../src/intelligence/coingecko';
import {
  fetchHoldersChart,
  fetchPoolOhlcv,
  fetchToken,
  fetchTokenPools,
  fetchTopHolders,
} from '../src/intelligence/fetch';
import {
  fakeClient,
  holdersChartBody,
  ohlcvBody,
  poolsBody,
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
  type RecordedCall,
} from './fake-jupiter';
import type { FetchFn } from '../src/analysis/quote';

// Fixed window for every run (same as E1).
const NOW_MS = Date.parse('2026-12-03T13:00:00.000Z');
const NOW = new Date(NOW_MS);

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-baseline-'));
}

function baselineDir(): string {
  return path.join(__dirname, '..', '..', 'tests', 'analysis-baseline');
}

function configPath(): string {
  return path.join(__dirname, '..', '..', 'config', 'analysis.json');
}

// The forbidden-takers list is read from WALLET_PUBLIC_KEY, which
// loadForbiddenTakers() requires when a quote is attempted. Set it
// file-wide like tests/compare.test.ts does (restored afterwards).
const PREV_WALLET_PUBLIC_KEY = process.env.WALLET_PUBLIC_KEY;
process.env.WALLET_PUBLIC_KEY = GUARDIAN_WALLET_ADDRESS;
after(() => {
  if (PREV_WALLET_PUBLIC_KEY === undefined) delete process.env.WALLET_PUBLIC_KEY;
  else process.env.WALLET_PUBLIC_KEY = PREV_WALLET_PUBLIC_KEY;
});

// =================================================================
// Case file shapes (tests/analysis-baseline/case-*.json)
// =================================================================

interface CaseToken {
  name: string;
  symbol: string;
  priceUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  totalReserveUsd: number | null;
  volumeH24: number | null;
}

interface CaseDataset {
  mint: string;
  token?: CaseToken;
  pools?: FakePool[];
  holders?: { address: string; percentage: number }[];
  chart?: [string, number][];
  ohlcv?: [number, number, number, number, number, number][];
  failPaths?: Record<string, number>;
  client?: 'working' | 'failing';
  amountUsdc?: string;
  quote?: { outAmount?: string; failStatuses?: number[] };
  cacheSeed?: {
    tokenAgeMin: number;
    poolsAgeMin: number;
    holdersAgeMin: number;
    chartAgeMin: number;
    ohlcvAgeMin: number;
  };
  quota?: { used: number; limit: number };
  rpc?: { owner: string; ownerName?: string; data?: string };
}

interface CaseExpected {
  status: string;
  reasons: string[];
  composite?: number;
  recordQuoteDeviationBps?: number;
  recordFailureReason?: string;
  fakeCoinGeckoCalls: number;
  jupiterOrderCalls?: number;
  validPoolCount?: number;
  referencePrice?: number;
  momentumConfirmed?: boolean;
  liquidityBlocked?: boolean;
  liquidityAbsoluteStatus?: string;
  liquidityQuoteStatus?: string;
}

interface CaseVariant {
  id: string;
  dataset: CaseDataset;
  expected: CaseExpected;
}

interface CaseFile {
  id: string;
  title: string;
  specRef: string;
  adRules: string[];
  provenance: { label: string; basis: string; real: string[]; synthetic: string[] };
  variants: CaseVariant[];
}

function loadCase(id: string): CaseFile {
  const file = path.join(baselineDir(), `${id}.json`);
  assert.ok(fs.existsSync(file), `baseline case file missing: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf-8')) as CaseFile;
}

// =================================================================
// Harness: build the fakes for one variant
// =================================================================

/** CoinGecko handler serving one variant's dataset (never live). */
function handlerFor(d: CaseDataset): (path: string) => unknown {
  const mint = d.mint;
  return (path: string): unknown => {
    if (d.token && path === `/onchain/networks/solana/tokens/${mint}`) {
      return tokenBody({
        address: mint,
        name: d.token.name,
        symbol: d.token.symbol,
        priceUsd: d.token.priceUsd,
        marketCapUsd: d.token.marketCapUsd,
        fdvUsd: d.token.fdvUsd,
        totalReserveUsd: d.token.totalReserveUsd,
        volumeH24: d.token.volumeH24,
      });
    }
    if (d.pools && path === `/onchain/networks/solana/tokens/${mint}/pools`) {
      return poolsBody(d.pools);
    }
    if (d.holders && path === `/onchain/networks/solana/tokens/${mint}/top_holders`) {
      return topHoldersBody(d.holders);
    }
    if (d.chart && path === `/onchain/networks/solana/tokens/${mint}/holders_chart`) {
      return holdersChartBody(d.chart);
    }
    if (
      d.ohlcv &&
      path.startsWith('/onchain/networks/solana/pools/') &&
      path.endsWith('/ohlcv/day')
    ) {
      return ohlcvBody(d.ohlcv);
    }
    return null;
  };
}

/**
 * Fake RPC reader. For a variant with `rpc`, the input mint's
 * account is owned by the given program (case 9). Otherwise the
 * input mint is a valid SPL Token mint account (82 bytes,
 * decimals 6) — the same layout as tests/fake-coingecko.ts.
 */
function readerFor(d: CaseDataset): { reader: AccountInfoReader; calls: string[] } {
  const calls: string[] = [];
  const reader: AccountInfoReader = {
    getAccountInfo: async (pubkey: PublicKey) => {
      calls.push(pubkey.toBase58());
      if (pubkey.toBase58() !== d.mint) return null;
      if (d.rpc) {
        return {
          executable: false,
          lamports: 1,
          owner: new PublicKey(d.rpc.owner),
          data: Buffer.alloc(0),
          rentEpoch: 0,
        };
      }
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

/**
 * Seed the cache for one variant. The seed VALUES are built through
 * the real intelligence fetchers against a separate setup client
 * (its calls are never counted), then re-stamped to the JSON ages
 * — so the cached data is the pipeline's own transformation of
 * the case dataset, at exactly the ages the case specifies.
 */
async function seedCache(d: CaseDataset, cache: Cache): Promise<void> {
  if (!d.cacheSeed) return;
  const mint = d.mint;
  const { client: setupClient } = fakeClient(handlerFor(d));
  const aged = (min: number): string => new Date(NOW_MS - min * 60_000).toISOString();
  const tokenSrc = `/onchain/networks/solana/tokens/${mint}`;
  const poolsSrc = `/onchain/networks/solana/tokens/${mint}/pools`;
  const holdersSrc = `/onchain/networks/solana/tokens/${mint}/top_holders`;
  const chartSrc = `/onchain/networks/solana/tokens/${mint}/holders_chart`;
  const token = await fetchToken(setupClient, mint);
  cache.set(tokenSrc, { ...token, fetchedAt: aged(d.cacheSeed.tokenAgeMin) }, 'price', new Date(aged(d.cacheSeed.tokenAgeMin)));
  const pools = await fetchTokenPools(setupClient, mint);
  cache.set(poolsSrc, { ...pools, fetchedAt: aged(d.cacheSeed.poolsAgeMin) }, 'pool', new Date(aged(d.cacheSeed.poolsAgeMin)));
  const holders = await fetchTopHolders(setupClient, mint);
  cache.set(holdersSrc, { ...holders, fetchedAt: aged(d.cacheSeed.holdersAgeMin) }, 'holder', new Date(aged(d.cacheSeed.holdersAgeMin)));
  const chart = await fetchHoldersChart(setupClient, mint, 7);
  cache.set(chartSrc, { ...chart, fetchedAt: aged(d.cacheSeed.chartAgeMin) }, 'holder', new Date(aged(d.cacheSeed.chartAgeMin)));
  const largest = [...pools.data].sort((a, b) => (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0))[0];
  if (largest?.address) {
    const ohlcv = await fetchPoolOhlcv(setupClient, largest.address);
    const ohlcvSrc = `/onchain/networks/solana/pools/${largest.address}/ohlcv/day`;
    cache.set(ohlcvSrc, { ...ohlcv, fetchedAt: aged(d.cacheSeed.ohlcvAgeMin) }, 'ohlcv', new Date(aged(d.cacheSeed.ohlcvAgeMin)));
  }
}

function guardFor(d: CaseDataset, dir: string): QuotaGuard | undefined {
  if (!d.quota) return undefined;
  const store = new QuotaStore(path.join(dir, 'quota-counter.json'));
  const { used, limit } = d.quota;
  return new QuotaGuard(async () => ({ used, limit }), store);
}

function readHistory(dir: string): Record<string, unknown>[] {
  if (!fs.existsSync(dir)) return [];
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
// One run of one variant (fresh state every time)
// =================================================================

interface RunOutcome {
  result: AnalysisResult;
  coinGeckoCalls: number;
  jupiterCalls: RecordedCall[];
  records: Record<string, unknown>[];
  record: Record<string, unknown> | undefined;
}

async function runVariant(
  v: CaseVariant,
  config: AnalysisConfig,
): Promise<RunOutcome> {
  const d = v.dataset;
  const dir = tmpDir();
  const stateDir = path.join(dir, 'analysis');
  const { client, calls } =
    d.client === 'failing'
      ? fakeClient(() => {
          throw new CoinGeckoError('modeled CoinGecko outage', 500);
        })
      : fakeClient(
          handlerFor(d),
          d.failPaths ? { failPaths: new Map(Object.entries(d.failPaths)) } : {},
        );
  const { reader } = readerFor(d);
  const cache = new Cache();
  await seedCache(d, cache);
  const quotaGuard = guardFor(d, dir);
  let jupiterCalls: RecordedCall[] = [];
  let quote: { taker: string; fetchFn: FetchFn } | undefined;
  if (d.quote) {
    const taker = PLACEHOLDER_TAKER.publicKey.toBase58();
    if (d.quote.outAmount !== undefined) {
      const f = makeOrderFetch(makeQuoteOrder(taker, { outAmount: d.quote.outAmount }));
      jupiterCalls = f.calls;
      quote = { taker, fetchFn: f.fetchFn };
    } else if (d.quote.failStatuses !== undefined) {
      const f = makeOrderFetch(makeQuoteOrder(taker), { failStatuses: d.quote.failStatuses });
      jupiterCalls = f.calls;
      quote = { taker, fetchFn: f.fetchFn };
    }
  }
  const callsBefore = calls.length;
  const result = await analyzeToken(d.mint, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir,
    now: NOW,
    config,
    cache,
    ...(quotaGuard ? { quotaGuard } : {}),
    ...(d.amountUsdc !== undefined ? { amountUsdc: d.amountUsdc } : {}),
    ...(quote ? { quote } : {}),
  });
  const records = readHistory(stateDir);
  return {
    result,
    coinGeckoCalls: calls.length - callsBefore,
    jupiterCalls,
    records,
    record: records.find((r) => r.runId === result.runId),
  };
}

// =================================================================
// Assertions against the AD-derived expected outcome
// =================================================================

function assertOutcome(c: CaseFile, v: CaseVariant, o: RunOutcome): void {
  const e = v.expected;
  const r = o.result;
  const tag = `${c.id}/${v.id}`;
  assert.equal(r.status, e.status, `${tag}: status`);
  assert.deepEqual(r.reasons, e.reasons, `${tag}: reasons`);
  assert.equal(o.coinGeckoCalls, e.fakeCoinGeckoCalls, `${tag}: fake CoinGecko calls`);
  assert.equal(
    o.jupiterCalls.filter((x) => x.url.includes('/order')).length,
    e.jupiterOrderCalls ?? 0,
    `${tag}: Jupiter /order calls`,
  );
  assert.ok(
    o.jupiterCalls.every((x) => !x.url.includes('/execute')),
    `${tag}: /execute must never be called`,
  );
  if (e.composite !== undefined) {
    assert.equal(r.composite, e.composite, `${tag}: composite (dataset integrity)`);
  }
  if (e.validPoolCount !== undefined) {
    assert.equal(r.poolTable.validPoolCount, e.validPoolCount, `${tag}: validPoolCount`);
  }
  if (e.referencePrice !== undefined) {
    assert.equal(r.referencePrice, e.referencePrice, `${tag}: referencePrice (cached data served)`);
  }
  if (e.momentumConfirmed !== undefined) {
    assert.equal(r.momentum.confirmed, e.momentumConfirmed, `${tag}: momentum.confirmed`);
  }
  if (e.liquidityBlocked !== undefined) {
    assert.equal(r.liquidity.layakDipantauBlocked, e.liquidityBlocked, `${tag}: liquidity.layakDipantauBlocked`);
  }
  if (e.liquidityAbsoluteStatus !== undefined) {
    assert.equal(r.liquidity.absoluteLayer.status, e.liquidityAbsoluteStatus, `${tag}: liquidity.absoluteLayer.status`);
  }
  if (e.liquidityQuoteStatus !== undefined) {
    assert.equal(r.liquidity.quoteLayer.status, e.liquidityQuoteStatus, `${tag}: liquidity.quoteLayer.status`);
  }
  // Exactly one analysis → exactly one stored record.
  assert.equal(o.records.length, 1, `${tag}: exactly one record must be stored`);
  assert.ok(o.record !== undefined, `${tag}: a record must be stored for runId ${r.runId}`);
  const rec = o.record as Record<string, unknown>;
  assert.equal(rec.origin, 'fixture', `${tag}: record origin`);
  assert.equal(rec.status, e.status, `${tag}: record status`);
  assert.deepEqual(rec.reasons, e.reasons, `${tag}: record reasons`);
  assert.equal(rec.mint, v.dataset.mint, `${tag}: record mint`);
  assert.equal(rec.timestamp, NOW.toISOString(), `${tag}: record timestamp`);
  assert.equal(rec.runId, r.runId, `${tag}: record runId`);
  if (e.recordQuoteDeviationBps !== undefined) {
    const q = rec.quote as { deviationBps?: unknown } | undefined;
    assert.ok(q !== undefined, `${tag}: record must carry quote metadata`);
    assert.equal(q.deviationBps, e.recordQuoteDeviationBps, `${tag}: record quote.deviationBps`);
  }
  if (e.recordFailureReason !== undefined) {
    assert.equal(rec.failureReason, e.recordFailureReason, `${tag}: record failureReason`);
  }
  // No fake record may ever be stored with the 'live' label (P0-5b).
  assert.ok(
    o.records.every((x) => x.origin === 'fixture'),
    `${tag}: every stored record must be origin fixture`,
  );
}

/**
 * The decision snapshot for the determinism check (owner decision
 * G1): status, reasons, and the relevant decision results. runId
 * and timestamps are deliberately EXCLUDED — two separate runs
 * must agree on the decision, not on their identifiers.
 */
function decisionSnapshot(o: RunOutcome): unknown {
  const r = o.result;
  const q = o.record?.quote as { deviationBps?: unknown } | undefined;
  return {
    status: r.status,
    reasons: r.reasons,
    composite: r.composite,
    coveragePct: r.coveragePct,
    referencePrice: r.referencePrice,
    marketCap: r.marketCap,
    momentum: {
      confirmed: r.momentum.confirmed,
      reason: r.momentum.reason,
      poolsCounted: r.momentum.poolsCounted,
      poolsRising: r.momentum.poolsRising,
      thinRisingExcluded: r.momentum.thinRisingExcluded,
    },
    liquidity: {
      layakDipantauBlocked: r.liquidity.layakDipantauBlocked,
      absoluteLayer: r.liquidity.absoluteLayer.status,
      quoteLayer: r.liquidity.quoteLayer.status,
    },
    validPoolCount: r.poolTable.validPoolCount,
    quoteDeviationBps: q?.deviationBps ?? null,
  };
}

// =================================================================
// Baseline structure: all nine cases load, with provenance
// =================================================================

const CASE_IDS = [
  'case-01',
  'case-02',
  'case-03',
  'case-04',
  'case-05',
  'case-06',
  'case-07',
  'case-08',
  'case-09',
];

test('baseline: all nine §13.1 case files load with provenance + expected outcomes', () => {
  const config = loadAnalysisConfig(configPath());
  // The baseline runs against the PRODUCTION config: RO-01 and
  // RO-02 undecided, absolute deviation mode, 300 bps threshold.
  assert.equal(config.absoluteLiquidityThresholdUsd, null, 'RO-01 threshold must be null in production config');
  assert.equal(config.momentum.poolScope, null, 'RO-02 poolScope must be null in production config');
  assert.equal(config.momentum.minChangePct, null, 'RO-02 minChangePct must be null in production config');
  assert.equal(config.deviationMode, 'absolute', 'deviationMode must be absolute (RO-03 decided)');
  assert.equal(config.quoteDeviationBps, 300, 'quoteDeviationBps must be 300');
  assert.equal(config.minPools, 3, 'minPools must be 3 (AD-18)');
  for (const id of CASE_IDS) {
    const c = loadCase(id);
    assert.equal(c.id, id, `${id}: file id must match its filename`);
    assert.ok(c.title.length > 0, `${id}: title required`);
    assert.ok(c.specRef.startsWith('v1.4 §13.1'), `${id}: specRef must cite v1.4 §13.1`);
    assert.ok(c.adRules.length > 0, `${id}: at least one AD rule required`);
    assert.ok(
      ['REAL', 'SYNTHETIC', 'MIXED'].includes(c.provenance.label),
      `${id}: provenance label must be REAL, SYNTHETIC, or MIXED`,
    );
    assert.ok(c.provenance.basis.length > 0, `${id}: provenance basis required`);
    assert.ok(c.variants.length >= 1, `${id}: at least one variant required`);
    for (const v of c.variants) {
      assert.ok(v.expected.status.length > 0, `${id}/${v.id}: expected status required`);
      assert.ok(v.expected.reasons.length > 0, `${id}/${v.id}: expected reasons required`);
      assert.ok(
        Number.isInteger(v.expected.fakeCoinGeckoCalls) && v.expected.fakeCoinGeckoCalls >= 0,
        `${id}/${v.id}: fakeCoinGeckoCalls must be a non-negative integer`,
      );
    }
  }
});

// =================================================================
// The nine cases — each variant run twice (determinism, G1)
// =================================================================

for (const id of CASE_IDS) {
  test(`baseline ${id}: ${loadCase(id).title}`, async () => {
    const c = loadCase(id);
    const config = loadAnalysisConfig(configPath());
    for (const v of c.variants) {
      const first = await runVariant(v, config);
      assertOutcome(c, v, first);
      const second = await runVariant(v, config);
      assertOutcome(c, v, second);
      // Determinism (G1): same input + same conditions → the same
      // decision. runId/timestamp are excluded by design.
      assert.deepEqual(
        decisionSnapshot(second),
        decisionSnapshot(first),
        `${c.id}/${v.id}: determinism — second run must decide identically to the first`,
      );
      // Two genuinely separate runs, not the same object twice.
      assert.notEqual(
        first.result.runId,
        second.result.runId,
        `${c.id}/${v.id}: the two runs must have different runIds`,
      );
    }
  });
}
