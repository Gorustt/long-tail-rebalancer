/**
 * Guardian AI v2 — Analysis CLI (P0 Stage B4).
 *
 * Baseline: Technical Specification v1.4 §5 and P0 Implementation
 * Plan v1.1 (Stage B4).
 *
 * Programmatic CLI for analyze_token. It calls analyzeToken — it
 * does NOT touch src/intelligence/cli.ts (the Radar CLI) and does
 * not change any Radar behavior.
 *
 * Usage:
 *   node dist/src/analysis/cli.js analyze <mint>
 *     [--amount-usdc N] [--cluster mainnet-beta|devnet] [--json]
 *   node dist/src/analysis/cli.js compare <mintA> <mintB>
 *     [--amount-usdc N] [--cluster mainnet-beta|devnet] [--json]
 *
 * The `compare` command (Stage E1) runs analyzeToken twice with
 * identical parameters and prints the fair comparison — same time
 * window, same nominal, same quote assumptions, same rules. See
 * src/analysis/compare.ts for the qualifies rule.
 *
 * Auth (same as the Radar CLI): COINGECKO_API_KEY env var, else
 * the connector helper (COINGECKO_HELPER path). No Demo fallback,
 * no mock data. Missing key/helper → exit 1 with a FATAL line.
 * The binary is LIVE-ONLY: runCompareCommand accepts an explicit
 * origin override ('fixture') for tests and the offline demo
 * driver, but main() never passes it — there is no --fixture flag.
 *
 * Exit codes: 0 = analysis completed (any status, including DATA
 * BELUM CUKUP — that is a valid analysis outcome); 1 = fatal
 * (missing mint, invalid args, no credentials, invalid config,
 * unexpected failure). Errors print ONE fixed FATAL line to stderr
 * — never a response body, never a key.
 */
import * as path from 'path';
import { buildClient } from '../intelligence/cli';
import { CoinGeckoClient } from '../intelligence/coingecko';
import { analyzeToken } from './analyze';
import { compare, type CompareResult } from './compare';
import { Cache } from './cache';
import { loadAnalysisConfig } from './config';
import { defaultStateDir } from './history';
import { QuotaGuard } from './quota';
import { QuotaStore } from './quota-store';
import type { Cluster } from './types';

export interface AnalyzeCliArgs {
  /** Subcommand: 'analyze' (default) or 'compare' (Stage E1). */
  command: 'analyze' | 'compare';
  mint: string | null;
  /** Second mint for `compare` (null for `analyze`). */
  mintB: string | null;
  /** USDC nominal, raw decimal string (passed unchanged to analyzeToken). */
  amountUsdc: string | null;
  cluster: Cluster;
  json: boolean;
  help: boolean;
}

export function parseArgs(argv: string[]): AnalyzeCliArgs {
  const args: AnalyzeCliArgs = {
    command: 'analyze',
    mint: null,
    mintB: null,
    amountUsdc: null,
    cluster: 'mainnet-beta',
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === 'analyze') {
      args.command = 'analyze';
      continue;
    }
    if (a === 'compare') {
      args.command = 'compare';
      continue;
    }
    if (a === '--json') args.json = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--amount-usdc' && i + 1 < argv.length) {
      // The raw string is passed unchanged — no Number() here.
      // The quote path parses it as a decimal string (§1.3a); an
      // invalid nominal fails closed there (INVALID_AMOUNT).
      args.amountUsdc = argv[i + 1];
      i++;
    } else if (a === '--cluster' && i + 1 < argv.length) {
      const c = argv[i + 1];
      if (c === 'mainnet-beta' || c === 'devnet') {
        args.cluster = c;
      }
      i++;
    } else if (!a.startsWith('--') && args.mint === null) {
      args.mint = a;
    } else if (!a.startsWith('--') && args.mintB === null && args.command === 'compare') {
      args.mintB = a;
    }
  }
  return args;
}

