/**
 * Holder pill row (P1-19): one collector step.
 *
 *   COINGECKO_API_KEY=… node dist/scripts/holder-pills.js [--radar snapshot/radar.json] [--stateDir state]
 *
 * Reads CoinGecko top_holders (40) for radar tokens at most every hour and
 * attaches the pills. Snipers: once Snipers log sn2 is locked, the share of
 * supply that wallets which bought in the first 15 seconds of the token's
 * launch pool still hold (the sn2 reading, shared with the Snipers log; the
 * pump.fun bonding curve for graduated tokens), a floor shown as ">= x%".
 * Before that lock, and for Bundlers, the radar's launch check as before.
 * At most MAX_CALLS calls a run: one new launch reading (when the whole
 * budget is free) and holder reads. Display only.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CoinGeckoClient } from '../src/coingecko/client';
import { parseHolders40, pillsFor, pillTargets, type Holding, type Pills } from '../src/intelligence/holder-pills';
import { readLaunchCache } from '../src/intelligence/launch-trades';
import { p4Dir } from '../src/intelligence/radar-p4';
import { POOL_PROGRAM_HOLDER_EXCLUSIONS } from '../src/intelligence/safety';
import { SNIPERS_CONFIG_PATH, holdersWithAmounts, loadSnipersConfig, measureSnipers, supplyFrom, type SnLaunch } from '../src/portfolio/snipers-log';
import { readLaunch } from '../src/portfolio/snipers-read';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';

const MAX_CALLS = 8;
const TTL_MIN = 60;

type RadarToken = { mint: string; pool?: string | null; trendingRank?: number | null; presets?: Record<string, { verdict?: string }>; holderPills?: Pills };
type CacheEntry = { at: string; holders: Holding[]; supply?: number | null };

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const radarFile = path.resolve(arg('--radar', 'snapshot/radar.json'));
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const radar = readJson<{ tokens?: RadarToken[] }>(radarFile);
  if (!radar?.tokens) return 0;
  const launch = readLaunchCache(p4Dir(stateDir));
  const cacheFile = path.join(stateDir, 'holders', 'top40.json');
  const cache = readJson<Record<string, CacheEntry>>(cacheFile) ?? {};
  const { cfg: sn, sha256: snHash } = loadSnipersConfig(path.join(process.cwd(), SNIPERS_CONFIG_PATH));
  const sn2On = !!lockedAt(readRulesLock(stateDir), sn.version, snHash);
  const snFile = path.join(stateDir, 'books', 'snipers', `launch-${sn.version}.json`);
  const snCache = sn2On ? (readJson<Record<string, SnLaunch>>(snFile) ?? {}) : {};
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const byMint = new Map(radar.tokens.map((t) => [t.mint, t]));
  const client = new CoinGeckoClient();
  let calls = 0;
  const rank = (t: RadarToken) => (typeof t.trendingRank === 'number' ? 0 : 100) + (Object.values(t.presets ?? {}).some((p) => p?.verdict === 'pass') ? 0 : 50);

  // sn2: one new launch reading a run, for the first radar token without one.
  if (sn2On) {
    const next = [...radar.tokens].sort((a, b) => rank(a) - rank(b)).find((t) => !snCache[t.mint]);
    if (next) {
      try {
        const got = await readLaunch(client, next.mint, sn, nowIso);
        calls += got.calls;
        snCache[next.mint] = got.launch;
      } catch {
        calls += 1; // Tried again next run.
      }
    }
  }

  const fresh = (m: string) => {
    const c = cache[m];
    return !!c && nowMs - Date.parse(c.at) < TTL_MIN * 60_000;
  };
  const sn2Todo = sn2On ? [...radar.tokens].sort((a, b) => rank(a) - rank(b)).filter((t) => snCache[t.mint]?.complete && !fresh(t.mint)).map((t) => t.mint) : [];
  const oldTodo = pillTargets(radar.tokens, launch, cache, nowMs, TTL_MIN, MAX_CALLS);
  const todo = [...new Set([...sn2Todo, ...oldTodo])];
  for (const mint of todo) {
    if (calls >= MAX_CALLS) break;
    try {
      const pool = byMint.get(mint)?.pool;
      const l = snCache[mint];
      const exclude = new Set<string>([...POOL_PROGRAM_HOLDER_EXCLUSIONS, ...[pool, l?.launchPool, l?.migratedPool].filter((p): p is string => !!p)]);
      const raw = await client.get(`/onchain/networks/solana/tokens/${mint}/top_holders`, { holders: '40' });
      calls += 1;
      const amts = holdersWithAmounts(raw);
      // Holders not indexed yet (new token): keep no reading, so the pill shows "—" and it is read again next run.
      if (amts.length === 0) continue;
      const supply = supplyFrom(amts);
      cache[mint] = { at: new Date().toISOString(), holders: parseHolders40(raw, exclude), supply };
      if (l && supply) l.supply = supply;
    } catch {
      // Keep the older read; tried again next run.
    }
  }
  // Drop reads older than two days for tokens that left the radar.
  for (const [m, c] of Object.entries(cache)) if (!byMint.has(m) && nowMs - Date.parse(c.at) > 48 * 3_600_000) delete cache[m];
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(cache) + '\n');
  if (sn2On) {
    fs.mkdirSync(path.dirname(snFile), { recursive: true });
    fs.writeFileSync(snFile, JSON.stringify(snCache) + '\n');
  }
  let n = 0;
  for (const t of radar.tokens) {
    const c = cache[t.mint];
    const l = snCache[t.mint];
    if (!c && !l) continue;
    const old = c ? pillsFor(launch[t.mint], c.holders, c.at) : { snipersPct: null, bundlersPct: null, snipersHolding: null, bundlersHolding: null, at: nowIso };
    if (sn2On) {
      // Snipers from the sn2 reading only; "—" until it is read in full.
      const m = l?.complete && c ? measureSnipers(l, c.holders.map((h) => ({ address: h.address, pct: h.pct, amount: null, label: null })), new Set(), c.supply ?? l.supply ?? null) : null;
      t.holderPills = { ...old, snipersPct: m?.heldPct ?? null, snipersHolding: m ? m.snipersHolding : null, snipersFloor: true, snipersBoughtPct: m?.boughtPct ?? null, snipersMethod: sn.version };
    } else {
      t.holderPills = old;
    }
    n += 1;
  }
  fs.writeFileSync(radarFile, JSON.stringify(radar) + '\n');
  console.log(`holder pills: ${calls} CoinGecko calls, pills on ${n} radar tokens${sn2On ? ` (Snipers from ${sn.version})` : ''}`);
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
