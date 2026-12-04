/**
 * P4 — hourly flag-log anchor CLI.
 *
 * Usage (from the repo root):
 *   SOLANA_RPC_URL=<devnet RPC> DEVNET_KEYPAIR_PATH=<keypair file outside the repo> \
 *     node dist/src/decision/anchor-cli.js [stateDir]
 *
 * Reads the tip hash of the flag-log hash chain, appends the
 * anchor row (state/flag-anchors/YYYY-MM-DD.jsonl), and — when
 * the devnet wallet is funded — sends the memo and drains any
 * older pending anchors plus the pending decision memos. With an
 * unfunded wallet (or no keypair configured) it still appends the
 * row and exits 0: the anchor waits in the queue, it is not an
 * error. Exit non-zero only on an unexpected failure (bad env,
 * unreadable state, devnet unreachable mid-send).
 *
 * The radar's mainnet RPC is never used here; this CLI only ever
 * talks to the devnet RPC in SOLANA_RPC_URL. No funds ever move:
 * the only transactions are hash memos (~5,000 lamports fee each).
 */
import { Connection } from '@solana/web3.js';
import * as path from 'path';
import {
  anchorFlagLog,
  drainPendingDecisionMemos,
  getDevnetBalance,
  loadDevnetKeypair,
} from './memo';

async function main(): Promise<number> {
  const devnetRpcUrl = process.env.SOLANA_RPC_URL;
  if (devnetRpcUrl === undefined || devnetRpcUrl.trim() === '') {
    console.error('anchor: SOLANA_RPC_URL is not set (devnet RPC required)');
    return 2;
  }
  const stateDir = process.argv[2] ?? path.join(process.cwd(), 'state');
  const repoRoot = process.cwd();
  const connection = new Connection(devnetRpcUrl, 'confirmed');
  let keypair = null;
  try {
    keypair = loadDevnetKeypair(process.env.DEVNET_KEYPAIR_PATH, repoRoot);
  } catch (e) {
    console.log(`anchor: no usable devnet keypair (${e instanceof Error ? e.message : String(e)}) — queueing only`);
  }
  const { row, sent, remaining } = await anchorFlagLog(connection, keypair, stateDir);
  let decisionSent = 0;
  let balance: number | null = null;
  if (keypair !== null) {
    balance = await getDevnetBalance(connection, keypair.publicKey);
    if (balance >= 10_000) {
      const drained = await drainPendingDecisionMemos(connection, keypair, stateDir);
      decisionSent = drained.sent.length;
    }
  }
  if (row === null) {
    console.log('anchor: flag log is empty — nothing to anchor');
  } else {
    console.log(
      `anchor: tip ${row.tipHash.slice(0, 16)}… ${row.proofStatus}${row.memoTx === null ? '' : ` tx ${row.memoTx}`} ` +
        `(anchors sent this run: ${sent}, pending anchors: ${remaining}, decision memos sent: ${decisionSent}, ` +
        `devnet balance: ${balance === null ? 'n/a' : `${balance} lamports`})`,
    );
  }
  return 0;
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}
