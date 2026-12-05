import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHolders40, pillsFor, pillTargets } from '../src/intelligence/holder-pills';

const raw = { data: { attributes: { holders: [
  { address: 'POOL', percentage: '30' },
  { address: 'S1', percentage: '4' },
  { address: 'S2', percentage: '2.5' },
  { address: 'B1', percentage: '1' },
  { address: 'X', percentage: '9', label: 'Raydium LP' },
] } } };

test('holder pills: pool and LP left out; snipers and bundlers are what they still hold', () => {
  const h = parseHolders40(raw, new Set(['POOL']));
  assert.deepEqual(h.map((x) => x.address), ['S1', 'S2', 'B1']);
  const p = pillsFor({ measured: true, sniperAddresses: ['S1', 'S2', 'GONE'], bundlerAddresses: ['B1', 'S2'] }, h, 't');
  assert.deepEqual([p.snipersPct, p.snipersHolding, p.bundlersPct, p.bundlersHolding], [6.5, 2, 3.5, 2]);
});

test('holder pills: unmeasured launch or wallets not kept show nothing', () => {
  assert.equal(pillsFor({ measured: false }, [], 't').snipersPct, null);
  assert.equal(pillsFor({ measured: true }, [], 't').bundlersPct, null);
  assert.equal(pillsFor(undefined, [], 't').snipersPct, null);
});

test('holder pills: targets are measured launches with wallets, trending first, cached for an hour', () => {
  const launch = { A: { measured: true, sniperAddresses: ['x'] }, B: { measured: true, sniperAddresses: ['x'] }, C: { measured: true }, D: { measured: false, sniperAddresses: ['x'] } };
  const tokens = [{ mint: 'A' }, { mint: 'B', trendingRank: 3 }, { mint: 'C', trendingRank: 1 }, { mint: 'D' }];
  assert.deepEqual(pillTargets(tokens, launch, {}, Date.parse('2026-12-06T00:00Z'), 60, 5), ['B', 'A']);
  assert.deepEqual(pillTargets(tokens, launch, { B: { at: '2026-12-05T23:30Z' } }, Date.parse('2026-12-06T00:00Z'), 60, 5), ['A']);
});
