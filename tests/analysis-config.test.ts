/**
 * Guardian AI v2 — analysis config tests (P0 Stage B2).
 *
 * Baseline: Technical Specification v1.4 §3.4, §3.5, §5.2 and P0
 * Implementation Plan v1.1 (Stage B2).
 *
 * Proven here:
 * - The default config carries the decided values (minPools 3,
 *   maxPools 5, thinPoolPct 10, momentumWindowH 24,
 *   quoteDeviationBps 300) and leaves RO-01 / RO-02 undecided
 *   (absoluteLiquidityThresholdUsd null, momentum poolScope /
 *   minChangePct null) — no threshold invented.
 * - The on-disk config/analysis.json parses to exactly the default.
 * - Validation fails closed on every broken field (bad pool counts,
 *   thinPoolPct out of range, a guessed absolute threshold of 0,
 *   an invalid momentum scope, a negative change threshold).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
  DEFAULT_ANALYSIS_CONFIG,
  loadAnalysisConfig,
  parseAnalysisConfig,
} from '../src/analysis/config';
import { AnalysisError } from '../src/analysis/types';

test('config: default carries the decided values, RO-01/RO-02 undecided', () => {
  const c = DEFAULT_ANALYSIS_CONFIG;
  assert.equal(c.version, '1.0.0');
  assert.equal(c.analysisRuleVersion, 'v1.4');
  assert.equal(c.minPools, 3);
  assert.equal(c.maxPools, 5);
  assert.equal(c.thinPoolPct, 10);
  assert.equal(c.momentumWindowH, 24);
  assert.equal(c.quoteDeviationBps, 300);
  // RO-01 / RO-02: explicitly undecided, not zero, not guessed.
  assert.equal(c.absoluteLiquidityThresholdUsd, null);
  assert.equal(c.momentum.poolScope, null);
  assert.equal(c.momentum.minChangePct, null);
  assert.equal(c.momentum.minPools, 3);
  assert.equal(c.momentum.windowH, 24);
});

test('config: on-disk config/analysis.json parses to the default', () => {
  const file = path.join(__dirname, '..', '..', 'config', 'analysis.json');
  assert.ok(fs.existsSync(file), 'config/analysis.json must exist');
  const loaded = loadAnalysisConfig(file);
  assert.deepEqual(loaded, DEFAULT_ANALYSIS_CONFIG);
});

test('config: loadAnalysisConfig fails closed on a missing file', () => {
  assert.throws(
    () => loadAnalysisConfig('/nonexistent/analysis.json'),
    (err: unknown) => err instanceof AnalysisError && err.code === 'INVALID_CONFIG',
  );
});

test('config: parse rejects a non-object', () => {
  assert.throws(
    () => parseAnalysisConfig(null),
    (err: unknown) => err instanceof AnalysisError && err.code === 'INVALID_CONFIG',
  );
  assert.throws(
    () => parseAnalysisConfig('not a config'),
    (err: unknown) => err instanceof AnalysisError && err.code === 'INVALID_CONFIG',
  );
});

test('config: parse rejects bad pool counts', () => {
  const bad = { ...DEFAULT_ANALYSIS_CONFIG, minPools: 0 };
  assert.throws(() => parseAnalysisConfig(bad), /minPools/);
  const bad2 = { ...DEFAULT_ANALYSIS_CONFIG, maxPools: 2 };
  assert.throws(() => parseAnalysisConfig(bad2), /maxPools/);
});

test('config: parse rejects thinPoolPct out of (0, 100]', () => {
  assert.throws(
    () => parseAnalysisConfig({ ...DEFAULT_ANALYSIS_CONFIG, thinPoolPct: 0 }),
    /thinPoolPct/,
  );
  assert.throws(
    () => parseAnalysisConfig({ ...DEFAULT_ANALYSIS_CONFIG, thinPoolPct: 101 }),
    /thinPoolPct/,
  );
});

test('config: parse rejects a zero absolute threshold (a guess, not undecided)', () => {
  assert.throws(
    () => parseAnalysisConfig({ ...DEFAULT_ANALYSIS_CONFIG, absoluteLiquidityThresholdUsd: 0 }),
    /absoluteLiquidityThresholdUsd/,
  );
  // A positive threshold is accepted (it is an owner decision, not a guess).
  const ok = parseAnalysisConfig({ ...DEFAULT_ANALYSIS_CONFIG, absoluteLiquidityThresholdUsd: 50_000 });
  assert.equal(ok.absoluteLiquidityThresholdUsd, 50_000);
});

test('config: parse rejects an invalid momentum scope / change threshold', () => {
  assert.throws(
    () =>
      parseAnalysisConfig({
        ...DEFAULT_ANALYSIS_CONFIG,
        momentum: { ...DEFAULT_ANALYSIS_CONFIG.momentum, poolScope: 'top2' },
      }),
    /poolScope/,
  );
  assert.throws(
    () =>
      parseAnalysisConfig({
        ...DEFAULT_ANALYSIS_CONFIG,
        momentum: { ...DEFAULT_ANALYSIS_CONFIG.momentum, minChangePct: -1 },
      }),
    /minChangePct/,
  );
  // A decided momentum standard is accepted (owner decision).
  const ok = parseAnalysisConfig({
    ...DEFAULT_ANALYSIS_CONFIG,
    momentum: { minPools: 3, windowH: 24, poolScope: 'top3', minChangePct: 5 },
  });
  assert.equal(ok.momentum.poolScope, 'top3');
  assert.equal(ok.momentum.minChangePct, 5);
});
