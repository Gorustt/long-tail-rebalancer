/**
 * Snipers log sn2.1: one collector step, after the books.
 *
 *   COINGECKO_API_KEY=… node dist/scripts/snipers-log.js [--stateDir state] [--snapshot snapshot]
 *
 * For every paper buy made after sn2 was locked, in every book and baseline
 * (main book, A, B, C, S, Buy all control, Trending), records Snipers
 * bought at launch % and Snipers still held % (config/snipers-sn2.1.json; bought at launch is net per wallet).
 * A measurement only: no rule and no book reads it. Also reads the day's
 * fear and greed value at most hourly, as market context
 * (snapshot/market-mood.json). Nothing is read or logged until sn2 is
 * locked on devnet. At most maxMintsPerRun tokens a run: the launch is
 * read once per token (3 to 8 CoinGecko calls, usually 4 or 5), then one
 * top 40 holders read; plus 1 hourly fear and greed read.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Connection } from '@solana/web3.js';
import { CoinGeckoClient } from '../src/coingecko/client';
import { loadDevnetKeypair, sendMemo } from '../src/decision/memo';
import { POOL_PROGRAM_HOLDER_EXCLUSIONS } from '../src/intelligence/safety';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';
import {
  GENESIS,
  SNIPERS_CONFIG_PATH,
  appendSnLog,
  buyKey,
  buysFrom,
  chainRows,
  fearGreedFrom,
  holdersWithAmounts,
  loadSnipersConfig,
  measureSnipers,
  planReads,
  poolsFrom,
  readSnLog,
  snMemoText,
  sn2Summary,
  verifyChain,
  type BuyRef,
  type Chained,
  type Sn2Row,
  type SnLaunch,
  type SnipersMeasure,
} from '../src/portfolio/snipers-log';
import { readLaunch } from '../src/portfolio/snipers-read';

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function readJsonl(file: string): unknown[] {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as unknown);
  } catch {
    return [];
  }
}

function write(file: string, v: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(v) + '\n');
}

type Mood = { at: string; day: string; value: number; label: string; source: string };

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const snapDir = path.resolve(arg('--snapshot', 'snapshot'));
  const { cfg, sha256 } = loadSnipersConfig(path.join(process.cwd(), SNIPERS_CONFIG_PATH));
  const lockAt = lockedAt(readRulesLock(stateDir), cfg.version, sha256);
  const now = new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  if (!lockAt) {
    write(path.join(snapDir, 'snipers.json'), { version: cfg.version, configHash: sha256, lockedAt: null, generatedAt: nowIso, note: 'rules not locked on devnet yet' });
    console.log(`snipers log: ${cfg.version} not locked on devnet yet, nothing read`);
    return 0;
  }
  const client = new CoinGeckoClient();
  let calls = 0;

  // Fear and greed: market context only, read at most every fearGreedEveryMinutes.
  const moodFile = path.join(stateDir, 'market', 'mood.json');
  let mood = readJson<Mood>(moodFile);
  if (!mood || nowMs - Date.parse(mood.at) >= cfg.fearGreedEveryMinutes * 60_000) {
    try {
      calls += 1;
      const fg = fearGreedFrom(await client.get('/global/fear_and_greed_chart', { days: '1' }));
      if (fg) {
        mood = { at: nowIso, ...fg, source: 'CoinGecko /global/fear_and_greed_chart' };
        write(moodFile, mood);
      }
    } catch {
      // Keep the older read.
    }
  }
  if (mood) write(path.join(snapDir, 'market-mood.json'), { ...mood, note: 'Market context only; no rule reads it.' });
  const fearGreed = mood ? { day: mood.day, value: mood.value, label: mood.label } : null;

  // Every buy of the last two days in every book.
  const days = [new Date(nowMs - 86_400_000), now].map((d) => d.toISOString().slice(0, 10));
  const logs: [string, string][] = [
    [path.join(stateDir, 'books', 'log'), ''],
    [path.join(stateDir, 'books-s', 'log'), ''],
    [path.join(stateDir, 'portfolio', 'log'), 'main:'],
  ];
  const buys: BuyRef[] = logs.flatMap(([dir, prefix]) => days.flatMap((d) => buysFrom(readJsonl(path.join(dir, `${d}.jsonl`)), prefix)));

  const dir = path.join(stateDir, 'books', 'snipers');
  const old = readSnLog(dir);
  if (!verifyChain(old)) {
    console.error('snipers log: chain broken, nothing written');
    return 0;
  }
  const done = new Set(old.map((r) => buyKey({ book: r.book, ts: r.buyTs, mint: r.mint })));
  // sn2 and later log only buys made after the version was locked (owner, 6 Dec 16:48 UTC).
  const lockMs = Date.parse(lockAt);
  const plan = planReads(buys.filter((b) => Date.parse(b.ts) >= lockMs), done, nowMs, cfg);

  const launchFile = path.join(dir, `launch-${cfg.version}.json`);
  const launchCache = readJson<Record<string, SnLaunch>>(launchFile) ?? {};
  const fresh: Sn2Row[] = [];
  const base = (b: BuyRef) => ({ ts: nowIso, rulesVersion: cfg.version, book: b.book, buyTs: b.ts, buyHash: b.buyHash, mint: b.mint, symbol: b.symbol });
  const empty = { snipersBoughtPct: null, snipersHeldPct: null, sniperWallets: null, snipersHolding: null };

  for (const b of plan.expired) {
    fresh.push({ ...base(b), ...empty, launchPool: null, launchAt: null, lagMinutes: null, late: true, why: `not read within ${cfg.giveUpHours}h of the buy`, fearGreed });
  }

  for (const r of plan.reads) {
    try {
      let launch = launchCache[r.mint];
      if (!launch) {
        const got = await readLaunch(client, r.mint, cfg, nowIso);
        calls += got.calls;
        launch = got.launch;
        launchCache[r.mint] = launch;
      }
      let m: SnipersMeasure | null = null;
      if (launch.complete) {
        calls += 1;
        const holders = holdersWithAmounts(await client.get(`/onchain/networks/solana/tokens/${r.mint}/top_holders`, { holders: String(cfg.holders) }));
        // A token minutes old may not have holders indexed yet: no row now, read again next run (until giveUpHours).
        if (holders.length === 0) {
          console.log(`snipers log: ${r.mint.slice(0, 6)} holders not indexed yet, read again next run`);
          continue;
        }
        const exclude = new Set<string>([...POOL_PROGRAM_HOLDER_EXCLUSIONS, ...[launch.launchPool, launch.migratedPool, ...r.buys.map((b) => b.pool)].filter((p): p is string => !!p)]);
        m = measureSnipers(launch, holders, exclude);
      }
      const why = !launch.complete ? `launch not measured: ${launch.why}` : m && m.heldPct === null ? 'supply unknown from the holder read' : launch.why;
      for (const b of r.buys) {
        const lag = Math.max(0, Math.round((nowMs - Date.parse(b.ts)) / 60_000));
        fresh.push({
          ...base(b),
          snipersBoughtPct: m?.boughtPct ?? null,
          snipersHeldPct: m?.heldPct ?? null,
          sniperWallets: launch.complete ? Object.keys(launch.bought).length : null,
          snipersHolding: m ? m.snipersHolding : null,
          launchPool: launch.launchPool,
          launchAt: launch.launchAt,
          lagMinutes: lag,
          late: lag > cfg.lateAfterMinutes,
          why,
          fearGreed,
        });
      }
    } catch (e) {
      // Not read this run; tried again next run.
      console.log(`snipers log: ${r.mint.slice(0, 6)} not read (${(e as Error).message.slice(0, 60)})`);
    }
  }
  write(launchFile, launchCache);

  const tip0 = old.length ? old[old.length - 1].hash : GENESIS;
  const added = chainRows(tip0, fresh);
  appendSnLog(dir, added);
  const all = [...old, ...added];

  // Devnet anchor of the log tip, at most hourly, only when the tip moved.
  const anchorsFile = path.join(dir, 'anchors.jsonl');
  const anchors = readJsonl(anchorsFile) as { anchoredAt: string; tipHash: string; status: string; memoTx: string | null }[];
  const tip = all.length ? all[all.length - 1].hash : GENESIS;
  const lastSent = anchors.filter((a) => a.status === 'sent').pop();
  const due = all.length > 0 && (!lastSent || (lastSent.tipHash !== tip && nowMs - Date.parse(lastSent.anchoredAt) >= 55 * 60_000));
  const rpc = process.env.SOLANA_RPC_URL;
  if (due && rpc && /devnet/.test(rpc) && process.env.DEVNET_KEYPAIR_PATH) {
    const memo = snMemoText(cfg.version, sha256, tip, all.length);
    let memoTx: string | null = null;
    try {
      memoTx = await sendMemo(new Connection(rpc, 'confirmed'), loadDevnetKeypair(process.env.DEVNET_KEYPAIR_PATH, process.cwd()), memo);
    } catch {
      memoTx = null;
    }
    const row = { anchoredAt: nowIso, tipHash: tip, rows: all.length, memo, memoTx, status: memoTx ? 'sent' : 'failed' };
    fs.appendFileSync(anchorsFile, JSON.stringify(row) + '\n');
    anchors.push(row);
  }
  const lastAnchor = anchors.filter((a) => a.status === 'sent').pop() ?? null;

  write(path.join(snapDir, 'snipers.json'), {
    version: cfg.version,
    configHash: sha256,
    lockedAt: lockAt,
    generatedAt: nowIso,
    note: 'Measurement only; no rule or book reads it. Snipers bought at launch % and still held % are assessed at about 30 rugs over all books and baselines; under 30 it reads too early to call. Still held % is a floor (top 40 holders).',
    rows: all.length,
    measured: all.filter((r) => 'snipersHeldPct' in r && r.snipersHeldPct !== null).length,
    byBook: sn2Summary(all.filter((r): r is Sn2Row & Chained => r.rulesVersion === cfg.version)),
    fearGreed,
    tip,
    lastAnchor: lastAnchor ? { at: lastAnchor.anchoredAt, tx: lastAnchor.memoTx } : null,
    recent: all
      .filter((r): r is Sn2Row & Chained => r.rulesVersion === cfg.version)
      .slice(-40)
      .map((r) => ({ book: r.book, buyTs: r.buyTs, mint: r.mint, symbol: r.symbol, snipersBoughtPct: r.snipersBoughtPct, snipersHeldPct: r.snipersHeldPct, lagMinutes: r.lagMinutes, late: r.late, why: r.why })),
  });
  const logged = new Set(all.map((r) => buyKey({ book: r.book, ts: r.buyTs, mint: r.mint })));
  const waiting = buys.filter((b) => Date.parse(b.ts) >= lockMs && !logged.has(buyKey(b))).length;
  console.log(`snipers log: ${calls} CoinGecko calls, ${added.length} row(s) added (${added.filter((r) => r.snipersHeldPct !== null).length} with a value), ${waiting} buy(s) wait for the next run`);
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(e);
      process.exit(0);
    },
  );
}