export interface AnalyzeCommandOptions {
  /** Analysis History dir (TEST-ONLY override; default <cwd>/state/analysis). */
  stateDir?: string;
  /** Config file path (default <cwd>/config/analysis.json). */
  configPath?: string;
  /** Quota counter file (TEST-ONLY override; default <cwd>/state/quota-counter.json). */
  quotaStorePath?: string;
  /** RPC reader for mint validation (TEST-ONLY override; default: live RPC). */
  connection?: import('./validate').AccountInfoReader;
  /** Override the analysis time (testing only; default: now). */
  nowMs?: number;
  /** Fetch override for the Jupiter quote (TEST-ONLY; default: global fetch). */
  jupiterFetchFn?: typeof fetch;
}

function fmtUsd(n: number | null): string {
  if (n === null) return '—';
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}k`;
  return `$${n.toFixed(0)}`;
}

function printSummary(result: Awaited<ReturnType<typeof analyzeToken>>): void {
  const lines: string[] = [];
  lines.push(`ANALYSIS ${result.mint} — status: ${result.status}`);
  lines.push(`Run ${result.runId} · generated ${result.generatedAt}`);
  lines.push('');
  lines.push(`Token: ${result.name ?? '—'} (${result.symbol ?? '—'})`);
  lines.push(`Reference price: ${result.referencePrice === null ? '—' : `$${result.referencePrice}`}`);
  lines.push(`Market cap: ${fmtUsd(result.marketCap)} · Reserve: ${fmtUsd(result.reserveUsd)} · Volume h24: ${fmtUsd(result.volumeH24)}`);
  lines.push(`Score: composite ${result.composite === null ? '—' : result.composite.toFixed(1)} · coverage ${result.coveragePct}% · confidence ${result.confidencePct}% (${result.confidenceBand})`);
  lines.push(`Radar advice (evidence only): ${result.radarAdvice ?? '—'}`);
  lines.push(`Pools analyzed: ${result.poolTable.validPoolCount} of ${result.poolTable.totalPoolsSeen} seen · thin: ${result.poolTable.thinPoolCount}`);
  if (result.poolTable.sampleSizeLimitation) lines.push(`Sample size: ${result.poolTable.sampleSizeLimitation}`);
  lines.push(`Momentum: ${result.momentum.confirmed ? 'confirmed' : 'unconfirmed'} — ${result.momentum.reason}`);
  lines.push(`Liquidity: ${result.liquidity.layakDipantauBlocked ? 'LAYAK DIPANTAU blocked' : 'adequate'} — ${result.liquidity.reasons.join('; ') || 'both layers pass'}`);
  lines.push('');
  lines.push('Reasons:');
  for (const r of result.reasons) lines.push(`  - ${r}`);
  if (result.missing.length > 0) {
    lines.push('Missing:');
    for (const m of result.missing) lines.push(`  - ${m}`);
  }
  if (result.historyFile) lines.push(`History: ${result.historyFile}`);
  console.log(lines.join('\n'));
}

/**
 * Run one analysis from CLI args. Exported for tests (inject a
 * stub client + a temp state dir). Returns the process exit code.
 */
export async function runAnalyzeCommand(
  client: CoinGeckoClient,
  args: AnalyzeCliArgs,
  opts: AnalyzeCommandOptions = {},
): Promise<number> {
  if (args.mint === null) {
    console.error('FATAL: no mint given — usage: analyze <mint> [--amount-usdc N] [--cluster mainnet-beta|devnet] [--json]');
    return 1;
  }
  let config;
  try {
    config = loadAnalysisConfig(opts.configPath ?? path.join(process.cwd(), 'config', 'analysis.json'));
  } catch (err) {
    console.error(`FATAL: ${(err as Error).message}`);
    return 1;
  }
  const now = opts.nowMs !== undefined ? new Date(opts.nowMs) : new Date();
  const stateDir = opts.stateDir ?? defaultStateDir();
  // Quota guard (AD-29): GET /key is the source of truth, the
  // persistent counter is the fallback. The store lives next to
  // the analysis history under <cwd>/state.
  const quotaStore = new QuotaStore(
    opts.quotaStorePath ?? path.join(process.cwd(), 'state', 'quota-counter.json'),
  );
  const quotaGuard = new QuotaGuard(async () => {
    const u = await client.usage();
    return { used: u.total_call_used, limit: u.monthly_call_credit };
  }, quotaStore);
  try {
    const result = await analyzeToken(args.mint, {
      client,
      // P0-5b: the production CLI genuinely uses live data, so it
      // declares 'live' explicitly. No default exists anywhere.
      origin: 'live',
      cluster: args.cluster,
      amountUsdc: args.amountUsdc ?? undefined,
      // The quote opts are passed only when a taker is configured
      // (RO-08): without a taker there is no quote attempt, and a
      // supplied nominal yields DATA BELUM CUKUP (AD-20). No
      // --taker flag exists — the taker comes only from config.
      ...(config.jupiterTaker !== null
        ? {
            quote: {
              taker: config.jupiterTaker,
              apiKey: process.env.JUPITER_API_KEY,
              fetchFn: opts.jupiterFetchFn,
            },
          }
        : {}),
      cache: new Cache(),
      quotaGuard,
      config,
      stateDir,
      now,
      connection: opts.connection,
    });
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printSummary(result);
    }
    if (result.historyError) {
      console.error(`WARNING: analysis history could not be recorded: ${result.historyError}`);
    }
    return 0;
  } catch (err) {
    console.error(`FATAL: ${(err as Error).message}`);
    return 1;
  }
}

export interface CompareCommandOptions extends AnalyzeCommandOptions {
  /**
   * Record provenance override (TEST / OFFLINE-DEMO ONLY).
   * Default 'live' — the production CLI genuinely uses live data.
   * Pass 'fixture' explicitly only with an injected fake client
   * (tests / offline demo driver); main() never passes it, and
   * there is no --fixture flag on the binary.
   */
  origin?: 'live' | 'fixture';
  /**
   * Record the two analyses in history (TEST ONLY override;
   * default true — production always records). The "defaults to
   * live" test sets this false so its fake analyses are never
   * stored with the default 'live' label (P0-5b).
   */
  recordHistory?: boolean;
}

function fmtDelta(n: number | null): string {
  if (n === null) return '—';
  const sign = n > 0 ? '+' : '';
  if (Math.abs(n) >= 1_000_000) return `${sign}$${(n / 1_000_000).toFixed(1)}M`;
  if (Math.abs(n) >= 1_000) return `${sign}$${(n / 1_000).toFixed(1)}k`;
  return `${sign}${n.toFixed(n === Math.trunc(n) ? 0 : 2)}`;
}

function printComparison(result: CompareResult): void {
  const lines: string[] = [];
  lines.push(`COMPARE ${result.mintA} vs ${result.mintB} — ${result.verdict}`);
  if (result.origin === 'fixture') {
    lines.push('FIXTURE DATA — fake provider, NOT live. Synthetic dataset; see tests/compare.test.ts for provenance.');
  } else {
    lines.push('origin: live');
  }
  lines.push(`Window: ${result.window.now} · momentum ${result.window.momentumWindowH}h · amount: ${result.amountUsdc ?? 'none'} · cluster: ${result.cluster}`);
  lines.push('');
  for (const side of [result.a, result.b]) {
    const r = side.result;
    lines.push(`${side.mint} — status: ${r.status}`);
    lines.push(`  Run ${r.runId} · generated ${r.generatedAt}`);
    lines.push(`  Token: ${r.name ?? '—'} (${r.symbol ?? '—'}) · price: ${r.referencePrice === null ? '—' : `$${r.referencePrice}`} · mcap: ${fmtUsd(r.marketCap)}`);
    lines.push(`  Score: composite ${r.composite === null ? '—' : r.composite.toFixed(1)} · coverage ${r.coveragePct}% · confidence ${r.confidencePct}% (${r.confidenceBand}) · advice: ${r.radarAdvice ?? '—'}`);
    lines.push(`  Pools: ${r.poolTable.validPoolCount} of ${r.poolTable.totalPoolsSeen} seen · combined liquidity ${fmtUsd(r.poolTable.combinedLiquidityUsd)} · thin: ${r.poolTable.thinPoolCount}`);
    lines.push(`  Momentum: ${r.momentum.confirmed ? 'confirmed' : 'unconfirmed'} — ${r.momentum.reason}`);
    lines.push(`  Liquidity: ${r.liquidity.layakDipantauBlocked ? 'LAYAK DIPANTAU blocked' : 'adequate'} — ${r.liquidity.reasons.join('; ') || 'both layers pass'}`);
    lines.push(`  Quote: ${side.quote.attempted ? (side.quote.available ? `available, deviation ${side.quote.deviationBps ?? '—'} bps` : 'attempted but unavailable') : 'not attempted'} — ${side.quote.reason}`);
    lines.push('  Reasons:');
    for (const reason of r.reasons) lines.push(`    - ${reason}`);
    if (r.historyFile) lines.push(`  History: ${r.historyFile}`);
    lines.push('');
  }
  const d = result.differences;
  lines.push('Differences (A − B):');
  lines.push(`  Liquidity: ${fmtUsd(d.liquidity.aCombinedUsd)} vs ${fmtUsd(d.liquidity.bCombinedUsd)} (Δ ${fmtDelta(d.liquidity.deltaUsd)}) · pools ${d.liquidity.aValidPools} vs ${d.liquidity.bValidPools} · thin ${d.liquidity.aThinPools} vs ${d.liquidity.bThinPools}`);
  lines.push(`  Volume h24: ${fmtUsd(d.volume.aVolumeH24)} vs ${fmtUsd(d.volume.bVolumeH24)} (Δ ${fmtDelta(d.volume.delta)})`);
  lines.push(`  Market cap: ${fmtUsd(d.market.aMarketCap)} vs ${fmtUsd(d.market.bMarketCap)} · price: ${d.market.aReferencePrice ?? '—'} vs ${d.market.bReferencePrice ?? '—'}`);
  lines.push(`  Momentum: confirmed ${d.momentum.aConfirmed} vs ${d.momentum.bConfirmed} · pools counted ${d.momentum.aPoolsCounted} vs ${d.momentum.bPoolsCounted} · rising ${d.momentum.aPoolsRising} vs ${d.momentum.bPoolsRising}`);
  lines.push(`  Risk: advice ${d.risk.aAdvice ?? '—'} vs ${d.risk.bAdvice ?? '—'} · confidence ${d.risk.aConfidenceBand} vs ${d.risk.bConfidenceBand}`);
  lines.push(`  Scoring: composite ${d.scoring.aComposite ?? '—'} vs ${d.scoring.bComposite ?? '—'} (Δ ${d.scoring.delta ?? '—'}) · coverage ${d.scoring.aCoveragePct}% vs ${d.scoring.bCoveragePct}%`);
  lines.push(`  Status: ${d.status.aStatus} vs ${d.status.bStatus}`);
  console.log(lines.join('\n'));
}

/**
 * Run one comparison from CLI args. Exported for tests and the
 * offline demo driver (inject a stub client + a temp state dir).
 * Returns the process exit code. Exit 0 = comparison completed
 * (any statuses, including DATA BELUM CUKUP and the "no qualified"
 * verdict — those are valid comparison outcomes); 1 = fatal.
 */
export async function runCompareCommand(
  client: CoinGeckoClient,
  args: AnalyzeCliArgs,
  opts: CompareCommandOptions = {},
): Promise<number> {
  if (args.mint === null || args.mintB === null) {
    console.error('FATAL: two mints required — usage: compare <mintA> <mintB> [--amount-usdc N] [--cluster mainnet-beta|devnet] [--json]');
    return 1;
  }
  let config;
  try {
    config = loadAnalysisConfig(opts.configPath ?? path.join(process.cwd(), 'config', 'analysis.json'));
  } catch (err) {
    console.error(`FATAL: ${(err as Error).message}`);
    return 1;
  }
  const now = opts.nowMs !== undefined ? new Date(opts.nowMs) : new Date();
  const stateDir = opts.stateDir ?? defaultStateDir();
  const quotaStore = new QuotaStore(
    opts.quotaStorePath ?? path.join(process.cwd(), 'state', 'quota-counter.json'),
  );
  const quotaGuard = new QuotaGuard(async () => {
    const u = await client.usage();
    return { used: u.total_call_used, limit: u.monthly_call_credit };
  }, quotaStore);
  try {
    const result = await compare(args.mint, args.mintB, {
      client,
      // P0-5b: the production CLI genuinely uses live data, so the
      // default is 'live'. 'fixture' is an explicit test/demo-only
      // override, never a silent default.
      origin: opts.origin ?? 'live',
      cluster: args.cluster,
      amountUsdc: args.amountUsdc ?? undefined,
      // Same RO-08 rule as runAnalyzeCommand: quote opts only when
      // a taker is configured; without one there is no quote
      // attempt, and a supplied nominal yields DATA BELUM CUKUP
      // (AD-20) on both sides.
      ...(config.jupiterTaker !== null
        ? {
            quote: {
              taker: config.jupiterTaker,
              apiKey: process.env.JUPITER_API_KEY,
              fetchFn: opts.jupiterFetchFn,
            },
          }
        : {}),
      cache: new Cache(),
      quotaGuard,
      config,
      stateDir,
      now,
      connection: opts.connection,
      recordHistory: opts.recordHistory,
    });
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printComparison(result);
    }
    for (const side of [result.a, result.b]) {
      if (side.result.historyError) {
        console.error(`WARNING: analysis history could not be recorded for ${side.mint}: ${side.result.historyError}`);
      }
    }
    return 0;
  } catch (err) {
    console.error(`FATAL: ${(err as Error).message}`);
    return 1;
  }
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Guardian Analysis — analyze one Solana mint, or compare two, from CoinGecko Pro (live data only).\n' +
        'Usage: node dist/src/analysis/cli.js analyze <mint> [--amount-usdc N] [--cluster mainnet-beta|devnet] [--json]\n' +
        '       node dist/src/analysis/cli.js compare <mintA> <mintB> [--amount-usdc N] [--cluster mainnet-beta|devnet] [--json]\n' +
        'Auth: COINGECKO_API_KEY env var, else the connector helper (COINGECKO_HELPER path).\n' +
        'History: every analysis is recorded in <cwd>/state/analysis/<YYYY-MM-DD>.jsonl.',
    );
    return 0;
  }
  if (args.command === 'compare') {
    if (args.mint === null || args.mintB === null) {
      console.log(
        'Guardian Analysis — compare two Solana mints from CoinGecko Pro (live data only).\n' +
          'Usage: node dist/src/analysis/cli.js compare <mintA> <mintB> [--amount-usdc N] [--cluster mainnet-beta|devnet] [--json]\n' +
          'Auth: COINGECKO_API_KEY env var, else the connector helper (COINGECKO_HELPER path).',
      );
      return 1;
    }
    let client: CoinGeckoClient;
    try {
      client = buildClient();
    } catch (err) {
      console.error(`FATAL: ${(err as Error).message}`);
      return 1;
    }
    return runCompareCommand(client, args);
  }
  if (args.mint === null) {
    console.log(
      'Guardian Analysis — analyze one Solana mint from CoinGecko Pro (live data only).\n' +
        'Usage: node dist/src/analysis/cli.js analyze <mint> [--amount-usdc N] [--cluster mainnet-beta|devnet] [--json]\n' +
        'Auth: COINGECKO_API_KEY env var, else the connector helper (COINGECKO_HELPER path).\n' +
        'History: every analysis is recorded in <cwd>/state/analysis/<YYYY-MM-DD>.jsonl.',
    );
    return 1;
  }
  let client: CoinGeckoClient;
  try {
    client = buildClient();
  } catch (err) {
    console.error(`FATAL: ${(err as Error).message}`);
    return 1;
  }
  return runAnalyzeCommand(client, args);
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}
