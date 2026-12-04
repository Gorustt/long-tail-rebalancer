/**
 * Gate 2 — Radar ↔ History integration tests.
 *
 * All tests use a stub transport (no live network, no API key) and a
 * temp history dir. The stub adds a small delay per call so the
 * per-source fetch times are provably distinct from the cycle start.
 * Test 2 (provenance) additionally uses a deterministic clock (F-10):
 * each `new Date()` call returns a monotonically increasing counter,
 * so the distinctness/order proof does not depend on real-time delays
 * collapsing under parallel load.
 *
 * Covers the Gate 2 verification list: observation/score/cycle stored;
 * provenance timestamps are real fetch times; one token failing does
 * not corrupt the others; complete/partial/failed semantics; payload
 * count + hash; retry does not duplicate; lock guard; history:check;
 * history readable after a cycle; no formula change (scores stored
 * equal the scores the radar computed).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CoinGeckoClient, CoinGeckoTransport } from '../src/intelligence/coingecko';
import { runRadar, buildCyclePayload } from '../src/intelligence/radar';
import { runRadarCommand, parseArgs, generateRunId } from '../src/intelligence/cli';
import { validateSnapshot } from '../src/intelligence/snapshot';
import { RadarSnapshot } from '../src/intelligence/types';
import {
  runCycle,
  retryCycle,
  findCycle,
  writeStaging,
  resolveHistoryDir,
  historyCheck,
  readDeltaMObservations,
  HISTORY_CHAIN_ID,
  LOCK_GUARD_ENV,
} from '../src/intelligence/history';

const MINT_GOOD = 'GoodMint1111111111111111111111111111111111111';
const MINT_BAD = 'BadMint11111111111111111111111111111111111111';
const POOL_GOOD = 'PoolGood1111111111111111111111111111111111';
const POOL_BAD = 'PoolBad11111111111111111111111111111111111';

// F-5: distinct delay per endpoint so each call's receipt time is
// provably its own (not a single shared timestamp). Delays are
// staggered so sequentially-called endpoints complete in time order:
// discovery (5ms) → token (10ms) → pools (20ms) → top_holders (30ms)
// → holders_chart (40ms) → ohlcv (50ms, sequential after the rest).
function delayFor(p: string): number {
  if (p === '/ping') return 2;
  if (p === '/onchain/networks/solana/trending_pools') return 5;
  if (p.includes('/ohlcv/')) return 50;
  if (p.endsWith('/top_holders')) return 30;
  if (p.endsWith('/holders_chart')) return 40;
  if (p.endsWith('/pools')) return 20;
  if (p.includes('/tokens/')) return 10;
  return 10;
}

// The stub delays each call by its endpoint's delay (F-5) so every
// fetchedAt is provably distinct per call and after the cycle start.
class StubTransport implements CoinGeckoTransport {
  constructor(private readonly routes: Map<string, unknown>) {}
  async get(p: string): Promise<{ status: number; body: unknown }> {
    await new Promise((r) => setTimeout(r, delayFor(p)));
    const body = this.routes.get(p);
    if (body === undefined) throw new Error(`stub: no route for ${p}`);
    return { status: 200, body };
  }
}

// F-10: deterministic clock for the provenance test.
// The production code captures `new Date().toISOString()` after each
// API call. Under parallel load the real-time stub delays (10–50ms)
// can collapse — several setTimeout callbacks fire in the same
// millisecond — so the distinctness assertion failed intermittently
// (observed: 4 identical timestamps, Set size 2).
// This helper replaces the global Date (only for the duration of one
// test) with a version whose no-arg construction and Date.now()
// return a monotonically increasing millisecond counter. A Date built
// WITH arguments behaves exactly like the real Date. The production
// code is NOT changed: it still calls `new Date()` per API call; the
// test only controls what that call returns. The distinctness proof
// is preserved — if the implementation used one shared timestamp for
// all five entries, all five would carry the same counter value and
// the assertion would still fail. The order proof is preserved too:
// the counter is assigned in call order, and the stub delays order
// the parallel fetches (token → pools → holders → chart).
function installDeterministicDate(startMs: number): () => void {
  const RealDate = globalThis.Date;
  let tick = startMs;
  class FakeDate extends RealDate {
    constructor(...args: any[]) {
      if (args.length === 0) {
        super(tick);
        tick += 1;
      } else {
        // Build a real Date from the same args and copy its time
        // (avoids spreading into super, which the Date overloads
        // reject under this tsconfig).
        super(Reflect.construct(RealDate, args).getTime());
      }
    }
    static now(): number {
      const value = tick;
      tick += 1;
      return value;
    }
  }
  globalThis.Date = FakeDate as unknown as typeof RealDate;
  return () => {
    globalThis.Date = RealDate;
  };
}

function poolAttrs(o: Record<string, unknown>): Record<string, unknown> {
  return o;
}

function stubRoutes(nowMs: number, opts: { badAllFail?: boolean; goodPoolsFail?: boolean } = {}): Map<string, unknown> {
  const poolCreated = new Date(nowMs - 10 * 86_400_000).toISOString(); // 10 days ago
  const routes = new Map<string, unknown>();
  // runRadarCommand pings before the radar runs (connectivity check).
  routes.set('/ping', { gecko_says: '(V3) To the Moon!' });
  const goodPool = poolAttrs({
    address: POOL_GOOD, name: 'GOOD / SOL', pool_created_at: poolCreated,
    reserve_in_usd: 100_000, market_cap_usd: 1_000_000, fdv_usd: 1_000_000,
    price_change_percentage: { h1: '5', h24: '20' },
    volume_usd: { h24: 500_000 },
    transactions: { h24: { buys: 500, sells: 400, unique_traders: 500 } },
  });
  const badPool = poolAttrs({
    address: POOL_BAD, name: 'BAD / SOL', pool_created_at: poolCreated,
    reserve_in_usd: 5_000, market_cap_usd: 60_000, fdv_usd: 60_000,
    price_change_percentage: { h1: '1', h24: '5' },
    volume_usd: { h24: 6_000 },
    transactions: { h24: { buys: 50, sells: 40, unique_traders: 30 } },
  });
  routes.set('/onchain/networks/solana/trending_pools', {
    data: [
      { id: 'solana_pool0', type: 'pool', attributes: goodPool, relationships: { base_token: { data: { id: `solana_${MINT_GOOD}`, type: 'token' } } } },
      { id: 'solana_pool1', type: 'pool', attributes: badPool, relationships: { base_token: { data: { id: `solana_${MINT_BAD}`, type: 'token' } } } },
    ],
    included: [
      { id: `solana_${MINT_GOOD}`, type: 'token', attributes: { address: MINT_GOOD, name: 'GOOD Token', symbol: 'GOOD' } },
      { id: `solana_${MINT_BAD}`, type: 'token', attributes: { address: MINT_BAD, name: 'BAD Token', symbol: 'BAD' } },
    ],
  });
  // GOOD token detail (always present).
  routes.set(`/onchain/networks/solana/tokens/${MINT_GOOD}`, {
    data: { id: `solana_${MINT_GOOD}`, type: 'token', attributes: {
      address: MINT_GOOD, name: 'GOOD Token', symbol: 'GOOD', price_usd: 0.01,
      fdv_usd: 1_000_000, market_cap_usd: 1_000_000, total_reserve_in_usd: 100_000,
      volume_usd: { h24: '500000' },
    } },
  });
  // BAD per-token routes: omitted entirely when badAllFail (every BAD
  // fetch fails, so the token is screened out on its fetch errors).
  if (!opts.badAllFail) {
    routes.set(`/onchain/networks/solana/tokens/${MINT_BAD}`, {
      data: { id: `solana_${MINT_BAD}`, type: 'token', attributes: {
        address: MINT_BAD, name: 'BAD Token', symbol: 'BAD', price_usd: 0.0002,
        fdv_usd: 70_000, market_cap_usd: 60_000, total_reserve_in_usd: 5_000,
        volume_usd: { h24: '6000' },
      } },
    });
  }
  // GOOD pools route: omitted when goodPoolsFail (F-2) — the pools
  // fetch fails, so the discovery pool is used as the fallback.
  if (!opts.goodPoolsFail) {
    routes.set(`/onchain/networks/solana/tokens/${MINT_GOOD}/pools`, {
      data: [{ id: 'solana_pool0', type: 'pool', attributes: goodPool, relationships: {} }],
    });
  }
  if (!opts.badAllFail) {
    routes.set(`/onchain/networks/solana/tokens/${MINT_BAD}/pools`, {
      data: [{ id: 'solana_pool1', type: 'pool', attributes: badPool, relationships: {} }],
    });
  }
  const holders = (pcts: number[]): Record<string, unknown> => ({
    data: { id: 'x', type: 'top_holder', attributes: {
      last_updated_at: '2026-12-02T10:10:36.211Z',
      holders: pcts.map((p, i) => ({
        rank: i + 1, address: `Holder${i + 1}1111111111111111111111111111111111`,
        label: null, amount: '1000000', percentage: String(p), value: '1000',
      })),
    } },
  });
  routes.set(`/onchain/networks/solana/tokens/${MINT_GOOD}/top_holders`, holders([8, 4, 3, 2, 1, 0.8, 0.5, 0.4, 0.2, 0.1]));
  const chart = (points: [string, number][]): Record<string, unknown> => ({
    data: { id: 'x', type: 'token_holders_snapshot', attributes: { token_holders_list: points }, meta: { token: 'x' } },
  });
  routes.set(`/onchain/networks/solana/tokens/${MINT_GOOD}/holders_chart`, chart([['2026-11-25T00:00:00Z', 1_000], ['2026-12-02T00:00:00Z', 1_100]]));
  const ohlcv = (candles: number[][]): Record<string, unknown> => ({
    data: { id: 'x', type: 'ohlcv_request_response', attributes: { ohlcv_list: candles }, meta: {} },
  });
  routes.set(`/onchain/networks/solana/pools/${POOL_GOOD}/ohlcv/day`, ohlcv([[1796169600, 0.009, 0.011, 0.008, 0.01, 100_000]]));
  // P2-4: latest trades, one page per token (the Opportunity inputs).
  const trades = (): Record<string, unknown> => {
    const trade = (i: number, kind: 'buy' | 'sell', wallet: string, vol: string): Record<string, unknown> => ({
      id: `solana_1_${i}`,
      type: 'trade',
      attributes: {
        block_number: 1000 + i,
        block_timestamp: '2026-12-02T10:00:00Z',
        tx_hash: `hash${i}`,
        tx_from_address: wallet,
        kind,
        from_token_address: 'So11111111111111111111111111111111111111112',
        to_token_address: 'TokenMint11111111111111111111111111111111',
        from_token_amount: '1',
        to_token_amount: '100',
        price_from_in_usd: '64',
        price_to_in_usd: '0.001',
        volume_in_usd: vol,
      },
    });
    return {
      data: [
        trade(1, 'buy', 'BuyerA111111111111111111111111111111111', '10'),
        trade(2, 'buy', 'BuyerB111111111111111111111111111111111', '20'),
        trade(3, 'buy', 'BuyerC111111111111111111111111111111111', '30'),
        trade(4, 'sell', 'SellerD11111111111111111111111111111111', '5'),
      ],
    };
  };
  routes.set(`/onchain/networks/solana/pools/${POOL_GOOD}/trades`, trades());
  if (!opts.badAllFail) {
    routes.set(`/onchain/networks/solana/pools/${POOL_BAD}/trades`, trades());
  }
  if (!opts.badAllFail) {
    routes.set(`/onchain/networks/solana/tokens/${MINT_BAD}/top_holders`, holders([15, 5, 4, 3, 2, 1, 0.5, 0.5, 0.3, 0.2]));
    routes.set(`/onchain/networks/solana/tokens/${MINT_BAD}/holders_chart`, chart([['2026-11-25T00:00:00Z', 5_000], ['2026-12-02T00:00:00Z', 4_600]]));
    routes.set(`/onchain/networks/solana/pools/${POOL_BAD}/ohlcv/day`, ohlcv([[1796169600, 0.0002, 0.0003, 0.0001, 0.00025, 10_000]]));
  }
  return routes;
}

function tmpState(): { dir: string; historyDir: string; snapshotPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-history-'));
  const historyDir = path.join(dir, 'state', 'history');
  const snapshotPath = path.join(dir, 'state', 'intelligence.json');
  return { dir, historyDir, snapshotPath };
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Sets the lock guard for the duration of the test; returns a restore fn. */
function withGuard(): () => void {
  const prev = process.env[LOCK_GUARD_ENV];
  process.env[LOCK_GUARD_ENV] = 'cycle';
  return () => {
    if (prev === undefined) delete process.env[LOCK_GUARD_ENV];
    else process.env[LOCK_GUARD_ENV] = prev;
  };
}

