/**
 * Token-2022 trap scan t22-v1 (P0-6): one collector step, after the
 * snapshot export.
 *
 *   node dist/scripts/token2022.js [--radar snapshot/radar.json] [--stateDir state] [--out snapshot/token2022.json]
 *
 * Reads every mint in the radar snapshot with Solana RPC
 * getMultipleAccounts (jsonParsed, read-only, mainnet), classifies its
 * Token-2022 extensions (src/intelligence/token2022.ts), writes
 * snapshot/token2022.json and, once t22-v1 is locked on devnet, marks the
 * trap tokens as a danger in snapshot/radar.json so every screen says
 * Avoid. Nothing is applied before the lock.
 */
import * as fs from 'fs';
import * as path from 'path';
import { PublicKey } from '@solana/web3.js';
import { getConnection } from '../src/solana/wallet';
import {
  TOKEN2022_CONFIG_PATH,
  T22_SOURCE,
  applyToRadar,
  classifyMint,
  loadToken2022Config,
  type MintScan,
  type ParsedMintAccount,
  type T22File,
} from '../src/intelligence/token2022';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type ReadAccounts = (mints: string[]) => Promise<(ParsedMintAccount | null)[]>;

export async function scanMints(mints: string[], read: ReadAccounts, cfg: ReturnType<typeof loadToken2022Config>['cfg']): Promise<Record<string, MintScan>> {
  const out: Record<string, MintScan> = {};
  const list = mints.slice(0, cfg.read.maxMints);
  for (let i = 0; i < list.length; i += cfg.read.batchSize) {
    const chunk = list.slice(i, i + cfg.read.batchSize);
    let accts: (ParsedMintAccount | null)[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        accts = await read(chunk);
        break;
      } catch {
        accts = [];
        if (attempt === 0) await sleep(1500);
      }
    }
    chunk.forEach((m, k) => {
      out[m] = classifyMint(accts[k] ?? null, cfg);
    });
    if (i + cfg.read.batchSize < list.length) await sleep(cfg.read.spacingMs);
  }
  return out;
}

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
  const out = path.resolve(arg('--out', 'snapshot/token2022.json'));
  const { cfg, sha256 } = loadToken2022Config(path.join(process.cwd(), TOKEN2022_CONFIG_PATH));
  const lockAt = lockedAt(readRulesLock(stateDir), cfg.version, sha256);
  const base = { version: cfg.version, configHash: sha256, lockedAt: lockAt, generatedAt: new Date().toISOString(), source: T22_SOURCE };
  const write = (body: T22File) => {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(body) + '\n');
  };
  if (!lockAt) {
    console.log(`token-2022 scan ${cfg.version}: rules not locked on devnet yet — nothing applied`);
    write({ ...base, tokens: {}, note: 'rules not locked on devnet yet' });
    return 0;
  }
  const radar = readJson<{ tokens?: { mint: string }[] }>(radarFile);
  const mints = [...new Set((radar?.tokens ?? []).map((t) => t.mint).filter((m) => typeof m === 'string'))];
  const conn = getConnection('mainnet-beta', process.env.SOLANA_MAINNET_RPC_URL || undefined);
  const read: ReadAccounts = async (chunk) => {
    const res = await conn.getMultipleParsedAccounts(chunk.map((m) => new PublicKey(m)));
    return res.value.map((v) => (v ? { owner: v.owner.toBase58(), data: v.data } : null));
  };
  // Backtest comparison: the same read over every mint in the flag log, so
  // the PR and the page can say how many past flags this scan would block.
  const flagDir = path.join(stateDir, 'flags');
  const flagMints = new Set<string>();
  try {
    for (const f of fs.readdirSync(flagDir).filter((x) => x.endsWith('.jsonl'))) {
      for (const line of fs.readFileSync(path.join(flagDir, f), 'utf8').split('\n')) {
        try {
          const m = (JSON.parse(line) as { mint?: unknown }).mint;
          if (typeof m === 'string') flagMints.add(m);
        } catch {
          /* blank or partial line */
        }
      }
    }
  } catch {
    /* no flag log yet */
  }
  const all = [...new Set([...mints, ...flagMints])];
  const scans = await scanMints(all, read, { ...cfg, read: { ...cfg.read, maxMints: cfg.read.maxMints + flagMints.size } });
  const vals = mints.map((m) => scans[m]).filter(Boolean);
  const fv = [...flagMints].map((m) => scans[m]).filter(Boolean);
  const backtest = {
    flaggedMints: fv.length,
    token2022: fv.filter((v) => v.program === 'token2022').length,
    withTrap: fv.filter((v) => v.traps.length > 0).length,
    withFee: fv.filter((v) => v.fee).length,
    unreadable: fv.filter((v) => v.program === null).length,
  };
  const counts = {
    scanned: vals.length,
    token2022: vals.filter((v) => v.program === 'token2022').length,
    traps: vals.filter((v) => v.traps.length > 0).length,
    fees: vals.filter((v) => v.fee).length,
    unreadable: vals.filter((v) => v.program === null).length,
    backtest,
  };
  const t22only: Record<string, MintScan> = {};
  for (const m of mints) if (scans[m] && (scans[m].program === 'token2022' || scans[m].program === null)) t22only[m] = scans[m];
  write({ ...base, counts, tokens: t22only });
  if (radar && Array.isArray(radar.tokens)) {
    const n = applyToRadar(radar.tokens as Parameters<typeof applyToRadar>[0], scans);
    fs.writeFileSync(radarFile, JSON.stringify(radar) + '\n');
    console.log(`token-2022 scan ${cfg.version}: ${counts.scanned} mints, ${counts.token2022} Token-2022, ${n} with a trap, ${counts.fees} with a fee, ${counts.unreadable} unreadable; flag log: ${backtest.withTrap} of ${backtest.flaggedMints} past flags would be blocked`);
  }
  return 0;
}

if (require.main === module) {
  main().then((c) => process.exit(c), (e) => {
    console.error(`token-2022 scan failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(0);
  });
}
