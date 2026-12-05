/**
 * Judge Snapshot files for Real Volume and the Scoreboard.
 *
 *   node dist/src/scoreboard/export.js [--stateDir state] [--out snapshot]
 *
 * snapshot/real-volume.json: the newest rv1 result per token seen in the
 *   last 48h, with its source and time, plus the rules and their devnet lock.
 * snapshot/scoreboard.json: state/scoreboard/scoreboard.json as the
 *   scoreboard script wrote it (null when it has not run yet).
 * Read-only over the state dir, no API calls, no keys.
 */
import * as fs from 'fs';
import * as path from 'path';
import { latestRealVolumeByMint, loadRealVolumeConfig, readRealVolumeRows } from '../intelligence/real-volume';
import { lockedAt, readRulesLock } from './rules-lock';

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

export interface RealVolumeCard {
  ts: string;
  fetchedAt: string;
  source: string;
  scoring: 'full' | 'light';
  verdict: string;
  label: string;
  washSharePct: number | null;
  totalVolumeUsd: number;
  realVolumeUsd: number;
  tradeCount: number;
  wallets: number;
  windowMinutes: number | null;
  byPattern: { sameTxRoundTrip: number; walletRoundTrip: number; dustPadding: number };
  bothSidesWalletPct: number | null;
  /** CoinGecko's own filter: share of the raw page flagged is_anomalous (when compared). */
  anomalousSharePct: number | null;
  rawFetchedAt: string | null;
}

export function buildRealVolumeSnapshot(stateDir: string, configPath: string, nowMs: number = Date.now()): Record<string, unknown> {
  const cfg = loadRealVolumeConfig(configPath);
  const rows = readRealVolumeRows(stateDir).filter((r) => Date.parse(r.ts) >= nowMs - 48 * 3_600_000 && Date.parse(r.ts) <= nowMs);
  const latest = latestRealVolumeByMint(rows);
  // The newest raw compare per mint (it runs on a few tokens per cycle, not every row has one).
  const raw = new Map<string, { pct: number | null; at: string }>();
  for (const r of rows) if (r.rawCompare) raw.set(r.mint, { pct: r.rawCompare.anomalousSharePct, at: r.rawCompare.fetchedAt });
  const tokens: Record<string, RealVolumeCard> = {};
  for (const [mint, r] of latest) {
    tokens[mint] = {
      ts: r.ts,
      fetchedAt: r.fetchedAt,
      source: r.source,
      scoring: r.scoring,
      verdict: r.result.verdict,
      label: r.result.label,
      washSharePct: r.result.washSharePct,
      totalVolumeUsd: r.result.totalVolumeUsd,
      realVolumeUsd: r.result.realVolumeUsd,
      tradeCount: r.result.tradeCount,
      wallets: r.result.wallets,
      windowMinutes: r.result.windowMinutes,
      byPattern: r.result.byPattern,
      bothSidesWalletPct: r.result.bothSidesWalletPct,
      anomalousSharePct: raw.get(mint)?.pct ?? null,
      rawFetchedAt: raw.get(mint)?.at ?? null,
    };
  }
  const lock = readRulesLock(stateDir);
  const at = lockedAt(lock, cfg.config.version, cfg.hash);
  const v = cfg.config.verdict;
  return {
    exportedAt: new Date(nowMs).toISOString(),
    rulesVersion: cfg.config.version,
    rulesHash: cfg.hash,
    lockedAt: at,
    lockTx: at ? lock[cfg.config.version].tx : null,
    method:
      `Wash = a buy and a sell in the same transaction, a wallet whose buys and sells match within ${Math.round((1 - cfg.config.patterns.walletRoundTrip.minRatio) * 100)}%, ` +
      `or trades under $${cfg.config.patterns.dustPadding.maxTradeUsd} from a wallet with ${cfg.config.patterns.dustPadding.minWalletTrades}+ trades. ` +
      `Under ${v.mostlyRealBelowPct}% wash = ${v.labels.low}, ${v.mostlyFakeFromPct}% or more = ${v.labels.high}, under ${v.minTrades} trades = ${v.labels.none}. ` +
      'Measured on the latest trades page (up to 300 trades, last 24h); a screening signal, not proof.',
    tokens,
  };
}

export function readScoreboard(stateDir: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, 'scoreboard', 'scoreboard.json'), 'utf8'));
  } catch {
    return null;
  }
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const stateDir = path.resolve(arg(argv, '--stateDir') ?? 'state');
  const outDir = path.resolve(arg(argv, '--out') ?? 'snapshot');
  const rv = buildRealVolumeSnapshot(stateDir, path.join(process.cwd(), 'config', 'real-volume.json'));
  const sb = readScoreboard(stateDir);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'real-volume.json'), JSON.stringify(rv) + '\n', 'utf8');
  fs.writeFileSync(path.join(outDir, 'scoreboard.json'), JSON.stringify({ exportedAt: new Date().toISOString(), scoreboard: sb }) + '\n', 'utf8');
  console.log(`real volume export: ${Object.keys(rv.tokens as object).length} tokens; scoreboard ${sb ? 'included' : 'not run yet'}`);
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}
