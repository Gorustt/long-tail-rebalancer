/**
 * Meme Radar v0 — CLI entry.
 *
 * Usage:
 *   npm run radar            # ranked table (max 8 tokens) + state/intelligence.json + history commit
 *   npm run radar -- --json  # JSON snapshot on stdout instead of the table
 *   npm run radar -- --limit 3
 *   npm run radar -- --run-id radar-...  # explicit runId (re-run = verify-only retry)
 *
 * The radar script runs through scripts/run-radar-locked.sh (flock),
 * which sets S1_LOCK_HELD=cycle and holds the history lock. The
 * history commit (runCycle) refuses to run without that guard, so
 * there is no CLI path that writes history without the lock.
 * The history dir is always <cwd>/state/history (the dir the wrapper
 * locks). There is no --history-dir CLI flag: the history dir is
 * test-only (RadarCommandOptions.historyDir, used by the integration
 * tests), never a production override — so the CLI can never be
 * directed to a history dir the wrapper does not lock (F-4).
 *
 * Transport (in order):
 *   1. COINGECKO_API_KEY set → EnvKeyTransport (operator/CI path).
 *      Tier from COINGECKO_API_TIER=pro|demo; unset = auto-detect
 *      (Pro /ping, on 401 retry /ping on the Demo base). A Demo key
 *      runs the radar with limited data (top_holders, holders_chart,
 *      trades/range, /key are Analyst-only — skipped, confidence
 *      down, never Safety). The keyless public base works as the
 *      stand-in for a Demo key (same endpoints, harder rate limit).
 *   2. Otherwise → HelperTransport via the registered connector helper
 *      (COINGECKO_HELPER). There is no machine-specific default path:
 *      the helper must be given explicitly. The key never appears in
 *      an env var, an argument, or a log on this path.
 * No mock data. Missing key/helper → exit 1 with a FATAL line naming
 * the missing variable. /ping failing on both bases → exit 1.
 *
 * Exit codes: 0 = radar produced and committed (or an already-committed
 * runId verified); 1 = fatal (no key/helper, ping failed, discovery
 * failed, zero scored tokens, invalid snapshot, history commit failed,
 * retry aborted). Errors print ONE fixed FATAL line to stderr — never
 * a response body, never a key.
 */
import * as path from 'path';
import { existsSync, readFileSync } from 'fs';
import { randomBytes } from 'crypto';
import {
  CoinGeckoClient,
  CoinGeckoError,
  CoinGeckoTier,
  DEMO_MONTHLY_CREDIT,
  EnvKeyTransport,
  HelperTransport,
} from './coingecko';
import { envString } from '../util/env';
import { runRadar, buildCyclePayload, MAX_TOKENS, RadarRun } from './radar';
import { readCheckpoint, CheckpointCorruptError } from './discovery-checkpoint';
import { refreshTokenInfo, refreshTrendingWindows } from './token-info';
import { loadDiscoveryConfig, runDiscoveryShadow } from './discovery-v2';
import { refreshTokenPages } from './token-page';
import { appendSnapshotRows } from './snapshots';
import { appendUniverseRows } from './universe';
import { appendFlagRows, sha256Hex } from './flags';
import { checkOpenOutcomes } from './outcomes';
import { loadP4Config, p4LaneCandidates, readP4History, P4Config, P4_CONFIG_PATH } from './radar-p4';
import { runFunnel, type FunnelResult } from './funnel';
import { runP4Cycle, P4CycleResult } from './radar-p4-cycle';
import type { TrendingCandidate } from './fetch';
import { loadRealVolumeConfig } from './real-volume';
import { runRealVolumeCycle } from './real-volume-cycle';
import { DEFAULT_RADAR_CONFIG, loadRadarConfig, RadarConfig } from './radar-scores';
import { connectionToSafetyRpc, SafetyRpc } from './safety';
import { getConnection } from '../solana/wallet';
import { QuotaStore } from '../analysis/quota-store';
import { QuotaGuard, isOverSlowCeiling } from '../analysis/quota';
import {
  runCycle,
  retryCycle,
  findCycle,
  readStaging,
  requireLockGuard,
  resolveHistoryDir,
  CyclePayload,
} from './history';
import { RadarSnapshot, ScoredToken } from './types';

export interface CliArgs {
  json: boolean;
  limit: number;
  help: boolean;
  /** Explicit runId (re-run with the same runId = verify-only retry). Null = generate one. */
  runId: string | null;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { json: false, limit: MAX_TOKENS, help: false, runId: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--limit' && i + 1 < argv.length) {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n)) args.limit = Math.max(1, Math.min(Math.floor(n), MAX_TOKENS));
      i++;
    } else if (a === '--run-id' && i + 1 < argv.length) {
      args.runId = argv[i + 1];
      i++;
    }
    // NOTE (F-4): there is intentionally no --history-dir flag. The
    // history dir is always <cwd>/state/history (the dir the flock
    // wrapper locks). A --history-dir flag would let the CLI write to
    // a dir the wrapper does not lock. Tests pass the dir via
    // RadarCommandOptions.historyDir instead.
  }
  return args;
}

