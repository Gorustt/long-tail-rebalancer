/**
 * Guardian AI v2 — Analysis History tests (P0 Stage A4).
 *
 * Baseline: Technical Specification v1.4 §3.9 (AD-23, AD-30) and P0
 * Implementation Plan v1.1 (Stage A4).
 *
 * All writes go to a temp directory — the repository's state/ is
 * never touched. Proven here:
 * - One JSONL record per analysis, in state/analysis/<YYYY-MM-DD>.jsonl
 *   (UTC day of the record's timestamp), all minimum fields present.
 * - Concurrent appends (20 in parallel) produce 20 intact lines.
 * - Pruning at startup and on every write: files older than 30 days
 *   are deleted; a file exactly 30 days old is kept.
 * - Sensitive data (apiKey, unsignedTx, ...) is rejected before
 *   anything is written; unknown extra fields are dropped.
 * - Invalid records (missing required field, bad freshness, bad
 *   pool count) are rejected.
 * - Failed analyses are recorded with failureReason.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Keypair } from '@solana/web3.js';
import {
  ANALYSIS_HISTORY_RETENTION_DAYS,
  appendAnalysis,
  defaultStateDir,
  findAnalysisByRunId,
  findLatestAnalysisByMint,
  pruneAnalysisHistory,
  type AnalysisRecord,
  type NewAnalysisRecord,
} from '../src/analysis/history';
import { AnalysisError } from '../src/analysis/types';

const NOW = new Date('2026-12-03T13:00:00.000Z');

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-history-'));
}

function record(overrides: Partial<NewAnalysisRecord> = {}): NewAnalysisRecord {
  return {
    runId: 'run-1',
    mint: Keypair.generate().publicKey.toBase58(),
    timestamp: '2026-12-03T13:00:00.000Z',
    source: 'coingecko-pro',
    endpoint: '/coins/markets',
    fetchedAt: '2026-12-03T12:59:00.000Z',
    freshness: 'fresh',
    validPoolCount: 4,
    status: 'DATA BELUM CUKUP',
    reasons: ['mcap missing'],
    // P0-5b: this factory builds fixture records, so the base
    // literal declares 'fixture' explicitly.
    origin: 'fixture',
    scorerVersion: 'tahap2-s8-v0',
    analysisRuleVersion: 'v1.4',
    policyVersion: 'policy-v1',
    ...overrides,
  };
}

function readLines(file: string): Record<string, unknown>[] {
  const text = fs.readFileSync(file, 'utf-8');
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('history: retention is 30 days', () => {
  assert.equal(ANALYSIS_HISTORY_RETENTION_DAYS, 30);
});

test('history: default state dir is state/analysis under the working directory', () => {
  assert.equal(defaultStateDir(), path.join(process.cwd(), 'state', 'analysis'));
});

test('history: append writes one JSONL record with all minimum fields', async () => {
  const dir = tmpDir();
  const rec = record();
  const { file, day } = await appendAnalysis(rec, { stateDir: dir, now: NOW });
  assert.equal(day, '2026-12-03');
  assert.equal(file, path.join(dir, '2026-12-03.jsonl'));
  const lines = readLines(file);
  assert.equal(lines.length, 1);
  const line = lines[0];
  assert.equal(line.runId, 'run-1');
  assert.equal(line.mint, rec.mint);
  assert.equal(line.timestamp, '2026-12-03T13:00:00.000Z');
  assert.equal(line.source, 'coingecko-pro');
  assert.equal(line.endpoint, '/coins/markets');
  assert.equal(line.fetchedAt, '2026-12-03T12:59:00.000Z');
  assert.equal(line.freshness, 'fresh');
  assert.equal(line.validPoolCount, 4);
  assert.equal(line.status, 'DATA BELUM CUKUP');
  assert.deepEqual(line.reasons, ['mcap missing']);
  assert.equal(line.scorerVersion, 'tahap2-s8-v0');
  assert.equal(line.analysisRuleVersion, 'v1.4');
  assert.equal(line.policyVersion, 'policy-v1');
  assert.equal(line.origin, 'fixture');
  assert.equal(line.failureReason, undefined);
});

test('history: a second append adds a second line to the same day-file', async () => {
  const dir = tmpDir();
  await appendAnalysis(record({ runId: 'run-1' }), { stateDir: dir, now: NOW });
  await appendAnalysis(record({ runId: 'run-2' }), { stateDir: dir, now: NOW });
  const lines = readLines(path.join(dir, '2026-12-03.jsonl'));
  assert.equal(lines.length, 2);
  assert.deepEqual(
    lines.map((l) => l.runId),
    ['run-1', 'run-2'],
  );
});

test('history: the record is filed under the UTC day of its timestamp', async () => {
  const dir = tmpDir();
  const { file, day } = await appendAnalysis(record({ timestamp: '2026-12-02T23:30:00.000Z' }), {
    stateDir: dir,
    now: NOW,
  });
  assert.equal(day, '2026-12-02');
  assert.equal(file, path.join(dir, '2026-12-02.jsonl'));
  assert.equal(fs.existsSync(path.join(dir, '2026-12-03.jsonl')), false);
});

test('history: 20 concurrent appends produce 20 intact lines (no torn writes)', async () => {
  const dir = tmpDir();
  const appends = Array.from({ length: 20 }, (_, i) =>
    appendAnalysis(record({ runId: `run-${i}` }), { stateDir: dir, now: NOW }),
  );
  await Promise.all(appends);
  const lines = readLines(path.join(dir, '2026-12-03.jsonl'));
  assert.equal(lines.length, 20);
  const runIds = new Set(lines.map((l) => l.runId));
  assert.equal(runIds.size, 20);
});

test('history: prune on write deletes files older than 30 days, keeps a 30-day-old file', async () => {
  const dir = tmpDir();
  // 2026-11-02 is 31 days before 2026-12-03 → deleted.
  // 2026-11-03 is exactly 30 days before → kept.
  // 2026-11-20 is 13 days before → kept.
  fs.writeFileSync(path.join(dir, '2026-11-02.jsonl'), '{"runId":"old"}\n', 'utf-8');
  fs.writeFileSync(path.join(dir, '2026-11-03.jsonl'), '{"runId":"edge"}\n', 'utf-8');
  fs.writeFileSync(path.join(dir, '2026-11-20.jsonl'), '{"runId":"recent"}\n', 'utf-8');
  await appendAnalysis(record(), { stateDir: dir, now: NOW });
  assert.equal(fs.existsSync(path.join(dir, '2026-11-02.jsonl')), false);
  assert.equal(fs.existsSync(path.join(dir, '2026-11-03.jsonl')), true);
  assert.equal(fs.existsSync(path.join(dir, '2026-11-20.jsonl')), true);
  assert.equal(fs.existsSync(path.join(dir, '2026-12-03.jsonl')), true);
});

test('history: prune at startup deletes expired files and reports them', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, '2026-10-01.jsonl'), '{"runId":"old"}\n', 'utf-8');
  fs.writeFileSync(path.join(dir, '2026-12-01.jsonl'), '{"runId":"recent"}\n', 'utf-8');
  fs.writeFileSync(path.join(dir, 'README.txt'), 'not a day-file\n', 'utf-8');
  const deleted = await pruneAnalysisHistory(dir, NOW);
  assert.deepEqual(deleted, [path.join(dir, '2026-10-01.jsonl')]);
  assert.equal(fs.existsSync(path.join(dir, '2026-10-01.jsonl')), false);
  assert.equal(fs.existsSync(path.join(dir, '2026-12-01.jsonl')), true);
  assert.equal(fs.existsSync(path.join(dir, 'README.txt')), true);
});

test('history: prune on a missing directory returns an empty list', async () => {
  const deleted = await pruneAnalysisHistory(path.join(tmpDir(), 'nope'), NOW);
  assert.deepEqual(deleted, []);
});

test('history: a record with an apiKey is rejected and nothing is written', async () => {
  const dir = tmpDir();
  const bad = record() as NewAnalysisRecord & { apiKey: string };
  bad.apiKey = 'secret-key-value';
  await assert.rejects(
    appendAnalysis(bad, { stateDir: dir, now: NOW }),
    (err: unknown) => {
      assert.ok(err instanceof AnalysisError);
      assert.equal(err.code, 'SENSITIVE_DATA_REJECTED');
      assert.match(err.message, /apiKey/);
      return true;
    },
  );
  assert.equal(fs.existsSync(path.join(dir, '2026-12-03.jsonl')), false);
});

test('history: a sensitive key nested in quote metadata is rejected', async () => {
  const dir = tmpDir();
  const bad = record({
    quote: { deviationBps: 150, referencePrice: 1.0, quotePrice: 1.01 } as NewAnalysisRecord['quote'],
  }) as NewAnalysisRecord & { quote: Record<string, unknown> };
  bad.quote.unsignedTx = 'deadbeef';
  await assert.rejects(
    appendAnalysis(bad, { stateDir: dir, now: NOW }),
    (err: unknown) => {
      assert.ok(err instanceof AnalysisError);
      assert.equal(err.code, 'SENSITIVE_DATA_REJECTED');
      assert.match(err.message, /unsignedTx/);
      return true;
    },
  );
  assert.equal(fs.existsSync(path.join(dir, '2026-12-03.jsonl')), false);
});

test('history: unknown extra fields are dropped, not stored', async () => {
  const dir = tmpDir();
  const extra = record() as NewAnalysisRecord & { note: string };
  extra.note = 'hello';
  await appendAnalysis(extra, { stateDir: dir, now: NOW });
  const lines = readLines(path.join(dir, '2026-12-03.jsonl'));
  assert.equal(lines.length, 1);
  assert.equal('note' in lines[0], false);
  // P0-5b §5.1.5: the unknown field is dropped, but origin is NOT.
  assert.equal(lines[0].origin, 'fixture');
});

test('history: a record missing a required field is rejected', async () => {
  const dir = tmpDir();
  const bad = record();
  delete (bad as Partial<NewAnalysisRecord>).scorerVersion;
  await assert.rejects(
    appendAnalysis(bad, { stateDir: dir, now: NOW }),
    (err: unknown) => {
      assert.ok(err instanceof AnalysisError);
      assert.equal(err.code, 'INVALID_RECORD');
      assert.match(err.message, /scorerVersion/);
      return true;
    },
  );
  assert.equal(fs.existsSync(path.join(dir, '2026-12-03.jsonl')), false);
});

test('history: invalid freshness / pool count / timestamp are rejected', async () => {
  const dir = tmpDir();
  const isInvalidRecord = (err: unknown): boolean => {
    assert.ok(err instanceof AnalysisError);
    assert.equal(err.code, 'INVALID_RECORD');
    return true;
  };
  await assert.rejects(
    appendAnalysis(record({ freshness: 'weird' as never }), { stateDir: dir, now: NOW }),
    isInvalidRecord,
  );
  await assert.rejects(
    appendAnalysis(record({ validPoolCount: -1 }), { stateDir: dir, now: NOW }),
    isInvalidRecord,
  );
  await assert.rejects(
    appendAnalysis(record({ validPoolCount: 1.5 }), { stateDir: dir, now: NOW }),
    isInvalidRecord,
  );
  await assert.rejects(
    appendAnalysis(record({ timestamp: 'not-a-date' }), { stateDir: dir, now: NOW }),
    isInvalidRecord,
  );
});

test('history: a failed analysis is recorded with failureReason', async () => {
  const dir = tmpDir();
  const rec = record({ status: 'DATA BELUM CUKUP', reasons: ['rpc failed'], failureReason: 'RPC_UNAVAILABLE' });
  await appendAnalysis(rec, { stateDir: dir, now: NOW });
  const lines = readLines(path.join(dir, '2026-12-03.jsonl'));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].failureReason, 'RPC_UNAVAILABLE');
  assert.equal(lines[0].status, 'DATA BELUM CUKUP');
});

test('history: quote metadata is stored when present', async () => {
  const dir = tmpDir();
  const rec = record({
    status: 'LAYAK DIPANTAU',
    reasons: [],
    quote: { deviationBps: 150, referencePrice: 1.0, quotePrice: 1.015, inputAmount: 100 },
  });
  await appendAnalysis(rec, { stateDir: dir, now: NOW });
  const lines = readLines(path.join(dir, '2026-12-03.jsonl'));
  assert.deepEqual(lines[0].quote, { deviationBps: 150, referencePrice: 1.0, quotePrice: 1.015, inputAmount: 100 });
});

// ---------------------------------------------------------------------------
// P0-5b — explicit record provenance (`origin`), plan §5.1.
// ---------------------------------------------------------------------------

test('history (P0-5b §5.1.1): live record appends and reads back from disk with origin live', async () => {
  const dir = tmpDir();
  await appendAnalysis(record({ runId: 'run-live', origin: 'live' }), { stateDir: dir, now: NOW });
  const lines = readLines(path.join(dir, '2026-12-03.jsonl'));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].origin, 'live');
});

test('history (P0-5b §5.1.2): fixture record appends and reads back from disk with origin fixture', async () => {
  const dir = tmpDir();
  await appendAnalysis(record({ runId: 'run-fixture', origin: 'fixture' }), { stateDir: dir, now: NOW });
  const lines = readLines(path.join(dir, '2026-12-03.jsonl'));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].origin, 'fixture');
});

test('history (P0-5b §5.1.3): legacy record without origin still reads back as unknown', async () => {
  // A legacy record is one ALREADY on disk without origin — it is
  // seeded directly into the day-file, NOT written via
  // appendAnalysis (the writer rejects origin-less records, §5.1.7).
  // This proves the READ path tolerates legacy, not that the writer
  // may write without origin.
  const dir = tmpDir();
  const legacy: AnalysisRecord = record() as AnalysisRecord;
  delete legacy.origin;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '2026-12-03.jsonl'), `${JSON.stringify(legacy)}\n`);
  const byRun = findAnalysisByRunId(dir, 'run-1');
  assert.ok(byRun !== null);
  assert.equal(byRun.origin, undefined);
  const byMint = findLatestAnalysisByMint(dir, legacy.mint);
  assert.ok(byMint !== null);
  assert.equal(byMint.origin, undefined);
});

test('history (P0-5b §5.1.4): bogus origin is rejected and nothing is written', async () => {
  const dir = tmpDir();
  await assert.rejects(
    appendAnalysis(record({ origin: 'bogus' as never }), { stateDir: dir, now: NOW }),
    (err: unknown) => {
      assert.ok(err instanceof AnalysisError);
      assert.equal(err.code, 'INVALID_RECORD');
      assert.match(err.message, /origin/);
      return true;
    },
  );
  assert.equal(fs.existsSync(path.join(dir, '2026-12-03.jsonl')), false);
});

test('history (P0-5b §5.1.6): finders return origin intact', async () => {
  const dir = tmpDir();
  const rec = record({ runId: 'run-live-6', origin: 'live' });
  await appendAnalysis(rec, { stateDir: dir, now: NOW });
  const byRun = findAnalysisByRunId(dir, 'run-live-6');
  assert.ok(byRun !== null);
  assert.equal(byRun.origin, 'live');
  const byMint = findLatestAnalysisByMint(dir, rec.mint);
  assert.ok(byMint !== null);
  assert.equal(byMint.origin, 'live');
});

test('history (P0-5b §5.1.7): NewAnalysisRecord without origin is rejected and nothing is written', async () => {
  const dir = tmpDir();
  // The type system already rejects this at compile time; the cast
  // reaches the runtime fail-closed writer check.
  const noOrigin = record() as unknown as Record<string, unknown>;
  delete noOrigin.origin;
  await assert.rejects(
    appendAnalysis(noOrigin as unknown as NewAnalysisRecord, { stateDir: dir, now: NOW }),
    (err: unknown) => {
      assert.ok(err instanceof AnalysisError);
      assert.equal(err.code, 'INVALID_RECORD');
      assert.match(err.message, /origin/);
      return true;
    },
  );
  assert.equal(fs.existsSync(path.join(dir, '2026-12-03.jsonl')), false);
});
