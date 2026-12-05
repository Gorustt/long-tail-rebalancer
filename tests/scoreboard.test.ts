import test from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import {
  Candle,
  compareMeans,
  computeScoreboard,
  confident,
  Entry,
  flagCards,
  evaluateTrade,
  groupStats,
  loadScoreboardConfig,
  randomBaseline,
  TradeResult,
} from '../src/scoreboard/scoreboard';
import { buildEntries, poolNeeds } from '../scripts/scoreboard';
import { memoFor, lockedAt } from '../src/scoreboard/rules-lock';
import { SnapshotRow } from '../src/intelligence/snapshots';
import { FlagRow } from '../src/intelligence/flags';
import { UniverseRow } from '../src/intelligence/universe';

const loaded = loadScoreboardConfig(path.join(process.cwd(), 'config', 'scoreboard.json'));
const cfg = loaded.config;
const loadedSb1 = loadScoreboardConfig(path.join(process.cwd(), 'config', 'scoreboard-sb1.json'));
const sb1 = loadedSb1.config;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const NOW = T0 + 72 * 3_600_000;

/** Flat 15-min candles from t0 for `hours`, at `price`; `low` overrides the lows. */
function flat(t0Ms: number, hours: number, price: number, opts: { closeAt?: number; low?: number; lowAtH?: number } = {}): Candle[] {
  const out: Candle[] = [];
  for (let s = t0Ms / 1000 - 900; s < t0Ms / 1000 + hours * 3600; s += 900) {
    const h = (s * 1000 - t0Ms) / 3_600_000;
    const close = opts.closeAt !== undefined && h >= 0 ? opts.closeAt : price;
    const low = opts.low !== undefined && opts.lowAtH !== undefined && Math.abs(h - opts.lowAtH) < 0.2 ? opts.low : Math.min(price, close);
    out.push([s, Math.max(price, close), low, close]);
  }
  return out;
}

const e = (mint: string, price = 1, ts = new Date(T0).toISOString()): Entry => ({ mint, symbol: mint.toUpperCase(), pool: `P${mint}`, ts, priceUsd: price });

test('sb1 config: $100, 6h, 3% cost, 2x entry band, 30 to call', () => {
  assert.equal(sb1.version, 'sb1');
  assert.equal(sb1.trade.positionUsd, 100);
  assert.equal(sb1.trade.horizonHours, 6);
  assert.equal(sb1.trade.costPct, 3);
  assert.equal(sb1.trade.entryBandMultiple, 2);
  assert.equal(sb1.report.minResolved, 30);
  assert.equal(sb1.groups?.minConfidence, undefined);
  assert.match(loadedSb1.hash, /^[0-9a-f]{64}$/);
});

test('sb2 config: only the group split and the cards change; trade, rug, baselines and budget are sb1', () => {
  assert.equal(cfg.version, 'sb2');
  assert.equal(cfg.groups?.minConfidence, 50);
  assert.equal(cfg.report.cards, 8);
  assert.equal(cfg.report.minResolved, sb1.report.minResolved);
  assert.deepEqual(cfg.trade, sb1.trade);
  assert.deepEqual(cfg.rug, sb1.rug);
  assert.deepEqual(cfg.baselines, sb1.baselines);
  assert.deepEqual(cfg.budget, sb1.budget);
  assert.notEqual(loaded.hash, loadedSb1.hash);
  const log = (cfg as unknown as { changelog: string[] }).changelog;
  assert.ok(Array.isArray(log) && log.some((l) => /sb2/.test(l)), 'sb2 needs a changelog line');
});

test('confident: both confidences at the bar; a missing one never passes', () => {
  assert.equal(confident({ safetyConfidence: 50, opportunityConfidence: 70 }, 50), true);
  assert.equal(confident({ safetyConfidence: 49.9, opportunityConfidence: 100 }, 50), false);
  assert.equal(confident({ safetyConfidence: 80, opportunityConfidence: null }, 50), false);
  assert.equal(confident({} as unknown as { safetyConfidence: null; opportunityConfidence: null }, 50), false);
});

