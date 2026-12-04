/**
 * Backtest snapshot rows — tests. Pure file logic, no live network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { snapshotRowsForRun, snapshotRowsPath, appendSnapshotRows } from '../src/intelligence/snapshots';
import { RadarRun } from '../src/intelligence/radar';

function fakeRun(): RadarRun {
  return {
    snapshot: {} as RadarRun['snapshot'],
    startedAt: '2026-12-05T00:30:00.000Z',
    generatedAt: '2026-12-05T00:31:00.000Z',
    observations: [],
    scored: [
      {
        mint: 'MintA1111111111111111111111111111111111',
        symbol: 'AAA',
        name: 'AAA Token',
        lifecycle: 'ESTABLISHED',
        primaryPool: 'PoolA1',
        oldestPool: 'PoolA1',
        components: [],
        composite: 75,
        coveragePct: 61.1,
        scoreStatus: 'PROVISIONAL',
        confidencePct: 100,
        confidenceBand: 'FULL',
        advice: 'INVESTIGATE',
        flags: ['BONDING_CURVE'],
        missing: [],
        facts: {
          priceUsd: 0.0001,
          marketCapUsd: 100_000,
          totalReserveUsd: 1_574,
          volumeH24Usd: 6_000,
          top10SumPct: 8,
          top1Pct: 5,
          holderCount: 150,
          holderTrend7dPct: null,
          uniqueTradersH24: 30,
          poolCreatedAt: '2026-12-04T10:00:00Z',
          poolCount: 1,
          mcLiqRatio: 63.5,
        },
        fetchedAt: '2026-12-05T00:31:00.000Z',
        phase: 'bonding-curve',
        graduationPct: 12.5,
        safety: { score: 100, confidence: 66.7, dangers: [], reasons: [], unavailable: ['LP lock/burn state', 'liquidity reserve'] },
      },
      {
        mint: 'MintB1111111111111111111111111111111111',
        symbol: 'BBB',
        name: 'BBB Token',
        lifecycle: 'MATURE',
        primaryPool: 'PoolB1',
        oldestPool: 'PoolB1',
        components: [],
        composite: 32.7,
        coveragePct: 61.1,
        scoreStatus: 'PROVISIONAL',
        confidencePct: 100,
        confidenceBand: 'FULL',
        advice: 'HIGH_RISK',
        flags: [],
        missing: [],
        facts: {
          priceUsd: 0.001,
          marketCapUsd: 1_000_000,
          totalReserveUsd: 500_000,
          volumeH24Usd: 100_000,
          top10SumPct: 3,
          top1Pct: 2,
          holderCount: 5_100,
          holderTrend7dPct: 2,
          uniqueTradersH24: 500,
          poolCreatedAt: '2026-11-25T00:00:00Z',
          poolCount: 1,
          mcLiqRatio: 2,
        },
        fetchedAt: '2026-12-05T00:31:00.000Z',
        safety: { score: 100, confidence: 100, dangers: [], reasons: [], unavailable: [] },
      },
    ],
    screenedOut: [],
    failedMints: [],
    errors: [],
    universePools: [],
    flagRows: [],
  };
}

test('snapshot rows: one row per scored token, owner fields, opportunity null when the scorer did not run', () => {
  const rows = snapshotRowsForRun(fakeRun(), 'run-1');
  assert.equal(rows.length, 2);
  const [a, b] = rows;
  assert.equal(a.ts, '2026-12-05T00:31:00.000Z');
  assert.equal(a.runId, 'run-1');
  assert.equal(a.mint, 'MintA1111111111111111111111111111111111');
  assert.equal(a.pool, 'PoolA1');
  assert.equal(a.phase, 'bonding-curve');
  assert.equal(a.graduationPct, 12.5);
  assert.equal(a.priceUsd, 0.0001);
  assert.equal(a.volumeH24Usd, 6_000);
  assert.equal(a.liquidityUsd, 1_574);
  assert.equal(a.holders, 150);
  assert.equal(a.safety, 100);
  assert.equal(a.safetyConfidence, 66.7);
  assert.equal(a.opportunity, null);
  assert.equal(a.opportunityConfidence, null);
  assert.equal(a.confidence, 100);
  // No phase recorded -> 'other', no safety -> null.
  assert.equal(b.phase, 'other');
  assert.equal(b.graduationPct, null);
  assert.equal(b.safety, 100);
  assert.equal(b.safetyConfidence, 100);
});

test('snapshot rows: opportunity + trade volume/count are carried when the P2-4 scorer ran', () => {
  const run = fakeRun();
  // snapshotRowsForRun reads run.scored (not run.snapshot.tokens).
  const scored = run.scored[0];
  scored.opportunity = { score: 82.4, confidence: 65, components: [], fading: false, reasons: [], unavailable: [] };
  scored.tradeVolumeUsd = 2_000;
  scored.tradeCount = 200;
  const rows = snapshotRowsForRun(run, 'run-1');
  assert.equal(rows[0].opportunity, 82.4);
  assert.equal(rows[0].opportunityConfidence, 65);
  assert.equal(rows[0].tradeVolumeUsd, 2_000);
  assert.equal(rows[0].tradeCount, 200);
});

test('snapshot rows: daily file path + append writes JSONL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-snapshots-'));
  const run = fakeRun();
  const filePath = appendSnapshotRows(dir, run, 'run-1');
  assert.equal(filePath, snapshotRowsPath(dir, '2026-12-05T00:31:00.000Z'));
  assert.equal(filePath, path.join(dir, 'snapshots', '2026-12-05.jsonl'));
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(parsed[0].mint, 'MintA1111111111111111111111111111111111');
  assert.equal(parsed[1].mint, 'MintB1111111111111111111111111111111111');
  // A second run appends to the same day file.
  appendSnapshotRows(dir, run, 'run-2');
  assert.equal(fs.readFileSync(filePath, 'utf8').trim().split('\n').length, 4);
});
