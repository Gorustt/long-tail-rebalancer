#!/usr/bin/env node
/**
 * P5 backtest (owner 2026-12-05, methodology locked in
 * docs/flags-and-outcomes.md) — reproducible, zero API calls.
 * Replaces the legacy rebalancer backtest (2026-12-05): the P5
 * methodology is the backtest now; the old policy-replay script is
 * superseded (its only reference was a comment in
 * src/coingecko/history.ts).
 *
 * Reads the live flag log, outcome log and universe log from a
 * state directory, verifies the flag hash chain FIRST, then reports
 * per-preset metrics:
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
import * as fs from 'node:fs';
import * as path from 'node:path';
import { verifyFlagChain, type FlagRow } from '../src/intelligence/flags';
import {
  computeBaselines,
  computePresetMetrics,
  computeRecall,
  type OutcomeResult,
  type OutcomeRow,
} from '../src/intelligence/outcomes';
import { DEFAULT_RADAR_CONFIG, loadRadarConfig, type RadarConfig } from '../src/intelligence/radar-scores';
import type { UniverseRow } from '../src/intelligence/universe';

const BB84_MINT = 'BB843oCDKgqZyQXiGfF5RAHF1ZYsEBQx8oxGq5dPZqHq';
const MIN_N = 30;
const MONTHLY_LIMIT = 500_000;

function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

function readJsonl<T>(dir: string): T[] {
  const rows: T[] = [];
  if (!fs.existsSync(dir)) return rows;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      rows.push(JSON.parse(line) as T);
    }
  }
  return rows;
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

  let cfg: RadarConfig = DEFAULT_RADAR_CONFIG;
  if (fs.existsSync(configPath)) {
    try {
      cfg = loadRadarConfig(configPath);
    } catch {
      cfg = DEFAULT_RADAR_CONFIG;
    }
  }

  const flags = readJsonl<FlagRow>(path.join(stateDir, 'flags'));
  const outcomes = readJsonl<OutcomeRow>(path.join(stateDir, 'outcomes'));
  const universe = readJsonl<UniverseRow>(path.join(stateDir, 'universe'));

  console.log('=== Guardian backtest (P5) ===');
  console.log(`State dir: ${stateDir}`);
  console.log(`Config: ${configPath} (presets p2-v2, decision d1-v2)`);
  console.log(`Flag rows: ${flags.length} · outcome rows: ${outcomes.length} · universe rows: ${universe.length}`);
  if (flags.length > 0) {
    console.log(`Window: ${wib(flags[0].ts)} WIB → ${wib(flags[flags.length - 1].ts)} WIB`);
  }

  // 1. Hash chain first. On failure the numbers below are UNVERIFIED.
  const chainOk = verifyFlagChain(flags);
  console.log(`Flag hash chain: ${chainOk ? 'PASS' : 'FAIL — UNVERIFIED'}`);
  if (!chainOk) {
    console.log('The flag log failed hash-chain verification. Metrics below are');
    console.log('printed for diagnosis only and must not be quoted.');
  }

  // Latest outcome per flagId (rows are append-only; the newest ts wins).
  const outcomesByFlagId = new Map<string, OutcomeResult>();
  const sortedOutcomes = [...outcomes].sort((a, b) => a.ts.localeCompare(b.ts));
  for (const row of sortedOutcomes) {
    outcomesByFlagId.set(row.flagId, {
      status: row.status,
      leadTimeMin: row.leadTimeMin,
      peakMultiple: row.peakMultiple,
      late: row.late,
      runAtMin: row.runAtMin,
      rugAtMin: row.rugAtMin,
      reason: row.reason,
    });
  }
  const latestCounts = { RUN: 0, RUG: 0, PENDING: 0, EXPIRED: 0 };
  for (const o of outcomesByFlagId.values()) latestCounts[o.status] += 1;
  console.log(
    `Latest outcome per flag: RUN ${latestCounts.RUN} · RUG ${latestCounts.RUG} · PENDING ${latestCounts.PENDING} · EXPIRED ${latestCounts.EXPIRED}`,
  );
  // Checker version of the rows actually used (latest per flag).
  // v1 rows carry no checkerVersion; v2 rows carry 'v2' (RUG audit).
  const usedVersions = new Map<string, number>();
  const latestByFlag = new Map<string, OutcomeRow>();
  for (const r of sortedOutcomes) latestByFlag.set(r.flagId, r);
  for (const r of latestByFlag.values()) {
    const v = (r as { checkerVersion?: string }).checkerVersion ?? 'v1 (unversioned)';
    usedVersions.set(v, (usedVersions.get(v) ?? 0) + 1);
  }
  console.log(
    `Outcome checker version(s) in the rows used: ${[...usedVersions.entries()].map(([v, n]) => `${v} x${n}`).join(', ')}`,
  );

  // 2. Per-preset metrics, full (main) and light (separate).
  const fullFlags = flags.filter((f) => (f.scoring ?? 'full') === 'full');
  const recall = computeRecall(universe, fullFlags, cfg);
  const baselines = computeBaselines(universe, fullFlags.length, cfg);
  console.log('');
  console.log('--- Per preset (full scoring = main metrics) ---');
  for (const preset of ['safe', 'balanced', 'degen'] as const) {
    const m = computePresetMetrics(preset, flags, outcomesByFlagId, { scoring: 'full' });
    const runs = flags.filter(
      (f) => f.preset === preset && f.kind === 'flag' && (f.scoring ?? 'full') === 'full' && outcomesByFlagId.get(f.flagId)?.status === 'RUN',
    ).length;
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
    const m = computePresetMetrics(preset, flags, outcomesByFlagId, { scoring: 'light' });
    console.log(`${preset}: N flags ${m.nFlags} · N resolved ${m.nResolved} · precision ${pct(m.precision, m.nFlags)}`);
  }

  // 3. Recall + baselines (full flags only, same universe and window).
  console.log('');
  console.log('--- Recall and baselines (full flags only) ---');
  console.log(`Universe RUNs (2x in 24h): ${recall.universeRuns} · flagged before the crossing: ${recall.flaggedFirst}`);
  console.log(`Recall: ${pct(recall.recall, recall.universeRuns)}`);
  console.log(`Random baseline (seeded, n=${baselines.randomN}): ${pct(baselines.randomPrecision, baselines.randomN)}`);
  console.log(`CoinGecko trending baseline (n=${baselines.trendingN}): ${pct(baselines.trendingPrecision, baselines.trendingN)}`);

  // 4. Low-confidence flags that passed Degen then RUG.
  const lowConfRugs = flags.filter((f) => {
    const o = outcomesByFlagId.get(f.flagId);
    return (
      f.kind === 'flag' &&
      f.preset === 'degen' &&
      o?.status === 'RUG' &&
      ((f.safetyConfidence !== null && f.safetyConfidence < 50) || (f.opportunityConfidence !== null && f.opportunityConfidence < 50))
    );
  });
  console.log('');
  console.log('--- Low-confidence Degen flags that later RUGged ---');
  console.log(`Count: ${lowConfRugs.length}`);
  for (const f of lowConfRugs) {
    const o = outcomesByFlagId.get(f.flagId);
    console.log(
      `  ${f.symbol ?? f.mint.slice(0, 8)} · flagged ${wib(f.ts)} WIB · Safety ${f.safety} (conf ${f.safetyConfidence}) · Opportunity ${f.opportunity} (conf ${f.opportunityConfidence}) · RUG at +${o?.rugAtMin ?? '?'} min`,
    );
  }

  // 5. BB84.
  const bb84 = flags.filter((f) => f.mint === BB84_MINT);
  console.log('');
  console.log('--- BB84 ---');
  if (bb84.length === 0) {
    console.log('No flag rows for BB84 in this state dir.');
  }
  for (const f of bb84) {
    const o = outcomesByFlagId.get(f.flagId);
    const caughtEarly = f.kind === 'flag' && (f.scoring ?? 'full') === 'full' && o?.status === 'RUN' && o.late === false;
    console.log(
      `  ${f.preset} ${f.kind} · ${wib(f.ts)} WIB · Safety ${f.safety} (conf ${f.safetyConfidence}) · Opportunity ${f.opportunity} (conf ${f.opportunityConfidence}) · ${f.scoring ?? 'full'} · outcome: ${o?.status ?? 'none'} (peak ${o?.peakMultiple ?? 'n/a'}x, late=${o?.late ?? 'n/a'}) · Caught early: ${caughtEarly ? 'YES' : 'not established'}`,
    );
  }

  // 6. Quota projection (tiered schedule + outcome checker).
  console.log('');
  console.log('--- CoinGecko quota (Analyst plan, 500,000 credits/month) ---');
  const quotaPath = path.join(stateDir, 'quota-counter.json');
  if (fs.existsSync(quotaPath)) {
    try {
      const q = JSON.parse(fs.readFileSync(quotaPath, 'utf8')) as { lastKeyUsed?: number; used?: number; monthlyLimit?: number };
      const monthUsed = q.lastKeyUsed ?? q.used ?? null;
      if (monthUsed !== null) {
        console.log(`Used this month (CoinGecko /key count): ${monthUsed.toLocaleString()} / 500,000 = ${((monthUsed / MONTHLY_LIMIT) * 100).toFixed(1)}%`);
      }
    } catch {
      console.log('quota-counter.json unreadable — monthly usage unknown.');
    }
  } else {
    console.log('No quota-counter.json in this state dir — monthly usage unknown.');
  }
  // Flag rate: actual span of the log (floored at 1 hour so a fresh
  // log does not divide by minutes). The first hours include the
  // initial backlog — the first cycles flag pre-existing tokens —
  // so the measured rate is an upper bound on the steady state
  // (the 24h cooldown per token per preset throttles it later).
  const daysSpanned = flags.length > 1
    ? Math.max(1 / 24, (Date.parse(flags[flags.length - 1].ts) - Date.parse(flags[0].ts)) / 86_400_000)
    : 1;
  const flagRate = flags.length / daysSpanned;
  const discovery = 6 * 144; // trending_pools 1 + new_pools 5, every 10 min
  const fastTier = 6 * 7 * 96; // 6 tokens x 7 calls, every 15 min
  const slowTier = 4 * 7 * 24; // 4 tokens x 7 calls, every 60 min
  const checker = Math.round(flagRate * 12.5); // ~12.5 calls per flag over its 24h life
  const daily = discovery + fastTier + slowTier + checker;
  const monthly = daily * 30;
  const pctMonthly = (monthly / MONTHLY_LIMIT) * 100;
  console.log(`Projected daily rate (tiered schedule): discovery ${discovery} + fast tier ${fastTier} + slow tier ${slowTier} + outcome checker ${checker} (flag rate ${flagRate.toFixed(1)}/day measured) = ${daily.toLocaleString()} calls/day`);
  console.log(`Projected monthly: ${monthly.toLocaleString()} / 500,000 = ${pctMonthly.toFixed(1)}% — ${pctMonthly < 70 ? 'UNDER the 70% cap' : 'OVER the 70% cap'}`);
  const checker160 = 160 * 12.5;
  const daily160 = discovery + fastTier + slowTier + checker160;
  console.log(`Conservative (160 flags/day design figure): ${daily160.toLocaleString()}/day → ${((daily160 * 30) / MONTHLY_LIMIT * 100).toFixed(1)}% of monthly quota`);

  return chainOk ? 0 : 1;
}

process.exit(main());