/**
 * Generates a runId for a cycle: radar-<startedAt UTC ISO ms>-<6 hex>.
 * The 6 hex chars are random (3 bytes). Two cycles started in the
 * same millisecond still get distinct runIds.
 */
export function generateRunId(startedAt: string): string {
  return `radar-${startedAt}-${randomBytes(3).toString('hex')}`;
}

/**
 * The tier the operator asked for, from COINGECKO_API_TIER:
 * 'pro' | 'demo' when set (an invalid value is rejected), 'auto'
 * when unset — auto-detect at startup (Pro /ping, on 401 retry
 * /ping on the Demo base). The value is read through envString, so
 * an empty COINGECKO_API_TIER= is the same as unset (see
 * src/util/env.ts — the empty-string trap).
 */
export type CoinGeckoTierSetting = 'pro' | 'demo' | 'auto';

export function coinGeckoTierSetting(): CoinGeckoTierSetting {
  const raw = envString('COINGECKO_API_TIER');
  if (raw === undefined) return 'auto';
  const v = raw.toLowerCase();
  if (v === 'pro' || v === 'demo') return v;
  throw new Error(
    `COINGECKO_API_TIER="${raw}" is invalid — set pro, demo, or leave it unset (auto-detect).`,
  );
}

export function buildClient(): CoinGeckoClient {
  const envKey = process.env.COINGECKO_API_KEY;
  const setting = coinGeckoTierSetting();
  if (envKey && envKey.trim().length > 0) {
    // 'auto' builds Pro first — resolveClient() (async, called by
    // main()) retries the Demo base on a 401. An explicit tier is
    // used as-is.
    return new CoinGeckoClient(new EnvKeyTransport(envKey, setting === 'demo' ? 'demo' : 'pro'));
  }
  // No key: the keyless Demo stand-in is an explicit opt-in
  // (COINGECKO_API_TIER=demo) — the public base answers /ping,
  // trending_pools and new_pools without a key. An unset tier with
  // no key and no helper is still "no credentials" (exit 1).
  if (setting === 'demo') {
    return new CoinGeckoClient(new EnvKeyTransport(undefined, 'demo'));
  }
  // No machine-specific default: the helper must be given explicitly
  // via COINGECKO_HELPER. (A hardcoded default path only exists on one
  // developer machine, so it cannot work anywhere else.)
  const helperPath = process.env.COINGECKO_HELPER;
  if (!helperPath || helperPath.trim().length === 0) {
    throw new Error(
      'No CoinGecko credentials: set COINGECKO_API_KEY (Pro or Demo key), COINGECKO_API_TIER=demo for the keyless public base, or COINGECKO_HELPER (path to the coingecko.py helper). No mock data.',
    );
  }
  if (!existsSync(helperPath)) {
    throw new Error(
      `CoinGecko helper not found at COINGECKO_HELPER=${helperPath} — check the path. No mock data.`,
    );
  }
  return new CoinGeckoClient(new HelperTransport(helperPath));
}

/**
 * Resolve the tier and verify the credential (async, called once by
 * main() before the cycle). The helper path is always Analyst:
 * ping it and return. An explicit COINGECKO_API_TIER is used as-is
 * (ping only). 'auto' (unset): try Pro /ping; on a 401 the key is
 * not a Pro key, so rebuild on the Demo base and ping there — a
 * Demo key works, and the keyless public base works too (the
 * stand-in for a Demo key). Log which tier is used. Fail only when
 * /ping fails on BOTH bases (no key, wrong key, or no network).
 */
export async function resolveClient(client: CoinGeckoClient): Promise<CoinGeckoClient> {
  const setting = client.transportKind === 'helper' ? 'pro' : coinGeckoTierSetting();
  const pingNote = (c: CoinGeckoClient): string =>
    c.hasKey ? 'key verified (/ping ok)' : 'public base, no key (/ping ok)';
  if (setting !== 'auto') {
    await client.ping();
    console.log(`${client.tierLabel()} — ${pingNote(client)}`);
    return client;
  }
  try {
    await client.ping();
    console.log(`${client.tierLabel()} — ${pingNote(client)}`);
    return client;
  } catch (err) {
    const status = err instanceof CoinGeckoError ? err.status : null;
    if (status !== 401) throw err;
    // Not a Pro key — try the Demo base with the same key.
    const envKey = process.env.COINGECKO_API_KEY;
    const demo = new CoinGeckoClient(new EnvKeyTransport(envKey, 'demo'));
    await demo.ping();
    console.log(`${demo.tierLabel()} — ${pingNote(demo)} (auto-detected: Pro returned 401)`);
    return demo;
  }
}

