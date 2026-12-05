/**
 * Anchor the public watch log tip on Solana DEVNET.
 *
 *   SOLANA_RPC_URL=<devnet RPC> DEVNET_KEYPAIR_PATH=<file outside the repo> \
 *     node dist/src/watch/anchor-cli.js [stateDir]
 *
 * Exits 0 when nothing is due or no keypair is configured.
 */
import * as path from 'path';
import { Connection } from '@solana/web3.js';
import { loadDevnetKeypair } from '../decision/memo';
import { loadWatchConfig } from './rules';
import { anchorWatchLog } from './anchor';

async function main(): Promise<number> {
  const rpc = process.env.SOLANA_RPC_URL;
  if (!rpc || !/devnet/.test(rpc)) {
    console.error('watch anchor: SOLANA_RPC_URL must be a devnet RPC');
    return 2;
  }
  const stateDir = path.resolve(process.argv[2] ?? 'state');
  let keypair;
  try {
    keypair = loadDevnetKeypair(process.env.DEVNET_KEYPAIR_PATH, process.cwd());
  } catch (e) {
    console.log(`watch anchor: no usable devnet keypair (${e instanceof Error ? e.message : String(e)}) — skipped`);
    return 0;
  }
  const cfg = loadWatchConfig(path.join(process.cwd(), 'config', 'watch.json'));
  const row = await anchorWatchLog(
    new Connection(rpc, 'confirmed'),
    keypair,
    path.join(stateDir, 'watch'),
    { version: cfg.config.version, hash: cfg.hash },
    Date.now(),
  );
  if (row === null) console.log('watch anchor: nothing new to anchor');
  else console.log(`watch anchor: tip ${row.tipHash.slice(0, 16)}… ${row.status}${row.memoTx ? ` tx ${row.memoTx}` : ''}`);
  return 0;
}

main().then((c) => {
  process.exitCode = c;
});
