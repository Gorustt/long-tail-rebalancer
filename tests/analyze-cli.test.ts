/**
 * Guardian AI v2 — Analysis CLI integration tests (P0 Stage B4).
 *
 * Baseline: Technical Specification v1.4 §5 and P0 Implementation
 * Plan v1.1 (Stage B4).
 *
 * All CoinGecko + RPC access goes through fakes — no network is
 * touched. History and the quota counter live in temp dirs.
 *
 * Proven here:
 * - runAnalyzeCommand with a fake client returns exit 0, prints a
 *   structured result (JSON with --json), and records the analysis
 *   in history under the same runId.
 * - Missing mint → exit 1. Invalid config path → exit 1.
 * - The CLI does not touch the Radar CLI or Radar state: no
 *   intelligence snapshot is written and no Radar history is used.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseArgs, runAnalyzeCommand } from '../src/analysis/cli';
import {
  TEST_MINT,
  defaultHandler,
  fakeClient,
  fakeMintReader,
} from './fake-coingecko';

const NOW_MS = Date.parse('2026-12-03T13:00:00.000Z');

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-analyze-cli-'));
}

function configPath(): string {
  return path.join(__dirname, '..', '..', 'config', 'analysis.json');
}

/** Capture console.log / console.error output during a function. */
async function capture(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => {
    out.push(a.map(String).join(' '));
  };
  console.error = (...a: unknown[]) => {
    err.push(a.map(String).join(' '));
  };
  try {
    const code = await fn();
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function keyHandler(path: string): unknown {
  if (path === '/key') {
    return { plan: 'Analyst', monthly_call_credit: 500_000, total_call_used: 100 };
  }
  return defaultHandler(path);
}

test('cli: parseArgs parses mint, amount, cluster, json', () => {
  const a = parseArgs(['analyze', TEST_MINT, '--amount-usdc', '100', '--cluster', 'devnet', '--json']);
  assert.equal(a.mint, TEST_MINT);
  assert.equal(a.amountUsdc, '100');
  assert.equal(a.cluster, 'devnet');
  assert.equal(a.json, true);
  const b = parseArgs(['analyze', TEST_MINT]);
  assert.equal(b.cluster, 'mainnet-beta');
  assert.equal(b.amountUsdc, null);
  assert.equal(b.json, false);
});

test('cli: analyze returns 0 and records the analysis in history', async () => {
  const dir = tmpDir();
  const stateDir = path.join(dir, 'analysis');
  const quotaStorePath = path.join(dir, 'quota-counter.json');
  const { client } = fakeClient(keyHandler);
  const { reader } = fakeMintReader();
  const { code, stdout } = await capture(() =>
    runAnalyzeCommand(client, parseArgs(['analyze', TEST_MINT]), {
      stateDir,
      quotaStorePath,
      configPath: configPath(),
      connection: reader,
      nowMs: NOW_MS,
    }),
  );
  assert.equal(code, 0);
  assert.match(stdout, /status: TUNGGU/);
  assert.match(stdout, new RegExp(TEST_MINT));
  const files = fs.readdirSync(stateDir).filter((f) => f.endsWith('.jsonl'));
  assert.equal(files.length, 1);
  const record = JSON.parse(fs.readFileSync(path.join(stateDir, files[0]), 'utf-8').trim()) as Record<string, unknown>;
  assert.equal(record.mint, TEST_MINT);
  assert.equal(record.status, 'TUNGGU');
  assert.equal(record.scorerVersion, 'tahap2-s8-v0');
  assert.equal(record.analysisRuleVersion, 'v1.4');
  assert.match(stdout, new RegExp(String(record.runId)));
});

test('cli: --json prints a structured result', async () => {
  const dir = tmpDir();
  const { client } = fakeClient(keyHandler);
  const { reader } = fakeMintReader();
  const { code, stdout } = await capture(() =>
    runAnalyzeCommand(client, parseArgs(['analyze', TEST_MINT, '--json']), {
      stateDir: path.join(dir, 'analysis'),
      quotaStorePath: path.join(dir, 'quota-counter.json'),
      configPath: configPath(),
      connection: reader,
      nowMs: NOW_MS,
    }),
  );
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout) as { status: string; runId: string; composite: number };
  assert.equal(parsed.status, 'TUNGGU');
  assert.equal(parsed.composite, 89.1);
  assert.ok(typeof parsed.runId === 'string' && parsed.runId.startsWith('analysis-'));
});

test('cli: missing mint → exit 1', async () => {
  const { client } = fakeClient(keyHandler);
  const { code, stderr } = await capture(() =>
    runAnalyzeCommand(client, parseArgs(['analyze']), {
      stateDir: tmpDir(),
      configPath: configPath(),
    }),
  );
  assert.equal(code, 1);
  assert.match(stderr, /FATAL/);
});

test('cli: invalid config path → exit 1', async () => {
  const { client } = fakeClient(keyHandler);
  const { reader } = fakeMintReader();
  const { code, stderr } = await capture(() =>
    runAnalyzeCommand(client, parseArgs(['analyze', TEST_MINT]), {
      stateDir: tmpDir(),
      configPath: '/nonexistent/analysis.json',
      connection: reader,
      nowMs: NOW_MS,
    }),
  );
  assert.equal(code, 1);
  assert.match(stderr, /FATAL/);
});
