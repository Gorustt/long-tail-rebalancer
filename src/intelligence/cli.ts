/**
 * Meme Radar v0 — CLI entry.
 *
 * Usage:
 *   npm run radar            # ranked table (max 8 tokens) + state/intelligence.json
 *   npm run radar -- --json  # JSON snapshot on stdout instead of the table
 *   npm run radar -- --limit 3
 *
 * Transport (in order):
 *   1. COINGECKO_API_KEY set → EnvKeyTransport (operator/CI path).
 *   2. Otherwise → HelperTransport via the registered connector helper
 *      (COINGECKO_HELPER or the default path). The key never appears in
 *      an env var, an argument, or a log on this path.
 * No Demo fallback, no mock data. Missing key/helper → exit 1.
 *
 * Exit codes: 0 = radar produced (even with screened-out tokens);
 * 1 = fatal (no key/helper, ping failed, discovery failed, zero
 * scored tokens, invalid snapshot). Errors print ONE fixed FATAL line
 * to stderr — never a response body, never a key.
 */
import * as path from 'path';
import {
  CoinGeckoClient,
  CoinGeckoError,
  EnvKeyTransport,
  HelperTransport,
} from './coingecko';
import { runRadar, MAX_TOKENS } from './radar';
import { writeSnapshot } from './snapshot';
import { RadarSnapshot, ScoredToken } from './types';

export const DEFAULT_HELPER_PATH =
  '/home/hatch/workspace/custom-connectors/custom.coingecko/bin/coingecko.py';

export interface CliArgs {
  json: boolean;
  limit: number;
  help: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { json: false, limit: MAX_TOKENS, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--limit' && i + 1 < argv.length) {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n)) args.limit = Math.max(1, Math.min(Math.floor(n), MAX_TOKENS));
      i++;
    }
  }
  return args;
}

export function buildClient(): CoinGeckoClient {
  const envKey = process.env.COINGECKO_API_KEY;
  if (envKey && envKey.trim().length > 0) {
    return new CoinGeckoClient(new EnvKeyTransport(envKey));
  }
  const helperPath = process.env.COINGECKO_HELPER ?? DEFAULT_HELPER_PATH;
  return new CoinGeckoClient(new HelperTransport(helperPath));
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

function printTable(snapshot: RadarSnapshot): void {
  const lines: string[] = [];
  lines.push('MEME RADAR v0 — CoinGecko Pro (live) · scores are PROVISIONAL (coverage < 100%)');
  lines.push(`Generated ${snapshot.generatedAt} · API calls: ${snapshot.stats.apiCalls}`);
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

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Meme Radar v0 — ranked memecoin list from CoinGecko Pro (live data only).\n' +
        'Usage: npm run radar [-- --json] [--limit N (1-8, default 8)]\n' +
        'Auth: COINGECKO_API_KEY env var, else the connector helper (COINGECKO_HELPER or the default path).',
    );
    return 0;
  }
  let client: CoinGeckoClient;
  try {
    client = buildClient();
  } catch (err) {
    console.error(`FATAL: ${(err as Error).message}`);
    return 1;
  }
  try {
    await client.ping();
    const snapshot = await runRadar(client, { limit: args.limit });
    const stateDir = path.join(process.cwd(), 'state');
    const filePath = writeSnapshot(stateDir, snapshot);
    if (args.json) {
      console.log(JSON.stringify(snapshot, null, 2));
    } else {
      printTable(snapshot);
    }
    console.log(`\nSnapshot: ${filePath}`);
    return 0;
  } catch (err) {
    if (err instanceof CoinGeckoError) {
      console.error(`FATAL: ${err.message}${err.status !== null ? ` (status ${err.status})` : ''}`);
    } else {
      console.error(`FATAL: ${(err as Error).message}`);
    }
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}
