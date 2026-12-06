import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PRICE_GUARD_PATH, guardFile, guardPrices, loadPriceGuardConfig, pruneGuard } from '../src/portfolio/price-guard';

const { cfg } = loadPriceGuardConfig(path.join(process.cwd(), PRICE_GUARD_PATH));
const T0 = Date.parse('2026-12-06T13:00:00Z');
const M = 15 * 60_000;

test('pg1 config: 10x, confirmed by the next cycle', () => {
  assert.equal(cfg.version, 'pg1');
  assert.equal(cfg.maxJump, 10);
  assert.equal(cfg.confirmGapMin, 5);
});

test('a jump over 10x is held one cycle, then used when the next cycle still shows it', () => {
  let s = guardPrices({}, { a: 1 }, T0, cfg).state;
  let r = guardPrices(s, { a: 10 }, T0 + M, cfg);
  assert.deepEqual(r.held, [], 'exactly 10x passes');
  s = r.state;
  r = guardPrices(s, { a: 101 }, T0 + 2 * M, cfg);
  assert.deepEqual(r.held.map((h) => [h.mint, h.lastUsd, h.jump]), [['a', 10, 10.1]]);
  assert.equal(r.state.a.priceUsd, 10, 'the held read is not accepted');
  r = guardPrices(r.state, { a: 120 }, T0 + 3 * M, cfg);
  assert.deepEqual(r.held, [], 'confirmed');
  assert.equal(r.state.a.priceUsd, 120);
  assert.equal(r.state.a.pending, undefined);
});

test('a jump that goes back next cycle is never used; falls are not held, so a rug sells at once', () => {
  const s = guardPrices({}, { a: 1 }, T0, cfg).state;
  let r = guardPrices(s, { a: 541_576 }, T0 + M, cfg);
  assert.equal(r.held.length, 1);
  r = guardPrices(r.state, { a: 1.2 }, T0 + 2 * M, cfg);
  assert.deepEqual(r.held, []);
  assert.equal(r.state.a.priceUsd, 1.2);
  assert.equal(r.state.a.pending, undefined);
  assert.deepEqual(guardPrices(s, { a: 0.001 }, T0 + M, cfg).held, [], 'a crash read is used');
});

test('a second read in the same cycle does not confirm a jump', () => {
  const s = guardPrices({}, { a: 1 }, T0, cfg).state;
  const r = guardPrices(s, { a: 50 }, T0 + M, cfg);
  assert.equal(guardPrices(r.state, { a: 50 }, T0 + M + 60_000, cfg).held.length, 1);
});

test('the first read of a token, a missing price and a zero price hold nothing', () => {
  const r = guardPrices({}, { a: 1e9, b: null, c: 0 }, T0, cfg);
  assert.deepEqual(r.held, []);
  assert.deepEqual(Object.keys(r.state), ['a']);
});

test('guard file: state written, held reads logged, nothing before pg1 is locked; old entries pruned', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-'));
  const f = path.join(dir, 'price-guard.json');
  assert.equal(guardFile(f, { a: 1 }, T0, null).held.length, 0);
  assert.equal(fs.existsSync(f), false, 'not locked: nothing written');
  guardFile(f, { a: 1 }, T0, cfg);
  const r = guardFile(f, { a: 20 }, T0 + M, cfg);
  assert.deepEqual([...r.heldMints], ['a']);
  const log = fs.readFileSync(path.join(dir, 'held', '2026-12-06.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual([log[0].mint, log[0].jump, log[0].rules], ['a', 20, 'pg1']);
  assert.deepEqual(Object.keys(pruneGuard({ a: { priceUsd: 1, at: new Date(T0 - 4 * 864e5).toISOString() } }, T0)), []);
});
