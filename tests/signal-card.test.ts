import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { buildCard, loadSignalCardConfig, recordSignals, SIGNAL_CARD_CONFIG_PATH, SIGNALS, type SeenLog, type TokenResult } from '../src/intelligence/signal-card';

const { cfg } = loadSignalCardConfig(path.join(process.cwd(), SIGNAL_CARD_CONFIG_PATH));

test('signal card: sc1 config', () => {
  assert.equal(cfg.version, 'sc1');
  assert.equal(cfg.minN, 30);
});

test('signal card: first measurement is kept, unmeasured signals are skipped', () => {
  const seen: SeenLog = {};
  recordSignals(seen, [{ mint: 'A', top10Pct: 40, info: { devHoldingPct: 1, hasSocials: true } }], 't0');
  recordSignals(seen, [{ mint: 'A', top10Pct: 10, info: { devHoldingPct: 9, hasSocials: false } }], 't1');
  assert.deepEqual(seen.A.top10_over_30, { at: 't0', on: true });
  assert.deepEqual(seen.A.dev_over_5, { at: 't0', on: false });
  assert.equal(seen.A.mint_not_revoked, undefined);
  assert.ok(SIGNALS.every((s) => s.test({ mint: 'x' }) === null), 'an empty token measures nothing');
});

test('signal card: collecting below minN, a verdict above it, nothing measured late counts', () => {
  const seen: SeenLog = {};
  const results: TokenResult[] = [];
  const t0 = '2026-12-05T00:00:00.000Z';
  for (let i = 0; i < 40; i++) {
    seen[`W${i}`] = { top10_over_30: { at: t0, on: true } };
    seen[`O${i}`] = { top10_over_30: { at: t0, on: false } };
    results.push({ mint: `W${i}`, ts: t0, rug: i < 30 }, { mint: `O${i}`, ts: t0, rug: i < 2 });
  }
  seen.LATE = { top10_over_30: { at: '2026-12-05T05:00:00.000Z', on: true } };
  results.push({ mint: 'LATE', ts: t0, rug: true });
  const row = buildCard(seen, results, cfg).find((r) => r.id === 'top10_over_30')!;
  assert.equal(row.with.n, 40, 'the late measurement is left out');
  assert.equal(row.status, 'riskier');
  assert.match(row.proposal!, /needs a changelog, a backtest comparison and a devnet lock/);
  const few = buildCard(seen, results.slice(0, 20), cfg).find((r) => r.id === 'top10_over_30')!;
  assert.equal(few.status, 'collecting');
  assert.equal(few.proposal, null);
});
