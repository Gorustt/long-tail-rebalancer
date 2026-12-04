/**
 * Guardian AI v2 — analyze_token pipeline tests (P0 Stage B1).
 *
 * Baseline: Technical Specification v1.4 §5, §5.1, §5.3, §6.1
 * and P0 Implementation Plan v1.1 (Stage B1).
 *
 * All CoinGecko + RPC access goes through fakes — no network is
 * touched. History is written to a temp dir per test.
 *
 * Proven here (B1 acceptance):
 * - 0 CoinGecko calls for an invalid mint (validation first).
 * - Market cap null → DATA BELUM CUKUP, even with FDV present
 *   (FDV never substitutes, AD-01).
 * - A full success path returns every §5.1 field (mint, name,
 *   symbol, reference price, market cap, reserve, volume, holder
 *   data, M/L/H, composite, coverage, confidence, Radar advice,
 *   Strategies status, per-pool table, provenance, timestamp,
 *   scorer + rule versions) with the expected values.
 * - A supplied nominal → DATA BELUM CUKUP (AD-20; Stage C quote
 *   not implemented, so no quote exists).
 * - Cache: a second analysis with the same cache makes 0 new
 *   live calls.
 * - Quota blocked → 0 live calls, DATA BELUM CUKUP.
 * - History: every analysis (including failed ones) is recorded
 *   with runId + the three version fields.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { analyzeToken } from '../src/analysis/analyze';
import { Cache } from '../src/analysis/cache';
import { DEFAULT_ANALYSIS_CONFIG } from '../src/analysis/config';
import { QuotaGuard } from '../src/analysis/quota';
import { QuotaStore } from '../src/analysis/quota-store';
import {
  TEST_MINT,
  defaultHandler,
  defaultPools,
  fakeClient,
  fakeMintReader,
  poolsBody,
  randomAddress,
  tokenBody,
} from './fake-coingecko';

const NOW = new Date('2026-12-03T13:00:00.000Z');

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-analyze-'));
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

function blockedGuard(dir: string): QuotaGuard {
  const store = new QuotaStore(path.join(dir, 'quota-counter.json'));
  return new QuotaGuard(async () => null, store);
}

test('analyze: invalid mint → 0 CoinGecko calls, DATA BELUM CUKUP', async () => {
  const dir = tmpDir();
  const { client, calls } = fakeClient(defaultHandler);
  const { reader } = fakeMintReader();
  const result = await analyzeToken(randomAddress(), {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
  });
  assert.equal(calls.length, 0);
  assert.equal(result.status, 'DATA BELUM CUKUP');
  assert.match(result.reasons[0], /NOT_A_MINT/);
  assert.equal(result.composite, null);
  assert.equal(result.poolTable.validPoolCount, 0);
  const records = readHistory(dir);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'DATA BELUM CUKUP');
  assert.match(String(records[0].failureReason), /NOT_A_MINT/);
  assert.equal(records[0].runId, result.runId);
});

test('analyze: market cap null → DATA BELUM CUKUP, FDV never substitutes', async () => {
  const dir = tmpDir();
  const handler = (p: string): unknown => {
    if (p === `/onchain/networks/solana/tokens/${TEST_MINT}`) {
      return tokenBody({ marketCapUsd: null, fdvUsd: 20_000_000 });
    }
    return defaultHandler(p);
  };
  const { client } = fakeClient(handler);
  const { reader } = fakeMintReader();
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
  });
  assert.equal(result.status, 'DATA BELUM CUKUP');
  assert.match(result.reasons[0], /AD-01/);
  assert.equal(result.marketCap, null);
});

test('analyze: full success path returns every §5.1 field', async () => {
  const dir = tmpDir();
  const { client, calls } = fakeClient(defaultHandler);
  const { reader } = fakeMintReader();
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    quotaGuard: okGuard(dir),
    stateDir: dir,
    now: NOW,
  });
  // 5 live calls: token, pools, holders, chart, ohlcv (+ /key via the guard is a fake provider, not a client call).
  assert.equal(calls.length, 5);
  assert.equal(result.mint, TEST_MINT);
  assert.equal(result.name, 'Test Token');
  assert.equal(result.symbol, 'TEST');
  assert.equal(result.referencePrice, 0.5);
  assert.equal(result.marketCap, 16_368_676);
  assert.equal(result.reserveUsd, 363_309);
  assert.equal(result.volumeH24, 500_000);
  assert.equal(result.holderData.top10SumPct, 18.8055);
  assert.equal(result.holderData.top1Pct, 2.959);
  assert.equal(result.holderData.holderCount, 1030);
  assert.equal(result.holderData.holderTrend7dPct, 3);
  const byKey = new Map(result.components.map((c) => [c.key, c]));
  assert.equal(byKey.get('M')?.score, 85);
  assert.equal(byKey.get('L')?.score, 100);
  assert.equal(byKey.get('H')?.score, 81.2);
  assert.equal(result.composite, 89.1);
  assert.equal(result.coveragePct, 61.1);
  assert.equal(result.confidencePct, 100);
  assert.equal(result.radarAdvice, 'INVESTIGATE');
  // RO-01 + RO-02 unset → momentum unconfirmed → TUNGGU.
  assert.equal(result.status, 'TUNGGU');
  assert.match(result.reasons[0], /RO-02/);
  assert.equal(result.poolTable.validPoolCount, 5);
  assert.equal(result.poolTable.totalPoolsSeen, 5);
  assert.equal(result.poolTable.combinedLiquidityUsd, 363_000);
  assert.equal(result.poolTable.thinPoolCount, 2);
  assert.equal(result.poolTable.sampleSizeLimitation, null);
  assert.equal(result.provenance.length, 5);
  assert.ok(result.provenance.every((p) => p.timeSource === 'receipt' && p.freshness === 'fresh'));
  assert.equal(result.generatedAt, NOW.toISOString());
  assert.equal(result.scorerVersion, 'tahap2-s8-v0');
  assert.equal(result.analysisRuleVersion, 'v1.4');
  assert.equal(result.policyVersion, '1.0.0');
  assert.equal(result.historyError, null);
  assert.ok(result.historyFile !== null);
  const records = readHistory(dir);
  assert.equal(records.length, 1);
  assert.equal(records[0].runId, result.runId);
  assert.equal(records[0].status, 'TUNGGU');
  assert.equal(records[0].validPoolCount, 5);
  assert.equal(records[0].scorerVersion, 'tahap2-s8-v0');
  assert.equal(records[0].analysisRuleVersion, 'v1.4');
  assert.equal(records[0].policyVersion, '1.0.0');
});

test('analyze: token fetch fails → DATA BELUM CUKUP (critical data missing)', async () => {
  const dir = tmpDir();
  const tokenPath = `/onchain/networks/solana/tokens/${TEST_MINT}`;
  const { client } = fakeClient(defaultHandler, { failPaths: new Map([[tokenPath, 404]]) });
  const { reader } = fakeMintReader();
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
  });
  assert.equal(result.status, 'DATA BELUM CUKUP');
  assert.match(result.reasons[0], /critical data missing/);
  assert.ok(result.missing.some((m) => m.includes('token')));
});

test('analyze: supplied nominal → DATA BELUM CUKUP (AD-20, no quote in Stage B)', async () => {
  const dir = tmpDir();
  const { client, calls } = fakeClient(defaultHandler);
  const { reader } = fakeMintReader();
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    amountUsdc: "100",
    stateDir: dir,
    now: NOW,
  });
  // Market data is still fetched (for the record), but the status
  // is DATA BELUM CUKUP because the quote is unavailable.
  assert.equal(calls.length, 5);
  assert.equal(result.status, 'DATA BELUM CUKUP');
  assert.match(result.reasons[0], /AD-20/);
});

test('analyze: second run with the same cache makes 0 new live calls', async () => {
  const dir = tmpDir();
  const { client, calls } = fakeClient(defaultHandler);
  const { reader } = fakeMintReader();
  const cache = new Cache();
  const opts = {
    client,
    origin: 'fixture' as const,
    connection: reader,
    cache,
    stateDir: dir,
    now: NOW,
  };
  const first = await analyzeToken(TEST_MINT, opts);
  assert.equal(calls.length, 5);
  assert.equal(first.status, 'TUNGGU');
  const second = await analyzeToken(TEST_MINT, opts);
  assert.equal(calls.length, 5);
  assert.equal(second.status, 'TUNGGU');
  assert.equal(second.composite, first.composite);
  assert.equal(readHistory(dir).length, 2);
});

test('analyze: quota blocked → 0 live calls, DATA BELUM CUKUP', async () => {
  const dir = tmpDir();
  const { client, calls } = fakeClient(defaultHandler);
  const { reader } = fakeMintReader();
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    quotaGuard: blockedGuard(dir),
    stateDir: dir,
    now: NOW,
  });
  assert.equal(calls.length, 0);
  assert.equal(result.status, 'DATA BELUM CUKUP');
  assert.match(result.reasons[0], /critical data missing/);
});

test('analyze: 1–2 pools → max TUNGGU (AD-18)', async () => {
  const dir = tmpDir();
  const handler = (p: string): unknown => {
    if (p === `/onchain/networks/solana/tokens/${TEST_MINT}/pools`) {
      return poolsBody(defaultPools().slice(0, 2));
    }
    return defaultHandler(p);
  };
  const { client } = fakeClient(handler);
  const { reader } = fakeMintReader();
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    stateDir: dir,
    now: NOW,
  });
  assert.equal(result.poolTable.validPoolCount, 2);
  assert.equal(result.status, 'TUNGGU');
  assert.match(result.reasons[0], /AD-18/);
});

test('analyze: config override is honored (decided momentum standard)', async () => {
  // With RO-02 decided in a test-only config override, momentum
  // confirms — but LAYAK DIPANTAU is still blocked by RO-01.
  const dir = tmpDir();
  const { client } = fakeClient(defaultHandler);
  const { reader } = fakeMintReader();
  const config = {
    ...DEFAULT_ANALYSIS_CONFIG,
    momentum: { minPools: 3, windowH: 24, poolScope: 'top3' as const, minChangePct: 5 },
  };
  const result = await analyzeToken(TEST_MINT, {
    client,
    origin: 'fixture',
    connection: reader,
    config,
    stateDir: dir,
    now: NOW,
  });
  assert.equal(result.momentum.confirmed, true);
  assert.equal(result.status, 'TUNGGU');
  assert.match(result.reasons[0], /AD-21/);
});
