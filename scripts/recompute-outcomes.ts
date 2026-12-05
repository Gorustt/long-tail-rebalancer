#!/usr/bin/env node
/**
 * Re-compute all outcome rows with the fixed outcome checker
 * (OUTCOME_CHECKER_VERSION, v3 — see src/intelligence/outcomes.ts).
 *
 * The v2 checker marked VIDA as a 4611x RUN on an artifact: a
 * bonding-curve flag price ($0.00000606) paired with the post-migration
 * Raydium pool ($0.0272 before the flag). The v2 continuity guard only
 * fired on a pool switch + a drop, never on a jump, never when the
 * checker used the flag's pool directly. v3 verifies the flag price is
 * continuous with the check pool's price at the flag time, in both
 * directions, whether or not the pool switched. Outcomes are derived
 * data — the flag log is never touched (its hash chain stays intact) —
 * so they are re-computed in place:
 *
 *   1. The current outcome files are copied to
 *      state/outcomes-archive-v2/ (the v2 verdicts stay preserved
 *      for the audit trail). The live log is append-only, so the v2
 *      rows stay in place as priors.
 *   2. checkOpenOutcomes runs with force=true: every flag in the
 *      window is re-evaluated with the fixed checker, including
 *      ones the v2 checker had closed as terminal RUNs. Each new
 *      row carries checkerVersion 'v3' and supersedes the v2 row
 *      for that flag (the backtest reads the latest row per flag).
 *   3. The cron then continues from the v3 rows on its normal
 *      schedule (a v3 PENDING re-opens a flag a v2 RUN had closed).
 *
 * Usage: npm run recompute-outcomes [-- --stateDir <dir>] [--config <path>]
 * Needs the same CoinGecko credentials as the radar (COINGECKO_HELPER
 * or COINGECKO_API_KEY). Costs ~3 calls per flag in the window.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildClient } from '../src/intelligence/cli';
import { checkOpenOutcomes, OUTCOME_CHECKER_VERSION } from '../src/intelligence/outcomes';
import { loadRadarConfig } from '../src/intelligence/radar-scores';

function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const stateDir = argValue(argv, '--stateDir') ?? path.join(process.cwd(), 'state');
  const configPath = argValue(argv, '--config') ?? path.join(process.cwd(), 'config', 'radar.json');
  const cfg = loadRadarConfig(configPath);

  const outcomesDir = path.join(stateDir, 'outcomes');
  const archiveDir = path.join(stateDir, 'outcomes-archive-v2');
  fs.mkdirSync(archiveDir, { recursive: true });
  let archived = 0;
  if (fs.existsSync(outcomesDir)) {
    for (const f of fs.readdirSync(outcomesDir).filter((x) => x.endsWith('.jsonl'))) {
      const dest = path.join(archiveDir, f);
      if (!fs.existsSync(dest)) {
        fs.copyFileSync(path.join(outcomesDir, f), dest);
        archived += 1;
      }
    }
  }
  console.log(`Archived ${archived} outcome file(s) to ${archiveDir} (v2 preserved).`);

  const client = buildClient();
  const nowMs = Date.now();
  const { checked, outcomes } = await checkOpenOutcomes(client, stateDir, cfg, nowMs, { force: true });
  console.log(`Re-computed ${checked} outcome row(s) with checker ${OUTCOME_CHECKER_VERSION}.`);
  const byStatus = new Map<string, number>();
  for (const o of outcomes) byStatus.set(o.status, (byStatus.get(o.status) ?? 0) + 1);
  console.log(`By status: ${[...byStatus.entries()].map(([s, n]) => `${s} ${n}`).join(' · ')}`);
  for (const o of outcomes) {
    console.log(`  ${o.flagId} ${o.checkpoint ?? 'null'} ${o.status} rugAtMin=${o.rugAtMin} pool=${o.pool} reason=${o.reason}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