// ------------------------------------------------------------ 1. store
test('Gate 2 (1): one stub cycle stores observation, score, cycle (complete) + valid snapshot', async () => {
  const { dir, historyDir, snapshotPath } = tmpState();
  const restore = withGuard();
  try {
    const nowMs = Date.now();
    const runId = generateRunId(new Date(nowMs).toISOString());
    const client = new CoinGeckoClient(new StubTransport(stubRoutes(nowMs)));
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, nowMs });
    assert.equal(code, 0);
    // Snapshot written + validates.
    assert.equal(fs.existsSync(snapshotPath), true);
    const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as RadarSnapshot;
    assert.deepEqual(validateSnapshot(snap), { ok: true, errors: [] });
    // GOOD full-scored + BAD promoted to full (trending rank 2; the
    // full path screened it out on reserve $5,000, the
    // trending-coverage rule scores it, and the promotion fetches
    // top_holders + holders_chart + pool trades — so screenedOut is
    // empty and BAD carries scoring 'full').
    assert.equal(snap.tokens.length, 2);
    assert.equal(snap.tokens[0].mint, MINT_GOOD);
    assert.equal(snap.tokens[1].mint, MINT_BAD);
    assert.equal(snap.tokens[1].scoring, 'full');
    assert.equal(snap.screenedOut.length, 0);
    // History: one VALID cycle, complete, 2 scored + 0 orphans = 4 rows.
    const check = historyCheck(historyDir);
    assert.equal(check.files.length, 1);
    assert.equal(check.files[0].cycles.length, 1);
    assert.equal(check.files[0].cycles[0].verdict, 'VALID');
    const found = findCycle(historyDir, runId);
    assert.ok(found);
    assert.equal(found.verification.verdict, 'VALID');
    assert.equal(found.data.cycleRecords.length, 1);
    const cycle = found.data.cycleRecords[0].record;
    assert.equal(cycle.status, 'complete');
    assert.equal(cycle.expectedRecordCount, 4);
    assert.deepEqual(cycle.scoredMints, [MINT_GOOD, MINT_BAD]);
    assert.deepEqual(cycle.orphanMints, []);
    assert.deepEqual(cycle.failedMints, []);
    assert.deepEqual(cycle.errors, []);
    assert.equal(found.data.observations.length, 2);
    assert.equal(found.data.scores.length, 2);
    assert.equal(found.data.observations[0].record.mint, MINT_GOOD);
    assert.equal(found.data.scores[0].record.mint, MINT_GOOD);
    assert.equal(found.data.observations[1].record.mint, MINT_BAD);
    assert.equal(found.data.scores[1].record.mint, MINT_BAD);
    // Stored score equals the score the radar computed (no drift).
    assert.equal(found.data.scores[0].record.composite, snap.tokens[0].composite);
    assert.equal(found.data.scores[0].record.advice, snap.tokens[0].advice);
    assert.equal(found.data.scores[0].record.coveragePct, snap.tokens[0].coveragePct);
    // Score record carries no evidence (Gate 1 direction A.6).
    for (const comp of found.data.scores[0].record.components) {
      assert.equal('evidence' in comp, false);
    }
  } finally {
    restore();
    cleanup(dir);
  }
});

