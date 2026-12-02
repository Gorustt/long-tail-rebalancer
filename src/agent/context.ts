/**
 * Live execution context.
 *
 * Non-mock runs need a real keypair to read real balances. Without one
 * the loop REFUSES to run rather than silently falling back to the mock
 * portfolio. --mock is the only mode that uses mock data, by explicit
 * request on the command line.
 *
 * Mainnet stays blocked by clusterGuard() unless LIVE_MAINNET=1 — the
 * approved $2–5 mainnet micro-swap is a separate, explicitly approved
 * step and is never triggered by the cron loop on its own.
 */
import { Connection, Keypair } from '@solana/web3.js';
import { clusterGuard, getConnection, loadKeypairFromEnv } from '../solana/wallet';

export interface LiveContext {
  connection: Connection;
  keypair: Keypair;
}

/**
 * Returns null in --mock mode (no wallet needed). In every other mode
 * returns a Connection + keypair, or throws when no keypair is
 * configured. Throws — never returns a mock substitute.
 */
export function resolveLiveContext(opts: { mock: boolean; cluster: string; rpcUrl?: string }): LiveContext | null {
  if (opts.mock) return null;
  clusterGuard();
  const keypair = loadKeypairFromEnv();
  if (!keypair) {
    throw new Error(
      'No WALLET_SECRET_KEY configured. Live decisions need a devnet keypair to read real balances — ' +
        'refusing to fall back to mock holdings. Set WALLET_SECRET_KEY to a throwaway devnet keypair, ' +
        'or run with --mock for a deterministic demo run.',
    );
  }
  return { connection: getConnection(opts.cluster, opts.rpcUrl), keypair };
}
