#!/usr/bin/env node
/**
 * P5 backtest (owner 2026-12-05, methodology locked in
 * docs/flags-and-outcomes.md) — reproducible, zero API calls.
 * Replaces the legacy rebalancer backtest (2026-12-05): the P5
 * methodology is the backtest now; the old policy-replay script is
 * superseded (its only reference was a comment in
 * src/coingecko/history.ts).
 *
 * The computation lives in src/intelligence/backtest.ts
 * (computeBacktest) — this script is only its text printer, so the
 * CLI output and the dashboard endpoint (GET /api/backtest) can
 * never drift apart. The printer reads the live flag log, outcome
 * log and universe log from a state directory, verifies the flag
 * hash chain FIRST, then reports per-preset metrics:
 *
 *   - N flags, N resolved, precision (RUN rate), median lead time,
 *     late count, RUGs avoided, false blocks
 *   - recall where computable, vs the random + CoinGecko-trending
 *     baselines (same universe, same window, seeded)
 *   - split by preset and by confidence bucket (high >=80, mid
 *     50-80, low <50), full vs light scoring kept separate
 *   - light flags are EXCLUDED from the main metrics and from
 *     "Caught early" (see computePresetMetrics)
 *   - N < 30 for a preset prints "Collecting data · N=..." and
 *     never a percentage
 *
 * Also reports the low-confidence Degen-passed-then-RUG list, the
 * BB84 flag outcome so far, and the CoinGecko quota projection
 * (tiered schedule + outcome checker, must stay < 70% of the
 * 500,000 monthly credits).
 *
 * Usage:
 *   npm run backtest [-- --stateDir <dir>] [--config <path>]
 *
 * The default state dir is <cwd>/state (the live radar state). A
 * judge re-runs it after `npm run radar` has written at least one
 * flag log: `npm run backtest` reads only — it never writes to the
 * state directory and never calls any API.
 *
 * Exit code: 0 when the chain verifies (even when N is small),
 * 1 when the flag hash chain FAILS — the output is then marked
 * UNVERIFIED and the numbers must not be trusted.
 */
import * as path from 'node:path';
import { computeBacktest } from '../src/intelligence/backtest';

const MIN_N = 30;
const MONTHLY_LIMIT = 500_000;

function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

function wib(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(new Date(iso));
}

function pct(x: number | null, n: number): string {
  if (x === null || n < MIN_N) return `Collecting data · N=${n}`;
  return `${x.toFixed(1)}%`;
}