// ------------------------------------------------------------ 2. provenance
test('Gate 2 (2): provenance timestamps are the real per-source fetch times', async () => {
  const { dir, historyDir, snapshotPath } = tmpState();
  const restore = withGuard();
  // F-10: deterministic clock. The production code still calls
  // `new Date()` per API call; this only controls what that call
  // returns, so distinctness/order are proven without depending on
  // real-time delays collapsing under parallel load.
  const restoreDate = installDeterministicDate(Date.now());
  try {
    const nowMs = Date.now();
    const startedAt = new Date(nowMs).toISOString();
    const runId = generateRunId(startedAt);
    const client = new CoinGeckoClient(new StubTransport(stubRoutes(nowMs)));
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, nowMs });
    assert.equal(code, 0);
    const found = findCycle(historyDir, runId);
    assert.ok(found);
    const obs = found.data.observations[0].record;
    // 6 sources (token, pools, top_holders, holders_chart, ohlcv, trades).
    assert.equal(obs.provenance.length, 6);
    const endpoints = obs.provenance.map((p) => p.endpoint);
    assert.ok(endpoints.some((e) => e === `/onchain/networks/solana/tokens/${MINT_GOOD}`));
    assert.ok(endpoints.some((e) => e === `/onchain/networks/solana/tokens/${MINT_GOOD}/pools`));
    assert.ok(endpoints.some((e) => e === `/onchain/networks/solana/tokens/${MINT_GOOD}/top_holders`));
    assert.ok(endpoints.some((e) => e === `/onchain/networks/solana/tokens/${MINT_GOOD}/holders_chart`));
    assert.ok(endpoints.some((e) => e === `/onchain/networks/solana/pools/${POOL_GOOD}/ohlcv/day`));
    assert.ok(endpoints.some((e) => e === `/onchain/networks/solana/pools/${POOL_GOOD}/trades`));
    // No duplicate endpoints.
    assert.equal(new Set(endpoints).size, 6);
    // Every fetchedAt is a real receipt time: after the cycle start
    // (the stub delays each call) and a valid ISO timestamp.
    for (const p of obs.provenance) {
      assert.equal(p.timeSource, 'receipt');
      assert.ok(!Number.isNaN(Date.parse(p.fetchedAt)), `fetchedAt parses: ${p.fetchedAt}`);
      assert.ok(p.fetchedAt > startedAt, `fetchedAt ${p.fetchedAt} > startedAt ${startedAt}`);
    }
    // F-5 + F-10: the timestamps are NOT all identical — each API
    // call has its own receipt time. The deterministic clock (above)
    // gives each `new Date()` call a distinct counter value, so this
    // holds regardless of real-time load. A single shared timestamp
    // (e.g. the assembly time) for all five entries would still fail
    // this assertion (all five would carry the same counter value).
    const times = obs.provenance.map((p) => p.fetchedAt);
    assert.equal(new Set(times).size, 6, `all six fetchedAt distinct: ${times.join(', ')}`);
    // F-5: sequentially-called endpoints complete in time order. The
    // four per-token fetches run in parallel with staggered delays
    // (token 10ms → pools 20ms → top_holders 30ms → holders_chart
    // 40ms); the ohlcv fetch is sequential (after the parallel batch).
    // The counter is assigned in call order, so the order proof holds
    // even when the real-time delays collapse under parallel load.
    const byEndpoint = new Map(obs.provenance.map((p) => [p.endpoint, p.fetchedAt]));
    const tToken = byEndpoint.get(`/onchain/networks/solana/tokens/${MINT_GOOD}`) as string;
    const tPools = byEndpoint.get(`/onchain/networks/solana/tokens/${MINT_GOOD}/pools`) as string;
    const tHolders = byEndpoint.get(`/onchain/networks/solana/tokens/${MINT_GOOD}/top_holders`) as string;
    const tChart = byEndpoint.get(`/onchain/networks/solana/tokens/${MINT_GOOD}/holders_chart`) as string;
    const tOhlcv = byEndpoint.get(`/onchain/networks/solana/pools/${POOL_GOOD}/ohlcv/day`) as string;
    assert.ok(tToken < tPools, `token ${tToken} < pools ${tPools}`);
    assert.ok(tPools < tHolders, `pools ${tPools} < holders ${tHolders}`);
    assert.ok(tHolders < tChart, `holders ${tHolders} < chart ${tChart}`);
    assert.ok(tChart < tOhlcv, `chart ${tChart} < ohlcv ${tOhlcv}`);
    // observedAt (assembly) is at/after the last fetch.
    const maxFetched = obs.provenance.map((p) => p.fetchedAt).sort().pop() as string;
    assert.ok(obs.observedAt >= maxFetched, `observedAt ${obs.observedAt} >= last fetch ${maxFetched}`);
    assert.ok(obs.observedAt > startedAt);
    // The snapshot token's fetchedAt is the same assembly time.
    const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as { tokens: { fetchedAt: string }[] };
    assert.equal(snap.tokens[0].fetchedAt, obs.observedAt);
  } finally {
    restoreDate();
    restore();
    cleanup(dir);
  }
});

