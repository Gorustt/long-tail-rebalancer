/**
 * Live execution context.
 *
 * Two live modes, one rule — never decide on mock data:
 *  - SIGNING mode: WALLET_SECRET_KEY (devnet throwaway keypair). The
 *    loop can read balances AND (only when EXECUTION_MODE=live) sign.
 *  - READ-ONLY mode (Tahap 0B): WALLET_PUBLIC_KEY — a bare public
 *    address. Balances are read from RPC; there is no signer, and the
 *    loop FORCES dry-run (see effectiveExecutionMode). No transaction
 *    can be signed or sent from this mode.
 *
 * Without either env var (and without --mock) the loop REFUSES to run
 * rather than silently falling back to the mock portfolio. --mock is
 * the only mode that uses mock data, by explicit request.
 *
 * Mainnet stays blocked by clusterGuard() unless LIVE_MAINNET=1 — the
 * approved $2–5 mainnet micro-swap is a separate, explicitly approved
 * step and is never triggered by the cron loop on its own.
 */
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { clusterGuard, getConnection, loadKeypairFromEnv } from '../solana/wallet';

export interface LiveContext {
  connection: Connection;
  /** Set in signing mode only. Absent in read-only mode — no signer exists. */
  keypair?: Keypair;
  /** The wallet address balances are read for. Always set in live modes. */
  publicKey: PublicKey;
  /** True when balances come from a public address with no signer. */
  readOnly: boolean;
}

/**
 * Parse WALLET_PUBLIC_KEY (a base58 Solana address). Returns null when
 * unset. THROWS on an invalid address — an invalid public key is a
 * fail-safe abort, never a silent zero balance or a fallback address.
 */
export function loadPublicKeyFromEnv(): PublicKey | null {
  const raw = process.env.WALLET_PUBLIC_KEY;
  if (!raw || raw.trim() === '') return null;
  try {
    return new PublicKey(raw.trim());
  } catch {
    throw new Error(
      'WALLET_PUBLIC_KEY is set but is not a valid Solana address — refusing to run (fail-safe). ' +
        'Provide a valid base58 public address, or unset it.',
    );
  }
}

/**
 * Jupiter Swap API V2 key (D-P0-2, Free Tier). Returns undefined when
 * unset — the Guardian then runs keyless (0.5 RPS). Never throws on
 * unset, and the value is NEVER logged or printed anywhere.
 */
export function loadJupiterApiKeyFromEnv(): string | undefined {
  const raw = process.env.JUPITER_API_KEY;
  if (!raw || raw.trim() === '') return undefined;
  return raw.trim();
}

/**
 * Read-only mode can never execute: force dry-run even when
 * EXECUTION_MODE=live was requested. Signing mode honours the
 * requested mode (dry-run default; live only when explicitly set).
 * Mock mode (null context) also honours the requested mode.
 */
export function effectiveExecutionMode(
  ctx: LiveContext | null,
  requested: 'dry-run' | 'live',
): 'dry-run' | 'live' {
  return ctx?.readOnly ? 'dry-run' : requested;
}

/**
 * Returns null in --mock mode (no wallet needed). In every other mode
 * returns a Connection + wallet address, or throws when no wallet is
 * configured. Throws — never returns a mock substitute.
 *
 * Precedence (fail-safe on ambiguity): setting BOTH WALLET_PUBLIC_KEY
 * and WALLET_SECRET_KEY throws — the loop refuses to guess which
 * wallet to read.
 */
export function resolveLiveContext(opts: { mock: boolean; cluster: string; rpcUrl?: string }): LiveContext | null {
  if (opts.mock) return null;
  clusterGuard();
  const publicKey = loadPublicKeyFromEnv();
  const secretSet = !!process.env.WALLET_SECRET_KEY && process.env.WALLET_SECRET_KEY.trim() !== '';
  if (publicKey && secretSet) {
    throw new Error(
      'Both WALLET_PUBLIC_KEY and WALLET_SECRET_KEY are set — ambiguous which wallet to read. ' +
        'Unset one of them and retry.',
    );
  }
  if (publicKey) {
    return { connection: getConnection(opts.cluster, opts.rpcUrl), publicKey, readOnly: true };
  }
  const keypair = loadKeypairFromEnv();
  if (!keypair) {
    throw new Error(
      'No WALLET_PUBLIC_KEY or WALLET_SECRET_KEY configured. Live decisions need a wallet address ' +
        'to read real balances — refusing to fall back to mock holdings. Set WALLET_PUBLIC_KEY ' +
        'to a public address (read-only, no signer) or WALLET_SECRET_KEY to a throwaway devnet ' +
        'keypair, or run with --mock for a deterministic demo run.',
    );
  }
  return { connection: getConnection(opts.cluster, opts.rpcUrl), keypair, publicKey: keypair.publicKey, readOnly: false };
}
