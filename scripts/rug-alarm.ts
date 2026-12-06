/**
 * Rug alarm ra1 step (collector, before the books). Read only: CoinGecko API
 * pools/multi for every open position's pool, and liquidity_events (kind
 * remove) for pumpswap pools, the one DEX CoinGecko tracks events for.
 *
 * Writes state/rug-alarm/state.json (last read per pool), alarms.json (what
 * the books read), log/YYYY-MM-DD.jsonl (one row per alarm) and
 * snapshot/rug-alarm.json. Does nothing until ra1 is locked on devnet.
 *
 *   node dist/scripts/rug-alarm.js --stateDir state --snapshot snapshot
 */
import * as fs from 'fs';
import * as path from 'path';
import { CoinGeckoClient } from '../src/coingecko/client';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';
import { readTradeLog } from '../src/portfolio/paper';
import { readBookLog } from '../src/portfolio/strategy-books';
import { readSLog } from '../src/portfolio/scout-book';
import {
  RUG_ALARM_PATH,
  checkPool,
  loadRugAlarmConfig,
  mergeAlarms,
  openPositions,
  parsePoolLiq,
  poolsToWatch,
  removedSince,
  type Alarm,
  type Alarms,
  type PoolLiq,
  type PoolState,
} from '../src/portfolio/rug-alarm';

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const snapDir = path.resolve(arg('--snapshot', 'snapshot'));
  const dir = path.join(stateDir, 'rug-alarm');
  const { cfg, sha256 } = loadRugAlarmConfig(path.join(process.cwd(), RUG_ALARM_PATH));
  const lockAt = lockedAt(readRulesLock(stateDir), cfg.version, sha256);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const write = (file: string, body: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body) + '\n');
  };
  const snapOut = path.join(snapDir, 'rug-alarm.json');
  if (!lockAt) {
    console.log(`rug alarm ${cfg.version}: rules not locked on devnet yet — no alarms`);
    write(snapOut, { version: cfg.version, configHash: sha256, lockedAt: null, generatedAt: now, note: 'rules not locked on devnet yet' });
    return 0;
  }

  // Open positions in every book.
  const positions = [
    ...openPositions('portfolio', readTradeLog(path.join(stateDir, 'portfolio'))),
    ...openPositions('books', readBookLog(path.join(stateDir, 'books'))),
    ...openPositions('books-s', readSLog(path.join(stateDir, 'books-s'))),
  ];
  const radar = readJson<{ tokens?: { mint: string; pool?: string | null }[] }>(path.join(snapDir, 'radar.json'))?.tokens ?? [];
  const radarPool: Record<string, string> = {};
  for (const t of radar) if (t.mint && t.pool) radarPool[t.mint] = t.pool;
  const watch = poolsToWatch(positions, radarPool, cfg);

  const stateFile = path.join(dir, 'state.json');
  const stateIn = readJson<Record<string, PoolState>>(stateFile) ?? {};
  const client = new CoinGeckoClient();
  let calls = 0;

  // 1. Pool reads, 30 a call.
  const reads: Record<string, PoolLiq> = {};
  const list = watch.map((w) => w.pool);
  for (let i = 0, b = 0; i < list.length && b < cfg.maxPoolBatches; i += 30, b++) {
    if (calls > 0) await sleep(cfg.spacingMs);
    calls += 1;
    try {
      const body = await client.get<{ data?: unknown[] }>(`/onchain/networks/solana/pools/multi/${list.slice(i, i + 30).join(',')}`);
      for (const item of body.data ?? []) {
        const p = parsePoolLiq(item);
        if (p) reads[p.address] = p.read;
      }
    } catch (e) {
      console.log(`rug alarm: pool batch failed (${e instanceof Error ? e.name : 'error'})`);
    }
  }

  // 2. Remove events (pumpswap only), real books first, capped.
  const added: Alarm[] = [];
  const stateOut: Record<string, PoolState> = {};
  let eventReads = 0;
  let eventPools = 0;
  for (const w of watch) {
    const r = reads[w.pool];
    const prev = stateIn[w.pool];
    if (!r) {
      if (prev) stateOut[w.pool] = prev;
      continue;
    }
    const since = prev?.eventsSince ?? w.since;
    let removed: { usd: number; events: number } | null = null;
    let eventsSince = since;
    if (r.dex && cfg.eventDexes.includes(r.dex)) {
      eventPools += 1;
      if (eventReads < cfg.maxEventReads) {
        if (calls > 0) await sleep(cfg.spacingMs);
        calls += 1;
        eventReads += 1;
        try {
          const body = await client.get(`/onchain/networks/solana/pools/${w.pool}/liquidity_events`, { kind: 'remove' });
          const got = removedSince(body, since);
          removed = got;
          eventsSince = got.newest ?? now;
        } catch (e) {
          console.log(`rug alarm: liquidity events failed for one pool (${e instanceof Error ? e.name : 'error'})`);
        }
      }
    }
    const why = checkPool(prev, r, removed, cfg);
    if (why) added.push({ ts: now, mint: w.mint, symbol: w.symbol, pool: w.pool, dex: r.dex, why });
    stateOut[w.pool] = { at: now, lockedPct: r.lockedPct, reserveUsd: r.reserveUsd, eventsSince };
  }

  write(stateFile, stateOut);
  const alarmsFile = path.join(dir, 'alarms.json');
  const alarms: Alarms = mergeAlarms(readJson<{ alarms?: Alarms }>(alarmsFile)?.alarms ?? {}, added, nowMs, cfg);
  write(alarmsFile, { version: cfg.version, configHash: sha256, updatedAt: now, alarms });
  if (added.length) {
    const logFile = path.join(dir, 'log', `${now.slice(0, 10)}.jsonl`);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, added.map((a) => JSON.stringify({ ...a, rulesVersion: cfg.version, rulesHash: sha256 })).join('\n') + '\n');
  }
  const today = now.slice(0, 10);
  const todayAlarms = Object.values(alarms).flat().filter((a) => a.ts.startsWith(today)).length;
  write(snapOut, {
    version: cfg.version,
    configHash: sha256,
    lockedAt: lockAt,
    generatedAt: now,
    openPositions: positions.length,
    poolsWatched: watch.length,
    poolsRead: Object.keys(reads).length,
    eventPools,
    eventReads,
    calls,
    alarmsThisRun: added.map((a) => ({ mint: a.mint, symbol: a.symbol, dex: a.dex, why: a.why })),
    alarmsToday: todayAlarms,
    source: 'Data by CoinGecko API: pools/multi (reserve, locked liquidity, dex) and liquidity_events (remove, pumpswap pools only)',
  });
  console.log(`rug alarm ${cfg.version}: ${watch.length} pools, ${eventReads} event reads, ${added.length} alarm(s), ${calls} calls`);
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(`rug alarm failed: ${e instanceof Error ? e.message : 'error'}`);
      process.exit(0);
    },
  );
}