// ------------------------------------------------------------ 3. one failure
test('Gate 2 (3): one token failing to fetch does not corrupt the other token', async () => {
  const { dir, historyDir, snapshotPath } = tmpState();
  const restore = withGuard();
  try {
    const nowMs = Date.now();
    const runId = generateRunId(new Date(nowMs).toISOString());
    // BAD token has NO per-token routes → every BAD fetch fails; GOOD still scores.
    // (Trending coverage: BAD is top-10 trending (rank 2), so the
    // light path scores it from the trending response even though its
    // per-token fetches all failed — the failure must not corrupt
    // GOOD, and BAD still gets a light score + observation.)
    const client = new CoinGeckoClient(new StubTransport(stubRoutes(nowMs, { badAllFail: true })));
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, nowMs });
    assert.equal(code, 0);
    const found = findCycle(historyDir, runId);
    assert.ok(found);
    assert.equal(found.verification.verdict, 'VALID');
    assert.equal(found.data.cycleRecords[0].record.status, 'complete');
    assert.deepEqual(found.data.cycleRecords[0].record.scoredMints, [MINT_GOOD, MINT_BAD]);
    assert.equal(found.data.observations.length, 2);
    assert.equal(found.data.scores.length, 2);
    // Neither token is screened out: GOOD scored full, BAD scored
    // light (the light path needs no per-token fetch).
    const cycle = found.data.cycleRecords[0].record;
    assert.equal(cycle.screenedOut.length, 0);
    // BAD's light score records the screen reason it bypassed.
    const badScore = found.data.scores[1].record;
    assert.equal(badScore.mint, MINT_BAD);
    assert.ok(badScore.missing.some((m) => m.includes('v0 screen would fail')));
    // GOOD's observation is intact (facts + provenance from its own fetches).
    const obs = found.data.observations[0].record;
    assert.equal(obs.facts.priceUsd, 0.01);
    assert.equal(obs.facts.totalReserveUsd, 100_000);
    assert.equal(obs.provenance.length, 6);
  } finally {
    restore();
    cleanup(dir);
  }
});

