import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SCOUT_PREV_CONFIG_PATH,
  appendScoutLog,
  chainScoutRows,
  liquidityAtPeak,
  loadScoutConfig,
  newPair,
  parsePool,
  planScout,
  readScoutLog,
  realTraders,
  retest,
  retestPoints,
  summarizeScout,
  top10FromHolders,
  trackNewSignals,
  verifyScoutLog,
  type Candles,
  type PoolRead,
  type RetestRead,
  type ScoutInputs,
  type ScoutRadarRow,
  type ScoutRow,
  type SignalTrack,
} from '../src/scout/scout';

const { cfg, sha256 } = loadScoutConfig(path.join(process.cwd(), SCOUT_PREV_CONFIG_PATH));
const RULES = { version: cfg.version, hash: sha256 };
const T0 = Date.parse('2026-12-07T12:00:00Z');
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

const tok = (mint: string, over: Partial<ScoutRadarRow> = {}): ScoutRadarRow => ({
  mint, symbol: mint, pool: `pool${mint}`, ts: iso(T0), priceUsd: 1.1, liquidityUsd: 50_000, volumeH24Usd: 50_000, ageHours: 48, dangers: [],
  token2022: { traps: [], unchecked: false }, devBook: { rugs: 0 }, ...over,
});
const pool = (over: Partial<PoolRead> = {}): PoolRead => ({ at: iso(T0), priceUsd: 1.1, liquidityUsd: 50_000, buysM30: 40, sellsM30: 30, buysH24: 400, sellsH24: 300, buyersH24: 150, ...over });
const rv = (wash: number, at = T0 - 5 * 60_000) => ({ ts: iso(at), washSharePct: wash, tradeCount: 300, windowMinutes: 30 });

/** 48 hourly candles: flat at 1.0, a low of 0.9 at hour 10, a peak of 2.0 at hour 30, a lower low of 0.5 after the peak. */
function candles(nowMs = T0, over: (i: number, c: [number, number, number, number, number]) => [number, number, number, number, number] = (_i, c) => c): Candles {
  const list: Candles['list'] = [];
  for (let i = 0; i < 48; i++) {
    const t = Math.floor(nowMs / 1000) - (47 - i) * 3600;
    let c: [number, number, number, number, number] = [t, 1, 1.05, 0.98, 1];
    if (i === 10) c = [t, 1, 1, 0.9, 1];
    if (i === 30) c = [t, 1.5, 2.0, 1.4, 1.8];
    if (i === 40) c = [t, 1, 1, 0.5, 1];
    list.push(over(i, c));
  }
  return { at: iso(nowMs), list: list.reverse() };
}
const rr = (c: Candles, nowMs = T0): RetestRead => ({ at: c.at, candles: c.list.length, pts: retestPoints(c.list, nowMs, cfg.signals.retest.windowHours) });
const peakSec = Math.floor(T0 / 1000) - 17 * 3600;
const liq = (usd: number) => [{ ts: iso(peakSec * 1000 + 20 * 60_000), liquidityUsd: usd }];

test('sc1 config: the owner thresholds, exactly as written', () => {
  assert.equal(cfg.version, 'sc1');
  const s = cfg.signals;
  assert.deepEqual([s.realTraders.maxWashPct, s.realTraders.minBuyers24h, s.realTraders.minVolume24hUsd], [20, 100, 10_000]);
  assert.deepEqual([s.retest.windowHours, s.retest.minPeakMultiple, s.retest.minNowMultiple, s.retest.maxNowMultiple, s.retest.buysSellsWindow, s.retest.maxLiquidityDropPct], [48, 1.5, 1.0, 1.3, 'm30', 20]);
  assert.deepEqual([s.newPair.maxAgeHours, s.newPair.minTx24h, s.newPair.minBuyers24h, s.newPair.maxTop10Pct], [6, 100, 50, 30]);
  assert.deepEqual([cfg.grade.afterHours, cfg.grade.upPct, cfg.grade.crashPct], [6, 20, -30]);
});

test('Real traders: wash under 20%, 100 buyers, $10K volume, no danger; missing data is never a pass', () => {
  const ok = realTraders(tok('a'), rv(19.9), pool(), cfg, T0);
  assert.equal(ok.ok, true);
  assert.equal(realTraders(tok('a'), rv(20), pool(), cfg, T0).ok, false);
  assert.match(realTraders(tok('a'), rv(5), pool({ buyersH24: 99 }), cfg, T0).why, /99 buyers/);
  assert.match(realTraders(tok('a', { volumeH24Usd: 9_999 }), rv(5), pool(), cfg, T0).why, /24h volume/);
  assert.match(realTraders(tok('a', { dangers: ['mintAuthorityActive'] }), rv(5), pool(), cfg, T0).why, /danger/);
  assert.match(realTraders(tok('a', { dangers: null }), rv(5), pool(), cfg, T0).why, /^Not enough data/);
  assert.match(realTraders(tok('a'), rv(5, T0 - 2 * H), pool(), cfg, T0).why, /^Not enough data: no fresh wash/);
  assert.match(realTraders(tok('a'), rv(5), pool({ buyersH24: null }), cfg, T0).why, /^Not enough data: buyers/);
});