test('a token that doubles returns +94% after the 3% cost', () => {
  const r = evaluateTrade(e('a'), flat(T0, 8, 1, { closeAt: 2 }), cfg, 6, NOW);
  assert.equal(r.status, 'done');
  assert.equal(r.valueUsd, 194);
  assert.equal(r.returnPct, 94);
  assert.equal(r.rug, false);
});

test('a -90% low within 6h is a rug', () => {
  const r = evaluateTrade(e('b'), flat(T0, 8, 1, { closeAt: 0.5, low: 0.1, lowAtH: 3 }), cfg, 6, NOW);
  assert.equal(r.rug, true);
  assert.equal(r.returnPct, -51.5);
});

test('still open, no price and a price from another market are never scored', () => {
  assert.equal(evaluateTrade(e('c', 1, new Date(NOW - 3_600_000).toISOString()), flat(NOW - 3_600_000, 1, 1), cfg, 6, NOW).status, 'open');
  assert.equal(evaluateTrade(e('d'), [], cfg, 6, NOW).status, 'no-price');
  // Pool trades at $1, the entry said $10 (a pool switch): mismatch.
  assert.equal(evaluateTrade(e('f', 10), flat(T0, 8, 1), cfg, 6, NOW).status, 'price-mismatch');
});

test('group stats: net $, Wilson rug rate, bootstrap interval', () => {
  const results: TradeResult[] = [
    { mint: 'a', symbol: null, ts: 'x', status: 'done', valueUsd: 200, returnPct: 100, rug: false },
    { mint: 'b', symbol: null, ts: 'x', status: 'done', valueUsd: 10, returnPct: -90, rug: true },
    { mint: 'c', symbol: null, ts: 'x', status: 'open', valueUsd: null, returnPct: null, rug: null },
  ];
  const g = groupStats(results, cfg, 1);
  assert.equal(g.done, 2);
  assert.equal(g.open, 1);
  assert.equal(g.netUsd, 10);
  assert.equal(g.rugs.k, 1);
  assert.equal(g.rugs.n, 2);
  assert.ok((g.meanCi.lo as number) <= 5 && (g.meanCi.hi as number) >= 5);
});

test('fewer than 30 finished trades is too early to call', () => {
  const g = groupStats([{ mint: 'a', symbol: null, ts: 'x', status: 'done', valueUsd: 200, returnPct: 100, rug: false }], cfg, 1);
  assert.equal(compareMeans(g, g, 30), 'too-early');
});

test('random baseline is seeded (same numbers every run)', () => {
  const pool: TradeResult[] = Array.from({ length: 40 }, (_, i) => ({ mint: `m${i}`, symbol: null, ts: 'x', status: 'done', valueUsd: i * 5, returnPct: i * 5 - 100, rug: false }));
  const a = randomBaseline(pool, 10, cfg);
  const b = randomBaseline(pool, 10, cfg);
  assert.deepEqual(a, b);
  assert.equal(a.draws, 1000);
  assert.ok((a.lowNetUsd as number) <= (a.medianNetUsd as number) && (a.medianNetUsd as number) <= (a.highNetUsd as number));
  assert.equal(randomBaseline(pool, 50, cfg).draws, 0);
});

test('computeScoreboard: allowed, refused (loss avoided), before lock vs live', () => {
  const candles = new Map<string, Candle[]>([
    ['Pwin', flat(T0, 30, 1, { closeAt: 1.5 })],
    ['Plose', flat(T0, 30, 1, { closeAt: 0.1, low: 0.05, lowAtH: 2 })],
  ]);
  const sb = computeScoreboard(
    {
      nowMs: NOW,
      lockedAt: new Date(T0 + 3_600_000).toISOString(),
      universe: [e('win'), e('lose')],
      allowedByPreset: { safe: [e('win')] },
      refusedByPreset: { safe: [e('lose')] },
      trending: [e('lose')],
      candlesByKey: candles,
    },
    cfg,
    6,
  );
  const safe = sb.presets[0];
  assert.equal(safe.allowed.netUsd, 46);
  assert.equal(safe.refused.netUsd, -90);
  assert.equal(safe.lossAvoidedUsd, -90);
  assert.equal(safe.refused.rugs.k, 1);
  assert.equal(safe.split.beforeLock.done, 1);
  assert.equal(safe.split.live.done, 0);
  assert.equal(safe.vsBuyAll, 'too-early');
  assert.equal(safe.recent[0].mint, 'win');
});

