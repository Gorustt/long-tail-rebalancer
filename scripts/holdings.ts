/**
 * Holdings status h1-v1: one collector step, at most hourly.
 *
 *   COINGECKO_API_KEY=… node dist/scripts/holdings.js [--stateDir state] [--out snapshot/holdings.json]
 *
 * Records one real wallet for the public site, where no server holds a
 * key: the first top trader (by profit, not a bot) of today's #1
 * trending Solana token who still holds it. Its tokens get their h1-v1
 * status, written to state/holdings/sample.json and appended to
 * state/holdings/statuses.jsonl (for a hit rate once 30 resolve).
 * Nothing runs until config/holdings.json's exact sha256 is in the
 * devnet rules lock. All data from the CoinGecko API.
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildClient, resolveClient } from '../src/intelligence/cli';
import { readRulesLock, lockedAt } from '../src/scoreboard/rules-lock';
import { HOLDINGS_CONFIG_PATH, SOLANA_ADDRESS_RE, loadHoldingsConfig, readWallet } from '../src/holdings/status';

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const out = path.resolve(arg('--out', 'snapshot/holdings.json'));
  const { cfg, sha256 } = loadHoldingsConfig(path.join(process.cwd(), HOLDINGS_CONFIG_PATH));
  const lock = readRulesLock(stateDir);
  const at = lockedAt(lock, cfg.version, sha256);
  const dir = path.join(stateDir, 'holdings');
  const sampleFile = path.join(dir, 'sample.json');
  const publish = (body: unknown) => {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(body) + '\n');
  };
  if (!at) {
    console.log(`holdings: ${cfg.version} waits for its devnet rules lock — nothing recorded`);
    publish({ version: cfg.version, waitingForLock: true });
    return 0;
  }
  let prev: { at?: string } | null = null;
  try {
    prev = JSON.parse(fs.readFileSync(sampleFile, 'utf8'));
  } catch {
    prev = null;
  }
  const lockInfo = { lockedAt: at, lockTx: lock[cfg.version].tx };
  if (prev?.at && Date.now() - Date.parse(prev.at) < 55 * 60_000) {
    publish({ ...prev, ...lockInfo, recorded: true });
    console.log('holdings: sample is under an hour old — kept');
    return 0;
  }
  const client = await resolveClient(buildClient());
  const tr = (await client.get('/onchain/networks/solana/trending_pools', { page: '1' })) as {
    data?: { relationships?: { base_token?: { data?: { id?: string } } } }[];
  };
  const id = tr?.data?.[0]?.relationships?.base_token?.data?.id;
  const mint = typeof id === 'string' && id.startsWith('solana_') ? id.slice(7) : null;
  if (!mint || !SOLANA_ADDRESS_RE.test(mint)) {
    console.log('holdings: no trending token — skipped');
    return 0;
  }
  const tt = (await client.get(`/onchain/networks/solana/tokens/${mint}/top_traders`, { include_address_label: 'false' })) as {
    data?: { attributes?: { traders?: Record<string, unknown>[] } };
  };
  const pick = (tt?.data?.attributes?.traders ?? []).find(
    (t) =>
      typeof t.address === 'string' &&
      SOLANA_ADDRESS_RE.test(t.address) &&
      Number(t.token_balance) > 0 &&
      Number(t.total_buy_count) + Number(t.total_sell_count) <= cfg.topTraders.botTradeCount,
  );
  if (!pick) {
    console.log('holdings: no human top trader still holds today\'s #1 — skipped');
    return 0;
  }
  const read = await readWallet(client, pick.address as string, cfg);
  const sample = { ...read, pickedFrom: { mint, why: "top trader of today's #1 trending token who still holds it" } };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(sampleFile, JSON.stringify(sample) + '\n');
  const log = read.holdings.map((h) =>
    JSON.stringify({ at: read.at, version: cfg.version, wallet: read.address, mint: h.mint, pool: h.pool, priceUsd: h.priceUsd, status: h.result.status }),
  );
  if (log.length) fs.appendFileSync(path.join(dir, 'statuses.jsonl'), log.join('\n') + '\n');
  publish({ ...sample, ...lockInfo, recorded: true });
  console.log(`holdings: ${read.holdings.length} tokens read, ${read.callCount} CoinGecko calls`);
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => {
      process.exitCode = c;
    },
    (e) => {
      console.log(`holdings: failed (${e instanceof Error ? e.message.slice(0, 80) : 'error'})`);
      process.exitCode = 0;
    },
  );
}
