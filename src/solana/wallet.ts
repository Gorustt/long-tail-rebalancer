/**
 * Solana wallet reads + keypair loading. Devnet by default; the keypair
 * is a throwaway devnet keypair funded from the faucet. Mainnet is never
 * touched unless LIVE_MAINNET=1 is set explicitly (out of scope for the
 * demo; the approved $2–5 mainnet micro-swap is a separate, explicitly
 * approved step).
 */
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import bs58 from 'bs58';
import { logWarnLine } from '../agent/log';

export const USDC_MINT_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU'; // USDC devnet
export const USDC_MINT_MAINNET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/** Small retry helper for RPC reads (transient failures only). */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseDelayMs = 1000): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      // -32602 (invalid params) is deterministic — retrying never helps,
      // it only burns the cycle budget (seen live: 3x retry of an
      // unpackable-mint error cost ~50s on devnet RPC latency).
      if ((err as { code?: number }).code === -32602) throw err;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, baseDelayMs * (i + 1)));
    }
  }
  throw lastErr;
}

/** True when the RPC refused a call because a mint address does not unpack as a token mint on this cluster. */
function isMintUnpackable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('could not be unpacked');
}

export async function getSolBalance(connection: Connection, owner: PublicKey): Promise<number> {
  const lamports = await withRetry(() => connection.getBalance(owner));
  return lamports / LAMPORTS_PER_SOL;
}

export async function getSplBalance(
  connection: Connection,
  owner: PublicKey,
  mint: string,
  cluster?: string,
): Promise<number> {
  let resp: Awaited<ReturnType<Connection['getParsedTokenAccountsByOwner']>>;
  try {
    resp = await withRetry(() =>
      connection.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(mint) }),
    );
  } catch (err) {
    if (isMintUnpackable(err)) {
      // The mint address does not unpack as a token mint on this cluster.
      // Verified live on devnet 2026-12-01: the mainnet JUP mint address is
      // a plain system account there (owner 1111…, 0 data bytes) — JUP
      // simply cannot be held on devnet, so no token accounts for it can
      // exist and the balance is provably 0. That is a live-RPC verdict,
      // not an assumption — but it is only safe to apply on devnet. On
      // mainnet a broken mint is a configuration emergency: fail loudly
      // instead of ever treating a holding as 0.
      if (cluster === 'devnet') {
        logWarnLine(
          `[wallet] Mint ${mint} is not a valid token mint on devnet — ` +
            `no tokens of it can be held there; balance treated as 0.`,
        );
        return 0;
      }
      throw new Error(
        `Mint ${mint} could not be unpacked on ${cluster ?? 'unknown cluster'} — refusing to treat holdings as 0 on mainnet`,
      );
    }
    throw err;
  }
  let total = 0;
  for (const { account } of resp.value) {
    const info = account.data.parsed.info.tokenAmount;
    total += Number(info.uiAmount ?? 0);
  }
  return total;
}

/**
 * Load the keypair from WALLET_SECRET_KEY (base58 string or JSON array
 * of 64 bytes). Returns null when unset — callers must fail loudly in
 * that case, never fall back to mock data. Throws when set but invalid.
 */
export function loadKeypairFromEnv(): Keypair | null {
  const raw = process.env.WALLET_SECRET_KEY;
  if (!raw || raw.trim() === '') return null;
  try {
    const bytes = raw.trim().startsWith('[')
      ? Uint8Array.from(JSON.parse(raw) as number[])
      : bs58.decode(raw.trim());
    return Keypair.fromSecretKey(bytes);
  } catch {
    throw new Error('WALLET_SECRET_KEY is set but could not be parsed (expected base58 or a JSON array of 64 bytes).');
  }
}

export function getConnection(cluster: string, rpcUrl?: string): Connection {
  const url =
    rpcUrl || (cluster === 'mainnet-beta' ? 'https://api.mainnet-beta.solana.com' : 'https://api.devnet.solana.com');
  return new Connection(url, 'confirmed');
}

export function clusterGuard(): void {
  if (process.env.SOLANA_CLUSTER === 'mainnet-beta' && process.env.LIVE_MAINNET !== '1') {
    throw new Error('Mainnet blocked: set LIVE_MAINNET=1 explicitly to allow mainnet (not for the demo).');
  }
}
