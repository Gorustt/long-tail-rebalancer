/**
 * Deployer book dv1 (P1-16): one collector step.
 *
 *   node dist/scripts/deployers.js [--radar snapshot/radar.json] [--stateDir state] [--out snapshot/deployers.json]
 *
 * Copies every creator wallet from the 48-hour token info cache into a
 * permanent book (state/deployers/book.json) with each token's outcome from
 * the flag log, attaches the creator's record to each radar token, and once
 * dv1 is locked on devnet marks tokens whose creator rugged before as a
 * danger. No API call: it reads Guardian's own files.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  applyDeployers,
  DEPLOYER_CONFIG_PATH,
  deployerBacktest,
  loadDeployerConfig,
  mintOutcomes,
  readBook,
  updateBook,
  writeBook,
  type FlagLite,
  type OutcomeLite,
} from '../src/intelligence/deployers';
import { readTokenInfo } from '../src/intelligence/token-info';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';

function readJsonl<T>(dir: string): T[] {
  const out: T[] = [];
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return out;
  }
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as T);
      } catch {
        /* partial line */
      }
    }
  }
  return out;
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const radarFile = path.resolve(arg('--radar', 'snapshot/radar.json'));
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const out = path.resolve(arg('--out', 'snapshot/deployers.json'));
  const { cfg, sha256 } = loadDeployerConfig(path.join(process.cwd(), DEPLOYER_CONFIG_PATH));
  const lockAt = lockedAt(readRulesLock(stateDir), cfg.version, sha256);
  const nowIso = new Date().toISOString();

  const info = readTokenInfo(stateDir);
  let radar: { tokens?: { mint: string; symbol?: string | null; info?: { devAddress?: string | null } | null }[] } | null = null;
  try {
    radar = JSON.parse(fs.readFileSync(radarFile, 'utf8'));
  } catch {
    radar = null;
  }
  const devByMint: Record<string, string | null> = {};
  const symbols: Record<string, string | null> = {};
  for (const [m, v] of Object.entries(info)) devByMint[m] = v.devAddress ?? null;
  for (const t of radar?.tokens ?? []) {
    if (t.info?.devAddress) devByMint[t.mint] ??= t.info.devAddress;
    symbols[t.mint] = t.symbol ?? null;
  }
  const flags = readJsonl<FlagLite & { symbol?: string | null }>(path.join(stateDir, 'flags')).filter((f) => f && typeof f.mint === 'string');
  for (const f of flags) symbols[f.mint] ??= f.symbol ?? null;
  const outcomes = mintOutcomes(flags, readJsonl<OutcomeLite>(path.join(stateDir, 'outcomes')));
  const book = updateBook(readBook(stateDir), devByMint, symbols, outcomes, nowIso);
  writeBook(stateDir, book);

  const n = radar?.tokens ? applyDeployers(radar.tokens as Parameters<typeof applyDeployers>[0], book, cfg, lockAt !== null, nowIso) : 0;
  if (radar?.tokens) fs.writeFileSync(radarFile, JSON.stringify(radar) + '\n');
  const devs = Object.values(book.devs);
  const counts = {
    creators: devs.length,
    tokens: devs.reduce((s, d) => s + Object.keys(d.mints).length, 0),
    creatorsWithRug: devs.filter((d) => Object.values(d.mints).some((e) => e.outcome === 'RUG')).length,
    radarMarked: n,
    backtest: deployerBacktest(flags, outcomes, book, cfg),
  };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ version: cfg.version, configHash: sha256, lockedAt: lockAt, generatedAt: nowIso, counts }) + '\n');
  console.log(`deployer book ${cfg.version}: ${counts.creators} creators, ${counts.tokens} tokens, ${counts.creatorsWithRug} with a rug; ${lockAt ? `${n} radar tokens marked` : 'not locked on devnet yet, nothing marked'}`);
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
