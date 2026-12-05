/**
 * Exit check xc1 (P0-4): one collector step.
 *
 *   node dist/scripts/exit-check.js [--radar snapshot/radar.json] [--stateDir state] [--out snapshot/exitcheck.json]
 *
 * Reads the radar snapshot, picks the tokens Guardian shows first, and
 * asks Jupiter for quote-only sells into SOL at $100 / $1,000 / $10,000
 * (see src/intelligence/exit-check.ts). Nothing is recorded until the
 * exact xc1 config hash is in the devnet rules lock. No key is needed:
 * Jupiter quotes are keyless (JUPITER_API_KEY is used when set), and the
 * price read uses COINGECKO_API_KEY from the environment.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CoinGeckoClient } from '../src/coingecko/client';
import {
  EXIT_CHECK_CONFIG_PATH,
  WSOL_MINT,
  loadExitCheckConfig,
  pickExitTokens,
  refreshExitChecks,
  EXIT_SOURCE,
  type ExitCandidate,
  type ExitFile,
  type MarketInfo,
} from '../src/intelligence/exit-check';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

interface MultiToken {
  attributes?: { address?: string; price_usd?: string | null; decimals?: number | null };
}

async function readMarket(client: CoinGeckoClient, mints: string[]): Promise<Record<string, MarketInfo>> {
  const out: Record<string, MarketInfo> = {};
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    const res = await client.get<{ data?: MultiToken[] }>(`/onchain/networks/solana/tokens/multi/${chunk.join(',')}`);
    for (const d of res.data ?? []) {
      const a = d.attributes ?? {};
      if (!a.address) continue;
      const p = Number(a.price_usd);
      out[a.address] = { priceUsd: p > 0 ? p : null, decimals: typeof a.decimals === 'number' ? a.decimals : null };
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
  const out = path.resolve(arg('--out', 'snapshot/exitcheck.json'));
  const latest = path.join(stateDir, 'exit-check', 'latest.json');
  const { cfg, sha256 } = loadExitCheckConfig(path.join(process.cwd(), EXIT_CHECK_CONFIG_PATH));
  const lockAt = lockedAt(readRulesLock(stateDir), cfg.version, sha256);
  const prev = readJson<ExitFile>(latest);
  const nowMs = Date.now();
  const write = (body: ExitFile) => {
    for (const f of [latest, out]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify(body) + '\n');
    }
  };
  if (!lockAt) {
    console.log(`exit check ${cfg.version}: rules not locked on devnet yet — nothing recorded`);
    write({ version: cfg.version, configHash: sha256, lockedAt: null, generatedAt: new Date(nowMs).toISOString(), source: EXIT_SOURCE, tokens: {}, note: 'rules not locked on devnet yet' });
    return 0;
  }
  const radar = readJson<{ tokens?: ExitCandidate[] }>(radarFile);
  const picks = pickExitTokens(radar?.tokens ?? [], cfg.read.maxTokens);
  let market: Record<string, MarketInfo> = {};
  try {
    market = await readMarket(new CoinGeckoClient(), [...picks.map((p) => p.mint), WSOL_MINT]);
  } catch (e) {
    console.log(`exit check: price read failed (${e instanceof Error ? e.name : 'error'}); keeping the last results`);
  }
  const solUsd = market[WSOL_MINT]?.priceUsd ?? null;
  const { file, fresh } = await refreshExitChecks(picks, market, solUsd, prev, cfg, sha256, lockAt, {
    nowMs,
    apiKey: process.env.JUPITER_API_KEY || undefined,
  });
  write(file);
  if (fresh.length) {
    const day = file.generatedAt.slice(0, 10);
    const log = path.join(stateDir, 'exit-check', `${day}.jsonl`);
    fs.appendFileSync(log, fresh.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  const counts = fresh.reduce<Record<string, number>>((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {});
  console.log(`exit check ${cfg.version}: ${picks.length} picked, ${fresh.length} quoted now ${JSON.stringify(counts)}`);
  return 0;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(`exit check failed: ${e instanceof Error ? e.name : 'error'}`);
    process.exit(0);
  },
);
