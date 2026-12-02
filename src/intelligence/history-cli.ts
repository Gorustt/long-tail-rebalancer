/**
 * Meme Radar history CLI — Part A (Gate 1, Stage 2).
 *
 * Commands (Stage 2: only `check` — prune/backup/restore are Stage 6,
 * Gate 5, excluded):
 *   history:check [--history-dir <dir>] [--json]
 *
 * `check` is READ-ONLY and lock-free by design (the reader tolerates
 * partial cycles and files disappearing mid-read). It verifies every
 * day file: each cycle's rows match its cycle record (count, keys,
 * SHA-256), the status invariant holds, and no runId is split across
 * files. Exit 0 = every cycle VALID; exit 1 = any CORRUPT, INCOMPLETE,
 * or error. It never modifies history.
 */
import * as path from 'path';
import { historyCheck } from './history';

function printUsage(): void {
  console.log('Usage: history-cli.js check [--history-dir <dir>] [--json]');
  console.log('  check: verify every history day file (count, keys, hash, status, partition).');
  console.log('  --history-dir: history root (default: <cwd>/state/history).');
  console.log('  --json: print the report as JSON instead of text.');
}

function parseArgs(argv: string[]): { command: string; historyDir: string; json: boolean } | null {
  const args = argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    printUsage();
    return null;
  }
  const command = args[0];
  let historyDir = path.join(process.cwd(), 'state', 'history');
  let json = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--history-dir' && i + 1 < args.length) {
      historyDir = args[++i];
    } else if (args[i] === '--json') {
      json = true;
    } else {
      console.error(`Unknown argument: ${args[i]}`);
      printUsage();
      return null;
    }
  }
  return { command, historyDir, json };
}

export function main(argv: string[] = process.argv): number {
  const parsed = parseArgs(argv);
  if (!parsed) return 0;
  if (parsed.command !== 'check') {
    console.error(`Unknown command: ${parsed.command}`);
    printUsage();
    return 1;
  }
  const report = historyCheck(parsed.historyDir);
  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }
  console.log(`history:check ${parsed.historyDir}`);
  console.log(`files: ${report.files.length}  cycles: ${report.totalCycles}  valid: ${report.valid}  corrupt: ${report.corrupt}  incomplete: ${report.incomplete}`);
  for (const fv of report.files) {
    for (const c of fv.cycles) {
      const status = c.status ?? '-';
      console.log(`  ${c.verdict} ${c.runId} [${status}] (${fv.date})`);
      for (const e of c.errors) console.log(`    - ${e}`);
    }
    for (const e of fv.errors) console.log(`  file error ${fv.filePath}: ${e}`);
  }
  for (const e of report.errors) console.log(`  error: ${e}`);
  console.log(report.ok ? 'history:check OK' : 'history:check FAILED');
  return report.ok ? 0 : 1;
}

if (require.main === module) {
  process.exit(main());
}
