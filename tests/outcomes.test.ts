import test from 'node:test';
import assert from 'node:assert/strict';
import { OhlcvCandle } from '../src/intelligence/fetch';
import { DEFAULT_RADAR_CONFIG } from '../src/intelligence/radar-scores';
import { FlagRow } from '../src/intelligence/flags';
import {
  evaluateOutcome,
  shouldFollowMigration,
  computePresetMetrics,
  computeRecall,
  computeBaselines,
  OutcomeResult,
} from '../src/intelligence/outcomes';
import { UniverseRow } from '../src/intelligence/universe';

const CFG = DEFAULT_RADAR_CONFIG;
const FLAG_TS = '2026-12-05T01:00:00.000Z';
const FLAG_MS = Date.parse(FLAG_TS);

function flag(over: Partial<FlagRow> = {}): FlagRow {
  return {
    flagId: 'flag-Mint1111-balanced-1000',
    kind: 'flag',
    ts: FLAG_TS,
    preset: 'balanced',
    mint: 'Mint111111111111111111111111111111111111111',
    symbol: 'TKN',
    pool: 'Pool1',
    phase: 'other',
    graduationPct: null,
    priceUsd: 0.001,
    marketCapUsd: 100_000,
    liquidityUsd: 50_000,
    holders: 1_000,
    safety: 90,
    safetyConfidence: 100,
    opportunity: 75,
    opportunityConfidence: 80,
    confidence: 80,
    reason: 'opportunity 75 >= 60, safety 90 >= 70',
    earlyTrades: null,
    safetyVersion: 'safety-v1',
    opportunityVersion: 'opportunity-v1',
    configHash: 'cfghash',
    prevHash: '',
    hash: 'h',
    ...over,
  };
}

/** 15-min candles: [unix ts, open, high, low, close, volume]. */
function candle(minAfterFlag: number, open: number, high: number, low: number, close: number): OhlcvCandle {
  return { ts: FLAG_MS / 1000 + minAfterFlag * 60, open, high, low, close, volume: 1000 };
}

test('outcomes: RUN at 2x with the lead time at 1.5x', () => {
  const candles = [
    candle(-60, 0.0009, 0.00095, 0.00085, 0.0009), // 1h before: flat (not late)
    candle(0, 0.001, 0.0011, 0.0009, 0.00105),
    candle(15, 0.00105, 0.0016, 0.001, 0.0015), // first >= 1.5x at +15 min
    candle(30, 0.0015, 0.0021, 0.0014, 0.002), // first >= 2x at +30 min
    candle(45, 0.002, 0.0022, 0.0019, 0.0021),
  ];
  const r = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 60 * 60_000);
  assert.equal(r.status, 'RUN');
  assert.equal(r.leadTimeMin, 15);
  assert.equal(r.runAtMin, 30);
  assert.equal(r.peakMultiple, 2.2);
  assert.equal(r.late, false);
});

test('outcomes: RUG on an 80% price fall within 6h', () => {
  const candles = [
    candle(0, 0.001, 0.0011, 0.0009, 0.001),
    candle(60, 0.001, 0.001, 0.0002, 0.00019), // close 0.19x at +60 min
  ];
  const r = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 2 * 3_600_000);
  assert.equal(r.status, 'RUG');
  assert.equal(r.rugAtMin, 60);
});

test('outcomes: RUG on a 70% liquidity fall (price flat)', () => {
  const candles = [candle(0, 0.001, 0.0011, 0.0009, 0.001), candle(120, 0.001, 0.0011, 0.0009, 0.001)];
  const r = evaluateOutcome(flag(), candles, 14_000, CFG, FLAG_MS + 3 * 3_600_000);
  assert.equal(r.status, 'RUG');
});

test('outcomes: a pump-then-rug is a RUN (the first event wins)', () => {
  const candles = [
    candle(0, 0.001, 0.0011, 0.0009, 0.001),
    candle(30, 0.001, 0.0021, 0.001, 0.002),
    candle(120, 0.002, 0.002, 0.0001, 0.00015), // rugs later — the trader could exit at take-profit
  ];
  const r = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 3 * 3_600_000);
  assert.equal(r.status, 'RUN');
  assert.equal(r.runAtMin, 30);
});