test('Retest start point: the lowest price in the 48h window BEFORE the peak, not after it', () => {
  const p = retestPoints(candles().list, T0, 48);
  assert.equal(p?.peak, 2.0);
  assert.equal(p?.start, 0.9, 'the 0.5 low comes after the peak and does not count');
  assert.equal(p?.peakAt, peakSec);
  const peakFirst = candles(T0, (i, c) => (i === 0 ? [c[0], 1, 5, 1, 1] : c));
  assert.equal(retestPoints(peakFirst.list, T0, 48), null, 'no candle before the peak');
});

test('Retest: peak 1.5x, now 1.0-1.3x, buys >= sells 30m, liquidity down at most 20% since the peak', () => {
  const c = rr(candles());
  // start 0.9 -> peak 2.0 (2.22x); price 1.1 = 1.22x
  const ok = retest(tok('r'), c, pool(), liq(55_000), cfg, T0);
  assert.equal(ok.ok, true, ok.why);
  assert.equal(ok.facts.startUsd, 0.9);
  assert.match(retest(tok('r', { priceUsd: 1.2 }), c, pool(), liq(55_000), cfg, T0).why, /1\.33x/);
  assert.match(retest(tok('r', { priceUsd: 0.85 }), c, pool(), liq(55_000), cfg, T0).why, /0\.94x/);
  assert.match(retest(tok('r'), c, pool({ buysM30: 10, sellsM30: 11 }), liq(55_000), cfg, T0).why, /buys 10 under sells 11/);
  assert.match(retest(tok('r', { liquidityUsd: 40_000 }), c, pool(), liq(55_000), cfg, T0).why, /liquidity -27%/);
  assert.match(retest(tok('r'), c, pool(), [], cfg, T0).why, /^Not enough data: liquidity at the peak/);
  const low = rr(candles(T0, (i, x) => (i === 30 ? [x[0], 1, 1.3, 1, 1.2] : x)));
  assert.match(retest(tok('r'), low, pool(), liq(55_000), cfg, T0).why, /peak 1\.44x/);
  assert.match(retest(tok('r'), { ...c, at: iso(T0 - 3 * H) }, pool(), liq(55_000), cfg, T0).why, /^Not enough data: hourly candles/);
});

test('liquidity at the peak: the stored read nearest the peak hour, within 30 minutes of it', () => {
  const reads = [
    { ts: iso(peakSec * 1000 - 40 * 60_000), liquidityUsd: 1 },
    { ts: iso(peakSec * 1000 + 50 * 60_000), liquidityUsd: 3 },
    { ts: iso(peakSec * 1000 + 25 * 60_000), liquidityUsd: 2 },
  ];
  assert.equal(liquidityAtPeak(reads, peakSec, 30)?.liquidityUsd, 2);
  assert.equal(liquidityAtPeak([{ ts: iso(peakSec * 1000 + 2 * H), liquidityUsd: 9 }], peakSec, 30), null);
});

test('New pair: under 6h, no Token-2022 trap, clean creator, 100 trades from 50 buyers, top 10 under 30%', () => {
  const y = tok('n', { ageHours: 2 });
  const h = { at: iso(T0), top10Pct: 22 };
  assert.equal(newPair(y, pool({ buysH24: 60, sellsH24: 40, buyersH24: 50 }), h, cfg).ok, true);
  assert.match(newPair(tok('n', { ageHours: 6 }), pool(), h, cfg).why, /age 6\.0h/);
  assert.match(newPair({ ...y, token2022: { traps: ['permanentDelegate'], unchecked: false } }, pool(), h, cfg).why, /Token-2022 trap/);
  assert.match(newPair({ ...y, token2022: null }, pool(), h, cfg).why, /^Not enough data: Token-2022/);
  assert.match(newPair({ ...y, devBook: { rugs: 1 } }, pool(), h, cfg).why, /rugged/);
  assert.match(newPair(y, pool({ buysH24: 50, sellsH24: 49 }), h, cfg).why, /99 trades/);
  assert.match(newPair(y, pool({ buyersH24: 49 }), h, cfg).why, /49 buyers/);
  assert.match(newPair(y, pool(), { at: iso(T0), top10Pct: 30 }, cfg).why, /top 10 hold 30\.0%/);
  const missing = newPair(y, pool(), undefined, cfg);
  assert.equal(missing.needsHolders, true);
  const devless = newPair({ ...y, devBook: null }, pool(), h, cfg);
  assert.equal(devless.ok, false);
  assert.equal(devless.why, 'deployer not checked');
  assert.equal(devless.onlyDeployer, true, 'counted in the daily report');
  assert.equal(newPair({ ...y, devBook: null }, pool({ buyersH24: 10 }), h, cfg).onlyDeployer, false, 'held back by another rule too');
});

