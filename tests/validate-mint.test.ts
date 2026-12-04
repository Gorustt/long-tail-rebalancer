/**
 * Guardian AI v2 — mint validation tests (P0 Stage A1).
 *
 * Baseline: Technical Specification v1.4 §3.2 (AD-02, AD-31) and P0
 * Implementation Plan v1.1 (Stage A1).
 *
 * All RPC access goes through a fake AccountInfoReader — no network
 * is touched. Proven here: all five validation outcomes, the rule
 * order, cluster keying for POOL_ADDRESS, mint parsing (SPL Token
 * exactly 82 bytes; Token-2022 at least 82 bytes; layout checks),
 * and fail-closed behavior for unknown programs and unparsable data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, PublicKey, type AccountInfo } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '../src/analysis/allowlist';
import { parsesAsMint, validateMint, type AccountInfoReader } from '../src/analysis/validate';

const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const RAYDIUM_AMM_V4_MAINNET = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';
const ORCA_WHIRLPOOL = 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc';

/** Build a valid 82-byte SPL Token mint account body. */
function validMintData(): Buffer {
  const data = Buffer.alloc(82);
  data.writeUInt32LE(1, 0); // mintAuthority = Some
  data.writeBigUInt64LE(1_000_000n, 36); // supply
  data[44] = 6; // decimals
  data[45] = 1; // isInitialized
  data.writeUInt32LE(0, 46); // freezeAuthority = None
  return data;
}

function account(owner: string, data: Buffer): AccountInfo<Buffer> {
  return {
    executable: false,
    lamports: 1,
    owner: new PublicKey(owner),
    data,
    rentEpoch: 0,
  };
}

/** Fake RPC reader: canned accounts by address, optional throw. */
function fakeConnection(
  accounts: Map<string, AccountInfo<Buffer> | null>,
  throwErr?: Error,
): { reader: AccountInfoReader; calls: string[] } {
  const calls: string[] = [];
  const reader: AccountInfoReader = {
    getAccountInfo: async (pubkey: PublicKey) => {
      calls.push(pubkey.toBase58());
      if (throwErr) throw throwErr;
      return accounts.get(pubkey.toBase58()) ?? null;
    },
  };
  return { reader, calls };
}

test('validateMint: invalid base58 address → INVALID_ADDRESS (RPC never called)', async () => {
  const { reader, calls } = fakeConnection(new Map());
  assert.equal(await validateMint('not-an-address', 'mainnet-beta', reader), 'INVALID_ADDRESS');
  assert.equal(calls.length, 0);
});

test('validateMint: RPC failure → RPC_UNAVAILABLE', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const { reader } = fakeConnection(new Map(), new Error('simulated RPC outage'));
  assert.equal(await validateMint(addr, 'mainnet-beta', reader), 'RPC_UNAVAILABLE');
});

test('validateMint: account does not exist → NOT_A_MINT', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const { reader } = fakeConnection(new Map([[addr, null]]));
  assert.equal(await validateMint(addr, 'mainnet-beta', reader), 'NOT_A_MINT');
});

test('validateMint: SPL Token owner + valid 82-byte mint → VALID_MINT', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const { reader } = fakeConnection(new Map([[addr, account(TOKEN_PROGRAM_ID, validMintData())]]));
  assert.equal(await validateMint(addr, 'mainnet-beta', reader), 'VALID_MINT');
});

test('validateMint: Token-2022 owner + valid 82-byte mint → VALID_MINT', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const { reader } = fakeConnection(new Map([[addr, account(TOKEN_2022_PROGRAM_ID, validMintData())]]));
  assert.equal(await validateMint(addr, 'mainnet-beta', reader), 'VALID_MINT');
});

