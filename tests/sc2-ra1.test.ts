import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import {
  SCOUT_CONFIG_PATH,
  SCOUT_PREV_CONFIG_PATH,
  authoritiesFromInfo,
  holderAddresses,
  loadScoutConfig,
  newPair,
  pickScoutConfig,
  top10FromHolders,
  type HolderRead,
  type PoolRead,
  type ScoutRadarRow,
} from '../src/scout/scout';
import {
  RUG_ALARM_PATH,
  alarmFor,
  checkPool,
  loadRugAlarmConfig,
  mergeAlarms,
  openPositions,
  parsePoolLiq,
  poolsToWatch,
  removedSince,
} from '../src/portfolio/rug-alarm';
import { exitFor, type Track } from '../src/portfolio/strategy-books';
import { exitReason, PORTFOLIO_CONFIG_PATH, loadPortfolioConfig, type Position } from '../src/portfolio/paper';
import { BOOKS_CONFIG_PATH, loadBooksConfig } from '../src/portfolio/strategy-books';

const sc1 = loadScoutConfig(path.join(process.cwd(), SCOUT_PREV_CONFIG_PATH));
const sc2 = loadScoutConfig(path.join(process.cwd(), SCOUT_CONFIG_PATH));
const ra = loadRugAlarmConfig(path.join(process.cwd(), RUG_ALARM_PATH)).cfg;
const T0 = Date.parse('2026-12-07T12:00:00Z');
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

test('sc2 config: only the deployer check and top 10 exclusions change from sc1', () => {
  assert.equal(sc1.cfg.version, 'sc1');
  assert.equal(sc2.cfg.version, 'sc2');
  assert.deepEqual(sc2.cfg.signals.realTraders, sc1.cfg.signals.realTraders);
  assert.deepEqual(sc2.cfg.signals.retest, sc1.cfg.signals.retest);
  assert.deepEqual(sc2.cfg.grade, sc1.cfg.grade);
  assert.deepEqual(sc2.cfg.repeat, sc1.cfg.repeat);
  const { deployerCheck, comment: _c2, ...np2 } = sc2.cfg.signals.newPair as typeof sc2.cfg.signals.newPair & { comment?: string };
  const { comment: _c1, ...np1 } = sc1.cfg.signals.newPair as typeof sc1.cfg.signals.newPair & { comment?: string };
  assert.equal(deployerCheck, 'mintFreezeRevoked');
  assert.deepEqual(np2, np1);
  assert.ok(sc2.cfg.top10?.excludeAddresses['1nc1nerator11111111111111111111111111111111']);
  for (const p of ['6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN', 'LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn', 'strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m']) {
    assert.ok(sc2.cfg.top10?.excludeOwnerPrograms[p], p);
  }
  assert.equal(sc1.cfg.top10, undefined);
});

test('pickScoutConfig: sc1 until sc2 is locked, then sc2', () => {
  const locked = (vs: string[]) => (v: string) => (vs.includes(v) ? '2026-12-06T00:00:00Z' : null);
  assert.equal(pickScoutConfig(locked(['sc1'])).cfg.version, 'sc1');
  assert.equal(pickScoutConfig(locked(['sc1', 'sc2'])).cfg.version, 'sc2');
  assert.equal(pickScoutConfig(locked([])).cfg.version, 'sc2');
});

const holders = (list: [string, number, string | null][]) => ({ data: { attributes: { holders: list.map(([address, percentage, label], i) => ({ rank: i + 1, address, label, percentage: String(percentage) })) } } });

