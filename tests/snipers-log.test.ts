import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  GENESIS,
  SNIPERS_CONFIG_PATH,
  SNIPERS_SN1_PATH,
  SNIPERS_SN2_PATH,
  appendSnLog,
  buyKey,
  buysFrom,
  chainRows,
  fearGreedFrom,
  loadSnipersConfig,
  planReads,
  poolsFrom,
  readSnLog,
  snSummary,
  verifyChain,
  type SnRow,
} from '../src/portfolio/snipers-log';

const now = Date.parse('2026-12-06T16:00:00Z');

test('sn1, sn2 and sn2.1 configs load; sn2.1 reads 15 seconds net per wallet and covers every book and baseline', () => {
  const sn1 = loadSnipersConfig(path.join(process.cwd(), SNIPERS_SN1_PATH));
  assert.equal(sn1.cfg.version, 'sn1');
  assert.equal(sn1.cfg.launch?.windowSeconds, 60);
  const sn2 = loadSnipersConfig(path.join(process.cwd(), SNIPERS_SN2_PATH));
  assert.equal(sn2.cfg.version, 'sn2');
  assert.equal(sn2.cfg.boughtNetPerWallet, undefined);
  const { cfg, sha256 } = loadSnipersConfig(path.join(process.cwd(), SNIPERS_CONFIG_PATH));
  assert.equal(cfg.version, 'sn2.1');
  assert.equal(cfg.boughtNetPerWallet, true);
  assert.equal(sha256.length, 64);
  assert.notEqual(sha256, sn1.sha256);
  assert.notEqual(sha256, sn2.sha256);
  assert.deepEqual(cfg.books, ['main', 'A', 'B', 'C', 'S', 'all', 'trending']);
  assert.equal(cfg.windowSeconds, 15);
});

test('buysFrom keeps buy rows only and prefixes the main book', () => {
  const rows = [
    { ts: '2026-12-06T15:00:00Z', book: 'balanced', kind: 'buy', mint: 'M1', symbol: 'ONE', hash: 'h1' },
    { ts: '2026-12-06T15:10:00Z', book: 'balanced', kind: 'sell', mint: 'M1' },
    { ts: '2026-12-06T15:20:00Z', book: 'balanced', kind: 'half', mint: 'M1' },
  ];
  const b = buysFrom(rows, 'main:');
  assert.equal(b.length, 1);
  assert.deepEqual(b[0], { ts: '2026-12-06T15:00:00Z', book: 'main:balanced', mint: 'M1', symbol: 'ONE', pool: null, buyHash: 'h1' });
});

test('planReads groups by mint, oldest first, caps mints and expires old buys', () => {
  const buys = [
    { ts: '2026-12-06T15:30:00Z', book: 'A', mint: 'M2', symbol: null, pool: 'P2', buyHash: null },
    { ts: '2026-12-06T15:00:00Z', book: 'B', mint: 'M1', symbol: null, pool: 'P1', buyHash: null },
    { ts: '2026-12-06T15:45:00Z', book: 'all', mint: 'M1', symbol: null, pool: 'P1', buyHash: null },
    { ts: '2026-12-06T15:50:00Z', book: 'C', mint: 'M3', symbol: null, pool: null, buyHash: null },
    { ts: '2026-12-05T10:00:00Z', book: 'S', mint: 'M4', symbol: null, pool: null, buyHash: null },
    { ts: '2026-12-06T15:55:00Z', book: 'A', mint: 'M5', symbol: null, pool: null, buyHash: null },
  ];
  const done = new Set([buyKey(buys[5])]);
  const p = planReads(buys, done, now, { giveUpHours: 24, maxMintsPerRun: 2 });
  assert.deepEqual(p.reads.map((r) => r.mint), ['M1', 'M2']);
  assert.equal(p.reads[0].buys.length, 2);
  assert.deepEqual(p.expired.map((b) => b.mint), ['M4']);
});

test('poolsFrom picks the oldest dated pool and lists every address', () => {
  const raw = { data: [
    { attributes: { address: 'B', pool_created_at: '2026-12-05T00:49:20Z' } },
    { attributes: { address: 'A', pool_created_at: '2026-12-05T00:35:16Z' } },
    { attributes: { address: 'C', pool_created_at: null } },
  ] };
  const p = poolsFrom(raw);
  assert.deepEqual(p.oldest, { address: 'A', createdAt: '2026-12-05T00:35:16Z' });
  assert.deepEqual(p.addresses, ['B', 'A', 'C']);
  assert.equal(poolsFrom({}).oldest, null);
});

test('fearGreedFrom reads the latest daily value', () => {
  assert.deepEqual(fearGreedFrom({ fear_and_greed: [[1796342400000, 18, 'extreme_fear'], [1796428800000, 15, 'extreme_fear']] }), { day: '2026-12-05', value: 15, label: 'extreme fear' });
  assert.equal(fearGreedFrom({}), null);
  assert.equal(fearGreedFrom({ fear_and_greed: [['x']] }), null);
});

test('rows chain, verify, survive a round trip and break on edit', () => {
  const base = { ts: '2026-12-06T16:00:00Z', rulesVersion: 'sn1', book: 'A', buyTs: '2026-12-06T15:00:00Z', buyHash: null, mint: 'M1', symbol: null, snipersPct: 12.5, sniperWallets: 9, snipersHolding: 3, bundlersPct: 2, launchPool: 'P', lagMinutes: 60, late: false, why: 'x', fearGreed: null };
  const rows = chainRows(GENESIS, [base, { ...base, book: 'all', snipersPct: null, why: 'launch not measured' }]);
  assert.equal(rows[1].prevHash, rows[0].hash);
  assert.ok(verifyChain(rows));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sn1-'));
  appendSnLog(dir, rows);
  const back = readSnLog(dir);
  assert.ok(verifyChain(back));
  const bad = back.map((r, i) => (i === 0 ? { ...r, snipersPct: 1 } : r));
  assert.equal(verifyChain(bad), false);
  assert.deepEqual(snSummary(back as SnRow[]), { A: { buys: 1, measured: 1, medianSnipersPct: 12.5 }, all: { buys: 1, measured: 0, medianSnipersPct: null } });
});
