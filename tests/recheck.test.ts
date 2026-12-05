import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pickRecheck, readRecentSnapshotRows, RECHECK_POLICY } from '../src/intelligence/recheck';
import type { SnapshotRow } from '../src/intelligence/snapshots';

const NOW = Date.parse('2026-12-05T18:00:00.000Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const row = (mint: string, minAgo: number, over: Partial<SnapshotRow> = {}): SnapshotRow =>
  ({
    ts: ago(minAgo),
    runId: 'r',
    mint,
    symbol: mint.toUpperCase(),
    pool: `pool-${mint}`,
    phase: 'bonding-curve',
    graduationPct: null,
    priceUsd: 1,
    tokenPriceUsd: null,
    volumeH24Usd: 100,
    liquidityUsd: null,
    holders: null,
    safety: 70,
    safetyConfidence: 30,
    opportunity: 40,
    opportunityConfidence: 45,
    confidence: 40,
    tradeVolumeUsd: null,
    tradeCount: null,
    trendingRank: null,
    scoring: 'full',
    ...over,
  }) as SnapshotRow;

test('second look: picks low-confidence tokens first seen 20 min to 6 h ago', () => {
  const rows = [row('young', 5), row('ripe', 30), row('old', 7 * 60), row('sure', 40, { safetyConfidence: 80, opportunityConfidence: 70 })];
  const picks = pickRecheck(rows, NOW, new Set());
  assert.deepEqual(picks.map((c) => c.mint), ['ripe']);
  assert.equal(picks[0].discoveryPoolAddress, 'pool-ripe');
  assert.equal(picks[0].firstSeenAt, ago(30));
});

test('second look: waits 20 min after the latest look and stops after 3 looks', () => {
  const rows = [row('a', 60), row('a', 10), row('b', 90), row('b', 60), row('b', 30), row('c', 90), row('c', 40)];
  assert.deepEqual(pickRecheck(rows, NOW, new Set()).map((c) => c.mint), ['c']);
});

test('second look: a token the cycle already reads is left out; busiest first; capped', () => {
  const rows = Array.from({ length: 10 }, (_, i) => row(`m${i}`, 30, { volumeH24Usd: i * 10 }));
  const picks = pickRecheck(rows, NOW, new Set(['m9']));
  assert.equal(picks.length, RECHECK_POLICY.maxPerCycle);
  assert.equal(picks[0].mint, 'm8');
  assert.ok(!picks.some((c) => c.mint === 'm9'));
});

test('second look: a row with no pool or no confidence', () => {
  const rows = [row('nopool', 30, { pool: null }), row('noconf', 30, { safetyConfidence: null })];
  assert.deepEqual(pickRecheck(rows, NOW, new Set()).map((c) => c.mint), ['noconf']);
});

test('second look: reads today and yesterday, skips a bad line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recheck-'));
  fs.mkdirSync(path.join(dir, 'snapshots'));
  fs.writeFileSync(path.join(dir, 'snapshots', '2026-12-05.jsonl'), JSON.stringify(row('t', 30)) + '\nnot json\n');
  fs.writeFileSync(path.join(dir, 'snapshots', '2026-12-04.jsonl'), JSON.stringify(row('y', 600)) + '\n');
  const got = readRecentSnapshotRows(dir, NOW).map((r) => r.mint).sort();
  assert.deepEqual(got, ['t', 'y']);
});