// ------------------------------------------------------------ 4. statuses
test('Gate 2 (4a): failed run records a failed cycle (no snapshot, no rows)', async () => {
  const { dir, historyDir, snapshotPath } = tmpState();
  const restore = withGuard();
  try {
    const nowMs = Date.now();
    const runId = generateRunId(new Date(nowMs).toISOString());
    // Empty routes → discovery fails → runRadar throws.
    const client = new CoinGeckoClient(new StubTransport(new Map()));
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, nowMs });
    assert.equal(code, 1);
    const found = findCycle(historyDir, runId);
    assert.ok(found);
    assert.equal(found.verification.verdict, 'VALID');
    const cycle = found.data.cycleRecords[0].record;
    assert.equal(cycle.status, 'failed');
    assert.equal(cycle.expectedRecordCount, 0);
    assert.equal(cycle.payloadHash, null);
    assert.deepEqual(cycle.scoredMints, []);
    assert.deepEqual(cycle.orphanMints, []);
    assert.equal(found.data.observations.length, 0);
    assert.equal(found.data.scores.length, 0);
    assert.ok(cycle.errors.length > 0);
    assert.ok(cycle.errors[0].startsWith('radar-failed:'));
    // Failed cycles write NO snapshot.
    assert.equal(fs.existsSync(snapshotPath), false);
  } finally {
    restore();
    cleanup(dir);
  }
});

