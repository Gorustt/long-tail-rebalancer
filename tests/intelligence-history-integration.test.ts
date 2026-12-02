/**
 * Meme Radar history — Stage 2 integration tests (Gate 1, Part A).
 *
 * Covers: append (HistoryWriter / appendLines), verify (count / keys /
 * hash / status / partition / duplicates / torn line), read (ΔM source),
 * and the history:check CLI (text + JSON, exit codes, read-only).
 * All history lives in a temp dir; nothing touches the repo's state/.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'node:child_process';
import {
  EMPTY_HASH,
  computePayloadHash,
  deriveCycleStatus,
  dayFileName,
  dayFilePath,
  HistoryWriter,
  appendLines,
  readHistoryFile,
  groupFileRows,
  verifyCycleData,
  verifyHistoryFile,
  historyCheck,
  readDeltaMObservations,
} from '../src/intelligence/history';
import type { ObservationRecord, ScoreRecord, CycleRecord } from '../src/intelligence/history';

const RUN = 'radar-2026-12-02T10:00:00.000Z-abcdef';
const STARTED_AT = '2026-12-02T10:00:00.000Z';
const OBSERVED_AT = '2026-12-02T10:01:30.000Z';
const GENERATED_AT = '2026-12-02T10:02:00.000Z';
const MINT_A = 'MintA111111111111111111111111111111111111111';
const MINT_B = 'MintB111111111111111111111111111111111111111';
const MINT_C = 'MintC111111111111111111111111111111111111111';

let dir = '';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hist-stage2-'));
}

function facts(): ObservationRecord['facts'] {
  return {
    priceUsd: 0.0012, marketCapUsd: 1200000, totalReserveUsd: 356576,
    volumeH24Usd: 10580000, top10SumPct: 18.8715, top1Pct: 4.4658,
    holderCount: 12000, holderTrend7dPct: 2.5, uniqueTradersH24: 12764,
    poolCreatedAt: '2026-10-07T00:00:00.000Z', poolCount: 3, mcLiqRatio: 3.36,
  };
}

function obs(runId: string, startedAt: string, mint: string, observedAt = OBSERVED_AT): ObservationRecord {
  return {
    recordType: 'observation', schemaVersion: 1, runId, chainId: 'solana', mint,
    startedAt, observedAt, facts: facts(),
    provenance: [{ endpoint: '/onchain/networks/solana/tokens/{addr}', fetchedAt: observedAt, timeSource: 'receipt' }],
  };
}

function score(runId: string, startedAt: string, mint: string, observedAt = OBSERVED_AT): ScoreRecord {
  return {
    recordType: 'score', schemaVersion: 1, scorerVersion: 'tahap2-s8-v0', runId, chainId: 'solana', mint,
    startedAt, observedAt, symbol: 'TKN', name: 'Test', lifecycle: 'MATURE',
    primaryPool: null, oldestPool: null,
    components: [
      { key: 'M', name: 'Momentum', weight: 15, status: 'COMPUTABLE', score: 85, band: 'M:both positive', missing: [] },
      { key: 'L', name: 'Liquidity Quality', weight: 20, status: 'COMPUTABLE', score: 70, band: 'L:reserve 200k', missing: [] },
      { key: 'O', name: 'Organic Activity', weight: 15, status: 'NOT_COMPUTABLE', score: null, band: null, missing: ['O:aggregation-undefined'] },
      { key: 'H', name: 'Holder Distribution', weight: 20, status: 'COMPUTABLE', score: 80, band: 'H:top10 18.9%', missing: [] },
      { key: 'D', name: 'Developer Risk', weight: 10, status: 'NOT_COMPUTABLE', score: null, band: null, missing: ['D:dev-unknown'] },
      { key: 'A', name: 'Trading Anomalies', weight: 10, status: 'NOT_COMPUTABLE', score: null, band: null, missing: ['A:wash-needs-trades'] },
    ],
    composite: 80.9, coveragePct: 61.1, scoreStatus: 'PROVISIONAL',
    confidencePct: 100, confidenceBand: 'FULL', advice: 'INVESTIGATE', flags: [], missing: [],
  };
}

interface CycleSpec {
  runId?: string;
  startedAt?: string;
  scored?: string[];
  orphans?: string[];
  failed?: string[];
  errors?: string[];
  screenedOut?: { mint: string; reasons: string[] }[];
  generatedAt?: string;
  statusOverride?: CycleRecord['status'];
  payloadHashOverride?: string | null;
}

/** Builds a cycle's lines (data rows + cycle record) and returns them. */
function buildCycle(spec: CycleSpec): { lines: string[]; cycle: CycleRecord } {
  const runId = spec.runId ?? RUN;
  const startedAt = spec.startedAt ?? STARTED_AT;
  const scored = spec.scored ?? [];
  const orphans = spec.orphans ?? [];
  const failed = spec.failed ?? [];
  const errors = spec.errors ?? [];
  const dataLines: string[] = [];
  for (const m of scored) {
    dataLines.push(JSON.stringify(obs(runId, startedAt, m)));
    dataLines.push(JSON.stringify(score(runId, startedAt, m)));
  }
  for (const m of orphans) {
    dataLines.push(JSON.stringify(obs(runId, startedAt, m)));
  }
  const status = spec.statusOverride ?? deriveCycleStatus(scored, orphans, failed, errors);
  const dataRaws = dataLines.map((l) => l + '\n');
  const payloadHash = spec.payloadHashOverride !== undefined
    ? spec.payloadHashOverride
    : (dataLines.length === 0 && status === 'failed' ? null : computePayloadHash(dataRaws));
  const cycle: CycleRecord = {
    recordType: 'cycle', schemaVersion: 1, runId, chainId: 'solana',
    startedAt, generatedAt: spec.generatedAt ?? GENERATED_AT,
    status, scoredMints: scored, orphanMints: orphans, failedMints: failed, errors,
    expectedRecordCount: 2 * scored.length + orphans.length,
    payloadHash,
    screenedOut: spec.screenedOut ?? [],
  };
  return { lines: [...dataLines, JSON.stringify(cycle)], cycle };
}

