/**
 * Guardian Scout sc1: one collector step (after the strategy books step).
 *
 *   node dist/scripts/scout.js [--stateDir state] [--snapshot snapshot] [--out snapshot/scout.json]
 *
 * Reads this run's radar and Real Volume snapshots, reads pools (with their
 * 30-minute and 24h trades), hourly candles and top holders from the
 * CoinGecko API within the per-run caps of config/scout-sc1.json, and logs
 * each new "Looks good" signal to the hash-chained log state/scout/log.
 * Signals are graded 6 hours later in the same log. The log tip is stamped on
 * devnet in every run that added a row. Tokens held back from New pair only
 * because their creator wallet was not read go to
 * state/scout/held-deployer.json (unique mints per UTC day).
 * Nothing logs until the exact sc1 config hash is in the devnet rules lock.
 * Nothing is bought here: book S (scripts/book-s.ts) reads the signals.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Connection, PublicKey } from '@solana/web3.js';
import { getConnection } from '../src/solana/wallet';
import { CoinGeckoClient } from '../src/coingecko/client';
import { loadDevnetKeypair, sendMemo } from '../src/decision/memo';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';
import {
  appendScoutLog,
  authoritiesFromInfo,
  holderAddresses,
  pickScoutConfig,
  newPair,
  parseCandles,
  parsePool,
  planScout,
  readScoutLog,
  retestRead,
  scoutMemoText,
  scoutTip,
  top10FromHolders,
  trackNewSignals,
  verifyScoutLog,
  wantsPool,
  type HolderRead,
  type PoolRead,
  type RetestRead,
  type ScoutConfig,
  type ScoutInputs,
  type ScoutRadarRow,
  type SignalTrack,
} from '../src/scout/scout';

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function readJsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  const out: T[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      /* torn line */
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ageMin = (iso: string | undefined, nowMs: number) => (iso ? (nowMs - Date.parse(iso)) / 60_000 : Infinity);

interface Cache {
  retest: Record<string, RetestRead>;
  holders: Record<string, HolderRead>;
}

/** Guardian's stored liquidity reads (state/snapshots) for the given mints over the last 3 UTC days. */
export function liquidityReadsFrom(stateDir: string, mints: Set<string>, nowMs: number): Record<string, { ts: string; liquidityUsd: number | null }[]> {
  const out: Record<string, { ts: string; liquidityUsd: number | null }[]> = {};
  if (!mints.size) return out;
  for (let d = 2; d >= 0; d--) {
    const day = new Date(nowMs - d * 864e5).toISOString().slice(0, 10);
    for (const r of readJsonl<{ ts: string; mint: string; liquidityUsd?: number | null }>(path.join(stateDir, 'snapshots', `${day}.jsonl`))) {
      if (!mints.has(r.mint)) continue;
      (out[r.mint] ??= []).push({ ts: r.ts, liquidityUsd: typeof r.liquidityUsd === 'number' ? r.liquidityUsd : null });
    }
  }
  return out;
}

async function readQuotes(client: CoinGeckoClient, mints: string[]): Promise<ScoutInputs['quotes']> {
  const out: ScoutInputs['quotes'] = {};
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    try {
      const res = await client.get<{ data?: { attributes?: { address?: string; price_usd?: string | null; total_reserve_in_usd?: string | null } }[] }>(
        `/onchain/networks/solana/tokens/multi/${chunk.join(',')}`,
      );
      for (const d of res.data ?? []) {
        const a = d.attributes ?? {};
        if (!a.address) continue;
        const p = Number(a.price_usd);
        const pool = Number(a.total_reserve_in_usd);
        out[a.address] = { priceUsd: p > 0 ? p : null, poolUsd: pool > 0 ? pool : null };
      }
    } catch (e) {
      console.log(`scout: price read failed for ${chunk.length} tokens (${e instanceof Error ? e.name : 'error'})`);
    }
  }
  return out;
}

