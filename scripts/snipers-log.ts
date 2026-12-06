/**
 * Snipers log sn1: one collector step, after the books.
 *
 *   COINGECKO_API_KEY=… node dist/scripts/snipers-log.js [--stateDir state] [--snapshot snapshot]
 *
 * For every paper buy in every book and baseline (main book, A, B, C, S,
 * Buy all control, Trending) records Snipers % at the time of the buy
 * (config/snipers-sn1.json). A measurement only: no rule and no book
 * reads it. Also reads the day's fear and greed value at most hourly, as
 * market context (snapshot/market-mood.json). Nothing is read or logged
 * until sn1 is locked on devnet. At most maxMintsPerRun tokens a run,
 * up to 3 CoinGecko calls each (pools, launch trades once per token,
 * top 40 holders) plus 1 hourly fear and greed read.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Connection } from '@solana/web3.js';
import { CoinGeckoClient } from '../src/coingecko/client';
import { loadDevnetKeypair, sendMemo } from '../src/decision/memo';
import { parseHolders40, pillsFor } from '../src/intelligence/holder-pills';
import { parseTradeItems, toRangeMinute } from '../src/intelligence/fetch';
import { launchFeatures, readLaunchCache, type LaunchFeatures } from '../src/intelligence/launch-trades';
import { p4Dir } from '../src/intelligence/radar-p4';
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
  loadSnipersConfig,
  planReads,
  poolsFrom,
  readSnLog,
  snMemoText,
  snSummary,
  verifyChain,
  type BuyRef,
  type SnRow,
} from '../src/portfolio/snipers-log';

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
    console.log('snipers log: sn1 not locked on devnet yet, nothing read');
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
  const plan = planReads(buys, done, nowMs, cfg);

  const launchFile = path.join(dir, 'launch.json');
  const launchCache = readJson<Record<string, LaunchFeatures>>(launchFile) ?? {};
  const radarLaunch = readLaunchCache(p4Dir(stateDir));
  const fresh: Omit<SnRow, 'prevHash' | 'hash'>[] = [];
  const base = (b: BuyRef) => ({ ts: nowIso, rulesVersion: cfg.version, book: b.book, buyTs: b.ts, buyHash: b.buyHash, mint: b.mint, symbol: b.symbol });

  for (const b of plan.expired) {
    fresh.push({ ...base(b), snipersPct: null, sniperWallets: null, snipersHolding: null, bundlersPct: null, launchPool: null, lagMinutes: null, late: true, why: `not read within ${cfg.giveUpHours}h of the buy`, fearGreed });
  }

  for (const r of plan.reads) {
    try {
      calls += 1;
      const pools = poolsFrom(await client.get(`/onchain/networks/solana/tokens/${r.mint}/pools`));
      let launch: LaunchFeatures | undefined = launchCache[r.mint];
      const fromRadar = radarLaunch[r.mint];
      if (!launch && fromRadar && (!fromRadar.measured || fromRadar.sniperAddresses)) launch = fromRadar;
      if (!launch && pools.oldest) {
        const created = Date.parse(pools.oldest.createdAt);
        const end = Math.min(created + cfg.launch.windowSeconds * 1000, nowMs);
        calls += 1;
        const page = parseTradeItems(
          await client.get(`/onchain/networks/solana/pools/${pools.oldest.address}/trades/range`, { from: toRangeMinute(new Date(created).toISOString()), to: toRangeMinute(new Date(end).toISOString()) }),
        );
        launch = launchFeatures(page, pools.oldest.createdAt, pools.oldest.address, cfg.launch, nowIso);
        launchCache[r.mint] = launch;
      }
      const exclude = new Set<string>([...POOL_PROGRAM_HOLDER_EXCLUSIONS, ...pools.addresses, ...r.buys.map((b) => b.pool).filter((p): p is string => !!p)]);
      let why: string;
      let pills = null;
      if (!launch) why = 'oldest pool not found';
      else if (!launch.measured) why = `launch not measured: ${launch.why}`;
      else {
        calls += 1;
        const holders = parseHolders40(await client.get(`/onchain/networks/solana/tokens/${r.mint}/top_holders`, { holders: String(cfg.holders) }), exclude);
        pills = pillsFor(launch, holders, nowIso);
        why = `launch snipers in the top ${cfg.holders} holders now`;
      }
      for (const b of r.buys) {
        const lag = Math.max(0, Math.round((nowMs - Date.parse(b.ts)) / 60_000));
        fresh.push({
          ...base(b),
          snipersPct: pills?.snipersPct ?? null,
          sniperWallets: launch?.measured ? (launch.sniperAddresses?.length ?? launch.sniperWallets) : null,
          snipersHolding: pills?.snipersHolding ?? null,
          bundlersPct: pills?.bundlersPct ?? null,
          launchPool: launch?.pool ?? null,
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
    note: 'Measurement only; no rule or book reads it. Reassessed after 30 rugs; under 30 it reads too early to call.',
    rows: all.length,
    measured: all.filter((r) => r.snipersPct !== null).length,
    byBook: snSummary(all),
    fearGreed,
    tip,
    lastAnchor: lastAnchor ? { at: lastAnchor.anchoredAt, tx: lastAnchor.memoTx } : null,
    recent: all.slice(-40).map((r) => ({ book: r.book, buyTs: r.buyTs, mint: r.mint, symbol: r.symbol, snipersPct: r.snipersPct, bundlersPct: r.bundlersPct, lagMinutes: r.lagMinutes, late: r.late, why: r.why })),
  });
  const logged = new Set(all.map((r) => buyKey({ book: r.book, ts: r.buyTs, mint: r.mint })));
  const waiting = buys.filter((b) => !logged.has(buyKey(b))).length;
  console.log(`snipers log: ${calls} CoinGecko calls, ${added.length} row(s) added (${added.filter((r) => r.snipersPct !== null).length} with a value), ${waiting} buy(s) wait for the next run`);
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