test('top 10 from top holders: the pool and pool-labelled accounts are left out', () => {
  const body = { data: { attributes: { holders: [
    { address: 'poolx', label: null, percentage: '40' },
    { address: 'v1', label: 'Raydium Vault', percentage: '20' },
    { address: 'a', label: null, percentage: '8' },
    { address: 'b', label: null, percentage: '7.5' },
  ] } } };
  assert.equal(top10FromHolders(body, 'poolx', iso(T0)).top10Pct, 15.5);
  assert.equal(top10FromHolders({ data: { attributes: { holders: [] } } }, 'poolx', iso(T0)).top10Pct, null);
});

test('pool parse keeps the 30-minute and 24h trades', () => {
  const p = parsePool({ attributes: { address: 'P', base_token_price_usd: '1.5', reserve_in_usd: '1000', transactions: { m30: { buys: 3, sells: 2 }, h24: { buys: 90, sells: 20, buyers: 60 } } } }, iso(T0));
  assert.deepEqual([p?.address, p?.read.buysM30, p?.read.sellsM30, p?.read.buysH24, p?.read.buyersH24], ['P', 3, 2, 90, 60]);
});

const inputs = (over: Partial<ScoutInputs> = {}): ScoutInputs => ({
  nowMs: T0,
  radar: [tok('a')],
  realVolume: { a: rv(5) },
  pools: { poola: pool() },
  retest: {},
  holders: {},
  liquidityReads: {},
  quotes: {},
  ...over,
});

function run(rows: ScoutRow[], track: Record<string, SignalTrack>, inp: ScoutInputs) {
  const plan = planScout(rows, track, inp, cfg);
  const added = chainScoutRows(rows, plan.rows, RULES);
  return { plan, added, all: [...rows, ...added], track: trackNewSignals(plan.track, added) };
}

test('a Looks good is logged once per type per 24h, then graded at 6h: up, crash, flat; rug apart; no price after 8h', () => {
  let r = run([], {}, inputs());
  assert.deepEqual(r.added.map((x) => [x.kind, x.type]), [['signal', 'realTraders']]);
  assert.equal(r.added[0].priceUsd, 1.1);
  r = run(r.all, r.track, inputs({ nowMs: T0 + 15 * 60_000 }));
  assert.equal(r.added.length, 0, 'no repeat inside 24h');
  const at = (ms: number, price: number | null, poolUsd = 50_000) => inputs({ nowMs: ms, radar: [], quotes: price === null ? {} : { a: { priceUsd: price, poolUsd } } });
  r = run(r.all, r.track, at(T0 + 2 * H, 0.2, 50_000));
  assert.equal(r.added.length, 0, 'not graded before 6h');
  r = run(r.all, r.track, at(T0 + 6 * H, 1.4));
  const g = r.added[0];
  assert.equal(g.kind, 'grade');
  assert.equal(g.grade, 'up');
  assert.equal(g.rug, true, 'the 0.2 read was under 20% of the signal price');
  assert.equal(verifyScoutLog(r.all), true);

  const g2 = (price: number) => {
    let s = run([], {}, inputs());
    s = run(s.all, s.track, at(T0 + 6 * H + 60_000, price));
    return s.added[0];
  };
  assert.equal(g2(0.77).grade, 'crash');
  assert.equal(g2(1.0).grade, 'flat');
  assert.equal(g2(1.0).rug, false);

  let n = run([], {}, inputs());
  n = run(n.all, n.track, at(T0 + 7 * H, null));
  assert.equal(n.added.length, 0, 'waits up to 2h late for a price');
  n = run(n.all, n.track, at(T0 + 8 * H, null));
  assert.equal(n.added[0].grade, 'no price');
});

test('summary per type: signals, graded, mean 6h change, up/crash/flat, rugs, too early under 30', () => {
  let r = run([], {}, inputs({ radar: [tok('a'), tok('b')], realVolume: { a: rv(5), b: rv(5) }, pools: { poola: pool(), poolb: pool() } }));
  r = run(r.all, r.track, inputs({ nowMs: T0 + 6 * H, radar: [], quotes: { a: { priceUsd: 2.2, poolUsd: 5e4 }, b: { priceUsd: 0.55, poolUsd: 5e4 } } }));
  const s = summarizeScout(r.all, cfg, 0, T0 + 7 * H).find((x) => x.type === 'realTraders');
  assert.equal(s?.signals, 2);
  assert.equal(s?.graded, 2);
  assert.equal(s?.up, 1);
  assert.equal(s?.crash, 1);
  assert.equal(s?.meanChange6hPct, 25);
  assert.equal(s?.tooEarly, true);
});

test('log: written per day, read back, verified; a tampered row breaks the chain', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-'));
  const plan = planScout([], {}, inputs(), cfg);
  appendScoutLog(dir, [], plan.rows, RULES);
  const rows = readScoutLog(dir);
  assert.equal(rows.length, 1);
  assert.equal(verifyScoutLog(rows), true);
  assert.equal(verifyScoutLog([{ ...rows[0], priceUsd: 9 }]), false);
});