/** Retest candidate from cached points alone: peak and price-now multiples pass (pool rules still to check). */
function retestCandidate(t: ScoutRadarRow, rr: RetestRead | undefined, cfg: ScoutConfig, nowMs: number): boolean {
  const c = cfg.signals.retest;
  if (!rr?.pts || ageMin(rr.at, nowMs) > cfg.read.candleMaxAgeMin || !(typeof t.priceUsd === 'number' && t.priceUsd > 0)) return false;
  const nowX = t.priceUsd / rr.pts.start;
  return rr.pts.peak / rr.pts.start >= c.minPeakMultiple && nowX >= c.minNowMultiple && nowX <= c.maxNowMultiple;
}

interface AnchorRow {
  anchoredAt: string;
  tipHash: string;
  rows: number;
  memo: string;
  memoTx: string | null;
  status: 'sent' | 'failed';
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const snapDir = path.resolve(arg('--snapshot', 'snapshot'));
  const out = path.resolve(arg('--out', path.join(snapDir, 'scout.json')));
  const dir = path.join(stateDir, 'scout');
  const lockFile = readRulesLock(stateDir);
  // sc2 takes over once it is locked on devnet; until then sc1.
  const { cfg, sha256 } = pickScoutConfig((v, h) => lockedAt(lockFile, v, h));
  const lockAt = lockedAt(lockFile, cfg.version, sha256);
  const nowMs = Date.now();
  const write = (file: string, body: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body) + '\n');
  };
  if (!lockAt) {
    console.log(`scout ${cfg.version}: rules not locked on devnet yet — no signals`);
    write(out, { version: cfg.version, configHash: sha256, lockedAt: null, generatedAt: new Date(nowMs).toISOString(), note: 'rules not locked on devnet yet' });
    return 0;
  }
  const rows = readScoutLog(dir);
  if (!verifyScoutLog(rows)) {
    console.log('scout: log chain is broken — no signals, nothing exported');
    return 0;
  }
  const radar = (readJson<{ tokens?: ScoutRadarRow[] }>(path.join(snapDir, 'radar.json'))?.tokens ?? []).filter((t) => t.mint);
  const rv = readJson<{ tokens?: ScoutInputs['realVolume'] }>(path.join(snapDir, 'real-volume.json'))?.tokens ?? {};
  const client = new CoinGeckoClient();
  const cacheFile = path.join(dir, 'cache.json');
  const cache: Cache = { retest: {}, holders: {}, ...(readJson<Cache>(cacheFile) ?? {}) };
  let calls = 0;

  // 1. Hourly candles (peak and start point only are kept), oldest read first.
  const radarPools = new Set(radar.filter((t) => t.pool && typeof t.priceUsd === 'number' && t.priceUsd > 0).map((t) => t.pool as string));
  for (const p of Object.keys(cache.retest)) if (!radarPools.has(p)) delete cache.retest[p];
  const due = [...radarPools]
    .filter((p) => ageMin(cache.retest[p]?.at, nowMs) >= cfg.read.candleReuseMin)
    .sort((a, b) => (cache.retest[a] ? Date.parse(cache.retest[a].at) : 0) - (cache.retest[b] ? Date.parse(cache.retest[b].at) : 0))
    .slice(0, cfg.read.maxCandleReads);
  const mintOfPool = new Map(radar.filter((t) => t.pool).map((t) => [t.pool as string, t.mint]));
  for (const p of due) {
    if (calls > 0) await sleep(cfg.read.spacingMs);
    calls += 1;
    try {
      const body = await client.get(`/onchain/networks/solana/pools/${p}/ohlcv/hour`, { aggregate: '1', limit: '48', currency: 'usd', token: mintOfPool.get(p) ?? 'base' });
      cache.retest[p] = retestRead(parseCandles(body, new Date(nowMs).toISOString()), nowMs, cfg);
    } catch (e) {
      console.log(`scout: candles failed for one pool (${e instanceof Error ? e.name : 'error'})`);
    }
  }

  // 2. Pools (30-minute and 24h trades) for tokens a detector could still pass.
  const retestCands = new Set(radar.filter((t) => t.pool && retestCandidate(t, cache.retest[t.pool], cfg, nowMs)).map((t) => t.mint));
  const poolList = [...new Set(radar.filter((t) => wantsPool(t, cfg, retestCands.has(t.mint))).map((t) => t.pool as string))];
  const pools: Record<string, PoolRead> = {};
  for (let i = 0, b = 0; i < poolList.length && b < cfg.read.maxPoolBatches; i += 30, b++) {
    if (calls > 0) await sleep(cfg.read.spacingMs);
    calls += 1;
    try {
      const body = await client.get<{ data?: unknown[] }>(`/onchain/networks/solana/pools/multi/${poolList.slice(i, i + 30).join(',')}`);
      for (const item of body.data ?? []) {
        const p = parsePool(item, new Date(nowMs).toISOString());
        if (p) pools[p.address] = p.read;
      }
    } catch (e) {
      console.log(`scout: pool batch failed (${e instanceof Error ? e.name : 'error'})`);
    }
  }

  // 3. Top holders for New pair tokens that passed every rule before it.
  const radarMints = new Set(radar.map((t) => t.mint));
  for (const m of Object.keys(cache.holders)) if (!radarMints.has(m)) delete cache.holders[m];
  const wantHolders = radar
    .filter((t) => newPair(t, t.pool ? pools[t.pool] : undefined, undefined, cfg).needsHolders && (cache.holders[t.mint]?.v !== cfg.version || ageMin(cache.holders[t.mint]?.at, nowMs) >= cfg.read.holdersReuseMin))
    .slice(0, cfg.read.maxHolderReads);
  // sc2: which listed programs RPC shows as executable (one read a run); none on a failed read (stricter).
  const programs = new Set<string>();
  const sc2 = !!cfg.top10;
  const mainnet = sc2 && wantHolders.length ? getConnection('mainnet-beta', process.env.SOLANA_MAINNET_RPC_URL || undefined) : null;
  if (mainnet && cfg.top10) {
    const ids = Object.keys(cfg.top10.excludeOwnerPrograms);
    try {
      const infos = await mainnet.getMultipleAccountsInfo(ids.map((a) => new PublicKey(a)));
      infos.forEach((a, i) => {
        if (a?.executable) programs.add(ids[i]);
      });
      if (programs.size < ids.length) console.log(`scout: ${ids.length - programs.size} listed program(s) not executable on RPC, not used`);
    } catch (e) {
      console.log(`scout: program read failed (${e instanceof Error ? e.name : 'error'}), program-owned holders kept in`);
    }
  }
  for (const t of wantHolders) {
    if (calls > 0) await sleep(cfg.read.spacingMs);
    calls += 1;
    try {
      const at = new Date(nowMs).toISOString();
      const body = await client.get(`/onchain/networks/solana/tokens/${t.mint}/top_holders`, { holders: '20' });
      if (!sc2 || !cfg.top10) {
        cache.holders[t.mint] = { ...top10FromHolders(body, t.pool, at), v: cfg.version };
        continue;
      }
      let ownerOf: Record<string, string | null> | null = null;
      const addrs = holderAddresses(body);
      if (mainnet && programs.size && addrs.length) {
        try {
          const infos = await mainnet.getMultipleAccountsInfo(addrs.map((a) => new PublicKey(a)));
          ownerOf = Object.fromEntries(addrs.map((a, i) => [a, infos[i] ? infos[i]!.owner.toBase58() : null]));
        } catch (e) {
          console.log(`scout: holder owner read failed (${e instanceof Error ? e.name : 'error'}), kept in`);
        }
      }
      const read = top10FromHolders(body, t.pool, at, { addresses: new Set(Object.keys(cfg.top10.excludeAddresses)), programs, ownerOf });
      await sleep(cfg.read.spacingMs);
      calls += 1;
      let auth: { mintAuthority: string | null; freezeAuthority: string | null } = { mintAuthority: null, freezeAuthority: null };
      try {
        auth = authoritiesFromInfo(await client.get(`/onchain/networks/solana/tokens/${t.mint}/info`));
      } catch (e) {
        console.log(`scout: token info failed for one token (${e instanceof Error ? e.name : 'error'}), deployer not checked`);
      }
      cache.holders[t.mint] = { ...read, ...auth, v: cfg.version };
    } catch (e) {
      console.log(`scout: top holders failed for one token (${e instanceof Error ? e.name : 'error'})`);
    }
  }
  write(cacheFile, cache);

  // 4. Grade reads and the run.
  const trackFile = path.join(dir, 'track.json');
  const trackIn = readJson<Record<string, SignalTrack>>(trackFile) ?? {};
  const quotes = await readQuotes(client, [...new Set(Object.values(trackIn).map((t) => t.mint))]);
  const inp: ScoutInputs = {
    nowMs,
    radar,
    realVolume: rv,
    pools,
    retest: cache.retest,
    holders: cache.holders,
    liquidityReads: liquidityReadsFrom(stateDir, retestCands, nowMs),
    quotes,
  };
  const plan = planScout(rows, trackIn, inp, cfg);
  const added = appendScoutLog(dir, rows, plan.rows, { version: cfg.version, hash: sha256 });
  const all = [...rows, ...added];
  write(trackFile, trackNewSignals(plan.track, added));

  // 5. New pair tokens held back only because the creator wallet was not read (unique per UTC day).
  const heldFile = path.join(dir, 'held-deployer.json');
  const held = readJson<Record<string, string[]>>(heldFile) ?? {};
  const day = new Date(nowMs).toISOString().slice(0, 10);
  held[day] = [...new Set([...(held[day] ?? []), ...plan.onlyDeployer])];
  for (const d of Object.keys(held).sort().slice(0, -30)) delete held[d];
  write(heldFile, held);

  // 6. Devnet stamp of the log tip in every run that added a row.
  const anchorsFile = path.join(dir, 'anchors.jsonl');
  const anchors = readJsonl<AnchorRow>(anchorsFile);
  const tip = scoutTip(all);
  const rpc = process.env.SOLANA_RPC_URL;
  if (added.length && rpc && /devnet/.test(rpc) && process.env.DEVNET_KEYPAIR_PATH) {
    const memo = scoutMemoText(cfg.version, sha256, tip, all.length);
    let memoTx: string | null = null;
    try {
      memoTx = await sendMemo(new Connection(rpc, 'confirmed'), loadDevnetKeypair(process.env.DEVNET_KEYPAIR_PATH, process.cwd()), memo);
    } catch {
      memoTx = null;
    }
    const row: AnchorRow = { anchoredAt: new Date(nowMs).toISOString(), tipHash: tip, rows: all.length, memo, memoTx, status: memoTx ? 'sent' : 'failed' };
    fs.appendFileSync(anchorsFile, JSON.stringify(row) + '\n');
    anchors.push(row);
  }
  const lastAnchor = anchors.filter((a) => a.status === 'sent').pop() ?? null;

  const looks = plan.verdicts.filter((v) => v.realTraders === 'Looks good' || v.retest === 'Looks good' || v.newPair === 'Looks good');
  write(out, {
    version: cfg.version,
    configHash: sha256,
    lockedAt: lockAt,
    generatedAt: new Date(nowMs).toISOString(),
    rows: all.length,
    tip,
    chainOk: true,
    lastAnchor: lastAnchor ? { at: lastAnchor.anchoredAt, rows: lastAnchor.rows, tx: lastAnchor.memoTx } : null,
    looksGoodNow: looks,
    heldOnlyByDeployerToday: held[day].length,
    recent: all.slice(-20).reverse().map((r) => ({ ts: r.ts, kind: r.kind, type: r.type, symbol: r.symbol, mint: r.mint, priceUsd: r.priceUsd, reason: r.reason, ...(r.grade ? { grade: r.grade, rug: r.rug } : {}) })),
    source: 'Pools: GET /onchain/networks/solana/pools/multi/{pools}; candles: GET /onchain/networks/solana/pools/{pool}/ohlcv/hour; top holders: GET /onchain/networks/solana/tokens/{mint}/top_holders; prices: GET /onchain/networks/solana/tokens/multi/{mints} (CoinGecko API)',
  });
  const sig = added.filter((r) => r.kind === 'signal');
  console.log(
    `scout ${cfg.version}: ${sig.length} new Looks good (${['realTraders', 'retest', 'newPair'].map((t) => `${t} ${sig.filter((r) => r.type === t).length}`).join(', ')}), ${added.length - sig.length} graded, ${calls} CoinGecko calls (${due.length} candles, ${Object.keys(pools).length} pools, ${wantHolders.length} holders), ${plan.onlyDeployer.length} held only by deployer, ${all.length} rows`,
  );
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(`scout failed: ${e instanceof Error ? e.message : 'error'}`);
      process.exit(0);
    },
  );
}