test('outcomes: "late" when the token already rose 50% in the hour before the flag', () => {
  const candles = [
    candle(-60, 0.0006, 0.00065, 0.0006, 0.00062), // 1h before: 0.00062; flag 0.001 = +61%
    candle(0, 0.001, 0.0011, 0.0009, 0.00105),
    candle(30, 0.00105, 0.0021, 0.001, 0.002),
  ];
  const r = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 60 * 60_000);
  assert.equal(r.status, 'RUN');
  assert.equal(r.late, true);
});

test('outcomes: NO LOOKAHEAD — a 2x before the flag does not make a RUN', () => {
  const candles = [
    candle(-120, 0.0004, 0.00045, 0.0004, 0.00042),
    candle(-60, 0.00042, 0.0022, 0.0004, 0.002), // 2x+ BEFORE the flag
    candle(0, 0.001, 0.0011, 0.0009, 0.001),
    candle(30, 0.001, 0.0011, 0.0009, 0.001),
  ];
  const r = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 60 * 60_000);
  assert.equal(r.status, 'PENDING');
  assert.equal(r.runAtMin, null);
  assert.equal(r.peakMultiple, 1.1, 'the peak counts only post-flag candles');
});

test('outcomes: EXPIRED after 24h without a 2x; PENDING inside the window', () => {
  const candles = [candle(0, 0.001, 0.0011, 0.0009, 0.001)];
  const pending = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 60 * 60_000);
  assert.equal(pending.status, 'PENDING');
  const expired = evaluateOutcome(flag(), candles, 50_000, CFG, FLAG_MS + 25 * 3_600_000);
  assert.equal(expired.status, 'EXPIRED');
});

test('metrics: precision, median lead, late %, rugs avoided, false blocks, confidence split', () => {
  const flags: FlagRow[] = [
    flag({ flagId: 'f1', preset: 'balanced', safetyConfidence: 90 }),
    flag({ flagId: 'f2', preset: 'balanced', safetyConfidence: 60 }),
    flag({ flagId: 'f3', preset: 'balanced', safetyConfidence: 30 }),
    flag({ flagId: 'b1', kind: 'block', preset: 'balanced', safetyConfidence: 90 }),
    flag({ flagId: 'b2', kind: 'block', preset: 'balanced', safetyConfidence: 90 }),
  ];
  const outcomes = new Map<string, OutcomeResult>([
    ['f1', { status: 'RUN', leadTimeMin: 20, peakMultiple: 2.5, late: false, runAtMin: 30, rugAtMin: null, reason: '' }],
    ['f2', { status: 'EXPIRED', leadTimeMin: null, peakMultiple: 1.2, late: true, runAtMin: null, rugAtMin: null, reason: '' }],
    ['f3', { status: 'PENDING', leadTimeMin: null, peakMultiple: 1.1, late: false, runAtMin: null, rugAtMin: null, reason: '' }],
    ['b1', { status: 'RUG', leadTimeMin: null, peakMultiple: 1.0, late: false, runAtMin: null, rugAtMin: 60, reason: '' }],
    ['b2', { status: 'RUN', leadTimeMin: 10, peakMultiple: 2.1, late: false, runAtMin: 15, rugAtMin: null, reason: '' }],
  ]);
  const m = computePresetMetrics('balanced', flags, outcomes);
  assert.equal(m.nFlags, 3);
  assert.equal(m.nResolved, 2);
  assert.equal(m.precision, 50); // 1 RUN of 2 resolved
  assert.equal(m.medianLeadMin, 20);
  assert.equal(m.pctLate, 33.3); // 1 of 3 flags late
  assert.equal(m.rugsAvoided, 1);
  assert.equal(m.falseBlocks, 1);
  const high = m.byConfidence.find((b) => b.bucket === 'high');
  assert.equal(high?.n, 1);
  assert.equal(high?.precision, 100);
  const low = m.byConfidence.find((b) => b.bucket === 'low');
  assert.equal(low?.n, 1);
  assert.equal(low?.precision, null, 'the low-confidence flag is still pending');
});