test('buildEntries: first full sighting, first flag per preset, refused only after 24h, light rows skipped', () => {
  const snap = (mint: string, h: number, scoring: 'full' | 'light' = 'full', price = 1): SnapshotRow =>
    ({ ts: new Date(T0 + h * 3_600_000).toISOString(), runId: 'r', mint, symbol: mint, pool: `P${mint}`, priceUsd: price, scoring } as unknown as SnapshotRow);
  const flag = (mint: string, h: number, preset: 'safe' | 'balanced' | 'degen'): FlagRow =>
    ({ kind: 'flag', ts: new Date(T0 + h * 3_600_000).toISOString(), preset, mint, symbol: mint, pool: `P${mint}`, priceUsd: 2 } as unknown as FlagRow);
  const uni = (mint: string, h: number): UniverseRow =>
    ({ ts: new Date(T0 + h * 3_600_000).toISOString(), runId: 'r', mint, symbol: mint, pool: `P${mint}`, priceUsd: 1, source: 'trending_pools' } as unknown as UniverseRow);
  const entries = buildEntries(
    [snap('a', 0, 'light'), snap('a', 1), snap('a', 2), snap('b', 0), snap('c', 60), snap('l', 0, 'light')],
    [flag('a', 5, 'safe'), flag('a', 9, 'safe')],
    [uni('b', 0), uni('b', 3), uni('z', 70)],
    [],
    sb1,
    NOW,
  );
  assert.equal(entries.notEnoughByPreset, undefined);
  assert.deepEqual(entries.universe.map((x) => [x.mint, x.ts]).sort(), [['a', new Date(T0 + 3_600_000).toISOString()], ['b', new Date(T0).toISOString()], ['c', new Date(T0 + 60 * 3_600_000).toISOString()]]);
  assert.deepEqual(entries.allowedByPreset.safe.map((x) => [x.mint, x.priceUsd]), [['a', 2]]);
  assert.deepEqual(entries.refusedByPreset.safe.map((x) => x.mint), ['b']); // c is under 24h old
  assert.deepEqual(entries.refusedByPreset.degen.map((x) => x.mint).sort(), ['a', 'b']);
  assert.deepEqual(entries.trending.map((x) => x.mint), ['b']); // z's 6h is not over
  assert.equal(entries.lightSkipped, 1);
  const needs = poolNeeds(entries.universe, sb1);
  assert.equal(needs.get('Pa')?.toSec, Math.floor((T0 + 3_600_000) / 1000) + 24 * 3600 + 900);
});

test('rules memo text and lock time only for the current hash', () => {
  assert.equal(memoFor('scoreboard', 'sb1', 'abc'), 'guardian-scoreboard-rules|sb1:abc');
  assert.equal(memoFor('real-volume', 'rv1', 'abc'), 'guardian-real-volume-rules|rv1:abc');
  const lock = { sb1: { version: 'sb1', hash: 'h1', memo: 'm', tx: 't', at: '2026-12-05T12:00:00Z' } };
  assert.equal(lockedAt(lock, 'sb1', 'h1'), '2026-12-05T12:00:00Z');
  assert.equal(lockedAt(lock, 'sb1', 'h2'), null);
  assert.equal(lockedAt(lock, 'rv1', 'h1'), null);
});

