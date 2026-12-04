import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TrendingCandidate, PoolData } from '../src/intelligence/fetch';
import { universeRowsForRun, appendUniverseRows } from '../src/intelligence/universe';

function pool(address: string, createdAt: string | null, priceUsd: number | null, reserveUsd: number | null, volumeH24: number | null): PoolData {
  return {
    address,
    name: 'TKN / SOL',
    createdAt,
    priceUsd,
    reserveUsd,
    marketCapUsd: null,
    fdvUsd: null,
    priceChangeH1: null,
    priceChangeH24: null,
    volumeH24,
    uniqueTradersH24: null,
    buysH24: null,
    sellsH24: null,
  };
}

function candidate(mint: string, p: PoolData, source: 'trending_pools' | 'new_pools', trendingRank?: number | null): TrendingCandidate {
  return {
    mint,
    symbol: mint.slice(0, 4),
    name: mint,
    discoveryPool: p,
    discoverySource: source,
    discoveryFetchedAt: null,
    discoveryPoolAddress: p.address,
    alsoInOtherSource: false,
    trendingRank: trendingRank ?? null,
    firstSeenAt: null,
  };
}

test('universe: one row per pool, deduped by pool address, age computed', () => {
  const ts = '2026-12-05T01:00:00.000Z';
  const rows = universeRowsForRun(
    [
      candidate('MintA', pool('PoolA', '2026-12-05T00:00:00Z', 0.001, 50_000, 100_000), 'new_pools'),
      candidate('MintA', pool('PoolA2', '2026-12-04T00:00:00Z', 0.001, 40_000, 80_000), 'new_pools'),
      candidate('MintA', pool('PoolA', '2026-12-05T00:00:00Z', 0.001, 50_000, 100_000), 'trending_pools', 3),
      candidate('MintB', pool('PoolB', null, null, 5_000, 6_000), 'trending_pools', 7),
    ],
    ts,
    'run-1',
  );
  assert.equal(rows.length, 3, 'the duplicate PoolA row is dropped');
  const [a, a2, b] = rows;
  assert.equal(a.mint, 'MintA');
  assert.equal(a.pool, 'PoolA');
  assert.equal(a.priceUsd, 0.001);
  assert.equal(a.liquidityUsd, 50_000);
  assert.equal(a.volumeH24Usd, 100_000);
  assert.equal(a.ageHours, 1);
  assert.equal(a.source, 'new_pools');
  assert.equal(a.trendingRank, null, 'new_pools-only rows carry no rank');
  assert.equal(a2.ageHours, 25);
  assert.equal(b.ageHours, null);
  assert.equal(b.priceUsd, null);
  assert.equal(b.trendingRank, 7, 'the trending rank is recorded on the row');
});

test('universe: append writes a JSONL file under state/universe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-universe-'));
  try {
    const pools = [candidate('MintA', pool('PoolA', '2026-12-05T00:00:00Z', 0.001, 50_000, 100_000), 'new_pools')];
    const r = appendUniverseRows(dir, pools, '2026-12-05T01:00:00.000Z', 'run-1');
    assert.equal(r.rows, 1);
    assert.ok(r.filePath.endsWith(path.join('universe', '2026-12-05.jsonl')));
    const lines = fs.readFileSync(r.filePath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const row = JSON.parse(lines[0]);
    assert.equal(row.mint, 'MintA');
    assert.equal(row.runId, 'run-1');
    // A second append adds rows, never overwrites.
    appendUniverseRows(dir, pools, '2026-12-05T01:15:00.000Z', 'run-2');
    assert.equal(fs.readFileSync(r.filePath, 'utf8').trim().split('\n').length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