test('recall: universe RUNs vs flags before the crossing', () => {
  const universe: UniverseRow[] = [
    { ts: '2026-12-05T01:00:00.000Z', runId: 'r1', mint: 'A', symbol: 'A', pool: 'PA', dexId: null, priceUsd: 0.001, liquidityUsd: 50_000, volumeH24Usd: 100_000, poolCreatedAt: null, ageHours: 1, source: 'new_pools' },
    { ts: '2026-12-05T01:15:00.000Z', runId: 'r2', mint: 'A', symbol: 'A', pool: 'PA', dexId: null, priceUsd: 0.0021, liquidityUsd: 50_000, volumeH24Usd: 100_000, poolCreatedAt: null, ageHours: 1.25, source: 'new_pools' },
    { ts: '2026-12-05T01:00:00.000Z', runId: 'r1', mint: 'B', symbol: 'B', pool: 'PB', dexId: null, priceUsd: 0.001, liquidityUsd: 50_000, volumeH24Usd: 100_000, poolCreatedAt: null, ageHours: 1, source: 'new_pools' },
    { ts: '2026-12-05T01:15:00.000Z', runId: 'r2', mint: 'B', symbol: 'B', pool: 'PB', dexId: null, priceUsd: 0.0025, liquidityUsd: 50_000, volumeH24Usd: 100_000, poolCreatedAt: null, ageHours: 1.25, source: 'new_pools' },
  ];
  const flags: FlagRow[] = [
    flag({ flagId: 'fa', mint: 'A', ts: '2026-12-05T01:05:00.000Z' }),
  ];
  const r = computeRecall(universe, flags, CFG);
  assert.equal(r.universeRuns, 2);
  assert.equal(r.flaggedFirst, 1, 'A was flagged before its 2x; B was not flagged');
  assert.equal(r.recall, 50);
});

test('baselines: random (seeded) and trending, same universe and window', () => {
  const universe: UniverseRow[] = [];
  for (let i = 0; i < 10; i++) {
    const mint = `M${i}`;
    const runs = i < 2; // M0, M1 run; the rest do not
    universe.push(
      { ts: '2026-12-05T01:00:00.000Z', runId: 'r1', mint, symbol: mint, pool: `P${i}`, dexId: null, priceUsd: 0.001, liquidityUsd: 50_000, volumeH24Usd: 100_000, poolCreatedAt: null, ageHours: 1, source: i < 3 ? 'trending_pools' : 'new_pools' },
      { ts: '2026-12-05T01:15:00.000Z', runId: 'r2', mint, symbol: mint, pool: `P${i}`, dexId: null, priceUsd: runs ? 0.0021 : 0.0011, liquidityUsd: 50_000, volumeH24Usd: 100_000, poolCreatedAt: null, ageHours: 1.25, source: i < 3 ? 'trending_pools' : 'new_pools' },
    );
  }
  const b = computeBaselines(universe, 4, CFG);
  assert.equal(b.randomN, 4);
  assert.ok(b.randomPrecision !== null);
  // Trending: M0, M1, M2 — 2 of 3 run.
  assert.equal(b.trendingN, 3);
  assert.equal(b.trendingPrecision, 66.7);
  // Deterministic: the same seed picks the same mints.
  const b2 = computeBaselines(universe, 4, CFG);
  assert.equal(b2.randomPrecision, b.randomPrecision);
});

// ---------------------------------------------------------------------------
// Checker (live, stubbed): checkpoints +1/+3/+6/+12/+24h (owner 2026-12-05).
// ---------------------------------------------------------------------------

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CoinGeckoClient, CoinGeckoTransport } from '../src/intelligence/coingecko';
import {
  checkOpenOutcomes,
  nextCheckpointDue,
  OutcomeRow,
} from '../src/intelligence/outcomes';