test('Gate 2 (4b): a cycle with an orphan + failedMint derives partial', async () => {
  const { dir, historyDir, snapshotPath } = tmpState();
  const restore = withGuard();
  try {
    const nowMs = Date.now();
    const runId = generateRunId(new Date(nowMs).toISOString());
    const client = new CoinGeckoClient(new StubTransport(stubRoutes(nowMs)));
    const run = await runRadar(client, { nowMs });
    const payload = buildCyclePayload(run, runId);
    // Add an orphan: an observation with no score, in failedMints.
    const orphanMint = 'OrphanMint11111111111111111111111111111111111';
    const orphanObs = { ...payload.observations[0], mint: orphanMint };
    payload.observations.push(orphanObs);
    payload.orphanMints.push(orphanMint);
    payload.failedMints.push(orphanMint);
    const result = runCycle(historyDir, payload, { snapshotPath });
    assert.equal(result.status, 'partial');
    const found = findCycle(historyDir, runId);
    assert.ok(found);
    assert.equal(found.data.cycleRecords[0].record.status, 'partial');
    assert.equal(found.data.cycleRecords[0].record.expectedRecordCount, 5); // 2 scored (4 rows) + 1 orphan
  } finally {
    restore();
    cleanup(dir);
  }
});

// ------------------------------------------------------------ 5/6. retry
test('Gate 2 (5/6): retry with the same runId does not duplicate or change the cycle', async () => {
  const { dir, historyDir, snapshotPath } = tmpState();
  const restore = withGuard();
  try {
    const nowMs = Date.now();
    const runId = generateRunId(new Date(nowMs).toISOString());
    const client = new CoinGeckoClient(new StubTransport(stubRoutes(nowMs)));
    const code1 = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, nowMs });
    assert.equal(code1, 0);
    const callsAfterFirst = client.callCount;
    assert.ok(callsAfterFirst > 0);
    const dayFile = path.join(historyDir, `${new Date(nowMs).toISOString().slice(0, 10)}.jsonl`);
    const bytesBefore = fs.readFileSync(dayFile, 'utf-8');
    // Second run with the SAME runId → verify-only, no re-fetch, no re-append.
    const code2 = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, nowMs });
    assert.equal(code2, 0);
    assert.equal(client.callCount, callsAfterFirst, 'retry must not call the API again');
    const bytesAfter = fs.readFileSync(dayFile, 'utf-8');
    assert.equal(bytesAfter, bytesBefore, 'history file bytes unchanged by retry');
    const found = findCycle(historyDir, runId);
    assert.ok(found);
    assert.equal(found.data.cycleRecords.length, 1);
    assert.equal(found.data.observations.length, 2);
    assert.equal(found.data.scores.length, 2);
    assert.equal(found.verification.verdict, 'VALID');
    // Direct retryCycle agrees.
    const outcome = retryCycle(historyDir, runId, { snapshotPath });
    assert.equal(outcome.outcome, 'verified');
  } finally {
    restore();
    cleanup(dir);
  }
});

// ------------------------------------------------------------ 7. lock
test('Gate 2 (7): without the lock guard the CLI refuses to write history', async () => {
  const { dir, historyDir, snapshotPath } = tmpState();
  // Deliberately NO guard here.
  delete process.env[LOCK_GUARD_ENV];
  try {
    const nowMs = Date.now();
    const runId = generateRunId(new Date(nowMs).toISOString());
    const client = new CoinGeckoClient(new StubTransport(stubRoutes(nowMs)));
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, nowMs });
    assert.equal(code, 1);
    assert.equal(findCycle(historyDir, runId), null);
    assert.equal(fs.existsSync(snapshotPath), false);
    // F-3: the guard fails BEFORE any API call (no ping, no fetch) —
    // a direct CLI invocation without the lock must not consume quota.
    assert.equal(client.callCount, 0, 'no API call before the guard failure');
  } finally {
    cleanup(dir);
  }
});

test('Gate 2 (7b): the radar script calls the flock wrapper (no direct node path)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf-8')) as {
    scripts: Record<string, string>;
  };
  assert.equal(pkg.scripts.radar, 'scripts/run-radar-locked.sh');
});

