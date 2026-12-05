/**
 * Pre-register the Guardian Watch rules on Solana DEVNET before a test:
 * one memo "guardian-watch-rules|<version>:<sha256 of config/watch.json>".
 * Anyone can then check that the rules a result came from were on
 * devnet before that result.
 *
 *   SOLANA_RPC_URL=<devnet RPC> DEVNET_KEYPAIR_PATH=<file outside the repo> \
 *     node dist/src/watch/register-cli.js
 *
 * Exits 0 without sending when no devnet keypair is configured.
 */
import * as path from 'path';
import { Connection } from '@solana/web3.js';
import { loadDevnetKeypair, sendMemo } from '../decision/memo';
import { loadWatchConfig } from './rules';

export function rulesMemoText(version: string, hash: string): string {
  return `guardian-watch-rules|${version}:${hash}`;
}

async function main(): Promise<number> {
  const rpc = process.env.SOLANA_RPC_URL;
  if (!rpc || !/devnet/.test(rpc)) {
    console.error('watch rules memo: SOLANA_RPC_URL must be a devnet RPC');
    return 2;
  }
  const cfg = loadWatchConfig(path.join(process.cwd(), 'config', 'watch.json'));
  const memo = rulesMemoText(cfg.config.version, cfg.hash);
  let keypair;
  try {
    keypair = loadDevnetKeypair(process.env.DEVNET_KEYPAIR_PATH, process.cwd());
  } catch {
    console.log(`watch rules memo: no devnet keypair — not sent (${memo})`);
    return 0;
  }
  try {
    const tx = await sendMemo(new Connection(rpc, 'confirmed'), keypair, memo);
    console.log(`watch rules memo: ${memo} tx ${tx}`);
  } catch (e) {
    console.log(`watch rules memo: send failed (${e instanceof Error ? e.message.slice(0, 80) : 'error'})`);
  }
  return 0;
}

if (require.main === module) {
  main().then((c) => {
    process.exitCode = c;
  });
}