test('validateMint: Token-2022 owner + mint with extensions (82+ bytes) → VALID_MINT', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const extended = Buffer.concat([validMintData(), Buffer.alloc(20, 0x01)]);
  const { reader } = fakeConnection(new Map([[addr, account(TOKEN_2022_PROGRAM_ID, extended)]]));
  assert.equal(await validateMint(addr, 'mainnet-beta', reader), 'VALID_MINT');
});

test('validateMint: SPL Token owner + 165-byte token-account data → NOT_A_MINT', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const { reader } = fakeConnection(new Map([[addr, account(TOKEN_PROGRAM_ID, Buffer.alloc(165, 0xab))]]));
  assert.equal(await validateMint(addr, 'mainnet-beta', reader), 'NOT_A_MINT');
});

test('validateMint: SPL Token owner + bad isInitialized byte → NOT_A_MINT', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const data = validMintData();
  data[45] = 2; // isInitialized must be 0 or 1
  const { reader } = fakeConnection(new Map([[addr, account(TOKEN_PROGRAM_ID, data)]]));
  assert.equal(await validateMint(addr, 'mainnet-beta', reader), 'NOT_A_MINT');
});

test('validateMint: SPL Token owner + short data → NOT_A_MINT', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const { reader } = fakeConnection(new Map([[addr, account(TOKEN_PROGRAM_ID, Buffer.alloc(10))]]));
  assert.equal(await validateMint(addr, 'mainnet-beta', reader), 'NOT_A_MINT');
});

test('validateMint: allowlisted program owner on its cluster → POOL_ADDRESS', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const { reader } = fakeConnection(new Map([[addr, account(RAYDIUM_AMM_V4_MAINNET, Buffer.alloc(100, 0x01))]]));
  assert.equal(await validateMint(addr, 'mainnet-beta', reader), 'POOL_ADDRESS');
});

test('validateMint: allowlisted program owner on the wrong cluster → NOT_A_MINT', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const { reader } = fakeConnection(new Map([[addr, account(RAYDIUM_AMM_V4_MAINNET, Buffer.alloc(100, 0x01))]]));
  assert.equal(await validateMint(addr, 'devnet', reader), 'NOT_A_MINT');
});

test('validateMint: both-cluster program owner matches on devnet → POOL_ADDRESS', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const { reader } = fakeConnection(new Map([[addr, account(ORCA_WHIRLPOOL, Buffer.alloc(100, 0x01))]]));
  assert.equal(await validateMint(addr, 'devnet', reader), 'POOL_ADDRESS');
});

test('validateMint: unknown program owner → NOT_A_MINT (never a pool)', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const unknownOwner = Keypair.generate().publicKey.toBase58();
  const { reader } = fakeConnection(new Map([[addr, account(unknownOwner, Buffer.alloc(100, 0x01))]]));
  assert.equal(await validateMint(addr, 'mainnet-beta', reader), 'NOT_A_MINT');
});

test('validateMint: system program owner with no data → NOT_A_MINT', async () => {
  const addr = Keypair.generate().publicKey.toBase58();
  const { reader } = fakeConnection(new Map([[addr, account(SYSTEM_PROGRAM_ID, Buffer.alloc(0))]]));
  assert.equal(await validateMint(addr, 'mainnet-beta', reader), 'NOT_A_MINT');
});

test('parsesAsMint: SPL Token requires exactly 82 bytes; Token-2022 allows extensions', () => {
  assert.equal(parsesAsMint(validMintData(), TOKEN_PROGRAM_ID), true);
  assert.equal(parsesAsMint(Buffer.concat([validMintData(), Buffer.alloc(20)]), TOKEN_PROGRAM_ID), false);
  assert.equal(parsesAsMint(Buffer.concat([validMintData(), Buffer.alloc(20)]), TOKEN_2022_PROGRAM_ID), true);
  assert.equal(parsesAsMint(Buffer.alloc(10), TOKEN_2022_PROGRAM_ID), false);
  assert.equal(parsesAsMint(validMintData(), Keypair.generate().publicKey.toBase58()), false);
});
