/**
 * Judge Snapshot export + the dashboard reads it adds (token
 * detail from intelligence.json, 24h price history). Synthetic
 * temp state only; no API calls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildSnapshot, main as exportMain, secretHits } from '../scripts/export-snapshot';
import { readPriceHistory, readRadar, readTokenDetail } from '../src/server/dashboard';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(file: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

const NOW = Date.parse('2026-12-05T12:00:00.000Z');

function snapRow(mint: string, ts: string, priceUsd: number | null): Record<string, unknown> {
  return {
    ts, runId: 'r', mint, symbol: 'AAA', pool: 'P', phase: 'migrated', graduationPct: null,
    priceUsd, volumeH24Usd: 1000, liquidityUsd: 5000, holders: 10, safety: 80, safetyConfidence: 70,
    opportunity: 60, opportunityConfidence: 70, confidence: 70, tradeVolumeUsd: null, tradeCount: null,
    trendingRank: null,
  };
}

test('readTokenDetail: dangers, reasons and unavailable signals per mint; empty on a missing file', () => {
  const dir = tmpDir('detail-');
  assert.equal(readTokenDetail(dir).size, 0);
  fs.writeFileSync(
    path.join(dir, 'intelligence.json'),
    JSON.stringify({
      tokens: [
        { mint: 'M1', safety: { dangers: ['mint authority ACTIVE'], reasons: ['top-10 hold 61%'], unavailable: ['top holders'] }, opportunity: { unavailable: ['holder growth', 'top holders'] } },
        { mint: 'M2' },
        'junk',
      ],
    }),
  );
  const d = readTokenDetail(dir);
  assert.deepEqual(d.get('M1'), { dangers: ['mint authority ACTIVE'], reasons: ['top-10 hold 61%'], unavailable: ['top holders', 'holder growth'], top10Pct: null, top1Pct: null, marketCapUsd: null, uniqueTradersH24: null, holderTrend7dPct: null, safetyRaw: null, safetyCaps: [], opportunityParts: [], fading: null });
  assert.deepEqual(d.get('M2'), { dangers: [], reasons: [], unavailable: [], top10Pct: null, top1Pct: null, marketCapUsd: null, uniqueTradersH24: null, holderTrend7dPct: null, safetyRaw: null, safetyCaps: [], opportunityParts: [], fading: null });
  fs.writeFileSync(path.join(dir, 'intelligence.json'), '{not json');
  assert.equal(readTokenDetail(dir).size, 0);
});

test('readRadar carries dangers + notChecked from the latest snapshot', () => {
  const dir = tmpDir('radar-detail-');
  writeJsonl(path.join(dir, 'snapshots', '2026-12-05.jsonl'), [snapRow('M1', '2026-12-05T11:00:00.000Z', 1)]);
  fs.writeFileSync(path.join(dir, 'intelligence.json'), JSON.stringify({ tokens: [{ mint: 'M1', safety: { dangers: ['freeze authority ACTIVE'], reasons: [], unavailable: [] } }] }));
  const r = readRadar(dir, NOW);
  assert.deepEqual(r.tokens[0].dangers, ['freeze authority ACTIVE']);
  assert.deepEqual(r.tokens[0].notChecked, []);
});

test('readPriceHistory: last 24h only, oldest first, bad prices dropped, thinned to maxPoints', () => {
  const dir = tmpDir('prices-');
  writeJsonl(path.join(dir, 'snapshots', '2026-12-04.jsonl'), [
    snapRow('M1', '2026-12-04T10:00:00.000Z', 9), // older than 24h
    snapRow('M1', '2026-12-04T13:00:00.000Z', 1),
  ]);
  const today: Record<string, unknown>[] = [];
  for (let i = 0; i < 60; i += 1) today.push(snapRow('M1', new Date(Date.parse('2026-12-05T00:00:00.000Z') + i * 60_000).toISOString(), 2 + i));
  today.push(snapRow('M2', '2026-12-05T11:00:00.000Z', null));
  today.push(snapRow('M2', '2026-12-05T11:15:00.000Z', 0));
  writeJsonl(path.join(dir, 'snapshots', '2026-12-05.jsonl'), today);
  const h = readPriceHistory(dir, NOW, 10);
  assert.equal(h.M1.length, 10);
  assert.equal(h.M1[0][1], 1);
  assert.equal(h.M1[9][1], 61);
  assert.ok(h.M1.every((p, i) => i === 0 || p[0] > h.M1[i - 1][0]));
  assert.equal(h.M2, undefined);
});

test('buildSnapshot: all eight files, snapshot mode, chain status from the backtest', () => {
  const dir = tmpDir('snap-');
  const snap = buildSnapshot(dir, path.join(dir, 'no-config.json'), NOW);
  assert.deepEqual(Object.keys(snap).sort(), ['backtest.json', 'config.json', 'decisions.json', 'discovery.json', 'flags.json', 'meta.json', 'pages.json', 'prices.json', 'radar.json']);
  const meta = snap['meta.json'] as { mode: string; exportedAt: string; chainOk: boolean; dataBy: string };
  assert.equal(meta.mode, 'snapshot');
  assert.equal(meta.exportedAt, new Date(NOW).toISOString());
  assert.equal(meta.chainOk, true);
  assert.equal(meta.dataBy, 'CoinGecko API');
});

test('secretHits flags secret-like text and nothing else', () => {
  assert.deepEqual(secretHits({ 'a.json': { x: 'hello' } }), []);
  assert.deepEqual(secretHits({ 'a.json': { x: ['CG', 'abcdefghijkl'].join('-') }, 'b.json': [1] }), ['a.json']);
  assert.deepEqual(secretHits({ 'k.json': ['AIza', 'SyA1234567890abcdefghijklmnopqrstu'].join('') }), ['k.json']);
});

test('export main writes the files and refuses nothing on clean data', () => {
  const dir = tmpDir('snapmain-');
  const out = path.join(dir, 'out');
  const code = exportMain(['--stateDir', dir, '--out', out]);
  assert.equal(code, 0);
  assert.equal(fs.readdirSync(out).length, 9);
});
