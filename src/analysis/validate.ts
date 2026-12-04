/**
 * Guardian AI v2 — mint-account validation (P0 Stage A1).
 *
 * Baseline: Technical Specification v1.4 §3.2 (AD-02, AD-31) and P0
 * Implementation Plan v1.1 (Stage A1).
 *
 * Classification rule, in order (v1.4 §3.2):
 * 1. The address is not a valid base58 public key → INVALID_ADDRESS.
 * 2. The RPC call fails → RPC_UNAVAILABLE.
 * 3. The account does not exist → NOT_A_MINT.
 * 4. The account exists, its owner is the SPL Token program or the
 *    Token-2022 program, and its data parses as a mint under that
 *    program → VALID_MINT.
 * 5. The account exists and its owner is a program in Allowlist v1
 *    for the current cluster → POOL_ADDRESS.
 * 6. The account exists and its owner is any other program, or its
 *    data does not parse as a mint → NOT_A_MINT.
 *
 * "Parses as a mint" (SPL Token mint layout, 82 bytes):
 * - SPL Token: data must be exactly 82 bytes.
 * - Token-2022: data must be at least 82 bytes (extensions may
 *   follow the 82-byte base mint).
 * - The 82-byte base must parse: mintAuthority option discriminant
 *   (bytes 0–3, u32 LE) is 0 or 1; isInitialized (byte 45) is 0 or 1;
 *   freezeAuthority option discriminant (bytes 46–49, u32 LE) is 0
 *   or 1. A token account (165 bytes, different layout) fails these
 *   checks with overwhelming probability, and fails the length check
 *   outright for SPL Token.
 *
 * This module never signs, never executes, never stores anything.
 * It reads one account via the Solana RPC (through getConnection +
 * withRetry) and returns an outcome; it never throws for a
 * classification outcome.
 */
import { PublicKey, type AccountInfo } from '@solana/web3.js';
import { getConnection, withRetry } from '../solana/wallet';
import { isAllowlisted, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from './allowlist';
import type { Cluster, ValidationOutcome } from './types';

/** Minimal RPC surface validateMint needs (Connection satisfies it). */
export interface AccountInfoReader {
  getAccountInfo(pubkey: PublicKey): Promise<AccountInfo<Buffer> | null>;
}

/** SPL Token mint account size in bytes (no extensions). */
export const SPL_MINT_SIZE = 82;

/** Byte offset of the isInitialized flag in the mint layout. */
const MINT_IS_INITIALIZED_OFFSET = 45;

/** Read a u32 little-endian option discriminant at the given offset. */
function optionDiscriminant(data: Buffer, offset: number): number {
  return data.readUInt32LE(offset);
}

/**
 * True when the account data parses as a mint under the given token
 * program. SPL Token requires exactly 82 bytes; Token-2022 requires
 * at least 82 bytes (extensions follow the base mint).
 */
export function parsesAsMint(data: Buffer, owner: string): boolean {
  if (owner === TOKEN_PROGRAM_ID) {
    if (data.length !== SPL_MINT_SIZE) return false;
  } else if (owner === TOKEN_2022_PROGRAM_ID) {
    if (data.length < SPL_MINT_SIZE) return false;
  } else {
    return false;
  }
  // Base mint layout checks (first 82 bytes).
  if (optionDiscriminant(data, 0) > 1) return false; // mintAuthority option
  if (data[MINT_IS_INITIALIZED_OFFSET] > 1) return false; // isInitialized
  if (optionDiscriminant(data, 46) > 1) return false; // freezeAuthority option
  return true;
}

/**
 * Validate a mint address against the Solana RPC.
 *
 * @param address  Candidate mint address (base58).
 * @param cluster  Cluster the account must be checked on.
 * @param connection  Optional RPC reader (defaults to getConnection).
 *   Tests pass a fake reader; no network is touched then.
 * @returns One of the five validation outcomes (never throws for a
 *   classification outcome).
 */
export async function validateMint(
  address: string,
  cluster: Cluster,
  connection?: AccountInfoReader,
): Promise<ValidationOutcome> {
  // Rule 1: must be a valid base58 public key.
  let pubkey: PublicKey;
  try {
    pubkey = new PublicKey(address);
  } catch {
    return 'INVALID_ADDRESS';
  }

  const reader: AccountInfoReader = connection ?? getConnection(cluster);

  // Rule 2: the RPC call fails → RPC_UNAVAILABLE.
  let info: AccountInfo<Buffer> | null;
  try {
    info = await withRetry(() => reader.getAccountInfo(pubkey));
  } catch {
    return 'RPC_UNAVAILABLE';
  }

  // Rule 3: the account does not exist → NOT_A_MINT.
  if (info === null) return 'NOT_A_MINT';

  const owner = info.owner.toBase58();

  // Rule 4: token program owner + data parses as a mint → VALID_MINT.
  if (owner === TOKEN_PROGRAM_ID || owner === TOKEN_2022_PROGRAM_ID) {
    return parsesAsMint(info.data, owner) ? 'VALID_MINT' : 'NOT_A_MINT';
  }

  // Rule 5: allowlisted AMM/DEX program for this cluster → POOL_ADDRESS.
  if (isAllowlisted(owner, cluster)) return 'POOL_ADDRESS';

  // Rule 6: any other program owner → NOT_A_MINT.
  return 'NOT_A_MINT';
}

/** Byte offset of the decimals field in the SPL mint layout. */
const MINT_DECIMALS_OFFSET = 44;

/**
 * Read the decimals of a mint account from the Solana RPC.
 *
 * @param address  Candidate mint address (base58).
 * @param cluster  Cluster the account must be checked on.
 * @param connection  Optional RPC reader (defaults to getConnection).
 *   Tests pass a fake reader; no network is touched then.
 * @returns The decimals byte (0..255), or null when the address is
 *   invalid, the account is missing, the account does not parse as
 *   a mint, or the RPC call fails. Never throws for a null outcome.
 */
export async function getMintDecimals(
  address: string,
  cluster: Cluster,
  connection?: AccountInfoReader,
): Promise<number | null> {
  let pubkey: PublicKey;
  try {
    pubkey = new PublicKey(address);
  } catch {
    return null;
  }
  const reader: AccountInfoReader = connection ?? getConnection(cluster);
  let info: AccountInfo<Buffer> | null;
  try {
    info = await reader.getAccountInfo(pubkey);
  } catch {
    return null;
  }
  if (info === null) return null;
  // parsesAsMint enforces the 82-byte layout, so the offset-44
  // decimals byte is inside the buffer by construction.
  if (!parsesAsMint(info.data, info.owner.toBase58())) return null;
  return info.data[MINT_DECIMALS_OFFSET];
}
