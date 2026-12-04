/**
 * Guardian AI v2 — Radar scoring adapter tests (P0 Stage B4).
 *
 * Baseline: Technical Specification v1.4 §3.3, §5 (AD-03) and P0
 * Implementation Plan v1.1 (Stage B4).
 *
 * Proven here:
 * - Gate 3 fixture identity: given each fixture token's recorded
 *   inputs (facts + M evidence), the adapter reproduces the
 *   fixture's recorded scores EXACTLY — M/L/H scores and bands,
 *   composite, coverage, confidence, advice, lifecycle, and the
 *   missing list. The Radar scoring functions are reused read-only;
 *   nothing about the Radar changed.
 * - A synthetic dataset scores through the same functions (M/L/H,
 *   composite, coverage, confidence, advice) and the advice is
 *   carried as evidence.
 * - Missing data degrades gracefully: no pools → no primary pool,
 *   M/L NOT_COMPUTABLE, composite null, advice INSUFFICIENT_DATA.
 *
 * Fixture reconstruction notes (the fixture records scores, not
 * raw datasets): h1/h24/candleUp are parsed from the fixture's
 * M-component evidence strings; the primary pool's market cap is
 * set equal to the token market cap (the fixture's confidence of
 * 100 requires the 'agree' factor, i.e. the primary pool's mcap
 * was within 20% of the token mcap); the holders list is rebuilt
 * to the recorded top-10 sum and top-1; the chart points are
 * rebuilt to the recorded 7d trend. None of these affect the
 * scores beyond the recorded inputs. Evidence STRINGS are not
 * compared (the fixture carries the frozen F-11 provenance defect:
 * the candle cites /pools instead of /ohlcv, and holder_trend_7d
 * is duplicated — the adapter follows the fixed radar.ts, so its
 * provenance differs while its scores are identical).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { buildRadarEvidence } from '../src/analysis/radar-evidence';
import { makeDatasets } from './fake-coingecko';
import type { AnalysisDatasets } from '../src/analysis/fetch';
import type { PoolData } from '../src/intelligence/fetch';

interface FixtureToken {
  mint: string;
  symbol: string | null;
  primaryPool: string | null;
  components: { key: string; status: string; score: number | null; band: string | null; evidence: string[] }[];
  composite: number | null;
  coveragePct: number;
  confidencePct: number;
  advice: string;
  lifecycle: string;
  flags: string[];
  missing: string[];
  facts: {
    priceUsd: number | null;
    marketCapUsd: number | null;
    totalReserveUsd: number | null;
    volumeH24Usd: number | null;
    top10SumPct: number | null;
    top1Pct: number | null;
    holderCount: number | null;
    holderTrend7dPct: number | null;
    uniqueTradersH24: number | null;
    poolCreatedAt: string | null;
    poolCount: number;
    mcLiqRatio: number | null;
  };
}

function loadFixture(): { generatedAt: string; tokens: FixtureToken[] } {
  const file = path.join(__dirname, '..', '..', 'state-demo', 'intelligence.json');
  return JSON.parse(fs.readFileSync(file, 'utf-8')) as { generatedAt: string; tokens: FixtureToken[] };
}

function parseNum(evidence: string[], field: string): number | null {
  const re = new RegExp(`${field}=(-?[\\d.]+)%`);
  for (const line of evidence) {
    const m = re.exec(line);
    if (m) return Number(m[1]);
  }
  return null;
}

function parseCandle(evidence: string[]): boolean | null {
  for (const line of evidence) {
    const m = /candle close>open=(true|false|unknown)/.exec(line);
    if (m) return m[1] === 'true' ? true : m[1] === 'false' ? false : null;
  }
  return null;
}

/** Rebuild the adapter's datasets from one fixture token's records. */
function datasetsFromFixture(t: FixtureToken, nowIso: string): AnalysisDatasets {
  const f = t.facts;
  const mComp = t.components.find((c) => c.key === 'M')!;
  const h1 = parseNum(mComp.evidence, 'price_change h1');
  const h24 = parseNum(mComp.evidence, 'price_change h24');
  const candleUp = parseCandle(mComp.evidence);
  const poolCount = f.poolCount;

  // Primary pool: largest reserve, h1/h24 from the M evidence,
  // market cap = token market cap (confidence 100 requires the
  // 'agree' factor), createdAt = the recorded (oldest) pool date.
  const primary: PoolData = {
    address: t.primaryPool ?? 'Primary1111111111111111111111111111111111111',
    name: `${t.symbol ?? 'T'} / SOL`,
    createdAt: f.poolCreatedAt,
    reserveUsd: f.totalReserveUsd,
    marketCapUsd: f.marketCapUsd,
    fdvUsd: null,
    priceChangeH1: h1,
    priceChangeH24: h24,
    volumeH24: f.volumeH24Usd,
    uniqueTradersH24: f.uniqueTradersH24,
    buysH24: null,
    sellsH24: null,
  };
  const pools: PoolData[] = [primary];
  for (let i = 1; i < poolCount; i++) {
    pools.push({
      ...primary,
      address: `Other${i}1111111111111111111111111111111111111111`,
      reserveUsd: (f.totalReserveUsd ?? 0) / (i + 1),
      createdAt: '2026-12-01T00:00:00.000Z',
      priceChangeH1: null,
      priceChangeH24: null,
    });
  }

  // Holders: rebuild a list summing to the recorded top-10 sum with
  // the recorded top-1.
  const top10 = f.top10SumPct ?? 0;
  const top1 = f.top1Pct ?? 0;
  const rest = Math.max(0, top10 - top1) / 9;
  const holders = Array.from({ length: 10 }, (_, i) => ({
    address: `Holder${i + 1}1111111111111111111111111111111111111`,
    percentage: i === 0 ? top1 : rest,
  }));

  // Chart: two points giving the recorded 7d trend.
  const trend = f.holderTrend7dPct ?? 0;
  const first = 1000;
  const last = Math.round(first * (1 + trend / 100));

  const base = makeDatasets({
    mint: t.mint,
    token: {
      data: {
        address: t.mint,
        name: t.symbol,
        symbol: t.symbol,
        priceUsd: f.priceUsd,
        marketCapUsd: f.marketCapUsd,
        fdvUsd: null,
        totalReserveUsd: f.totalReserveUsd,
        volumeH24: f.volumeH24Usd,
      },
      fetchedAt: nowIso,
      source: `/onchain/networks/solana/tokens/${t.mint}`,
    },
    pools: { data: pools, fetchedAt: nowIso, source: `/onchain/networks/solana/tokens/${t.mint}/pools` },
    holders: {
      data: { holders, lastUpdatedAt: nowIso },
      fetchedAt: nowIso,
      source: `/onchain/networks/solana/tokens/${t.mint}/top_holders`,
    },
    chart: {
      data: {
        points: [
          { timestamp: '2026-11-25T00:00:00.000Z', count: first },
          { timestamp: '2026-12-02T00:00:00.000Z', count: last },
        ],
      },
      fetchedAt: nowIso,
      source: `/onchain/networks/solana/tokens/${t.mint}/holders_chart`,
    },
    ohlcv: {
      data: {
        candles:
          candleUp === null
            ? []
            : [{ ts: 1_765_000_000, open: 0.4, high: 0.55, low: 0.38, close: candleUp ? 0.5 : 0.3, volume: 1000 }],
      },
      fetchedAt: nowIso,
      source: `/onchain/networks/solana/pools/${primary.address}/ohlcv/day`,
    },
    ohlcvPoolAddress: primary.address,
    errors: [],
  });
  return base;
}

