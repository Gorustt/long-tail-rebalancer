/**
 * Store 5-minute OHLCV for every pool the radar has flagged or blocked.
 *
 *   COINGECKO_API_KEY=… node dist/scripts/flag-candles.js [--stateDir state] [--max 30]
 *
 * Reads every day of the hash-chained flag log (never writes it) and
 * writes state/flag-candles/<pool>.json plus state/flag-candles/index.json
 * (coverage: how many flags have candles around their flag time). Rules
 * and windows: src/intelligence/flag-candles.ts. Without a key it uses the
 * public base, which cannot call /onchain, so it records the failures and
 * keeps what is already stored.
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildClient, resolveClient } from '../src/intelligence/cli';
import { CoinGeckoClient } from '../src/intelligence/coingecko';
import {
  FLAG_CANDLES,
  FlagCandle,
  FlagCandleFile,
  FlagLike,
  flagCovered,
  groupFlagsByPool,
  mergeCandles,
  parseOhlcv,
  planFetches,
  safePoolFileName,
  wantedWindow,
} from '../src/intelligence/flag-candles';

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

export function readAllFlagRows(stateDir: string): FlagLike[] {
  const dir = path.join(stateDir, 'flags');
  if (!fs.existsSync(dir)) return [];
  const rows: FlagLike[] = [];
  for (const f of fs.readdirSync(dir).filter((x) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(x)).sort()) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as FlagLike;
        if ((r.kind === 'flag' || r.kind === 'block') && typeof r.ts === 'string') rows.push(r);
      } catch {
        /* a torn line is skipped; the chain verifier reports it */
      }
    }
  }
  return rows;
}

export function readCandleFiles(dir: string): Map<string, FlagCandleFile> {
  const out = new Map<string, FlagCandleFile>();
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json') || f === 'index.json') continue;
    try {
      const file = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as FlagCandleFile;
      if (file && typeof file.pool === 'string' && Array.isArray(file.candles)) out.set(file.pool, file);
    } catch {
      /* unreadable file is refetched */
    }
  }
  return out;
}

/** Fetch the window newest-first, paging back with before_timestamp until it reaches fromSec. */
async function fetchWindow(client: CoinGeckoClient, pool: string, fromSec: number, toSec: number, budget: { calls: number }): Promise<FlagCandle[]> {
  let before = toSec;
  const got: FlagCandle[] = [];
  for (let page = 0; page < FLAG_CANDLES.maxPagesPerPool && budget.calls > 0; page += 1) {
    budget.calls -= 1;
    const body = await client.get(`/onchain/networks/solana/pools/${pool}/ohlcv/minute`, {
      aggregate: String(FLAG_CANDLES.aggregateMin),
      limit: String(FLAG_CANDLES.pageLimit),
      before_timestamp: String(before),
      currency: 'usd',
    });
    const part = parseOhlcv(body);
    got.push(...part);
    if (part.length < FLAG_CANDLES.pageLimit || part[0][0] <= fromSec) break;
    before = part[0][0];
  }
  return got;
}

async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const stateDir = path.resolve(arg(argv, '--stateDir') ?? 'state');
  const outDir = path.join(stateDir, 'flag-candles');
  const maxCalls = Number(arg(argv, '--max') ?? FLAG_CANDLES.maxCallsPerRun);
  const nowSec = Math.floor(Date.now() / 1000);
  const rows = readAllFlagRows(stateDir);
  const { pools, withoutPool } = groupFlagsByPool(rows);
  const files = readCandleFiles(outDir);
  const todo = planFetches(pools, files, nowSec);
  const budget = { calls: Number.isFinite(maxCalls) && maxCalls >= 0 ? maxCalls : FLAG_CANDLES.maxCallsPerRun };
  let fetched = 0;
  let failed = 0;
  if (todo.length > 0 && budget.calls > 0) {
    fs.mkdirSync(outDir, { recursive: true });
    const client = await resolveClient(buildClient());
    for (const { pool: p, kind } of todo) {
      if (budget.calls <= 0) break;
      const name = safePoolFileName(p.pool);
      if (!name) continue;
      const want = wantedWindow(p);
      const before = Math.min(want.toSec, nowSec);
      try {
        const got = await fetchWindow(client, p.pool, want.fromSec, before, budget);
        const prev = files.get(p.pool);
        const file: FlagCandleFile = {
          version: FLAG_CANDLES.version,
          pool: p.pool,
          mint: p.mint,
          symbol: p.symbol,
          firstFlagAt: new Date(p.firstFlagSec * 1000).toISOString(),
          lastFlagAt: new Date(p.lastFlagSec * 1000).toISOString(),
          flags: p.flags,
          blocks: p.blocks,
          fromSec: want.fromSec,
          toSec: want.toSec,
          fetchedAt: new Date(nowSec * 1000).toISOString(),
          final: kind === 'final',
          source: `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=${FLAG_CANDLES.aggregateMin} (CoinGecko API)`,
          candles: mergeCandles(prev?.candles ?? [], got, want.fromSec, want.toSec),
        };
        fs.writeFileSync(path.join(outDir, name), JSON.stringify(file) + '\n');
        files.set(p.pool, file);
        fetched += 1;
      } catch (e) {
        failed += 1;
        console.log(`flag candles ${p.pool.slice(0, 6)}…: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  const flagRows = rows.filter((r) => r.pool);
  const covered = flagRows.filter((r) => flagCovered(files.get(r.pool as string), Math.floor(Date.parse(r.ts) / 1000))).length;
  const index = {
    version: FLAG_CANDLES.version,
    generatedAt: new Date(nowSec * 1000).toISOString(),
    rows: rows.length,
    rowsWithoutPool: withoutPool,
    pools: pools.length,
    poolsStored: pools.filter((p) => files.has(p.pool)).length,
    poolsFinal: pools.filter((p) => files.get(p.pool)?.final).length,
    rowsCovered: covered,
    rule: `5-min candles from 1 h before a pool's first flag to 24 h after its last flag; refreshed hourly for 6 h after the last flag, then every ${FLAG_CANDLES.refreshSec / 3600} h, final fetch after the window closes`,
  };
  if (fs.existsSync(outDir) || pools.length > 0) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'index.json'), JSON.stringify(index, null, 2) + '\n');
  }
  console.log(`flag candles: ${fetched} pools fetched, ${failed} failures, ${todo.length} due; ${covered} of ${flagRows.length} flag rows covered, ${index.poolsStored} of ${pools.length} pools stored`);
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => (process.exitCode = c),
    (e) => {
      console.error(`flag candles failed: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    },
  );
}