test('sc2 top 10: leaves out pool, LP, burn, authority and program-owned holders; unread owners stay in', () => {
  const body = holders([
    ['POOL', 40, null],
    ['LP2', 10, 'LP'],
    ['1nc1nerator11111111111111111111111111111111', 8, null],
    ['CURVE', 20, null],
    ['LOCKER', 6, null],
    ['w1', 5, null],
    ['w2', 4, null],
    ['w3', 3, null],
  ]);
  assert.deepEqual(holderAddresses(body).length, 8);
  const programs = new Set(['6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', 'LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn']);
  const addresses = new Set(Object.keys(sc2.cfg.top10!.excludeAddresses));
  const ownerOf = { CURVE: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', LOCKER: 'LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn', w1: '11111111111111111111111111111111', w2: null, w3: '11111111111111111111111111111111' };
  const r = top10FromHolders(body, 'POOL', iso(T0), { addresses, programs, ownerOf });
  assert.equal(r.top10Pct, 12);
  assert.equal(r.excluded, 5);
  assert.equal(r.ownersUnread, false);
  // Owner read failed: program-owned holders are kept (stricter).
  const failed = top10FromHolders(body, 'POOL', iso(T0), { addresses, programs, ownerOf: null });
  assert.equal(failed.top10Pct, 38);
  assert.equal(failed.ownersUnread, true);
  // sc1 behaviour without exclusions is unchanged: pool and LP label only.
  assert.equal(top10FromHolders(body, 'POOL', iso(T0)).top10Pct, 46);
});

test('sc2 deployer: mint and freeze authority from CoinGecko token info', () => {
  assert.deepEqual(authoritiesFromInfo({ data: { attributes: { mint_authority: 'no', freeze_authority: 'No' } } }), { mintAuthority: 'no', freezeAuthority: 'no' });
  assert.deepEqual(authoritiesFromInfo({ data: { attributes: { mint_authority: null } } }), { mintAuthority: null, freezeAuthority: null });
});

const tok = (over: Partial<ScoutRadarRow> = {}): ScoutRadarRow => ({
  mint: 'n', symbol: 'n', pool: 'pooln', priceUsd: 1, liquidityUsd: 50_000, ageHours: 2, dangers: [], token2022: { traps: [], unchecked: false }, devBook: null, ...over,
});
const pool: PoolRead = { at: iso(T0), priceUsd: 1, liquidityUsd: 50_000, buysM30: 10, sellsM30: 5, buysH24: 80, sellsH24: 40, buyersH24: 60 };
const h = (over: Partial<HolderRead> = {}): HolderRead => ({ at: iso(T0), top10Pct: 22, mintAuthority: 'no', freezeAuthority: 'no', ...over });

test('sc2 New pair: revoked mint and freeze = deployer checked; yes fails; missing = not checked; rug history still blocks', () => {
  const ok = newPair(tok(), pool, h(), sc2.cfg);
  assert.equal(ok.ok, true);
  assert.match(ok.why, /mint and freeze revoked/);
  assert.match(newPair(tok(), pool, h({ mintAuthority: 'yes' }), sc2.cfg).why, /mint authority not revoked/);
  assert.match(newPair(tok(), pool, h({ freezeAuthority: 'yes' }), sc2.cfg).why, /freeze authority not revoked/);
  const miss = newPair(tok(), pool, h({ freezeAuthority: null }), sc2.cfg);
  assert.equal(miss.ok, false);
  assert.equal(miss.onlyDeployer, true);
  assert.match(miss.why, /deployer not checked/);
  assert.match(newPair(tok({ devBook: { rugs: 1 } }), pool, h(), sc2.cfg).why, /rugged/);
  // sc1 still needs the deployer book read.
  assert.equal(newPair(tok(), pool, h(), sc1.cfg).onlyDeployer, true);
  assert.equal(newPair(tok({ devBook: { rugs: 0 } }), pool, h(), sc1.cfg).ok, true);
});

test('ra1 config: 20% removed or 10 points less locked; events on pumpswap only; methodology says so', () => {
  assert.equal(ra.version, 'ra1');
  assert.equal(ra.minRemoveSharePct, 20);
  assert.equal(ra.minLockedDropPts, 10);
  assert.deepEqual(ra.eventDexes, ['pumpswap']);
  const raw = require('../../config/rug-alarm-ra1.json') as { comment: string };
  assert.match(raw.comment, /only tracked on pumpswap pools/);
  assert.match(raw.comment, /guarded by the old rug rule/);
});

test('ra1 open positions: buy opens, half keeps it open, a sell closes it', () => {
  const rows = [
    { ts: iso(T0), book: 'A', kind: 'buy', mint: 'm1', pool: 'p1' },
    { ts: iso(T0 + H), book: 'A', kind: 'sell', mint: 'm1', part: 'half' as const },
    { ts: iso(T0), book: 'B', kind: 'buy', mint: 'm2', pool: 'p2' },
    { ts: iso(T0 + H), book: 'B', kind: 'sell', mint: 'm2', part: 'close' as const },
  ];
  assert.deepEqual(openPositions('books', rows).map((p) => p.mint), ['m1']);
  const pf = [
    { ts: iso(T0), book: 'guardian', kind: 'buy', mint: 'g1' },
    { ts: iso(T0 + H), book: 'guardian', kind: 'half', mint: 'g1' },
    { ts: iso(T0), book: 'trending', kind: 'buy', mint: 't1' },
    { ts: iso(T0 + H), book: 'trending', kind: 'sell', mint: 't1' },
  ];
  assert.deepEqual(openPositions('portfolio', pf).map((p) => p.mint), ['g1']);
});

test('ra1 pools to watch: real books first, radar pool when the log has none, one row per pool', () => {
  const ps = [
    { source: 'books' as const, book: 'all', mint: 'x', symbol: 'x', pool: 'px', entryAt: iso(T0) },
    { source: 'portfolio' as const, book: 'guardian', mint: 'g', symbol: 'g', pool: null, entryAt: iso(T0) },
    { source: 'books' as const, book: 'A', mint: 'x', symbol: 'x', pool: 'px', entryAt: iso(T0 - H) },
    { source: 'portfolio' as const, book: 'trending', mint: 'nopool', symbol: null, pool: null, entryAt: iso(T0) },
  ];
  const w = poolsToWatch(ps, { g: 'pg' }, ra);
  assert.deepEqual(w.map((x) => x.pool), ['pg', 'px']);
  assert.equal(w[1].since, iso(T0 - H));
});

test('ra1 alarm: removes since the last read at 20% or more, or locked down 10 points', () => {
  const ev = { data: [
    { attributes: { kind: 'remove', block_timestamp: iso(T0 - 2 * H), volume_in_usd: '9000' } },
    { attributes: { kind: 'remove', block_timestamp: iso(T0 + 5 * 60_000), volume_in_usd: '3000' } },
    { attributes: { kind: 'remove', block_timestamp: iso(T0 + 6 * 60_000), volume_in_usd: '2000' } },
    { attributes: { kind: 'add', block_timestamp: iso(T0 + 7 * 60_000), volume_in_usd: '50000' } },
  ] };
  const r = removedSince(ev, iso(T0));
  assert.deepEqual(r, { usd: 5000, events: 2, newest: iso(T0 + 6 * 60_000) });
  // $5,000 removed, $20,000 left: 20% of $25,000.
  assert.match(checkPool(undefined, { dex: 'pumpswap', reserveUsd: 20_000, lockedPct: 100 }, r, ra) ?? '', /^20% of the liquidity removed/);
  assert.equal(checkPool(undefined, { dex: 'pumpswap', reserveUsd: 21_000, lockedPct: 100 }, r, ra), null);
  const prev = { at: iso(T0), lockedPct: 100, reserveUsd: 30_000, eventsSince: iso(T0) };
  assert.match(checkPool(prev, { dex: 'raydium', reserveUsd: 30_000, lockedPct: 90 }, null, ra) ?? '', /locked liquidity fell 10 points/);
  assert.equal(checkPool(prev, { dex: 'raydium', reserveUsd: 30_000, lockedPct: 91 }, null, ra), null);
  assert.equal(checkPool(prev, { dex: 'raydium', reserveUsd: 30_000, lockedPct: null }, null, ra), null, 'missing locked share: no alarm, old rug rule still guards');
  assert.deepEqual(parsePoolLiq({ attributes: { address: 'p', reserve_in_usd: '482316.3', locked_liquidity_percentage: '100.0' }, relationships: { dex: { data: { id: 'pumpswap' } } } }), { address: 'p', read: { dex: 'pumpswap', reserveUsd: 482316.3, lockedPct: 100 } });
});

test('ra1 exits: every book sells on an alarm after its buy, before its other rules; old alarms drop after 48h', () => {
  const alarms = mergeAlarms({ old: [{ ts: iso(T0 - 50 * H), why: 'x' }] }, [{ ts: iso(T0), mint: 'm', symbol: 'm', pool: 'p', dex: 'pumpswap', why: '30% of the liquidity removed' }], T0, ra);
  assert.deepEqual(Object.keys(alarms), ['m']);
  assert.equal(alarmFor(alarms, 'm', iso(T0 - H)), 'Rug alarm: 30% of the liquidity removed');
  assert.equal(alarmFor(alarms, 'm', iso(T0 + 60_000)), null, 'an alarm before the buy does not count');
  const bk = loadBooksConfig(path.join(process.cwd(), BOOKS_CONFIG_PATH)).cfg;
  const tr: Track = { entryAt: iso(T0 - H), entryPrice: 1, entryPool: 50_000, peak: 1.6, low: 1, poolLow: 50_000, lastPriceAt: iso(T0) };
  const p = { mint: 'm', entryAt: iso(T0 - H), entryPrice: 1, entryPool: 50_000, halfDone: false };
  const inp = { nowMs: T0, watchExits: {}, sellTests: {} };
  assert.equal(exitFor(p, 1.6, 50_000, tr, inp, bk)?.part, 'half', 'without ra1: the half sale');
  assert.deepEqual(exitFor(p, 1.6, 50_000, tr, { ...inp, rugAlarms: alarms }, bk), { part: 'close', reason: 'Rug alarm: 30% of the liquidity removed' });
  const pf = loadPortfolioConfig(path.join(process.cwd(), PORTFOLIO_CONFIG_PATH)).cfg;
  const pos = { mint: 'm', symbol: 'm', entryAt: iso(T0 - H), entryPrice: 1, entryPool: 50_000, qty: 100, stake: 100, soldUsd: 0, halfSold: false } as unknown as Position;
  const run = { nowMs: T0, radar: [], quotes: {}, watchExits: {}, exitStatus: {}, lastPriceAt: {} };
  const q = { mint: 'm', symbol: 'm', priceUsd: 1.01, poolUsd: 50_000 };
  assert.equal(exitReason(pos, q, run, pf), null);
  assert.equal(exitReason(pos, q, { ...run, rugAlarms: alarms }, pf)?.reason, 'Rug alarm: 30% of the liquidity removed');
});
