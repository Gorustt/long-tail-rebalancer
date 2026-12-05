#!/usr/bin/env node
/**
 * Export a read-only Snapshot of the Guardian's real data for the
 * judge path on GitHub Pages (owner 2026-12-05).
 *
 * Judges often run Guardian with a free CoinGecko Demo key (or no
 * key at all). On Demo every decision is "Not enough data", so the
 * full flow is invisible to them. The Snapshot fixes that: the data
 * collector exports the same JSON the dashboard API serves
 * (/api/radar, /api/flags, /api/backtest, /api/decisions,
 * /api/config) as static files, and the Pages build serves them
 * next to the UI. The UI labels Snapshot mode and its time clearly.
 *
 * Read-only over the state dir, zero API calls, no keys. Every file
 * is checked for secret-like strings before it is written; a hit
 * aborts the export (exit 1) and writes nothing.
 *
 * Usage:
 *   node dist/scripts/export-snapshot.js [--stateDir state] [--out snapshot]
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readDiscovery } from '../src/intelligence/discovery-v2';
import { computeBacktest } from '../src/intelligence/backtest';
import {
  readDecisions,
  readPriceHistory,
  readPages,
  readRadar,
  readRadarConfig,
  readReplayFlags,
} from '../src/server/dashboard';

/** Secret-like patterns (mirror of scripts/check-no-secrets.sh). */
export const SECRET_PATTERNS: RegExp[] = [
  /CG-[A-Za-z0-9_-]{8,}/,
  /gh[opsu]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /sk-[A-Za-z0-9]{20,}/,
  /AIza[0-9A-Za-z_-]{30,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/,
];

export interface SnapshotFiles {
  'meta.json': unknown;
  'radar.json': unknown;
  'prices.json': unknown;
  'pages.json': unknown;
  'discovery.json': unknown;
  'flags.json': unknown;
  'backtest.json': unknown;
  'decisions.json': unknown;
  'config.json': unknown;
}

/** Build the snapshot file contents (pure read; nothing is written). */
export function buildSnapshot(stateDir: string, configPath: string, nowMs: number = Date.now()): SnapshotFiles {
  const radar = readRadar(stateDir, nowMs, configPath);
  const backtest = computeBacktest(stateDir, configPath);
  const flags = readReplayFlags(stateDir, nowMs);
  const decisions = readDecisions(stateDir, nowMs);
  return {
    'meta.json': {
      mode: 'snapshot',
      exportedAt: new Date(nowMs).toISOString(),
      radarAt: radar.generatedAt,
      flagRows: backtest.flagRows,
      windowStart: backtest.windowStart,
      windowEnd: backtest.windowEnd,
      chainOk: backtest.chainOk,
      dataBy: 'CoinGecko API',
    },
    'radar.json': radar,
    'prices.json': { prices: readPriceHistory(stateDir, nowMs) },
    'pages.json': readPages(stateDir, nowMs),
    'discovery.json': readDiscovery(stateDir, nowMs),
    'flags.json': { flags },
    'backtest.json': backtest,
    'decisions.json': { decisions },
    'config.json': readRadarConfig(configPath),
  };
}

/** Names of files whose JSON text matches a secret-like pattern (empty = clean). */
export function secretHits(files: Record<string, unknown>): string[] {
  const hits: string[] = [];
  for (const [name, body] of Object.entries(files)) {
    const text = JSON.stringify(body);
    if (SECRET_PATTERNS.some((re) => re.test(text))) hits.push(name);
  }
  return hits;
}

function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const stateDir = path.resolve(argValue(argv, '--stateDir') ?? 'state');
  const outDir = path.resolve(argValue(argv, '--out') ?? 'snapshot');
  const configPath = path.join(process.cwd(), 'config', 'radar.json');
  const files = buildSnapshot(stateDir, configPath);
  const hits = secretHits(files as unknown as Record<string, unknown>);
  if (hits.length > 0) {
    console.error(`export-snapshot: secret-like text in ${hits.join(', ')} — nothing written`);
    return 1;
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(outDir, name), JSON.stringify(body) + '\n', 'utf8');
  }
  const meta = files['meta.json'] as { flagRows: number; chainOk: boolean; radarAt: string | null };
  console.log(
    `export-snapshot: wrote ${Object.keys(files).length} files to ${outDir} ` +
      `(flags ${meta.flagRows}, chain ${meta.chainOk ? 'OK' : 'FAILED'}, radar ${meta.radarAt ?? 'none'})`,
  );
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}
