/**
 * Entry guard g1: one collector step, after the Token-2022 scan and the
 * deployer book, before the practice portfolio reads the radar.
 *
 *   COINGECKO_API_KEY=… node dist/scripts/entry-guard.js [--radar snapshot/radar.json] [--stateDir state] [--out snapshot/guard.json]
 *
 * Nothing is applied before g1 is locked on devnet (rules-lock). For radar
 * rows with the top-holder danger, reads CoinGecko top_holders (40) at most
 * every ttlMin, a few per run, into the holder-pills cache; then applies the
 * three rules (src/intelligence/entry-guard.ts) to snapshot/radar.json.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CoinGeckoClient } from '../src/coingecko/client';
import { applyGuard, GUARD_CONFIG_PATH, loadGuardConfig, radarRulesFrom, type GuardRow } from '../src/intelligence/entry-guard';
import { parseHolders40, type Holding } from '../src/intelligence/holder-pills';
import { POOL_PROGRAM_HOLDER_EXCLUSIONS } from '../src/intelligence/safety';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';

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
  const out = path.resolve(arg('--out', 'snapshot/guard.json'));
  const { cfg, sha256 } = loadGuardConfig(path.join(process.cwd(), GUARD_CONFIG_PATH));
  const lockAt = lockedAt(readRulesLock(stateDir), cfg.version, sha256);
  const base = { version: cfg.version, configHash: sha256, lockedAt: lockAt, generatedAt: new Date().toISOString() };
  const write = (body: object) => {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ ...base, ...body }) + '\n');
  };
  if (!lockAt) {
    console.log(`entry guard ${cfg.version}: rules not locked on devnet yet — nothing applied`);
    write({ note: 'rules not locked on devnet yet', counts: null });
    return 0;
  }
  const radar = readJson<{ tokens?: (GuardRow & { pool?: string | null })[] }>(radarFile);
  if (!radar?.tokens) return 0;
  const radarCfg = readJson<Parameters<typeof radarRulesFrom>[0]>(path.join(process.cwd(), 'config', 'radar.json'));
  if (!radarCfg) return 0;
  const rules = radarRulesFrom(radarCfg);

  const cacheFile = path.join(stateDir, 'holders', 'top40.json');
  const cache = readJson<Record<string, { at: string; holders: Holding[] }>>(cacheFile) ?? {};
  const nowMs = Date.now();
  const todo = radar.tokens
    .filter((t) => (t.dangers ?? []).includes('topHolderPctOver30'))
    .filter((t) => !cache[t.mint] || nowMs - Date.parse(cache[t.mint].at) > cfg.holders.ttlMin * 60_000)
    .slice(0, cfg.holders.maxReadsPerRun);
  let calls = 0;
  if (todo.length > 0) {
    const client = new CoinGeckoClient();
    for (const t of todo) {
      try {
        const exclude = new Set<string>([...POOL_PROGRAM_HOLDER_EXCLUSIONS, ...(t.pool ? [t.pool] : [])]);
        const raw = await client.get(`/onchain/networks/solana/tokens/${t.mint}/top_holders`, { holders: '40' });
        calls += 1;
        cache[t.mint] = { at: new Date().toISOString(), holders: parseHolders40(raw, exclude) };
      } catch {
        // Keep the older read; tried again next run.
      }
    }
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(cache) + '\n');
  }
  const holders: Record<string, Holding[]> = {};
  for (const [m, c] of Object.entries(cache)) holders[m] = c.holders;
  const counts = applyGuard(radar.tokens, cfg, rules, holders);
  fs.writeFileSync(radarFile, JSON.stringify(radar) + '\n');
  const guarded = radar.tokens.filter((t) => t.guard).map((t) => ({ mint: t.mint, symbol: t.symbol ?? null, codes: t.guard!.codes, text: t.guard!.text }));
  write({ counts, holderReads: calls, tokens: guarded });
  console.log(`entry guard ${cfg.version}: ${counts.overextended} overextended, ${counts.fallingKnife} falling knife, ${counts.exchangeHolder} exchange top holder; ${calls} top-holder reads`);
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