function main(): number {
  const argv = process.argv.slice(2);
  const stateDir = argValue(argv, '--stateDir') ?? path.join(process.cwd(), 'state');
  const configPath = argValue(argv, '--config') ?? path.join(process.cwd(), 'config', 'radar.json');

  const r = computeBacktest(stateDir, configPath);

  console.log('=== Guardian backtest (P5) ===');
  console.log(`State dir: ${stateDir}`);
  console.log(`Config: ${configPath} (presets p2-v2, decision d1-v2)`);
  console.log(`Flag rows: ${r.flagRows} · outcome rows: ${r.outcomeRows} · universe rows: ${r.universeRows}`);
  if (r.windowStart !== null && r.windowEnd !== null) {
    console.log(`Window: ${wib(r.windowStart)} WIB → ${wib(r.windowEnd)} WIB`);
  }

  // 1. Hash chain first. On failure the numbers below are UNVERIFIED.
  console.log(`Flag hash chain: ${r.chainOk ? 'PASS' : 'FAIL — UNVERIFIED'}`);
  if (!r.chainOk) {
    console.log('The flag log failed hash-chain verification. Metrics below are');
    console.log('printed for diagnosis only and must not be quoted.');
  }

  console.log(
    `Latest outcome per flag: RUN ${r.latestCounts.RUN} · RUG ${r.latestCounts.RUG} · PENDING ${r.latestCounts.PENDING} · EXPIRED ${r.latestCounts.EXPIRED}`,
  );
  console.log(
    `Outcome checker version(s) in the rows used: ${r.checkerVersions.map(({ version, n }) => `${version} x${n}`).join(', ')}`,
  );

  // 2. Per-preset metrics, full (main) and light (separate).
  console.log('');
  console.log('--- Per preset (full scoring = main metrics) ---');
  for (const preset of ['safe', 'balanced', 'degen'] as const) {
    const m = r.presets[preset].full;
    const runs = r.presets[preset].runs;
    console.log(`${preset}: N flags ${m.nFlags} · N resolved ${m.nResolved} · RUNs ${runs}`);
    console.log(`  precision (RUN rate): ${pct(m.precision, m.nFlags)}`);
    console.log(`  median lead time: ${m.medianLeadMin === null ? 'n/a (no RUN yet)' : `${m.medianLeadMin} min (over ${runs} RUN${runs === 1 ? '' : 's'})`}`);
    console.log(`  late: ${m.pctLate === null ? 'n/a' : `${Math.round((m.pctLate / 100) * m.nFlags)} of ${m.nFlags}`} · RUGs avoided (blocks→RUG): ${m.rugsAvoided} · false blocks (blocks→RUN): ${m.falseBlocks}`);
    for (const b of m.byConfidence) {
      console.log(`  confidence ${b.bucket}: N=${b.n} · precision ${pct(b.precision, b.n)}`);
    }
  }
  console.log('');
  console.log('--- Per preset (light scoring — separate, NOT in main metrics) ---');
  for (const preset of ['safe', 'balanced', 'degen'] as const) {
    const m = r.presets[preset].light;
    console.log(`${preset}: N flags ${m.nFlags} · N resolved ${m.nResolved} · precision ${pct(m.precision, m.nFlags)}`);
  }

  // 3. Recall + baselines (full flags only, same universe and window).
  console.log('');
  console.log('--- Recall and baselines (full flags only) ---');
  console.log(`Universe RUNs (2x in 24h): ${r.recall.universeRuns} · flagged before the crossing: ${r.recall.flaggedFirst}`);
  console.log(`Recall: ${pct(r.recall.recall, r.recall.universeRuns)}`);
  console.log(`Random baseline (seeded, n=${r.baselines.randomN}): ${pct(r.baselines.randomPrecision, r.baselines.randomN)}`);
  console.log(`CoinGecko trending baseline (n=${r.baselines.trendingN}): ${pct(r.baselines.trendingPrecision, r.baselines.trendingN)}`);

  // Safety screen comparison (p3-v1 vs p2-v2 on the same flags).
  if (r.safetyCompare) {
    const c = r.safetyCompare;
    const b = (x: { n: number; resolved: number; runs: number; rugs: number }): string =>
      `${x.n} flags · ${x.resolved} resolved · ${x.runs} RUN · ${x.rugs} RUG`;
    console.log('');
    console.log(`--- Safety ${c.toVersion} replayed on the ${c.fromVersion} flags ---`);
    for (const e of r.safetyEras) console.log(`Era ${e.safetyVersion}: ${e.n} rows, ${wib(e.from)} to ${wib(e.to)} WIB`);
    for (const preset of ['safe', 'balanced', 'degen'] as const) {
      const p = c.presets[preset];
      console.log(`${preset}: ${c.fromVersion} ${b(p.p2)}`);
      console.log(`  kept by ${c.toVersion}:    ${b(p.kept)}`);
      console.log(`  dropped by ${c.toVersion}: ${b(p.dropped)}`);
      for (const d of p.dropReasons.slice(0, 3)) console.log(`    ${d.n} × ${d.reason}`);
    }
    console.log(`Not replayed (not stored on past flags): ${c.notReplayed.join('; ')}`);
  }

  // 4. Low-confidence flags that passed Degen then RUG.
  console.log('');
  console.log('--- Low-confidence Degen flags that later RUGged ---');
  console.log(`Count: ${r.lowConfidenceDegenRugs.length}`);
  for (const f of r.lowConfidenceDegenRugs) {
    console.log(
      `  ${f.symbol} · flagged ${wib(f.ts)} WIB · Safety ${f.safety} (conf ${f.safetyConfidence}) · Opportunity ${f.opportunity} (conf ${f.opportunityConfidence}) · RUG at +${f.rugAtMin ?? '?'} min`,
    );
  }

  // 5. BB84.
  console.log('');
  console.log('--- BB84 ---');
  if (r.bb84.length === 0) {
    console.log('No flag rows for BB84 in this state dir.');
  }
  for (const f of r.bb84) {
    console.log(
      `  ${f.preset} ${f.kind} · ${wib(f.ts)} WIB · Safety ${f.safety} (conf ${f.safetyConfidence}) · Opportunity ${f.opportunity} (conf ${f.opportunityConfidence}) · ${f.scoring} · outcome: ${f.outcome} (peak ${f.peakMultiple ?? 'n/a'}x, late=${f.late ?? 'n/a'}) · Caught early: ${f.caughtEarly ? 'YES' : 'not established'}`,
    );
  }

  // 6. Quota projection (tiered schedule + outcome checker).
  console.log('');
  console.log('--- CoinGecko quota (Analyst plan, 500,000 credits/month) ---');
  if (r.quota.counterPresent) {
    if (r.quota.counterReadable) {
      if (r.quota.monthUsed !== null) {
        console.log(`Used this month (CoinGecko /key count): ${r.quota.monthUsed.toLocaleString()} / 500,000 = ${((r.quota.monthUsed / MONTHLY_LIMIT) * 100).toFixed(1)}%`);
      }
    } else {
      console.log('quota-counter.json unreadable — monthly usage unknown.');
    }
  } else {
    console.log('No quota-counter.json in this state dir — monthly usage unknown.');
  }
  const q = r.quota;
  console.log(`Projected daily rate (tiered schedule): discovery ${q.discoveryPerDay} + fast tier ${q.fastTierPerDay} + slow tier ${q.slowTierPerDay} + outcome checker ${q.checkerPerDay} (flag rate ${q.flagRatePerDay.toFixed(1)}/day measured) = ${q.projectedDaily.toLocaleString()} calls/day`);
  console.log(`Projected monthly: ${q.projectedMonthly.toLocaleString()} / 500,000 = ${q.projectedPct.toFixed(1)}% — ${q.underCap ? 'UNDER the 70% cap' : 'OVER the 70% cap'}`);
  console.log(`Conservative (160 flags/day design figure): ${q.conservativeDaily.toLocaleString()}/day → ${q.conservativePct.toFixed(1)}% of monthly quota`);

  return r.chainOk ? 0 : 1;
}

process.exit(main());
