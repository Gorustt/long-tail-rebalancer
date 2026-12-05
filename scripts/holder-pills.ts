/**
 * Holder pill row (P1-19): one collector step.
 *
 *   COINGECKO_API_KEY=… node dist/scripts/holder-pills.js [--radar snapshot/radar.json] [--stateDir state]
 *
 * For radar tokens whose launch was measured, reads CoinGecko top_holders
 * (40) at most every hour (a few calls per run) and attaches the share the
 * launch snipers and bundlers still hold. Display only.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CoinGeckoClient } from '../src/coingecko/client';
import { parseHolders40, pillsFor, pillTargets, type Holding, type Pills } from '../src/intelligence/holder-pills';
import { readLaunchCache } from '../src/intelligence/launch-trades';
import { p4Dir } from '../src/intelligence/radar-p4';
import { POOL_PROGRAM_HOLDER_EXCLUSIONS } from '../src/intelligence/safety';

const MAX_CALLS = 8;
const TTL_MIN = 60;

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
  const radar = readJson<{ tokens?: { mint: string; pool?: string | null; trendingRank?: number | null; presets?: Record<string, { verdict?: string }>; holderPills?: Pills }[] }>(radarFile);
  if (!radar?.tokens) return 0;
  const launch = readLaunchCache(p4Dir(stateDir));
  const cacheFile = path.join(stateDir, 'holders', 'top40.json');
  const cache = readJson<Record<string, { at: string; holders: Holding[] }>>(cacheFile) ?? {};
  const nowMs = Date.now();
  const todo = pillTargets(radar.tokens, launch, cache, nowMs, TTL_MIN, MAX_CALLS);
  const byMint = new Map(radar.tokens.map((t) => [t.mint, t]));
  const client = new CoinGeckoClient();
  let calls = 0;
  for (const mint of todo) {
    try {
      const pool = byMint.get(mint)?.pool;
      const exclude = new Set<string>([...POOL_PROGRAM_HOLDER_EXCLUSIONS, ...(pool ? [pool] : [])]);
      const raw = await client.get(`/onchain/networks/solana/tokens/${mint}/top_holders`, { holders: '40' });
      calls += 1;
      cache[mint] = { at: new Date().toISOString(), holders: parseHolders40(raw, exclude) };
    } catch {
      // Keep the older read; tried again next run.
    }
  }
  // Drop reads older than two days for tokens that left the radar.
  for (const [m, c] of Object.entries(cache)) if (!byMint.has(m) && nowMs - Date.parse(c.at) > 48 * 3_600_000) delete cache[m];
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(cache) + '\n');
  let n = 0;
  for (const t of radar.tokens) {
    const c = cache[t.mint];
    if (!c) continue;
    t.holderPills = pillsFor(launch[t.mint], c.holders, c.at);
    n += 1;
  }
  fs.writeFileSync(radarFile, JSON.stringify(radar) + '\n');
  console.log(`holder pills: ${calls} top-40 reads, pills on ${n} radar tokens`);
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