function fmtUsd(n: number | null): string {
  if (n === null) return '—';
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}k`;
  return `$${n.toFixed(0)}`;
}

function fmtPct(n: number | null): string {
  return n === null ? '—' : `${n.toFixed(1)}%`;
}

function printTable(snapshot: RadarSnapshot, tier: CoinGeckoTier): void {
  const lines: string[] = [];
  lines.push(
    tier === 'demo'
      ? 'MEME RADAR v0 — CoinGecko: Demo (limited data) · scores are PROVISIONAL (coverage < 100%)'
      : 'MEME RADAR v0 — CoinGecko: Analyst · scores are PROVISIONAL (coverage < 100%)',
  );
  lines.push(`Generated ${snapshot.generatedAt} · API calls: ${snapshot.stats.apiCalls}`);
  if (tier === 'demo') {
    lines.push('Demo tier: top_holders, holders_chart, trades/range and /key are Analyst-only — holder data is missing, confidence is lower, Safety is never lowered for missing data.');
  }
  lines.push('');
  lines.push(
    ' #  Token        Score  Cov.   Conf.  Advice           Stage        Top10   Liq.    M   L   H',
  );
  lines.push(
    '--- ------------ ------ ------ ------ ---------------- ------------ ------ ------- --- --- ---',
  );
  snapshot.tokens.forEach((t: ScoredToken, i: number) => {
    const comp = (key: string): string => {
      const c = t.components.find((x) => x.key === key);
      return c && c.score !== null ? String(Math.round(c.score)).padStart(3, ' ') : '  –';
    };
    const symbol = (t.symbol ?? '?').slice(0, 10).padEnd(10, ' ');
    const mintShort = t.mint.slice(0, 4);
    lines.push(
      `${String(i + 1).padStart(2, ' ')}  ${symbol} ${mintShort}..  ` +
        `${t.composite === null ? '   —  ' : t.composite.toFixed(1).padStart(6, ' ')}  ` +
        `${t.coveragePct.toFixed(0).padStart(3, ' ')}%  ` +
        `${t.confidencePct.toFixed(0).padStart(3, ' ')}%  ` +
        `${t.advice.padEnd(16, ' ')} ` +
        `${t.lifecycle.padEnd(12, ' ')} ` +
        `${fmtPct(t.facts.top10SumPct).padStart(6, ' ')} ` +
        `${fmtUsd(t.facts.totalReserveUsd).padStart(7, ' ')} ` +
        `${comp('M')} ${comp('L')} ${comp('H')}`,
    );
  });
  lines.push('');
  lines.push(
    `Coverage: every v0 score is PROVISIONAL — O/D/A are NOT_COMPUTABLE by design (see missing[] in the snapshot).`,
  );
  lines.push(
    `Screened out: ${snapshot.screenedOut.length} token(s) (see screenedOut[] in the snapshot). ` +
      `Discovered ${snapshot.stats.discoveredPools} pools → ${snapshot.stats.distinctTokens} distinct tokens → ${snapshot.stats.scored} scored.`,
  );
  for (const t of snapshot.tokens) {
    if (t.missing.length > 0) {
      lines.push(`  ${t.symbol ?? t.mint.slice(0, 4)}: missing — ${t.missing.join('; ')}`);
    }
  }
  console.log(lines.join('\n'));
}

export interface RadarCommandOptions {
  /**
   * Override the history dir (TEST-ONLY — the integration tests pass a
   * temp dir here). The CLI never sets this: production always uses
   * <cwd>/state/history, the dir the flock wrapper locks (F-4).
   */
  historyDir?: string;
  /** Override the snapshot path (default: <cwd>/state/intelligence.json). */
  snapshotPath?: string;
  /**
   * Override the state dir (TEST-ONLY — the integration tests pass a
   * temp dir here). The CLI never sets this: production always uses
   * <cwd>/state. The checkpoint lives at
   * <stateDir>/discovery/new-pools-solana.json.
   */
  stateDir?: string;
  /** Override the cycle start (testing only; default: now). */
  nowMs?: number;
  /**
   * MVP-P0-1 Phase 3: the quota guard (opt-in). When set, the guard
   * check runs at the start of discovery (before all fetches) and
   * the run's API calls are accounted to the guard's counter. When
   * absent, behaviour is unchanged (no check, no accounting). The
   * production entry (main) always constructs one; tests pass a
   * stub/temp guard or none.
   */
  quotaGuard?: QuotaGuard;
  /**
   * P2-3: Solana RPC for the safety inputs (opt-in, same pattern as
   * the quota guard). The production entry (main) always passes a
   * mainnet Connection adapter; tests pass a fake or none.
   */
  rpc?: SafetyRpc;
  /**
   * Backtest snapshots (P2-4/P5): when true, one compact row per
   * scored token is appended to state/snapshots/YYYY-MM-DD.jsonl.
   * Opt-in (same pattern as the quota guard): the production entry
   * (main) always passes true; tests pass nothing, so the fixture
   * runs never pollute the real dataset.
   */
  snapshotRows?: boolean;
  /** P2-4: when true, one universe row per discovered pool is appended to state/universe/YYYY-MM-DD.jsonl. */
  universeRows?: boolean;
  /** P2-4: when true, flag/block rows are appended to state/flags/YYYY-MM-DD.jsonl (chained hash, 24h cooldown). */
  flagRows?: boolean;
  /** P2-4: when true, open flags' outcomes are checked (OHLCV + fresh reserve, 2-3 calls per open flag). */
  outcomeCheck?: boolean;
  /** Refresh CoinGecko token info (display only) for trending + flagged tokens. */
  tokenInfo?: boolean;
  /** Real Volume rv1 (display/research only): append state/real-volume rows + capped raw compare. */
  realVolume?: boolean;
  /** P2-4: sha256 of config/radar.json, recorded on every flag row (computed by main()). */
  configHash?: string;
  /** P2-4: radar config (loaded from config/radar.json by main(); defaults when absent). */
  radarConfig?: RadarConfig;
  /**
   * Radar p4-v1 (TEST MODE, owner 2026-12-05): score the Guardian
   * list's top tokens in a separate lane and write the p4 log under
   * state/discovery/p4. Never touches the locked flags.
   */
  p4?: boolean;
  /** Second look (recheck.ts): fetch low-confidence tokens again 20+ minutes later. Never flagged. */
  recheck?: boolean;
}

/**
 * Runs one radar cycle and commits it to history. Exported for tests
 * (inject a stub client + a temp history dir).
 *
 * Flow:
 *  1. Determine the runId (explicit --run-id, else generated).
 *  2. Fail fast without the lock guard (F-3): requireLockGuard('cycle')
 *     runs BEFORE any API call, so a direct CLI invocation without the
 *     flock wrapper fails before consuming API quota.
 *  3. If a cycle with this runId is already committed OR staging exists
 *     for it (F-1) → retry/verification path (retryCycle). For
 *     uncommitted staging this resumes ONLY from the staged payload
 *     (no re-fetch, no payload change, no duplicate cycle record).
 *     Exit 0 if verified/resumed, 1 if aborted.
 *  4. Otherwise run the radar, build the payload, commit via runCycle
 *     (which requires the S1_LOCK_HELD=cycle guard — set by the flock
 *     wrapper). Print the table/JSON. Exit 0.
 *  5. If the radar fails → commit a failed cycle record (no snapshot)
 *     and exit 1. The failed record captures the error; a later run
 *     uses a NEW runId.
 */
export async function runRadarCommand(
  client: CoinGeckoClient,
  args: CliArgs,
  opts: RadarCommandOptions = {},
): Promise<number> {
  // F-3: fail fast without the lock guard, BEFORE any API call (no
  // ping, no fetch). A direct CLI invocation without the flock wrapper
  // must not consume API quota before failing.
  try {
    requireLockGuard('cycle');
  } catch (err) {
    console.error(`FATAL: ${(err as Error).message}`);
    return 1;
  }
  const stateDir = opts.stateDir ?? path.join(process.cwd(), 'state');
  // F-4: the history dir is the test-only opts override or the default
  // <cwd>/state/history (the dir the flock wrapper locks). There is no
  // CLI flag for it, so the CLI can never be directed to a history dir
  // the wrapper does not lock.
  const historyDir = opts.historyDir ?? resolveHistoryDir(stateDir);
  const snapshotPath = opts.snapshotPath ?? path.join(stateDir, 'intelligence.json');
  const nowMs = opts.nowMs ?? Date.now();
  const startedAt = new Date(nowMs).toISOString();
  const runId = args.runId ?? generateRunId(startedAt);

  // F-1: committed cycle OR staging exists → retry/verification path.
  // retryCycle handles all three cases: committed (verify-only),
  // uncommitted + staging (resume from the staged payload, never
  // re-fetch), uncommitted + no staging (abort — payload lost).
  // Checking staging here (not just the cycle record) is what makes
  // the crash-after-staging case recoverable instead of a staging
  // mismatch on re-fetch.
  const existing = findCycle(historyDir, runId);
  const staged = readStaging(historyDir, runId);
  if (existing !== null || staged !== null) {
    try {
      const outcome = retryCycle(historyDir, runId, { snapshotPath });
      if (outcome.outcome === 'aborted') {
        console.error(`FATAL: retry ${runId} aborted: ${outcome.reason}`);
        return 1;
      }
      console.log(`Cycle ${runId} already committed — ${outcome.outcome} (status ${outcome.status}).`);
      return 0;
    } catch (err) {
      console.error(`FATAL: ${(err as Error).message}`);
      return 1;
    }
  }

  // Fresh cycle: step 1 — read the discovery checkpoint BEFORE any
  // API call (no ping, no fetch). Missing → fresh start + warning.
  // Corrupt → REJECT (fail-closed): the file is preserved, the run
  // aborts, and no failed cycle is recorded — same pattern as the
  // F-3 lock-guard failure above. The checkpoint WRITE happens
  // inside runRadar (step 6) within this lock-held process.
  let checkpointLoad;
  try {
    checkpointLoad = readCheckpoint(stateDir, { nowMs });
  } catch (err) {
    if (err instanceof CheckpointCorruptError) {
      console.error(`FATAL: ${err.message} (file preserved, run aborted)`);
      return 1;
    }
    throw err;
  }
  for (const w of checkpointLoad.warnings) console.warn(`WARNING: ${w}`);

  // Fresh cycle: run the radar, then commit.
  //
  // Phase 3 accounting: callsBefore is captured BEFORE ping, so the
  // delta includes ping + the guard's /key call + discovery +
  // per-token fetches. The inner try/finally wraps ONLY the API-call
  // phase (ping + runRadar) — it runs BEFORE buildCyclePayload and
  // runCycle, so the accounting is recorded before the snapshot or
  // the failed-cycle record is persisted. The finally records the
  // delta exactly once (the `accounted` flag, set before the
  // recordCalls call) and only when a guard is present and delta > 0;
  // a recordCalls failure is captured, never rethrown over the
  // in-flight error. The retry path, the checkpoint-corrupt path and
  // the lock-guard-failure path never reach this finally (no API
  // calls, delta 0).
  // Radar p4-v1 (test): its config and the Guardian list (written by
  // the previous cycle's discovery shadow). A missing config or list
  // only turns the lane off.
  let p4: { cfg: P4Config; sha256: string } | null = null;
  let p4Extra: TrendingCandidate[] = [];
  let p4Sources = new Map<string, 'funnel' | 'guardian'>();
  let p4Note = '';
  if (opts.p4 === true) {
    try {
      p4 = loadP4Config(path.join(process.cwd(), P4_CONFIG_PATH));
      const g = p4LaneCandidates(stateDir, p4.cfg, nowMs);
      p4Extra = g.candidates;
      p4Sources = g.sources;
      p4Note = g.note;
    } catch (err) {
      console.warn(`WARNING: radar p4 config not loaded: ${(err as Error).message}`);
    }
  }
  let p4Flagged: P4CycleResult['flagged'] = [];

  const callsBefore = client.callCount;
  let accountingError: Error | null = null;
  let accounted = false;
  let run: RadarRun | null = null;
  try {
    try {
      await client.ping();
      run = await runRadar(client, {
        limit: args.limit,
        nowMs,
        checkpoint: checkpointLoad.checkpoint,
        stateDir,
        checkpointWarnings: checkpointLoad.warnings,
        quotaGuard: opts.quotaGuard,
        rpc: opts.rpc,
        configHash: opts.configHash,
        radarConfig: opts.radarConfig,
        extraCandidates: p4Extra,
        extraHistory: p4Extra.length > 0 ? (mints) => readP4History(stateDir, mints, nowMs) : undefined,
        recheck: opts.recheck === true,
      });
    } finally {
      const delta = client.callCount - callsBefore;
      if (opts.quotaGuard && delta > 0 && !accounted) {
        accounted = true;
        try {
          await opts.quotaGuard.recordCalls(delta);
        } catch (err) {
          accountingError = err instanceof Error ? err : new Error(String(err));
        }
      }
    }
    if (run === null) {
      // Unreachable: runRadar either returns a run or throws.
      throw new Error('runRadar returned no run');
    }
    if (accountingError !== null) {
      // Run OK + accounting FAIL: the run stands (snapshot written,
      // exit 0) and the failure is reported in the snapshot's
      // discoveryWarnings BEFORE persistence. The warning is pushed
      // into the same array object that buildCyclePayload passes
      // through as payload.snapshot, so it is in the written file
      // (T68).
      if (run.snapshot.stats.discoveryWarnings === undefined) {
        run.snapshot.stats.discoveryWarnings = [];
      }
      run.snapshot.stats.discoveryWarnings.push(
        `discovery-quota-accounting-failed: ${accountingError.message}`,
      );
    }
    const payload = buildCyclePayload(run, runId);
    const result = runCycle(historyDir, payload, { snapshotPath });
    // Backtest snapshots (P2-4/P5): one compact row per scored token.
    // Opt-in (main() passes snapshotRows: true); never fails the cycle.
    if (opts.snapshotRows === true) {
      try {
        const rowsPath = appendSnapshotRows(stateDir, run, runId);
        console.log(`Backtest rows: ${rowsPath}`);
      } catch (err) {
        console.warn(`WARNING: backtest snapshot append failed: ${(err as Error).message}`);
      }
    }
    // Universe log (P2-4): every pool discovery saw, from the
    // responses already fetched. Opt-in; never fails the cycle.
    if (opts.universeRows === true) {
      try {
        const u = appendUniverseRows(stateDir, run.universePools, startedAt, runId);
        console.log(`Universe rows: ${u.rows} pools -> ${u.filePath}`);
      } catch (err) {
        console.warn(`WARNING: universe log append failed: ${(err as Error).message}`);
      }
    }
    // Flag/block log (P2-4): chained hash + 24h cooldown, enforced
    // at append time. Opt-in; never fails the cycle.
    if (opts.flagRows === true) {
      try {
        const cfg = opts.radarConfig ?? DEFAULT_RADAR_CONFIG;
        const f = appendFlagRows(stateDir, run.flagRows, cfg, nowMs);
        console.log(`Flag rows: ${f.written} written, ${f.skipped} skipped (cooldown) -> ${f.filePath}`);
      } catch (err) {
        console.warn(`WARNING: flag log append failed: ${(err as Error).message}`);
      }
    }
    // Outcome check (P2-4): flags due at a checkpoint (+1/+3/+6/+12/+24h),
    // 2-3 calls each, zero calls when nothing is due. Opt-in; never
    // fails the cycle. Skipped when the run's quota check is above the
    // 70% slow ceiling (owner 2026-12-05) — discovery + flag log keep
    // running; only the outcome checks pause.
    if (opts.outcomeCheck === true) {
      try {
        const cfg = opts.radarConfig ?? DEFAULT_RADAR_CONFIG;
        if (run.quotaCheck && isOverSlowCeiling(run.quotaCheck)) {
          console.log(
            `Outcome check skipped: quota over 70% slow ceiling (used ${run.quotaCheck.used}/${run.quotaCheck.limit})`,
          );
        } else {
          const oc = await checkOpenOutcomes(client, stateDir, cfg, nowMs);
          if (oc.checked > 0) console.log(`Outcome check: ${oc.checked} flag(s) checked at checkpoint`);
        }
      } catch (err) {
        console.warn(`WARNING: outcome check failed: ${(err as Error).message}`);
      }
    }
    // Radar p4-v1 (TEST MODE): its own flag log, launch checks and
    // outcomes under state/discovery/p4, written only once its rules
    // are anchored on devnet. Never fails the cycle.
    if (p4) {
      const before = client.callCount;
      try {
        const cfg = opts.radarConfig ?? DEFAULT_RADAR_CONFIG;
        const r = await runP4Cycle({
          client,
          stateDir,
          run,
          runId,
          cfg: p4.cfg,
          sha256: p4.sha256,
          radarConfig: cfg,
          nowMs,
          allowCalls: !(run.quotaCheck && isOverSlowCeiling(run.quotaCheck)),
          candidatesNote: p4Note,
          extraSources: p4Sources,
        });
        p4Flagged = r.flagged;
        console.log(
          `Radar ${p4.cfg.version} (test): ${r.tokens} tokens, ${r.flags} flag(s), ${r.blocks} block(s), ${r.written} written, ${r.launchCalls} launch check(s), ${r.outcomesChecked} outcome(s)${r.notes.length ? `; ${r.notes.join('; ')}` : ''}`,
        );
      } catch (err) {
        console.warn(`WARNING: radar p4 step failed: ${(err as Error).message}`);
      }
      const used = client.callCount - before;
      if (opts.quotaGuard && used > 0) {
        try {
          await opts.quotaGuard.recordCalls(used);
        } catch (err) {
          console.warn(`WARNING: radar p4 quota accounting failed: ${(err as Error).message}`);
        }
      }
    }
    // Real Volume rv1 (owner 2026-12-05): wash-trading share from the
    // trades page this cycle already fetched (0 calls) + a capped raw
    // compare (include_anomalous=true). Display/research only — no
    // score, flag or decision reads it. Never fails the cycle.
    if (opts.realVolume === true) {
      try {
        const rules = loadRealVolumeConfig(path.join(process.cwd(), 'config', 'real-volume.json'));
        const rv = await runRealVolumeCycle({
          client,
          stateDir,
          run,
          runId,
          rules,
          allowCalls: !(run.quotaCheck && isOverSlowCeiling(run.quotaCheck)),
        });
        console.log(`Real Volume ${rules.config.version}: ${rv.rows} row(s), ${rv.rawCompared} raw compare(s) with ${rv.calls} call(s)`);
      } catch (err) {
        console.warn(`WARNING: real volume step failed: ${(err as Error).message}`);
      }
    }
    // Token info (owner 2026-12-05, "exploit everything CoinGecko
    // gives us"): GT score, holders, dev holding, authorities, socials
    // for the trending tokens first, then this cycle's flags. Display
    // only; at most MAX_CALLS_PER_CYCLE calls, cached an hour per mint.
    // Paused above the 70% quota ceiling. Never fails the cycle.
    if (opts.tokenInfo === true && !(run.quotaCheck && isOverSlowCeiling(run.quotaCheck))) {
      const before = client.callCount;
      try {
        const trendingFirst = run.scored
          .filter((t) => typeof t.trendingRank === 'number')
          .sort((a, b) => (a.trendingRank as number) - (b.trendingRank as number))
          .map((t) => t.mint);
        const flagged = run.flagRows.map((f) => f.mint);
        const ti = await refreshTokenInfo(client, stateDir, [...trendingFirst, ...flagged], nowMs);
        console.log(`Token info: ${ti.updated} refreshed with ${ti.calls} call(s)`);
        // GeckoTerminal's trending lists for 5m, 1h, 6h and 24h (4 calls,
        // shared with the funnel and discovery below), shown on the Radar
        // as GeckoTerminal ranks them.
        const trendBodies = new Map<string, unknown>();
        const tw = await refreshTrendingWindows(client, stateDir, nowMs, (d, b) => trendBodies.set(d, b));
        console.log(`Trending 5m/1h/6h/24h: ${tw.lists} list(s) with ${tw.calls} call(s)`);
        // Discovery v2 (dsc-v1, SHADOW, owner 2026-12-05 "a precise,
        // solid radar"): wider universe (trending 5m/1h/6h/24h +
        // megafilter), a transparent pre-rank, and three baskets logged
        // for the test against GeckoTerminal trending and the live
        // radar. About 4-8 calls a cycle. Changes no flag or decision.
        // New-pair funnel (radar p4-v1, TEST MODE, owner 2026-12-05
        // "Bangun"): new pairs -> alive -> safe -> organic -> top 8,
        // with per-stage counts and dropped-vs-kept samples for the
        // shadow test. At most funnel.maxCallsPerCycle calls; its short
        // list feeds the next cycle's p4 lane. Changes no locked flag.
        let funnel: FunnelResult | null = null;
        if (p4) {
          try {
            funnel = await runFunnel({
              client,
              stateDir,
              nowMs,
              cfg: p4.cfg.funnel,
              rv: loadRealVolumeConfig(path.join(process.cwd(), 'config', 'real-volume.json')).config,
              version: p4.cfg.version,
              sha256: p4.sha256,
              bodies: trendBodies,
            });
            const c = funnel.counts;
            console.log(
              `New-pair funnel ${p4.cfg.version} (test, ${funnel.mode}): ${c.universe} new pairs -> ${c.alive} alive -> ${c.safe} safe -> ${c.organic} organic -> ${c.short} short list; not checked ${c.notChecked.alive}/${c.notChecked.safe}/${c.notChecked.organic}; ${funnel.calls} call(s)${funnel.notes.length ? `; ${funnel.notes.join('; ')}` : ''}`,
            );
          } catch (err) {
            console.warn(`WARNING: new-pair funnel failed: ${(err as Error).message}`);
          }
        }
        try {
          const dc = loadDiscoveryConfig(path.join(process.cwd(), 'config', 'discovery.json'));
          const ds = await runDiscoveryShadow(client, stateDir, nowMs, {
            cfg: dc.cfg,
            configSha256: dc.sha256,
            bodies: trendBodies,
            live: run.scored.map((t) => ({
              mint: t.mint,
              pool: t.primaryPool,
              symbol: t.symbol,
              opportunity: t.opportunity?.score ?? null,
              confidence: t.opportunity?.confidence ?? null,
            })),
            p4: p4Flagged,
            funnel: funnel ? { baskets: funnel.baskets, caps: funnel.caps } : undefined,
          });
          console.log(`Discovery ${dc.cfg.version} (shadow): ${ds.universe} tokens, ${ds.passed} pass, ${ds.picks} picks, ${ds.marks} marks, ${ds.calls} call(s)${ds.skipped.length ? `; skipped: ${ds.skipped.join('; ')}` : ''}`);
        } catch (err) {
          console.warn(`WARNING: discovery shadow failed: ${(err as Error).message}`);
        }
        // Token pages (owner 2026-12-05: details at GeckoTerminal's
        // standard): primary-pool stats for every shown token in one
        // pools/multi call per 30, plus capped top-holder and hourly
        // chart refreshes. Trending first, then flagged, then the rest.
        const poolOf = new Map(run.scored.map((t) => [t.mint, t.primaryPool] as const));
        const rest = run.scored.map((t) => t.mint);
        const tp = await refreshTokenPages(
          client,
          stateDir,
          [...trendingFirst, ...flagged, ...rest].map((mint) => ({ mint, pool: poolOf.get(mint) ?? null })),
          nowMs,
        );
        console.log(`Token pages: ${tp.pools} pool stats, ${tp.holders} holder lists, ${tp.charts} charts with ${tp.calls} call(s)`);
      } catch (err) {
        console.warn(`WARNING: token info refresh failed: ${(err as Error).message}`);
      }
      const used = client.callCount - before;
      if (opts.quotaGuard && used > 0) {
        try {
          await opts.quotaGuard.recordCalls(used);
        } catch (err) {
          console.warn(`WARNING: token info quota accounting failed: ${(err as Error).message}`);
        }
      }
    }
    if (args.json) {
      console.log(JSON.stringify(run.snapshot, null, 2));
    } else {
      printTable(run.snapshot, client.tier);
    }
    console.log(`\nSnapshot: ${result.snapshotPath}`);
    console.log(`History: ${result.filePath} (cycle ${result.runId}, ${result.status})`);
    return 0;
  } catch (err) {
    // The radar failed — record a failed cycle (no snapshot) so the
    // attempt is auditable, then exit 1. A later run uses a NEW runId.
    const message = err instanceof CoinGeckoError
      ? `${err.message}${err.status !== null ? ` (status ${err.status})` : ''}`
      : (err as Error).message;
    // Phase 3 micro-fix (T72): preserve the discovery warnings (incl.
    // the persistWarning) that runRadar attached to the thrown error.
    // They die with the exception otherwise — no snapshot is built on
    // this path. Defensive: the error may come from anywhere (e.g.
    // ping), so only accept a real string array.
    const rawWarnings =
      err instanceof Error
        ? (err as { discoveryWarnings?: unknown }).discoveryWarnings
        : undefined;
    const preservedWarnings: string[] =
      Array.isArray(rawWarnings) && rawWarnings.every((w) => typeof w === 'string')
        ? (rawWarnings as string[])
        : [];
    try {
      // Run FAIL + accounting FAIL: the main error is preserved and
      // the accounting failure is reported separately, never masking
      // the main error (T69). The failed cycle carries no snapshot.
      // Order: radar-failed first, then the accounting warning, then
      // the preserved discovery warnings (T72).
      const errors = [`radar-failed: ${message}`];
      if (accountingError !== null) {
        errors.push(`discovery-quota-accounting-failed: ${accountingError.message}`);
      }
      errors.push(...preservedWarnings);
      const failedPayload: CyclePayload = {
        runId,
        startedAt,
        generatedAt: new Date().toISOString(),
        observations: [],
        scores: [],
        scoredMints: [],
        orphanMints: [],
        failedMints: [],
        errors,
        screenedOut: [],
        snapshot: null,
      };
      runCycle(historyDir, failedPayload, { snapshotPath });
      console.error(`FATAL: ${message} (failed cycle ${runId} recorded)`);
    } catch {
      // The failed-cycle commit itself failed (e.g. no lock guard, or
      // the runId was already committed). Report the original error.
      console.error(`FATAL: ${message}`);
    }
    // Print the preserved warnings on stderr in both branches above
    // (commit succeeded or failed) — the CLI output is the only
    // record when the failed-cycle commit itself fails.
    for (const w of preservedWarnings) console.error(`  ${w}`);
    return 1;
  }
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Meme Radar v0 — ranked memecoin list from CoinGecko (live data only).\n' +
        'Usage: npm run radar [-- --json] [--limit N (1-8, default 8)] [--run-id ID]\n' +
        'Auth: COINGECKO_API_KEY env var (Pro or Demo key), else the connector helper (COINGECKO_HELPER path).\n' +
        'Tier: COINGECKO_API_TIER=pro|demo (unset = auto-detect: Pro /ping, on 401 retry Demo /ping).\n' +
        'History: every cycle commits to <cwd>/state/history (flock lock via scripts/run-radar-locked.sh).',
    );
    return 0;
  }
  let client: CoinGeckoClient;
  try {
    // Resolve the tier + verify the credential once (auto-detect
    // when COINGECKO_API_TIER is unset). The resolved client is the
    // one the cycle uses — its callCount starts at 0 here, so the
    // quota accounting in runRadarCommand covers the whole cycle.
    client = await resolveClient(buildClient());
  } catch (err) {
    console.error(`FATAL: ${(err as Error).message}`);
    return 1;
  }
  // MVP-P0-1 Phase 3: the production CLI always runs under the quota
  // guard. The provider is the client's usage() (GET /key), normalized
  // to {used, limit}; the counter is the default <cwd>/state path.
  // The guard is opt-in at the runRadarCommand level (tests that do
  // not pass one keep the old behaviour); main() always passes one.
  //
  // Demo tier: /key does not exist (401), so the guard's provider
  // always throws and the guard falls back to the persistent
  // counter — which has no monthly limit on a fresh clone, and an
  // unknown limit means 'blocked'. Seed the counter's monthly limit
  // to the Demo plan's 10,000 credits first (noteKeyUsage keeps this
  // app's own call count; a later Analyst run re-notes /key's
  // 500,000). A corrupt counter is left alone — the guard then
  // blocks fail-closed, as before.
  const quotaStore = new QuotaStore(QuotaStore.defaultPath());
  if (client.tier === 'demo') {
    try {
      const read = await quotaStore.read();
      if (read.status === 'ok') {
        await quotaStore.noteKeyUsage(read.state.used, DEMO_MONTHLY_CREDIT);
      }
    } catch {
      // Seeding failed — the guard's counter fallback decides.
    }
  }
  const quotaGuard = new QuotaGuard(
    () => client.usage().then((u) => ({ used: u.total_call_used, limit: u.monthly_call_credit })),
    quotaStore,
  );
  // P2-3: the production CLI always gathers the safety inputs from
  // Solana mainnet (read-only RPC). Mainnet reads use
  // SOLANA_MAINNET_RPC_URL — a SEPARATE variable from SOLANA_RPC_URL,
  // which stays the devnet URL for the agent/P4 memo work (owner
  // 2026-12-05: the devnet URL in .env must never leak into mainnet
  // reads). The cron sets SOLANA_MAINNET_RPC_URL explicitly; when it
  // is unset the public mainnet default applies (backstop only).
  // envString: an empty value means unset (getConnection already
  // falls back on "" too, but the helper keeps it explicit).
  const rpc = connectionToSafetyRpc(getConnection('mainnet-beta', envString('SOLANA_MAINNET_RPC_URL')));
  // P2-4: the locked config (config/radar.json) + its hash, recorded
  // on every flag row. A missing/unreadable file falls back to the
  // in-code defaults (kept in sync by the C2 test) with hash 'unknown'.
  let radarConfig: RadarConfig = DEFAULT_RADAR_CONFIG;
  let configHash = 'unknown';
  try {
    const configPath = path.join(process.cwd(), 'config', 'radar.json');
    radarConfig = loadRadarConfig(configPath);
    configHash = sha256Hex(readFileSync(configPath, 'utf8'));
  } catch {
    // Defaults + 'unknown' hash (the flag rows still record the version).
  }
  return runRadarCommand(client, args, {
    quotaGuard,
    rpc,
    snapshotRows: true,
    universeRows: true,
    flagRows: true,
    outcomeCheck: true,
    tokenInfo: true,
    realVolume: true,
    radarConfig,
    configHash,
    p4: true,
    recheck: true,
  });
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}
