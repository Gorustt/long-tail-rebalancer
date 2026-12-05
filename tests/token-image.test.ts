/**
 * Token logos: only https CoinGecko / GeckoTerminal URLs pass, the
 * placeholder counts as none, and the radar API keeps the newest
 * logo a mint had today (a later row without one does not erase it).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { safeImageUrl } from '../src/intelligence/token-image';
import { readRadar } from '../src/server/dashboard';

test('safeImageUrl: CoinGecko and GeckoTerminal https only', () => {
  assert.equal(safeImageUrl('https://coin-images.coingecko.com/coins/images/1/small/x.png?1'), 'https://coin-images.coingecko.com/coins/images/1/small/x.png?1');
  assert.equal(safeImageUrl('https://assets.geckoterminal.com/abc/logo.png'), 'https://assets.geckoterminal.com/abc/logo.png');
  assert.equal(safeImageUrl('http://assets.geckoterminal.com/a.png'), null);
  assert.equal(safeImageUrl('https://evil.example/a.png'), null);
  assert.equal(safeImageUrl('https://coingecko.com.evil.example/a.png'), null);
  assert.equal(safeImageUrl('https://user:pw@assets.geckoterminal.com/a.png'), null);
  assert.equal(safeImageUrl('javascript:alert(1)'), null);
  assert.equal(safeImageUrl('missing.png'), null);
  assert.equal(safeImageUrl('https://assets.geckoterminal.com/images/missing.png'), null);
  assert.equal(safeImageUrl(42), null);
  assert.equal(safeImageUrl('https://assets.geckoterminal.com/' + 'a'.repeat(700)), null);
});

test('readRadar: newest valid logo per mint, unsafe ones dropped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logo-'));
  const row = (mint: string, ts: string, imageUrl?: string) => ({
    ts, runId: 'r', mint, symbol: 'AAA', pool: 'P', phase: 'migrated', graduationPct: null, priceUsd: 1,
    volumeH24Usd: 1, liquidityUsd: 1, holders: 1, safety: 80, safetyConfidence: 70, opportunity: 60,
    opportunityConfidence: 70, confidence: 70, tradeVolumeUsd: null, tradeCount: null, trendingRank: null,
    ...(imageUrl ? { imageUrl } : {}),
  });
  fs.mkdirSync(path.join(dir, 'snapshots'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'snapshots', '2026-12-05.jsonl'), [
    row('M1', '2026-12-05T10:00:00.000Z', 'https://assets.geckoterminal.com/old.png'),
    row('M1', '2026-12-05T10:30:00.000Z', 'https://assets.geckoterminal.com/new.png'),
    row('M1', '2026-12-05T11:00:00.000Z'),
    row('M2', '2026-12-05T11:00:00.000Z', 'https://evil.example/x.png'),
    row('M3', '2026-12-05T11:00:00.000Z'),
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const r = readRadar(dir, Date.parse('2026-12-05T12:00:00.000Z'));
  const by = new Map(r.tokens.map((t) => [t.mint, t]));
  assert.equal(by.get('M1')?.imageUrl, 'https://assets.geckoterminal.com/new.png');
  assert.equal(by.get('M2')?.imageUrl, null);
  assert.equal(by.get('M3')?.imageUrl, null);
});