// ------------------------------------------------------------ 8/9. readback
test('Gate 2 (8/9): history:check passes and history is readable after a cycle', async () => {
  const { dir, historyDir, snapshotPath } = tmpState();
  const restore = withGuard();
  try {
    const nowMs = Date.now();
    const runId = generateRunId(new Date(nowMs).toISOString());
    const client = new CoinGeckoClient(new StubTransport(stubRoutes(nowMs)));
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, nowMs });
    assert.equal(code, 0);
    const check = historyCheck(historyDir);
    assert.equal(check.files.length, 1);
    assert.equal(check.files[0].cycles[0].verdict, 'VALID');
    assert.deepEqual(check.errors, []);
    // Readable: ΔM observations from the complete VALID cycle.
    const obs = readDeltaMObservations(historyDir);
    assert.equal(obs.length, 2);
    assert.equal(obs[0].mint, MINT_GOOD);
    assert.equal(obs[0].chainId, HISTORY_CHAIN_ID);
    assert.equal(obs[0].facts.priceUsd, 0.01);
    assert.equal(obs[0].provenance.length, 6);
    assert.equal(obs[1].mint, MINT_BAD);
  } finally {
    restore();
    cleanup(dir);
  }
});

// ------------------------------------------------------------ 10. no drift
test('Gate 2 (10): stored snapshot matches the radar output (formula/threshold/advice unchanged)', async () => {
  const { dir, historyDir, snapshotPath } = tmpState();
  const restore = withGuard();
  try {
    const nowMs = Date.now();
    const client = new CoinGeckoClient(new StubTransport(stubRoutes(nowMs)));
    const run = await runRadar(client, { nowMs });
    // The snapshot is the same shape the v0 audit verified.
    assert.deepEqual(validateSnapshot(run.snapshot), { ok: true, errors: [] });
    assert.equal(run.snapshot.tokens.length, 2);
    assert.equal(run.snapshot.tokens[1].mint, MINT_BAD);
    assert.equal(run.snapshot.tokens[1].scoring, 'full');
    assert.equal(run.snapshot.screenedOut.length, 0);
    // buildCyclePayload preserves every scored value exactly.
    const runId = generateRunId(new Date(nowMs).toISOString());
    const payload = buildCyclePayload(run, runId);
    assert.equal(payload.scores.length, 2);
    assert.equal(payload.scores[0].composite, run.snapshot.tokens[0].composite);
    assert.equal(payload.scores[0].advice, run.snapshot.tokens[0].advice);
    assert.equal(payload.scores[0].coveragePct, run.snapshot.tokens[0].coveragePct);
    assert.equal(payload.scores[0].confidencePct, run.snapshot.tokens[0].confidencePct);
    assert.deepEqual(payload.scores[0].flags, run.snapshot.tokens[0].flags);
    assert.deepEqual(payload.screenedOut, []);
    // And the full commit keeps them identical.
    const result = runCycle(historyDir, payload, { snapshotPath });
    assert.equal(result.status, 'complete');
    const found = findCycle(historyDir, runId);
    assert.ok(found);
    assert.equal(found.data.scores[0].record.composite, run.snapshot.tokens[0].composite);
  } finally {
    restore();
    cleanup(dir);
  }
});

// ------------------------------------------------------------ F-1. staging resume
test('Gate 2 (F-1): retry resumes an uncommitted staged cycle (no re-fetch, no duplicates)', async () => {
  const { dir, historyDir, snapshotPath } = tmpState();
  const restore = withGuard();
  try {
    const nowMs = Date.now();
    const runId = generateRunId(new Date(nowMs).toISOString());
    const client = new CoinGeckoClient(new StubTransport(stubRoutes(nowMs)));
    // Build the payload (as the radar would) WITHOUT committing it.
    const run = await runRadar(client, { nowMs });
    const payload = buildCyclePayload(run, runId);
    const callsAfterBuild = client.callCount;
    assert.ok(callsAfterBuild > 0);
    // Simulate a crash after staging + observation rows, before the
    // score rows and the cycle marker: write staging, append ONLY the
    // observation rows.
    fs.mkdirSync(historyDir, { recursive: true });
    writeStaging(historyDir, payload);
    const dayFile = path.join(historyDir, `${new Date(nowMs).toISOString().slice(0, 10)}.jsonl`);
    for (const obs of payload.observations) {
      fs.appendFileSync(dayFile, JSON.stringify(obs) + '\n');
    }
    // No cycle record yet (INCOMPLETE).
    const before = findCycle(historyDir, runId);
    assert.ok(before);
    assert.equal(before.data.cycleRecords.length, 0);
    assert.equal(before.data.observations.length, 2);
    assert.equal(before.data.scores.length, 0);
    // Re-run with the SAME runId → must resume from staging (no re-fetch).
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, nowMs });
    assert.equal(code, 0);
    assert.equal(client.callCount, callsAfterBuild, 'retry must not call the API again');
    // Cycle is now committed + VALID, no duplicates.
    const found = findCycle(historyDir, runId);
    assert.ok(found);
    assert.equal(found.verification.verdict, 'VALID');
    assert.equal(found.data.cycleRecords.length, 1);
    assert.equal(found.data.cycleRecords[0].record.status, 'complete');
    assert.equal(found.data.observations.length, 2);
    assert.equal(found.data.scores.length, 2);
    assert.equal(found.data.cycleRecords[0].record.expectedRecordCount, 4);
    // The stored rows are the staged payload's rows (same payload used).
    assert.equal(found.data.observations[0].record.mint, MINT_GOOD);
    assert.equal(found.data.scores[0].record.mint, MINT_GOOD);
    assert.equal(found.data.scores[0].record.composite, payload.scores[0].composite);
    // Snapshot written.
    assert.equal(fs.existsSync(snapshotPath), true);
  } finally {
    restore();
    cleanup(dir);
  }
});

