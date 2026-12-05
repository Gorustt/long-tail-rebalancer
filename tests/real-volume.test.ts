import test from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { TradeData } from '../src/intelligence/fetch';
import { computeRawCompare, computeRealVolume, loadRealVolumeConfig } from '../src/intelligence/real-volume';

const cfg = loadRealVolumeConfig(path.join(process.cwd(), 'config', 'real-volume.json')).config;

let n = 0;
function t(over: Partial<TradeData>): TradeData {
  n += 1;
  return {
    blockNumber: n,
    blockTimestamp: new Date(Date.UTC(2026, 11, 5, 10, 0, n)).toISOString(),
    txHash: `tx${n}`,
    txFromAddress: `w${n}`,
    kind: 'buy',
    fromTokenAddress: null,
    toTokenAddress: null,
    fromTokenAmount: null,
    toTokenAmount: null,
    priceFromUsd: null,
    priceToUsd: null,
    volumeUsd: 100,
    ...over,
  };
}

test('rv1 config is version rv1 and its labels are the four we show', () => {
  assert.equal(cfg.version, 'rv1');
  assert.deepEqual(Object.values(cfg.verdict.labels), ['Mostly real', 'Mixed', 'Mostly fake', 'Not enough trades']);
});

test('organic buyers only: no wash, "Mostly real"', () => {
  const trades = Array.from({ length: 40 }, () => t({}));
  const r = computeRealVolume(trades, cfg);
  assert.equal(r.washSharePct, 0);
  assert.equal(r.realVolumeUsd, 4000);
  assert.equal(r.verdict, 'low');
  assert.equal(r.label, 'Mostly real');
});

test('a buy and a sell in the same transaction count as wash', () => {
  const organic = Array.from({ length: 30 }, () => t({}));
  const rt = [t({ txHash: 'same', txFromAddress: 'bot', kind: 'buy', volumeUsd: 1000 }), t({ txHash: 'same', txFromAddress: 'bot', kind: 'sell', volumeUsd: 1000 })];
  const r = computeRealVolume([...organic, ...rt], cfg);
  assert.equal(r.byPattern.sameTxRoundTrip, 2000);
  assert.equal(r.totalVolumeUsd, 5000);
  assert.equal(r.washSharePct, 40);
  assert.equal(r.verdict, 'mid');
});

test('one wallet buying and selling the same amount is wash; a trader who sold a small part is not', () => {
  const organic = Array.from({ length: 30 }, () => t({ volumeUsd: 10 }));
  const washer = [t({ txFromAddress: 'W', kind: 'buy', volumeUsd: 500 }), t({ txFromAddress: 'W', kind: 'sell', volumeUsd: 480 })];
  const trader = [t({ txFromAddress: 'T', kind: 'buy', volumeUsd: 500 }), t({ txFromAddress: 'T', kind: 'sell', volumeUsd: 100 })];
  const r = computeRealVolume([...organic, ...washer, ...trader], cfg);
  assert.equal(r.byPattern.walletRoundTrip, 980);
  assert.ok((r.washSharePct as number) >= 50);
  assert.equal(r.verdict, 'high');
  assert.equal(r.label, 'Mostly fake');
});

test('dust trades from a busy wallet pad the count', () => {
  const organic = Array.from({ length: 30 }, () => t({ volumeUsd: 50 }));
  const dust = Array.from({ length: 6 }, () => t({ txFromAddress: 'D', volumeUsd: 1 }));
  const r = computeRealVolume([...organic, ...dust], cfg);
  assert.equal(r.byPattern.dustPadding, 6);
  assert.equal(r.verdict, 'low');
});

test('too few trades or too little volume: "Not enough trades"', () => {
  assert.equal(computeRealVolume(Array.from({ length: 10 }, () => t({})), cfg).verdict, 'none');
  assert.equal(computeRealVolume(Array.from({ length: 40 }, () => t({ volumeUsd: 1 })), cfg).label, 'Not enough trades');
  assert.equal(computeRealVolume([], cfg).washSharePct, null);
});

test('raw compare: the share CoinGecko flagged as anomalous', () => {
  const raw = [...Array.from({ length: 30 }, () => ({ ...t({}), isAnomalous: false })), { ...t({ volumeUsd: 1000 }), isAnomalous: true }];
  const c = computeRawCompare(raw, cfg, '2026-12-05T10:00:00Z');
  assert.equal(c.rawTradeCount, 31);
  assert.equal(c.anomalousTradeCount, 1);
  assert.equal(c.anomalousSharePct, 25);
  assert.equal(computeRawCompare([t({})], cfg, 'x').anomalousSharePct, null);
});

test('snapshot export: newest row per token, with source, time and the newest CoinGecko compare', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { appendRealVolumeRows } = await import('../src/intelligence/real-volume');
  const { buildRealVolumeSnapshot } = await import('../src/scoreboard/export');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-'));
  const now = Date.parse('2026-12-05T12:00:00Z');
  const result = computeRealVolume(Array.from({ length: 40 }, () => t({})), cfg);
  const row = (ts: string, raw: boolean) => ({
    ts, runId: 'r', mint: 'M1', symbol: 'ONE', pool: 'P1', fetchedAt: ts, source: 'CoinGecko onchain /pools/P1/trades',
    rulesVersion: 'rv1', rulesHash: 'h', scoring: 'full' as const, result,
    ...(raw ? { rawCompare: computeRawCompare([{ ...t({ volumeUsd: 100 }), isAnomalous: true }, { ...t({ volumeUsd: 300 }), isAnomalous: false }], cfg, ts) } : {}),
  });
  appendRealVolumeRows(dir, [row('2026-12-05T10:00:00Z', true)]);
  appendRealVolumeRows(dir, [row('2026-12-05T11:00:00Z', false)]);
  appendRealVolumeRows(dir, [{ ...row('2026-12-02T11:00:00Z', false), mint: 'OLD' }]);
  const snap = buildRealVolumeSnapshot(dir, path.join(process.cwd(), 'config', 'real-volume.json'), now) as {
    rulesVersion: string; lockedAt: string | null; tokens: Record<string, { ts: string; label: string; anomalousSharePct: number | null; source: string }>;
  };
  assert.equal(snap.rulesVersion, 'rv1');
  assert.equal(snap.lockedAt, null);
  assert.deepEqual(Object.keys(snap.tokens), ['M1']);
  assert.equal(snap.tokens.M1.ts, '2026-12-05T11:00:00Z');
  assert.equal(snap.tokens.M1.label, 'Mostly real');
  assert.equal(snap.tokens.M1.anomalousSharePct, 25);
  assert.match(snap.tokens.M1.source, /CoinGecko/);
});
