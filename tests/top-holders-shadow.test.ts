import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchTopHolders, TOP_HOLDERS_FETCHED } from '../src/intelligence/fetch';
import { holderFacts } from '../src/intelligence/funnel';
import type { CoinGeckoClient } from '../src/intelligence/coingecko';

const M = (c: string): string => c.repeat(43) + '1';
const AT = '2026-12-05T12:00:00.000Z';
// 20 base58 single-letter owners (no 0, I, O, l).
const LETTERS = 'ABCDEFGHJKLMNPQRSTUV'.split('');

test('fetchTopHolders asks for 20, keeps the locked top 10 and labels the shadow list', async () => {
  const calls: { path: string; params: Record<string, string> | undefined }[] = [];
  const client = {
    get: async (path: string, params?: Record<string, string>) => {
      calls.push({ path, params });
      return {
        data: {
          attributes: {
            last_updated_at: AT,
            holders: LETTERS.map((c, i) => ({
              address: M(c),
              percentage: String(20 - i),
              label: i === 0 ? 'LP' : null,
            })),
          },
        },
      };
    },
  } as unknown as CoinGeckoClient;
  const r = await fetchTopHolders(client, M('z'));
  assert.equal(TOP_HOLDERS_FETCHED, 20);
  assert.deepEqual(calls[0].params, { holders: '20' });
  assert.equal(r.data.holders.length, 10);
  assert.deepEqual(Object.keys(r.data.holders[0]).sort(), ['address', 'percentage']);
  assert.equal(r.data.extended?.length, 20);
  assert.equal(r.data.extended?.[0].label, 'LP');
  assert.equal(r.data.extended?.[1].label, null);
});

test('holderFacts: the gate still reads the first 10; the shadow fills the pool slot from holder 11', () => {
  const holders = LETTERS.map((c, i) => ({ address: M(c), label: i === 0 ? 'LP' : null, pct: 20 - i }));
  const h = holderFacts({ fetchedAt: AT, lastUpdatedAt: null, holders }, M('z'), AT);
  // Gate: holders 2..10 (19+18+...+11) = 135; the LP slot is lost.
  assert.equal(h.top10ExclPool, 135);
  assert.equal(h.excluded, 1);
  assert.equal(h.largestExclPool, 19);
  // Shadow: holders 2..11 = 135 + 10.
  assert.equal(h.top10ExclPoolOf20, 145);
});

test('holderFacts: a list of 10 or fewer writes no shadow', () => {
  const holders = LETTERS.slice(0, 10).map((c, i) => ({ address: M(c), label: null, pct: 10 - i }));
  const h = holderFacts({ fetchedAt: AT, lastUpdatedAt: null, holders }, M('z'), AT);
  assert.equal(h.top10ExclPool, 55);
  assert.equal(h.top10ExclPoolOf20, undefined);
});