test('radar-evidence: Gate 3 fixture scores are identical (6/6 tokens)', () => {
  const fixture = loadFixture();
  const nowMs = Date.parse(fixture.generatedAt);
  assert.equal(fixture.tokens.length, 6);
  for (const t of fixture.tokens) {
    const ds = datasetsFromFixture(t, fixture.generatedAt);
    const ev = buildRadarEvidence(ds, nowMs);
    const byKey = new Map(ev.components.map((c) => [c.key, c]));
    for (const fc of t.components) {
      const got = byKey.get(fc.key as 'M' | 'L' | 'O' | 'H' | 'D' | 'A')!;
      assert.equal(got.score, fc.score, `${t.symbol} component ${fc.key} score`);
      assert.equal(got.band, fc.band, `${t.symbol} component ${fc.key} band`);
      assert.equal(got.status, fc.status, `${t.symbol} component ${fc.key} status`);
    }
    assert.equal(ev.composite, t.composite, `${t.symbol} composite`);
    assert.equal(ev.coveragePct, t.coveragePct, `${t.symbol} coverage`);
    assert.equal(ev.confidencePct, t.confidencePct, `${t.symbol} confidence`);
    assert.equal(ev.advice, t.advice, `${t.symbol} advice`);
    assert.equal(ev.lifecycle, t.lifecycle, `${t.symbol} lifecycle`);
    assert.equal(ev.scoreStatus, 'PROVISIONAL', `${t.symbol} scoreStatus`);
    assert.deepEqual(ev.missing, t.missing, `${t.symbol} missing`);
    assert.deepEqual(ev.flags, t.flags, `${t.symbol} flags`);
    assert.equal(ev.primaryPool, t.primaryPool, `${t.symbol} primaryPool`);
  }
});

test('radar-evidence: synthetic dataset scores through the Radar functions', () => {
  const ev = buildRadarEvidence(makeDatasets(), Date.parse('2026-12-03T13:00:00.000Z'));
  const byKey = new Map(ev.components.map((c) => [c.key, c]));
  assert.equal(byKey.get('M')?.score, 85);
  assert.equal(byKey.get('M')?.band, 'M:both-positive+candle-up');
  assert.equal(byKey.get('L')?.score, 100);
  assert.equal(byKey.get('H')?.score, 81.2);
  assert.equal(byKey.get('O')?.status, 'NOT_COMPUTABLE');
  assert.equal(byKey.get('D')?.status, 'NOT_COMPUTABLE');
  assert.equal(byKey.get('A')?.status, 'NOT_COMPUTABLE');
  assert.equal(ev.composite, 89.1);
  assert.equal(ev.coveragePct, 61.1);
  assert.equal(ev.confidencePct, 100);
  assert.equal(ev.advice, 'INVESTIGATE');
  assert.equal(ev.facts.poolCount, 5);
  assert.equal(ev.primaryPool, makeDatasets().pools!.data[0].address);
});

test('radar-evidence: missing data degrades gracefully (no pools, no token)', () => {
  const ds = makeDatasets({ token: null, pools: null, holders: null, chart: null, ohlcv: null, ohlcvPoolAddress: null });
  const ev = buildRadarEvidence(ds, Date.parse('2026-12-03T13:00:00.000Z'));
  assert.equal(ev.composite, null);
  assert.equal(ev.coveragePct, 0);
  assert.equal(ev.advice, 'INSUFFICIENT_DATA');
  assert.equal(ev.primaryPool, null);
  assert.equal(ev.confidencePct, 0);
});