test('buildEntries sb2: allowed = first confident flag, not enough data = never confident, any flag = sb1 group', () => {
  const flag = (mint: string, h: number, sc: number | null, oc: number | null, price = 2): FlagRow =>
    ({ kind: 'flag', ts: new Date(T0 + h * 3_600_000).toISOString(), preset: 'safe', mint, symbol: mint, pool: `P${mint}`, priceUsd: price,
      safety: 80, safetyConfidence: sc, opportunity: 60, opportunityConfidence: oc } as unknown as FlagRow);
  const entries = buildEntries(
    [],
    [
      flag('a', 1, 40, 90, 1), // a: first flag under the bar ...
      flag('a', 3, 70, 90, 3), // ... then confident: allowed enters here, sb1 entered at h1
      flag('n', 2, 30, 30), // n: never confident
      flag('n', 4, null, 80),
      flag('k', 5, 50, 50), // k: confident at once
    ],
    [],
    [],
    cfg,
    NOW,
  );
  assert.deepEqual(entries.allowedByPreset.safe.map((x) => [x.mint, x.priceUsd]).sort(), [['a', 3], ['k', 2]]);
  assert.deepEqual(entries.notEnoughByPreset?.safe.map((x) => x.mint), ['n']);
  assert.deepEqual(entries.anyFlagByPreset?.safe.map((x) => [x.mint, x.priceUsd]).sort(), [['a', 1], ['k', 2], ['n', 2]]);
  const a = entries.allowedByPreset.safe.find((x) => x.mint === 'a');
  assert.deepEqual(a?.scores, { safety: 80, safetyConfidence: 70, opportunity: 60, opportunityConfidence: 90 });
  assert.equal(entries.notEnoughByPreset?.safe[0].scores?.safetyConfidence, 30);
});

test('computeScoreboard sb2: not-enough-data group, sb1 any-flag group and at-flag-to-now cards', () => {
  const candles = new Map<string, Candle[]>([
    ['Pwin', flat(T0, 30, 1, { closeAt: 1.5 })],
    ['Plose', flat(T0, 30, 1, { closeAt: 0.1, low: 0.05, lowAtH: 2 })],
  ]);
  const later = new Date(T0 + 3_600_000).toISOString();
  const win = { ...e('win'), scores: { safety: 90, safetyConfidence: 80, opportunity: 70, opportunityConfidence: 60 } };
  const lose = { ...e('lose', 1, later), scores: { safety: 100, safetyConfidence: 30, opportunity: 50, opportunityConfidence: 40 } };
  const sb = computeScoreboard(
    {
      nowMs: NOW,
      lockedAt: null,
      universe: [e('win'), e('lose')],
      allowedByPreset: { safe: [win] },
      refusedByPreset: { safe: [] },
      notEnoughByPreset: { safe: [lose] },
      anyFlagByPreset: { safe: [win, lose] },
      trending: [],
      candlesByKey: candles,
    },
    cfg,
    6,
  );
  const safe = sb.presets[0];
  assert.equal(safe.allowed.netUsd, 46);
  assert.equal(safe.notEnough?.netUsd, -90);
  assert.equal(safe.notEnough?.rugs.k, 1);
  assert.equal(safe.anyFlag?.done, 2);
  assert.ok(Math.abs((safe.anyFlag?.netUsd ?? 0) - (46 - 90)) <= 1); // the two groups together, rounding aside
  assert.deepEqual(safe.cards?.map((c) => [c.mint, c.group]), [['lose', 'not-enough-data'], ['win', 'allowed']]); // newest first
  const w = safe.cards?.find((c) => c.mint === 'win');
  assert.equal(w?.returnPct, 45.5);
  assert.equal(w?.latestPct, 50); // last close 1.5 vs entry 1
  assert.equal(w?.scores?.safety, 90);
  // An sb1 input (no notEnough group) keeps the sb1 shape.
  const old = computeScoreboard({ nowMs: NOW, lockedAt: null, universe: [], allowedByPreset: { safe: [win] }, refusedByPreset: { safe: [] }, trending: [], candlesByKey: candles }, cfg, 6);
  assert.equal(old.presets[0].notEnough, undefined);
  assert.equal(old.presets[0].cards, undefined);
});

test('flagCards: finished trades only, capped, latest close at or after the entry', () => {
  const candles = new Map<string, Candle[]>([['Pa', flat(T0, 30, 2, { closeAt: 1 })]]);
  const a = e('a', 2);
  const open = e('o', 1, new Date(NOW - 3_600_000).toISOString());
  const rs = [evaluateTrade(a, candles.get('Pa') ?? null, cfg, 6, NOW)];
  const cards = flagCards([a, open], [...rs, evaluateTrade(open, null, cfg, 6, NOW)], [], [], candles, 8);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].latestPct, -50);
  assert.equal(cards[0].scores, null);
  assert.equal(flagCards([a], rs, [], [], candles, 0).length, 0);
});