class StubTransport implements CoinGeckoTransport {
  constructor(private readonly ohlcvList: unknown[][], private readonly reserveUsd: number) {}
  async get(p: string): Promise<{ status: number; body: unknown }> {
    if (p.includes('/ohlcv/')) {
      return { status: 200, body: { data: { attributes: { ohlcv_list: this.ohlcvList } } } };
    }
    if (p.includes('/tokens/') && p.endsWith('/pools')) {
      return {
        status: 200,
        body: {
          data: [
            {
              id: 'solana_Pool1',
              type: 'pool',
              attributes: { address: 'Pool1', reserve_in_usd: this.reserveUsd },
            },
          ],
        },
      };
    }
    throw new Error(`stub: no route for ${p}`);
  }
}

function writeFlagFile(dir: string, rows: FlagRow[]): void {
  const day = rows[0].ts.slice(0, 10);
  const filePath = path.join(dir, 'flags', `${day}.jsonl`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function writeOutcomeFile(dir: string, rows: OutcomeRow[]): void {
  const day = rows[0].ts.slice(0, 10);
  const filePath = path.join(dir, 'outcomes', `${day}.jsonl`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function outcomeRow(over: Partial<OutcomeRow>): OutcomeRow {
  return {
    flagId: 'flag-Mint1111-balanced-1000',
    ts: '2026-12-05T02:00:00.000Z',
    checkpoint: '1h',
    status: 'PENDING',
    leadTimeMin: null,
    peakMultiple: null,
    late: false,
    runAtMin: null,
    rugAtMin: null,
    reason: 'still inside the 24h window',
    pool: 'Pool1',
    liquidityMinUsd: 50_000,
    candlesChecked: 4,
    ...over,
  };
}

/** Flat 15-min candles at the flag price (no RUN, no RUG). */
function flatCandles(minutes: number[]): unknown[][] {
  return minutes.map((m) => [FLAG_MS / 1000 + m * 60, 0.001, 0.001, 0.001, 0.001, 1000]);
}

test('checkpoints: nextCheckpointDue picks the latest due checkpoint', () => {
  const cps = [1, 3, 6, 12, 24];
  assert.equal(nextCheckpointDue(30 * 60_000, cps, new Set()), null, 'too young for +1h');
  assert.equal(nextCheckpointDue(65 * 60_000, cps, new Set()), 1);
  assert.equal(nextCheckpointDue(65 * 60_000, cps, new Set(['1h'])), null, '1h done, 3h not due yet');
  assert.equal(nextCheckpointDue(200 * 60_000, cps, new Set(['1h'])), 3);
  assert.equal(nextCheckpointDue(25 * 3_600_000, cps, new Set(['1h', '3h', '6h', '12h'])), 24);
  // Catch-up: a flag never checked before is first checked at the
  // latest due checkpoint, not back-labelled +1h (the evaluation
  // re-reads the full candle history either way).
  assert.equal(nextCheckpointDue(24 * 3_600_000 + 5 * 60_000, cps, new Set()), 24);
  assert.equal(nextCheckpointDue(6 * 3_600_000 + 5 * 60_000, cps, new Set(['1h'])), 6, 'the missed +3h is covered by the +6h check');
});

test('checkpoints: a flag younger than +1h is not checked', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-outcomes-'));
  try {
    writeFlagFile(dir, [flag()]);
    const client = new CoinGeckoClient(new StubTransport(flatCandles([0, 15, 30]), 50_000));
    const r = await checkOpenOutcomes(client, dir, CFG, FLAG_MS + 30 * 60_000);
    assert.equal(r.checked, 0);
    assert.equal(fs.existsSync(path.join(dir, 'outcomes')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkpoints: a flag at +65 min is checked once, tagged 1h', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-outcomes-'));
  try {
    writeFlagFile(dir, [flag()]);
    const client = new CoinGeckoClient(new StubTransport(flatCandles([0, 15, 30, 45, 60]), 50_000));
    const r = await checkOpenOutcomes(client, dir, CFG, FLAG_MS + 65 * 60_000);
    assert.equal(r.checked, 1);
    assert.equal(r.outcomes[0].checkpoint, '1h');
    assert.equal(r.outcomes[0].status, 'PENDING');
    const lines = fs.readFileSync(path.join(dir, 'outcomes', '2026-12-05.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).checkpoint, '1h');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkpoints: a confirmed RUG stops further checks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-outcomes-'));
  try {
    writeFlagFile(dir, [flag()]);
    writeOutcomeFile(dir, [outcomeRow({ checkpoint: '1h', status: 'RUG', rugAtMin: 45, reason: 'rug within 6h at +45 min' })]);
    const client = new CoinGeckoClient(new StubTransport(flatCandles([0, 15, 30, 45, 60, 120, 180]), 50_000));
    const r = await checkOpenOutcomes(client, dir, CFG, FLAG_MS + 3 * 3_600_000 + 5 * 60_000);
    assert.equal(r.checked, 0, 'the +3h checkpoint is skipped after a RUG');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkpoints: a RUN keeps being checked until +24h for the peak', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-outcomes-'));
  try {
    writeFlagFile(dir, [flag()]);
    // Prior +3h check already found the RUN (2x at +120 min).
    writeOutcomeFile(dir, [
      outcomeRow({ ts: '2026-12-05T04:05:00.000Z', checkpoint: '3h', status: 'RUN', runAtMin: 120, peakMultiple: 2, reason: 'price reached 2x at +120 min' }),
    ]);
    const runCandles: unknown[][] = [
      ...flatCandles([0, 15, 30, 45, 60, 75, 90, 105]),
      [FLAG_MS / 1000 + 120 * 60, 0.001, 0.002, 0.001, 0.002, 1000],
      [FLAG_MS / 1000 + 360 * 60, 0.002, 0.0025, 0.002, 0.0025, 1000],
    ];
    const client = new CoinGeckoClient(new StubTransport(runCandles, 50_000));
    const r = await checkOpenOutcomes(client, dir, CFG, FLAG_MS + 6 * 3_600_000 + 5 * 60_000);
    assert.equal(r.checked, 1, 'the +6h checkpoint still runs after a RUN');
    assert.equal(r.outcomes[0].checkpoint, '6h');
    assert.equal(r.outcomes[0].status, 'RUN');
    assert.equal(r.outcomes[0].peakMultiple, 2.5, 'the peak grew since the +3h check');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkpoints: a flag with a +24h row is never checked again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-outcomes-'));
  try {
    writeFlagFile(dir, [flag()]);
    writeOutcomeFile(dir, [
      outcomeRow({ ts: '2026-12-06T01:05:00.000Z', checkpoint: '24h', status: 'EXPIRED', reason: '24h window passed without a 2x' }),
    ]);
    const client = new CoinGeckoClient(new StubTransport(flatCandles([0, 15, 30]), 50_000));
    const r = await checkOpenOutcomes(client, dir, CFG, FLAG_MS + 25 * 3_600_000);
    assert.equal(r.checked, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkpoints: PENDING at +24h is finalised to EXPIRED', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-outcomes-'));
  try {
    writeFlagFile(dir, [flag()]);
    const client = new CoinGeckoClient(new StubTransport(flatCandles([0, 15, 30, 45, 60]), 50_000));
    const r = await checkOpenOutcomes(client, dir, CFG, FLAG_MS + 24 * 3_600_000 + 5 * 60_000);
    assert.equal(r.checked, 1);
    assert.equal(r.outcomes[0].checkpoint, '24h');
    assert.equal(r.outcomes[0].status, 'EXPIRED');
    assert.equal(r.outcomes[0].reason, '24h window passed without a 2x');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics: light flags are excluded from the main (full) metrics and reported separately', () => {
  const flags: FlagRow[] = [
    flag({ flagId: 'f1', preset: 'degen', safetyConfidence: 90 }),
    flag({ flagId: 'f2', preset: 'degen', safetyConfidence: 30, scoring: 'light' }),
    flag({ flagId: 'f3', preset: 'degen', safetyConfidence: 30, scoring: 'light' }),
  ];
  const outcomes = new Map<string, OutcomeResult>([
    ['f1', { status: 'RUN', leadTimeMin: 20, peakMultiple: 2.5, late: false, runAtMin: 30, rugAtMin: null, reason: '' }],
    ['f2', { status: 'RUG', leadTimeMin: null, peakMultiple: 0.1, late: false, runAtMin: null, rugAtMin: 30, reason: '' }],
    ['f3', { status: 'RUG', leadTimeMin: null, peakMultiple: 0.1, late: false, runAtMin: null, rugAtMin: 45, reason: '' }],
  ]);
  // Main metrics (default): only the full flag counts — the two
  // light Degen flags that RUGged do not touch the precision.
  const main = computePresetMetrics('degen', flags, outcomes);
  assert.equal(main.nFlags, 1);
  assert.equal(main.precision, 100);
  const lowMain = main.byConfidence.find((b) => b.bucket === 'low');
  assert.equal(lowMain?.n, 0, 'no low-confidence flag in the main metrics');
  // Light metrics (separate): the two light flags, both RUGged.
  const light = computePresetMetrics('degen', flags, outcomes, { scoring: 'light' });
  assert.equal(light.nFlags, 2);
  assert.equal(light.nResolved, 2);
  assert.equal(light.precision, 0);
  const lowLight = light.byConfidence.find((b) => b.bucket === 'low');
  assert.equal(lowLight?.n, 2);
  assert.equal(lowLight?.precision, 0);
});

// --- Outcome checker v2 (RUG audit, 2026-12-05) ---

test('v2 RC1a: do not follow a migration when the flag pool is still the deeper market', () => {
  // P=NIS: the DBC flag pool still held $16,306 at the flag price while
  // the migrated DAMM pool was $0.68 of dust — the checker judged the
  // dust pool and called a RUG. Stay on the flag pool.
  assert.equal(shouldFollowMigration(16_306.8255, 0.6842), false);
  // Jesus / wind / Organic: the flag pool is drained ($0) and the
  // migrated pool is the only market left — follow it.
  assert.equal(shouldFollowMigration(0, 2.3891), true);
  assert.equal(shouldFollowMigration(null, 7.7322), true, 'flag pool gone — follow');
  assert.equal(shouldFollowMigration(50_000, null), false, 'migrated reserve unknown — never follow on unknown data');
  assert.equal(shouldFollowMigration(100, 100), false, 'equal reserves — stay (no evidence the destination is deeper)');
});

test('v2 RC1b: a pool switch to a price that never traded near the flag is not a RUG', () => {
  // Jesus: the migrated pool's first candle opened at 2.7e-9 against a
  // flag price of 1.2e-4 — 99.99% below, before any price could "drop".
  // The series is broken (a pool change, not a crash) -> PENDING.
  // (No flag-time candle: the new pool did not exist at the flag, so
  // its first observation is the +15 min bucket.)
  const switched = [
    candle(15, 0.000002, 0.0000027, 0.0000019, 0.0000024), // first candle after the flag, already ~0
    candle(30, 0.0000024, 0.0000024, 0.0000019, 0.0000019),
  ];
  const r = evaluateOutcome(flag(), switched, null, CFG, FLAG_MS + 60 * 60_000, { poolSwitched: true });
  assert.equal(r.status, 'PENDING');
  assert.equal(r.rugAtMin, null);
  assert.match(r.reason, /pool changed/);
  // Control: the SAME candles on the SAME pool (no switch) ARE a RUG —
  // the guard is about the pool change, not the size of the drop.
  const same = evaluateOutcome(flag(), switched, null, CFG, FLAG_MS + 60 * 60_000, { poolSwitched: false });
  assert.equal(same.status, 'RUG');
  assert.equal(same.rugAtMin, 15);
  // Control: a switch whose first candle DID trade near the flag price
  // (wind / P=NIS AN426GeV: open at the flag, then a real intra-candle
  // crash) still counts — the drop happened inside the new pool.
  const continuous = [
    candle(15, 0.001, 0.0014, 0.000001, 0.000005), // high 1.4x flag, close 0.5%
    candle(30, 0.000005, 0.000005, 0.000002, 0.000002),
  ];
  const c = evaluateOutcome(flag(), continuous, null, CFG, FLAG_MS + 60 * 60_000, { poolSwitched: true });
  assert.equal(c.status, 'RUG');
  assert.equal(c.rugAtMin, 15);
});

test('v3: a flag price that does not match the pool never counts as RUN or peak', () => {
  // VIDA: a bonding-curve flag price ($0.00000606) paired with the
  // post-migration Raydium pool (already $0.0272 in the bucket
  // containing the flag). The pool's price at the flag time is 4487x
  // the flag price — the "run" is a pool change, not a price move.
  // No switch happened (the checker used the flag's pool directly),
  // so the v2 guard never fired. v3 refuses to judge it: PENDING,
  // no lead, no peak, no run.
  const candles = [
    candle(-10, 0.0272, 0.0273, 0.0269, 0.0272), // bucket containing the flag: $0.027
    candle(5, 0.0272, 0.0276, 0.0269, 0.0274), // first candle after the flag: already 4555x
    candle(20, 0.0274, 0.0275, 0.0273, 0.0273),
  ];
  const r = evaluateOutcome(
    flag({ priceUsd: 0.0000060629 }),
    candles,
    322_082,
    CFG,
    FLAG_MS + 60 * 60_000,
  );
  assert.equal(r.status, 'PENDING');
  assert.equal(r.peakMultiple, null);
  assert.equal(r.leadTimeMin, null);
  assert.equal(r.runAtMin, null);
  assert.equal(r.rugAtMin, null);
  assert.match(r.reason, /does not match this pool/);
  // Control: the SAME candles with a flag price that IS this pool's
  // price ($0.0272) are judged normally — flat, no run, PENDING.
  const same = evaluateOutcome(
    flag({ priceUsd: 0.0272 }),
    [
      candle(-10, 0.0272, 0.0273, 0.0269, 0.0272),
      candle(5, 0.0272, 0.0276, 0.0269, 0.0274),
      candle(20, 0.0274, 0.03, 0.0273, 0.0273),
    ],
    322_082,
    CFG,
    FLAG_MS + 60 * 60_000,
  );
  assert.equal(same.status, 'PENDING');
  assert.equal(same.peakMultiple, 1.1);
  // Control: a flag price inside the pool's bucket that then runs
  // 2.2x still counts as a RUN (SQI) — the v3 check only fires on a
  // mismatch, not on a real move.
  const runCandles = [
    candle(-10, 0.0000737, 0.0000799, 0.00007, 0.0000788),
    candle(5, 0.0000788, 0.000097, 0.0000707, 0.000077),
    candle(95, 0.0001, 0.000115, 0.00009, 0.0001089),
    candle(170, 0.00011, 0.000162, 0.0001, 0.00015),
  ];
  const run = evaluateOutcome(flag({ priceUsd: 0.0000737 }), runCandles, 19_141, CFG, FLAG_MS + 3 * 3_600_000);
  assert.equal(run.status, 'RUN');
  assert.equal(run.peakMultiple, 2.2);
  assert.equal(run.leadTimeMin, 95);
  assert.equal(run.runAtMin, 170);
});

test('v3: a pool switch whose first candle opens far above the flag never counts as RUN or peak', () => {
  // The symmetric counterpart of the v2 drop guard: on a migration
  // the new pool's first candle must not already be far above the
  // flag price. A first candle opening at 20x the flag is a
  // repricing (a pool change), not a run inside a market.
  // (No candle before the flag: the new pool did not exist yet, so
  // its first observation is the +15 min bucket.)
  const jumped = [
    candle(15, 0.02, 0.021, 0.02, 0.0205), // first candle: 20x the flag price
    candle(30, 0.0205, 0.021, 0.02, 0.0208),
  ];
  const r = evaluateOutcome(flag(), jumped, 50_000, CFG, FLAG_MS + 60 * 60_000, { poolSwitched: true });
  assert.equal(r.status, 'PENDING');
  assert.equal(r.peakMultiple, null);
  assert.equal(r.leadTimeMin, null);
  assert.equal(r.runAtMin, null);
  assert.match(r.reason, /opened far above/);
  // Control: the SAME candles on the SAME pool (no switch) are judged
  // normally — a genuine 20x pump in the first bucket counts as a RUN.
  // The jump guard is about the pool change, not the size of the move.
  const same = evaluateOutcome(flag(), jumped, 50_000, CFG, FLAG_MS + 60 * 60_000, { poolSwitched: false });
  assert.equal(same.status, 'RUN');
  assert.equal(same.peakMultiple, 21);
  assert.equal(same.runAtMin, 15);
  // Control: a switch whose first candle opened NEAR the flag price
  // and then ran 2x still counts — the run happened inside the new pool.
  const continuous = [
    candle(15, 0.001, 0.0011, 0.0009, 0.00105),
    candle(30, 0.00105, 0.0021, 0.001, 0.002),
  ];
  const c = evaluateOutcome(flag(), continuous, 50_000, CFG, FLAG_MS + 60 * 60_000, { poolSwitched: true });
  assert.equal(c.status, 'RUN');
  assert.equal(c.peakMultiple, 2.1);
  assert.equal(c.runAtMin, 30);
});

test('v2 RC2: a liquidity RUG is stamped at the checkpoint that confirmed it, never at +5 min', () => {
  // QEPE: price flat, reserve 58,198 at +1h, 2,334 at +3h. The drop was
  // confirmed at the +3h check — the RUG is stamped +180, not +5.
  const flat = [candle(0, 0.001, 0.0011, 0.0009, 0.001), candle(120, 0.001, 0.0011, 0.0009, 0.001)];
  const r = evaluateOutcome(flag(), flat, 14_000, CFG, FLAG_MS + 3 * 3_600_000, { liquidityObservedAtMin: 180 });
  assert.equal(r.status, 'RUG');
  assert.equal(r.rugAtMin, 180);
  assert.match(r.reason, /liquidity/);
  // A drop first seen AFTER the 6h window is not a within-6h RUG.
  const late = evaluateOutcome(flag(), flat, 14_000, CFG, FLAG_MS + 7 * 3_600_000, { liquidityObservedAtMin: 400 });
  assert.equal(late.status, 'PENDING');
  assert.equal(late.rugAtMin, null);
});

test('v2: a missing price (zero candle) never counts as a -80% drop', () => {
  // A candle with close/high 0 is missing data, not a price of zero.
  // It must not trigger a RUG, and must not drag the peak to 0.
  const withZero = [
    candle(0, 0.001, 0.0011, 0.0009, 0.001),
    { ts: FLAG_MS / 1000 + 15 * 60, open: 0, high: 0, low: 0, close: 0, volume: 0 },
    candle(30, 0.001, 0.0011, 0.0009, 0.001),
  ];
  const r = evaluateOutcome(flag(), withZero, 50_000, CFG, FLAG_MS + 60 * 60_000);
  assert.equal(r.status, 'PENDING');
  assert.equal(r.rugAtMin, null);
  assert.equal(r.peakMultiple, 1.1, 'the peak comes from valid candles only');
  // Only a zero candle after the flag: no valid price at all -> PENDING, never RUG.
  const onlyZero = [
    { ts: FLAG_MS / 1000 + 15 * 60, open: 0, high: 0, low: 0, close: 0, volume: 0 },
  ];
  const z = evaluateOutcome(flag(), onlyZero, 50_000, CFG, FLAG_MS + 60 * 60_000);
  assert.equal(z.status, 'PENDING');
  assert.equal(z.peakMultiple, null);
});
