import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { applyDeployers, DEPLOYER_CONFIG_PATH, deployerBacktest, devRecord, devText, loadDeployerConfig, mintOutcomes, updateBook, type DeployerBook } from '../src/intelligence/deployers';

const { cfg } = loadDeployerConfig(path.join(process.cwd(), DEPLOYER_CONFIG_PATH));

test('deployers: dv1 config with a changelog', () => {
  assert.equal(cfg.version, 'dv1');
  assert.equal(cfg.danger.minEarlierRugs, 1);
  assert.equal(cfg.maxLaunchesForOnePerson, 30);
});

test('deployers: mint outcome is the worst latest outcome over its flags', () => {
  const flags = [{ flagId: 'f1', mint: 'A', ts: '1' }, { flagId: 'f2', mint: 'A', ts: '2' }, { flagId: 'f3', mint: 'B', ts: '3' }];
  const o = mintOutcomes(flags, [
    { flagId: 'f1', ts: '2026-12-05T01:00Z', status: 'PENDING' },
    { flagId: 'f1', ts: '2026-12-05T06:00Z', status: 'RUN' },
    { flagId: 'f2', ts: '2026-12-05T03:00Z', status: 'RUG' },
    { flagId: 'f3', ts: '2026-12-05T02:00Z', status: 'PENDING' },
    { flagId: 'zz', ts: '2026-12-05T02:00Z', status: 'RUG' },
  ]);
  assert.deepEqual(o, { A: { outcome: 'RUG', at: '2026-12-05T03:00Z' }, B: { outcome: 'OPEN', at: '2026-12-05T02:00Z' } });
});

test('deployers: book keeps entries for good and refreshes outcomes', () => {
  let book: DeployerBook = { devs: {} };
  book = updateBook(book, { A: 'DEV', B: 'DEV', C: null }, { A: 'AAA' }, {}, 't0');
  assert.equal(Object.keys(book.devs.DEV.mints).length, 2);
  book = updateBook(book, {}, {}, { A: { outcome: 'RUG', at: '2026-12-05T03:00Z' } }, 't1');
  assert.equal(book.devs.DEV.mints.B.firstSeen, 't0', 'not dropped when the 48h cache forgets it');
  assert.equal(book.devs.DEV.mints.A.outcome, 'RUG');
  const r = devRecord(book, 'DEV', 'B', '2026-12-06T00:00Z', cfg);
  assert.deepEqual([r.others, r.rugs, r.rugSymbols[0]], [1, 1, 'AAA']);
  assert.equal(devRecord(book, 'DEV', 'B', '2026-12-05T02:00Z', cfg).rugs, 0, 'a rug recorded after the moment does not count');
  assert.equal(devRecord(book, 'DEV', 'A', '2026-12-06T00:00Z', cfg).rugs, 0, 'a token never counts against itself');
  assert.equal(devText(r), '1 other launch Guardian saw from this creator wallet: 1 rugged (AAA)');
});

test('deployers: danger only after the lock, never for a shared address', () => {
  const book: DeployerBook = { devs: { DEV: { mints: { A: { firstSeen: 't', symbol: 'AAA', outcome: 'RUG', outcomeAt: '2026-12-05T00:00Z' }, B: { firstSeen: 't', symbol: 'B', outcome: null, outcomeAt: null } } } } };
  const mk = () => [{ mint: 'B', info: { devAddress: 'DEV' }, presets: { safe: { verdict: 'pass' } }, brief: { reds: [] } }];
  const before = mk();
  assert.equal(applyDeployers(before, book, cfg, false, '2026-12-06T00:00Z'), 0);
  assert.equal(before[0].presets.safe.verdict, 'pass');
  assert.equal((before[0] as { devBook?: { rugs: number } }).devBook?.rugs, 1);
  const after = mk();
  assert.equal(applyDeployers(after, book, cfg, true, '2026-12-06T00:00Z'), 1);
  assert.equal(after[0].presets.safe.verdict, 'fail');
  assert.deepEqual((after[0] as { dangers?: string[] }).dangers, ['dev:rug-history']);
  applyDeployers(after, book, cfg, true, '2026-12-06T00:00Z');
  assert.equal(after[0].brief.reds.length, 1, 'idempotent');
  const shared: DeployerBook = { devs: { PAD: { mints: Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`M${i}`, { firstSeen: 't', symbol: null, outcome: i === 0 ? 'RUG' : null, outcomeAt: i === 0 ? '2026-12-05T00:00Z' : null }])) } } };
  const s = [{ mint: 'M5', info: { devAddress: 'PAD' }, presets: { safe: { verdict: 'pass' } } }];
  assert.equal(applyDeployers(s, shared, cfg, true, '2026-12-06T00:00Z'), 0);
});

test('deployers: backtest splits flags by an earlier creator rug', () => {
  const book: DeployerBook = { devs: { DEV: { mints: {
    A: { firstSeen: 't', symbol: 'A', outcome: 'RUG', outcomeAt: '2026-12-05T01:00Z' },
    B: { firstSeen: 't', symbol: 'B', outcome: 'RUG', outcomeAt: '2026-12-05T09:00Z' },
  } } } };
  const flags = [{ flagId: 'a', mint: 'A', ts: '2026-12-05T00:00Z' }, { flagId: 'b', mint: 'B', ts: '2026-12-05T05:00Z' }, { flagId: 'c', mint: 'X', ts: '2026-12-05T05:00Z' }];
  const outcomes = { A: { outcome: 'RUG' as const, at: '2026-12-05T01:00Z' }, B: { outcome: 'RUG' as const, at: '2026-12-05T09:00Z' } };
  const r = deployerBacktest(flags, outcomes, book, cfg);
  assert.equal(r.creatorKnown, 2);
  assert.deepEqual(r.marked, { flags: 1, rugs: 1, resolved: 1 });
  assert.deepEqual(r.rest, { flags: 1, rugs: 1, resolved: 1 });
});