function appendCycle(historyDir: string, spec: CycleSpec): CycleRecord {
  const { lines, cycle } = buildCycle(spec);
  appendLines(historyDir, spec.startedAt ?? STARTED_AT, lines);
  return cycle;
}

beforeEach(() => {
  dir = tmpDir();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Paths + writer
// ---------------------------------------------------------------------------

describe('paths and writer', () => {
  it('dayFileName uses the startedAt UTC date', () => {
    assert.equal(dayFileName('2026-12-02T23:59:30.000Z'), '2026-12-02.jsonl');
    assert.equal(dayFileName('2026-12-03T00:01:15.000Z'), '2026-12-03.jsonl');
  });

  it('a cycle crossing UTC midnight lands entirely in the startedAt file', () => {
    appendCycle(dir, { startedAt: '2026-12-02T23:59:30.000Z', scored: [MINT_A] });
    assert.equal(fs.existsSync(path.join(dir, '2026-12-02.jsonl')), true);
    assert.equal(fs.existsSync(path.join(dir, '2026-12-03.jsonl')), false);
    const report = historyCheck(dir);
    assert.equal(report.ok, true);
    assert.equal(report.valid, 1);
  });

  it('HistoryWriter appends lines and fsyncs; the file is readable', () => {
    const w = new HistoryWriter(dir, STARTED_AT);
    w.appendLine('{"a":1}');
    w.appendLine('{"b":2}');
    w.fsync();
    w.close();
    const read = readHistoryFile(w.filePath);
    assert.equal(read.rows.length, 2);
    assert.equal(read.endsWithNewline, true);
    assert.equal(w.filePath, dayFilePath(dir, STARTED_AT));
  });

  it('appendLines returns the day file path', () => {
    const p = appendLines(dir, STARTED_AT, ['{"a":1}']);
    assert.equal(p, dayFilePath(dir, STARTED_AT));
    assert.equal(fs.readFileSync(p, 'utf-8'), '{"a":1}\n');
  });
});

// ---------------------------------------------------------------------------
// Verify: VALID cycles
// ---------------------------------------------------------------------------

describe('verify VALID cycles', () => {
  it('complete cycle (2 scored tokens) verifies VALID', () => {
    appendCycle(dir, { scored: [MINT_A, MINT_B] });
    const report = historyCheck(dir);
    assert.equal(report.totalCycles, 1);
    assert.equal(report.valid, 1);
    assert.equal(report.corrupt, 0);
    assert.equal(report.incomplete, 0);
    assert.equal(report.ok, true);
    assert.equal(report.files[0].cycles[0].status, 'complete');
  });

  it('partial cycle (pairs + orphan) verifies VALID', () => {
    appendCycle(dir, { scored: [MINT_A], orphans: [MINT_B], failed: [MINT_B] });
    const report = historyCheck(dir);
    assert.equal(report.valid, 1);
    assert.equal(report.files[0].cycles[0].status, 'partial');
  });

  it('partial cycle (orphans only) verifies VALID', () => {
    appendCycle(dir, { orphans: [MINT_B], failed: [MINT_B] });
    const report = historyCheck(dir);
    assert.equal(report.valid, 1);
    assert.equal(report.files[0].cycles[0].status, 'partial');
  });

  it('failed cycle (no rows) verifies VALID', () => {
    appendCycle(dir, { failed: [MINT_B] });
    const report = historyCheck(dir);
    assert.equal(report.valid, 1);
    assert.equal(report.files[0].cycles[0].status, 'failed');
    assert.equal(report.files[0].cycles[0].expectedRecordCount, 0);
  });

  it('all-screened-out cycle verifies VALID with the empty hash', () => {
    const c = appendCycle(dir, { screenedOut: [{ mint: MINT_C, reasons: ['pool age > 90d'] }] });
    assert.equal(c.expectedRecordCount, 0);
    assert.equal(c.payloadHash, EMPTY_HASH);
    const report = historyCheck(dir);
    assert.equal(report.valid, 1);
    assert.equal(report.files[0].cycles[0].status, 'complete');
  });

  it('out-of-order rows (score before observation) still verify VALID', () => {
    // Order is not enforced by the reader; the hash binds the actual bytes.
    const o = JSON.stringify(obs(RUN, STARTED_AT, MINT_A));
    const s = JSON.stringify(score(RUN, STARTED_AT, MINT_A));
    const dataRaws = [`${s}\n`, `${o}\n`];
    const cycle: CycleRecord = {
      recordType: 'cycle', schemaVersion: 1, runId: RUN, chainId: 'solana',
      startedAt: STARTED_AT, generatedAt: GENERATED_AT, status: 'complete',
      scoredMints: [MINT_A], orphanMints: [], failedMints: [], errors: [],
      expectedRecordCount: 2, payloadHash: computePayloadHash(dataRaws), screenedOut: [],
    };
    appendLines(dir, STARTED_AT, [s, o, JSON.stringify(cycle)]);
    assert.equal(historyCheck(dir).valid, 1);
  });
});

// ---------------------------------------------------------------------------
// Verify: CORRUPT / INCOMPLETE
// ---------------------------------------------------------------------------

describe('verify CORRUPT and INCOMPLETE', () => {
  it('tampered row (one byte changed) -> CORRUPT (hash mismatch)', () => {
    appendCycle(dir, { scored: [MINT_A] });
    const fp = dayFilePath(dir, STARTED_AT);
    const content = fs.readFileSync(fp, 'utf-8');
    const tampered = content.replace('0.0012', '0.0013');
    assert.notEqual(tampered, content);
    fs.writeFileSync(fp, tampered);
    const report = historyCheck(dir);
    assert.equal(report.corrupt, 1);
    assert.ok(report.files[0].cycles[0].errors.some((e) => e.includes('payloadHash mismatch')));
  });

  it('deleted row -> CORRUPT (count mismatch)', () => {
    appendCycle(dir, { scored: [MINT_A, MINT_B] });
    const fp = dayFilePath(dir, STARTED_AT);
    const lines = fs.readFileSync(fp, 'utf-8').split('\n').filter((l) => l.length > 0);
    // Remove the score row for MINT_B (line 4: obs A, score A, obs B, score B, cycle).
    const kept = lines.filter((_, i) => i !== 3);
    fs.writeFileSync(fp, kept.join('\n') + '\n');
    const report = historyCheck(dir);
    assert.equal(report.corrupt, 1);
    assert.ok(report.files[0].cycles[0].errors.some((e) => e.includes('count mismatch')));
  });

  it('extra row (duplicate observation) -> CORRUPT (duplicate key)', () => {
    appendCycle(dir, { scored: [MINT_A] });
    const fp = dayFilePath(dir, STARTED_AT);
    fs.appendFileSync(fp, JSON.stringify(obs(RUN, STARTED_AT, MINT_A)) + '\n');
    const report = historyCheck(dir);
    assert.equal(report.corrupt, 1);
    assert.ok(report.files[0].cycles[0].errors.some((e) => e.includes('duplicate row key')));
  });

  it('two cycle records for the same runId -> CORRUPT', () => {
    const { lines, cycle } = buildCycle({ scored: [MINT_A] });
    appendLines(dir, STARTED_AT, lines);
    // Append a second, identical cycle record.
    appendLines(dir, STARTED_AT, [JSON.stringify(cycle)]);
    const report = historyCheck(dir);
    assert.equal(report.corrupt, 1);
    assert.ok(report.files[0].cycles[0].errors.some((e) => e.includes('duplicate cycle record')));
  });

  it('cycle record whose status contradicts its fields -> CORRUPT', () => {
    appendCycle(dir, {
      scored: [MINT_A], failed: [MINT_B], statusOverride: 'complete',
    });
    const report = historyCheck(dir);
    assert.equal(report.corrupt, 1);
    assert.ok(report.files[0].cycles[0].errors.some((e) => e.includes('complete requires failedMints empty')));
  });

  it('cycle written to the wrong file -> CORRUPT (partition)', () => {
    const { lines } = buildCycle({ scored: [MINT_A] });
    // Write the 2026-12-02 cycle into the 2026-12-03 file.
    appendLines(dir, '2026-12-03T00:00:00.000Z', lines);
    const report = historyCheck(dir);
    assert.equal(report.corrupt, 1);
    assert.ok(report.files[0].cycles[0].errors.some((e) => e.includes('partition violation')));
  });

  it('runId split across two files -> CORRUPT (split runId)', () => {
    const { lines } = buildCycle({ scored: [MINT_A] });
    // Observation in file 1, score + cycle in file 2 (same runId, wrong split).
    appendLines(dir, STARTED_AT, [lines[0]]);
    appendLines(dir, '2026-12-03T00:00:00.000Z', lines.slice(1));
    const report = historyCheck(dir);
    assert.equal(report.corrupt, 2);
    assert.ok(report.errors.some((e) => e.includes('split runId')));
  });

  it('no cycle record (crash) -> INCOMPLETE, orphans ignored', () => {
    appendLines(dir, STARTED_AT, [JSON.stringify(obs(RUN, STARTED_AT, MINT_A))]);
    const report = historyCheck(dir);
    assert.equal(report.incomplete, 1);
    assert.equal(report.ok, false);
    assert.ok(report.files[0].cycles[0].errors.some((e) => e.includes('no cycle record')));
  });

  it('torn trailing fragment is detected and reported', () => {
    appendLines(dir, STARTED_AT, [JSON.stringify(obs(RUN, STARTED_AT, MINT_A))]);
    const fp = dayFilePath(dir, STARTED_AT);
    // Simulate a power-loss tear: a partial line with no trailing newline.
    fs.appendFileSync(fp, '{"recordType":"sco');
    const read = readHistoryFile(fp);
    assert.equal(read.endsWithNewline, false);
    assert.equal(read.rows[read.rows.length - 1].torn, true);
    const report = historyCheck(dir);
    assert.equal(report.incomplete, 1);
    assert.ok(report.files[0].errors.some((e) => e.includes('torn trailing fragment')));
  });

  it('mixed directory counts valid / corrupt / incomplete correctly', () => {
    appendCycle(dir, { runId: `${RUN}-ok`, scored: [MINT_A] });
    appendCycle(dir, { runId: `${RUN}-bad`, scored: [MINT_B], statusOverride: 'complete', failed: [MINT_C] });
    appendLines(dir, STARTED_AT, [JSON.stringify(obs(`${RUN}-crash`, STARTED_AT, MINT_C))]);
    const report = historyCheck(dir);
    assert.equal(report.totalCycles, 3);
    assert.equal(report.valid, 1);
    assert.equal(report.corrupt, 1);
    assert.equal(report.incomplete, 1);
    assert.equal(report.ok, false);
  });
});

// ---------------------------------------------------------------------------
// Read (ΔM source)
// ---------------------------------------------------------------------------

describe('readDeltaMObservations', () => {
  it('returns only complete + VALID cycles, sorted by observedAt', () => {
    appendCycle(dir, { runId: `${RUN}-c1`, startedAt: '2026-12-02T08:00:00.000Z', scored: [MINT_A] });
    appendCycle(dir, { runId: `${RUN}-p1`, startedAt: '2026-12-02T09:00:00.000Z', scored: [MINT_A], orphans: [MINT_B], failed: [MINT_B] });
    appendCycle(dir, { runId: `${RUN}-f1`, startedAt: '2026-12-02T10:00:00.000Z', failed: [MINT_B] });
    const out = readDeltaMObservations(dir);
    assert.equal(out.length, 1);
    assert.equal(out[0].runId, `${RUN}-c1`);
    assert.equal(out[0].mint, MINT_A);
  });

  it('excludes a CORRUPT complete cycle', () => {
    appendCycle(dir, { runId: `${RUN}-c1`, scored: [MINT_A] });
    const fp = dayFilePath(dir, STARTED_AT);
    const content = fs.readFileSync(fp, 'utf-8');
    fs.writeFileSync(fp, content.replace('0.0012', '0.0099'));
    assert.equal(readDeltaMObservations(dir).length, 0);
  });

  it('returns nothing from an empty history dir', () => {
    assert.deepEqual(readDeltaMObservations(dir), []);
  });
});

// ---------------------------------------------------------------------------
// history:check CLI
// ---------------------------------------------------------------------------

describe('history:check CLI', () => {
  const cliPath = path.join(__dirname, '..', 'src', 'intelligence', 'history-cli.js');

  function runCli(args: string[], cwd?: string): { stdout: string; code: number } {
    try {
      const stdout = execFileSync('node', [cliPath, ...args], { encoding: 'utf-8', cwd });
      return { stdout, code: 0 };
    } catch (e) {
      const err = e as { stdout?: string; status?: number };
      return { stdout: err.stdout ?? '', code: err.status ?? 1 };
    }
  }

  it('exits 0 on an all-VALID history (text output)', () => {
    appendCycle(dir, { scored: [MINT_A] });
    const r = runCli(['check', '--history-dir', dir]);
    assert.equal(r.code, 0);
    assert.ok(r.stdout.includes('history:check OK'));
    assert.ok(r.stdout.includes('valid: 1'));
  });

  it('exits 1 on a CORRUPT history', () => {
    appendCycle(dir, { scored: [MINT_A] });
    const fp = dayFilePath(dir, STARTED_AT);
    fs.writeFileSync(fp, fs.readFileSync(fp, 'utf-8').replace('0.0012', '0.0013'));
    const r = runCli(['check', '--history-dir', dir]);
    assert.equal(r.code, 1);
    assert.ok(r.stdout.includes('history:check FAILED'));
    assert.ok(r.stdout.includes('payloadHash mismatch'));
  });

  it('--json output parses and carries the verdicts', () => {
    appendCycle(dir, { scored: [MINT_A] });
    appendCycle(dir, { runId: `${RUN}-f`, failed: [MINT_B] });
    const r = runCli(['check', '--history-dir', dir, '--json']);
    assert.equal(r.code, 0);
    const report = JSON.parse(r.stdout) as { totalCycles: number; valid: number; ok: boolean };
    assert.equal(report.totalCycles, 2);
    assert.equal(report.valid, 2);
    assert.equal(report.ok, true);
  });

  it('uses <cwd>/state/history by default', () => {
    const root = tmpDir();
    try {
      const histDir = path.join(root, 'state', 'history');
      appendCycle(histDir, { scored: [MINT_A] });
      const r = runCli(['check'], root);
      assert.equal(r.code, 0);
      assert.ok(r.stdout.includes('history:check OK'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('check is read-only: file bytes are unchanged after a run', () => {
    appendCycle(dir, { scored: [MINT_A] });
    const fp = dayFilePath(dir, STARTED_AT);
    const before = fs.readFileSync(fp);
    runCli(['check', '--history-dir', dir]);
    runCli(['check', '--history-dir', dir, '--json']);
    const after = fs.readFileSync(fp);
    assert.deepEqual(after, before);
  });

  it('unknown command exits 1', () => {
    const r = runCli(['prune', '--history-dir', dir]);
    assert.equal(r.code, 1);
  });

  it('verifyCycleData flags a row whose startedAt differs from the cycle', () => {
    const { lines } = buildCycle({ scored: [MINT_A] });
    // Rewrite the observation row with a different startedAt.
    const tampered = lines.map((l) => {
      const rec = JSON.parse(l) as Record<string, unknown>;
      if (rec.recordType === 'observation') rec.startedAt = '2026-12-02T11:00:00.000Z';
      return JSON.stringify(rec);
    });
    appendLines(dir, STARTED_AT, tampered);
    const read = readHistoryFile(dayFilePath(dir, STARTED_AT));
    const { cycles } = groupFileRows(read);
    const data = cycles.get(RUN);
    assert.ok(data);
    const v = verifyCycleData(data, '2026-12-02', dayFilePath(dir, STARTED_AT));
    assert.equal(v.verdict, 'CORRUPT');
    assert.ok(v.errors.some((e) => e.includes('startedAt') && e.includes('!= cycle startedAt')));
  });

  it('verifyHistoryFile reports file-level errors for unparseable rows', () => {
    const fp = dayFilePath(dir, STARTED_AT);
    fs.writeFileSync(fp, 'not json\n');
    const fv = verifyHistoryFile(fp);
    assert.equal(fv.cycles.length, 0);
    assert.ok(fv.errors.some((e) => e.includes('unparseable JSON')));
  });
});
