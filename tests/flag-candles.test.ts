import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FLAG_CANDLES,
  FlagCandleFile,
  dueKind,
  flagCovered,
  groupFlagsByPool,
  mergeCandles,
  parseOhlcv,
  planFetches,
  safePoolFileName,
  wantedWindow,
} from '../src/intelligence/flag-candles';

const POOL_A = 'BW6QDjTJ8yq9rDXcM6u1QHyGzt5c1Yw8z3vTnLp2HsQe';
const POOL_B = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const t = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function file(pool: string, over: Partial<FlagCandleFile>): FlagCandleFile {
  return {
    version: 'fc1', pool, mint: 'm', symbol: 'S', firstFlagAt: '', lastFlagAt: '', flags: 1, blocks: 0,
    fromSec: 0, toSec: 0, fetchedAt: '2026-12-05T00:00:00Z', final: false, source: '', candles: [], ...over,
  };
}

test('groupFlagsByPool: one entry per pool with first/last flag time; rows with no pool are counted apart', () => {
  const g = groupFlagsByPool([
    { kind: 'flag', ts: '2026-12-05T10:00:00Z', pool: POOL_A, mint: 'a', symbol: null },
    { kind: 'block', ts: '2026-12-05T09:00:00Z', pool: POOL_A, mint: 'a', symbol: 'AAA' },
    { kind: 'flag', ts: '2026-12-05T12:00:00Z', pool: POOL_A, mint: 'a', symbol: null },
    { kind: 'flag', ts: '2026-12-05T08:00:00Z', pool: POOL_B, mint: 'b', symbol: 'B' },
    { kind: 'flag', ts: '2026-12-05T08:00:00Z', pool: null, mint: 'c', symbol: 'C' },
  ]);
  assert.equal(g.withoutPool, 1);
  assert.deepEqual(g.pools.map((p) => p.pool), [POOL_B, POOL_A]);
  const a = g.pools[1];
  assert.equal(a.firstFlagSec, t('2026-12-05T09:00:00Z'));
  assert.equal(a.lastFlagSec, t('2026-12-05T12:00:00Z'));
  assert.equal(a.flags, 2);
  assert.equal(a.blocks, 1);
  assert.equal(a.symbol, 'AAA');
  const w = wantedWindow(a);
  assert.equal(w.fromSec, t('2026-12-05T08:00:00Z'));
  assert.equal(w.toSec, t('2026-12-06T12:00:00Z'));
});

test('dueKind: first fetch, refresh hourly while young then every 3 h, final after the window closes, then nothing until a new flag', () => {
  const p = groupFlagsByPool([{ kind: 'flag', ts: '2026-12-05T10:00:00Z', pool: POOL_A, mint: 'a', symbol: 'A' }]).pools[0];
  const w = wantedWindow(p);
  const at = (iso: string) => t(iso);
  assert.equal(dueKind(p, null, at('2026-12-05T10:15:00Z')), 'first');
  const fresh = file(POOL_A, { fromSec: w.fromSec, toSec: w.toSec, fetchedAt: '2026-12-05T10:15:00Z' });
  assert.equal(dueKind(p, fresh, at('2026-12-05T11:00:00Z')), null);
  assert.equal(dueKind(p, fresh, at('2026-12-05T11:20:00Z')), 'refresh', 'young windows refresh hourly');
  assert.equal(dueKind(p, { ...fresh, fetchedAt: '2026-12-05T17:00:00Z' }, at('2026-12-05T19:00:00Z')), null, 'older windows every 3 h');
  assert.equal(dueKind(p, fresh, at('2026-12-05T13:15:00Z')), 'refresh');
  assert.equal(dueKind(p, fresh, w.toSec + FLAG_CANDLES.finalGraceSec), 'final');
  const fin = { ...fresh, final: true };
  assert.equal(dueKind(p, fin, w.toSec + 99999), null);
  // A newer flag widens the window: the final file reopens.
  const p2 = { ...p, lastFlagSec: p.lastFlagSec + 7200 };
  assert.equal(dueKind(p2, fin, at('2026-12-05T13:30:00Z')), 'refresh');
  // Never fetched and already closed (backfill of an old flag): one final fetch.
  assert.equal(dueKind(p, null, w.toSec + 3600), 'final');
});

test('planFetches: never-fetched first, then closed windows, then refreshes, oldest flag first', () => {
  const now = t('2026-12-07T00:00:00Z');
  const pools = groupFlagsByPool([
    { kind: 'flag', ts: '2026-12-06T22:00:00Z', pool: POOL_A, mint: 'a', symbol: 'A' },
    { kind: 'flag', ts: '2026-12-05T01:00:00Z', pool: POOL_B, mint: 'b', symbol: 'B' },
  ]).pools;
  const wB = wantedWindow(pools[0]);
  const files = new Map([[POOL_B, file(POOL_B, { fromSec: wB.fromSec, toSec: wB.toSec, fetchedAt: '2026-12-05T02:00:00Z' })]]);
  const plan = planFetches(pools, files, now);
  assert.deepEqual(plan.map((x) => [x.pool.pool, x.kind]), [[POOL_A, 'first'], [POOL_B, 'final']]);
});

test('parseOhlcv keeps volume and sorts; mergeCandles lets the newer fetch win and trims to the window', () => {
  const body = { data: { attributes: { ohlcv_list: [[600, 2, 3, 1, 2.5, 40], [300, 1, 2, 1, 2, '10'], ['x'], [900, 1, 1, 1, 1]] } } };
  const c = parseOhlcv(body);
  assert.deepEqual(c.map((x) => x[0]), [300, 600, 900]);
  assert.equal(c[0][5], 10);
  assert.equal(c[2][5], 0);
  assert.deepEqual(parseOhlcv({}), []);
  const merged = mergeCandles([[0, 1, 1, 1, 1, 1], [300, 9, 9, 9, 9, 9]], c, 300, 600);
  assert.deepEqual(merged.map((x) => x[0]), [0, 300, 600]);
  assert.equal(merged[1][1], 1, 'newer candle at 300 replaces the older one');
});

test('flagCovered needs a candle within 30 min before the flag and one after it', () => {
  const f = file(POOL_A, { candles: [[1000, 1, 1, 1, 1, 0], [1300, 1, 1, 1, 1, 0]] });
  assert.equal(flagCovered(f, 1100), true);
  assert.equal(flagCovered(f, 1300), false);
  assert.equal(flagCovered(file(POOL_A, { candles: [[100, 1, 1, 1, 1, 0], [5000, 1, 1, 1, 1, 0]] }), 2000), false);
  assert.equal(flagCovered(undefined, 1), false);
});

test('safePoolFileName accepts base58 pool addresses only', () => {
  assert.equal(safePoolFileName(POOL_A), `${POOL_A}.json`);
  assert.equal(safePoolFileName('../etc/passwd'), null);
  assert.equal(safePoolFileName('0OIl' + 'a'.repeat(40)), null);
});