// ------------------------------------------------------------ F-2. discovery fallback provenance
test('Gate 2 (F-2): pools fetch fails → discovery pool used, provenance records trending_pools', async () => {
  const { dir, historyDir, snapshotPath } = tmpState();
  const restore = withGuard();
  try {
    const nowMs = Date.now();
    const startedAt = new Date(nowMs).toISOString();
    const runId = generateRunId(startedAt);
    // GOOD pools route omitted → pools fetch fails; token detail +
    // holders + chart + ohlcv (via the discovery pool) still succeed.
    const client = new CoinGeckoClient(new StubTransport(stubRoutes(nowMs, { goodPoolsFail: true })));
    const code = await runRadarCommand(client, parseArgs(['--run-id', runId]), { historyDir, snapshotPath, nowMs });
    assert.equal(code, 0);
    const found = findCycle(historyDir, runId);
    assert.ok(found);
    assert.equal(found.verification.verdict, 'VALID');
    // GOOD is scored via the discovery pool fallback; observation stored.
    // BAD is light-scored (trending rank 2; its pools route exists,
    // but the full path screened it out on reserve $5,000).
    assert.deepEqual(found.data.cycleRecords[0].record.scoredMints, [MINT_GOOD, MINT_BAD]);
    assert.equal(found.data.observations.length, 2);
    assert.equal(found.data.scores.length, 2);
    const obs = found.data.observations[0].record;
    // Provenance includes trending_pools (discovery) with a real receipt time.
    const disc = obs.provenance.find((p) => p.endpoint === '/onchain/networks/solana/trending_pools');
    assert.ok(disc, 'trending_pools in provenance');
    assert.equal(disc.timeSource, 'receipt');
    assert.ok(disc.fetchedAt > startedAt, `discovery fetchedAt ${disc.fetchedAt} > startedAt ${startedAt}`);
    assert.ok(disc.fetchedAt <= obs.observedAt, 'discovery fetchedAt before assembly');
    // Discovery is the first fetch, so its fetchedAt is the earliest.
    const times = obs.provenance.map((p) => p.fetchedAt).sort();
    assert.equal(times[0], disc.fetchedAt, 'discovery is the earliest fetch');
    // The pools endpoint is NOT claimed as a successful source.
    assert.ok(
      !obs.provenance.some((p) => p.endpoint === `/onchain/networks/solana/tokens/${MINT_GOOD}/pools`),
      'pools endpoint not in provenance',
    );
    // missing[] still records the pools failure.
    const score = found.data.scores[0].record;
    assert.ok(score.missing.some((m) => m.includes('token pools failed')), 'missing[] records pools failure');
    assert.ok(score.flags.includes('PARTIAL_FETCH'));
  } finally {
    restore();
    cleanup(dir);
  }
});

// ------------------------------------------------------------ F-4. --history-dir removed
test('Gate 2 (F-4): --history-dir is not a CLI flag; the CLI cannot redirect history writes', () => {
  // parseArgs must not expose a historyDir: the flag is gone, so the
  // CLI can never be directed to a history dir the wrapper does not lock.
  const args = parseArgs(['--history-dir', '/tmp/elsewhere', '--run-id', 'radar-x']);
  assert.equal('historyDir' in args, false);
  assert.equal(args.runId, 'radar-x');
  // The default history dir is derived from the cwd — the same dir the
  // flock wrapper locks (<cwd>/state/history). Two writers in the same
  // cwd therefore lock the same file; two writers in different cwds
  // write to different history dirs. No bypass path exists.
  const stateDir = path.join(process.cwd(), 'state');
  assert.equal(resolveHistoryDir(stateDir), path.join(stateDir, 'history'));
});
