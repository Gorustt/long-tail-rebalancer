/**
 * Guardian Radar pool-state parsing (P2) — pure functions, no I/O.
 *
 * Pool layouts are read from the on-chain account data of each DEX program.
 * Every offset below was verified against a live pool (see the audit notes);
 * anything still unverified returns `unknown` instead of guessing.
 *
 * Verified layouts:
 *  - Raydium CPMM (program CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C):
 *    637-byte PoolState. lp_mint @136, token_0_mint @168, token_1_mint @200,
 *    pool_creator @40, status @329, lp_supply @333. Verified on SI pool
 *    B4VFURUHHzyt8YzBGBV9jiarBvjh1EbMAbRNBnNqaxUD (2026-12-05): token_1_mint
 *    parsed exactly to the SI mint; lp_supply 953,996,354,715 vs LP mint
 *    supply 953,996,354,615 (exactly +100, as the Raydium docs state).
 *  - Raydium AMM v4 (program 675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8):
 *    752-byte LIQUIDITY_STATE_LAYOUT_V4. lp_mint @464, base_mint @400,
 *    quote_mint @432 (docs; used by the repo's Jupiter path).
 *  - PumpSwap (program pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA):
 *    Borsh Pool after the 8-byte discriminator. index @9 (u16; 0 =
 *    canonical migrated pool), creator @11, base_mint @43, quote_mint @75,
 *    lp_mint @107, lp_supply @203 (u64), coin_creator @211. Verified on
 *    mihao pool Ho1aSG6WGH1FfXdEHrK2f4Ggt1Hoxo9s5jcLMDqeyeBz (2026-12-05):
 *    base_mint parsed exactly to the mihao mint; index 0; LP mint supply
 *    is 0 while lp_supply is 4,193,388,314,922 — the initial LP was
 *    burned, verified onchain, not assumed.
 *  - Meteora DLMM (program LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo):
 *    `LbPair`, 904 bytes (IDL v0.12.0). token_x_mint @88, token_y_mint
 *    @120, bin_step u16 @80, status u8 @82, creator @848. NO lp_mint and
 *    NO lp_supply — liquidity lives in BinArrays. Verified on
 *    zxTpi4BtaWX3mgdAPoezkMD1hxx8CdeCfrqXMWvSCLX (token_x = base mint,
 *    bin_step 20, status 0) and 5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6
 *    (SOL/USDC, bin_step 4, status 0). Do NOT run an LP-holder check on
 *    DLMM pools.
 *  - Meteora DAMM v2 (program cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG):
 *    `Pool`, 1112 bytes (IDL v0.2.5). token_a_mint @168, token_b_mint
 *    @200, pool_status u8 @481 (0 = Enable), permanent_lock_liquidity
 *    u128 @552, creator @648. NO lp_mint — NFT positions instead; the
 *    lock signal is `permanent_lock_liquidity`. Verified on
 *    BnztueWcXv93mgW7yJe8WYpnCxpz34nujPhfjQT6SLu1 (MET/USDC, status 0,
 *    permanent_lock_liquidity nonzero).
 *  - Meteora DAMM v1 (program Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB):
 *    `Pool` (IDL v0.5.7). lp_mint @8, token_a_mint @40, token_b_mint @72,
 *    enabled bool @233, total_locked_lp u64 @395, lp_mint_supply u64
 *    @532. Offsets <= 532 verified on
 *    11Uvgm51udrCeXvbpsNzvWC75omr7uG4ETrwTsCaRbg (lp_mint_supply
 *    33,909,344,673 == onchain LP mint supply exactly; total_locked_lp
 *    33,909,344,672, ~100% locked). Account observed 952 bytes vs 925
 *    computed from the IDL — the tail (offsets 540+) is UNVERIFIED.
 *
 * Not yet verified (layout research 2026-12-05, see
 * ~/workspace/long-tail/pumpswap-meteora-layout-2026-12-05.md):
 *  - Meteora DAMM v2 `Position` layout (IDL-only, 408 bytes).
 *  - DAMM v1 tail (offsets 540-952): the observed account is 952 bytes
 *    vs 925 computed from IDL v0.5.7 — offsets <= 532 are verified, the
 *    tail is not.
 *  - DLMM `status` @82 enum semantics beyond "0 observed on tradeable
 *    pools"; DAMM v1 `enabled` semantics beyond the observed value.
 *  - Non-canonical PumpSwap pools (index != 0): the LP-burn verdict
 *    covers canonical migrated pools only.
 *  - Meteora DBC program id (docs only, not verified onchain).
 *  - Bonding-curve phase: the PRIMARY rule is CoinGecko
 *    `launchpad_details.completed == false` (graduation < 100%) on the
 *    token response — verified both ways (LaBRADOR 7.09% not completed;
 *    ANSEM 100% completed, destination = the verified PumpSwap pool).
 *    Secondary signals: dex id "pump-fun" with reserve > 0 and no
 *    migrated pool; a pool account owned by the pump program itself
 *    (206-byte bonding-curve account, not an AMM pool).
 */

import bs58 from 'bs58';

export type PoolKind =
  | 'raydium-cpmm'
  | 'raydium-amm-v4'
  | 'pumpswap'
  | 'meteora-damm'
  | 'meteora-damm-v2'
  | 'meteora-dlmm'
  | 'bonding-curve'
  | 'unknown';

export const RAYDIUM_CPMM_PROGRAM = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
export const RAYDIUM_AMM_V4_PROGRAM = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';
export const PUMPSWAP_PROGRAM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
export const METEORA_DLMM_PROGRAM = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
export const METEORA_DAMM_V2_PROGRAM = 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG';
export const METEORA_DAMM_V1_PROGRAM = 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB';
/** Pump program (bonding curve) — a pool account owned by it is a bonding-curve account, not an AMM pool. */
export const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
/** CPMM global LP-mint authority PDA (shared by all CPMM pools). */
export const RAYDIUM_CPMM_AUTHORITY = 'GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL';
/** Raydium AMM v4 vault authority (owns the base/quote vault token accounts). */
export const RAYDIUM_AMM_V4_AUTHORITY = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';
/** SPL Token program (a holder address equal to it is a program account, never a real holder). */
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const PUMP_FUN_DEX_ID = 'pump-fun';
/** Meteora DBC (Dynamic Bonding Curve) dex id — owner rule (2026-12-05): DBC tokens are treated as bonding-curve phase, like pump-fun. */
export const METEORA_DBC_DEX_ID = 'meteora-dbc';

/** Minimum account lengths the parsers accept (longer accounts read their known prefix). */
export const CPMM_POOL_STATE_LEN = 637;
export const AMM_V4_POOL_STATE_LEN = 752;
export const PUMPSWAP_POOL_LEN = 245;
export const DLMM_PAIR_LEN = 904;
export const DAMM_V2_POOL_LEN = 1112;
/** DAMM v1: only offsets <= 532 are verified (account observed 952 bytes vs 925 IDL-computed). */
export const DAMM_V1_VERIFIED_LEN = 540;

export class PoolStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PoolStateError';
  }
}

export interface ParsedPoolState {
  kind: Exclude<PoolKind, 'bonding-curve' | 'unknown'>;
  /** LP mint. null when the pool type has no LP mint (DLMM, DAMM v2). */
  lpMint: string | null;
  baseMint: string;
  quoteMint: string;
  /** Pool creator (CPMM/PumpSwap/DLMM/DAMM v2). null for AMM v4 and DAMM v1 (no creator field). */
  creator: string | null;
  /** Internal LP total from the pool state. null for AMM v4, DLMM, DAMM v2. */
  lpSupply: bigint | null;
  /** CPMM status bitmask / DLMM status / DAMM v2 pool_status (0 = Enable) / DAMM v1 enabled (1/0). null otherwise. */
  status: number | null;
  /** PumpSwap canonical pool (index 0, created by migrate). null otherwise. */
  canonical: boolean | null;
  /** DAMM v2 permanent_lock_liquidity (u128). null otherwise. */
  permanentLockLiquidity: bigint | null;
  /** DAMM v1 total_locked_lp. null otherwise. */
  totalLockedLp: bigint | null;
  /** DAMM v1 lp_mint_supply (compare with totalLockedLp). null otherwise. */
  lpMintSupply: bigint | null;
  /**
   * Pool token-vault addresses (the token accounts holding the pool's
   * reserves). Only populated where the offsets are verified onchain:
   * CPMM vault0 @72, vault1 @104 (verified live 2026-12-05 on a CPMM
   * pool). Empty for other kinds — their vault offsets are
   * unverified, so they are NOT guessed (data unavailable).
   */
  vaults: string[];
}

/** CoinGecko token `launchpad_details` (primary bonding-curve rule). */
export interface LaunchpadDetails {
  completed?: boolean | null;
  graduation_percentage?: number | null;
  migrated_destination_pool_address?: string | null;
}

/**
 * Primary bonding-curve rule (verified 2026-12-05, both directions):
 * `launchpad_details.completed == false` (graduation < 100%) means the
 * token is still on the bonding curve. Absent/null details mean the token
 * is not a launchpad token — NOT a bonding-curve token.
 */
export function isBondingCurvePhase(details: LaunchpadDetails | null | undefined): boolean {
  if (!details) return false;
  if (typeof details.completed === 'boolean') return details.completed === false;
  if (typeof details.graduation_percentage === 'number') return details.graduation_percentage < 100;
  return false;
}

/**
 * Map a pool account's owner program (and, as a secondary signal, the
 * CoinGecko dex id) to its kind. Unknown programs map to 'unknown' —
 * the radar must label them "data unavailable", never guess a layout.
 * The bonding-curve primary rule is `isBondingCurvePhase` on the token
 * response; the dex-id and pump-program mappings below are secondary
 * signals for pool-level detection.
 */
export function detectPoolKind(ownerProgramId: string | null, dexId: string | null = null): PoolKind {
  if (dexId === PUMP_FUN_DEX_ID || dexId === METEORA_DBC_DEX_ID) return 'bonding-curve';
  switch (ownerProgramId) {
    case RAYDIUM_CPMM_PROGRAM:
      return 'raydium-cpmm';
    case RAYDIUM_AMM_V4_PROGRAM:
      return 'raydium-amm-v4';
    case PUMPSWAP_PROGRAM:
      return 'pumpswap';
    case METEORA_DLMM_PROGRAM:
      return 'meteora-dlmm';
    case METEORA_DAMM_V2_PROGRAM:
      return 'meteora-damm-v2';
    case METEORA_DAMM_V1_PROGRAM:
      return 'meteora-damm';
    case PUMP_PROGRAM:
      return 'bonding-curve';
    default:
      return 'unknown';
  }
}

function readPubkey(data: Buffer, offset: number): string {
  return bs58.encode(data.subarray(offset, offset + 32));
}

function need(data: Buffer, len: number, kind: string): void {
  if (data.length < len) {
    throw new PoolStateError(`${kind} pool state too short: ${data.length} bytes, need >= ${len}`);
  }
}

export function parseCpmmPoolState(data: Buffer): ParsedPoolState {
  need(data, CPMM_POOL_STATE_LEN, 'raydium-cpmm');
  return {
    kind: 'raydium-cpmm',
    lpMint: readPubkey(data, 136),
    baseMint: readPubkey(data, 168),
    quoteMint: readPubkey(data, 200),
    creator: readPubkey(data, 40),
    lpSupply: data.readBigUInt64LE(333),
    status: data.readUInt8(329),
    canonical: null,
    permanentLockLiquidity: null,
    totalLockedLp: null,
    lpMintSupply: null,
    // Token vaults: disc 8 + ammConfig 32 + creator 32 = 72 (vault0),
    // vault1 @104. Verified live 2026-12-05 on BB84's CPMM pool.
    vaults: [readPubkey(data, 72), readPubkey(data, 104)],
  };
}

export function parseAmmV4PoolState(data: Buffer): ParsedPoolState {
  need(data, AMM_V4_POOL_STATE_LEN, 'raydium-amm-v4');
  return {
    kind: 'raydium-amm-v4',
    lpMint: readPubkey(data, 464),
    baseMint: readPubkey(data, 400),
    quoteMint: readPubkey(data, 432),
    creator: null,
    lpSupply: null,
    status: null,
    canonical: null,
    permanentLockLiquidity: null,
    totalLockedLp: null,
    lpMintSupply: null,
    vaults: [], // vault offsets unverified for this kind — not guessed
  };
}

export function parsePumpSwapPoolState(data: Buffer): ParsedPoolState {
  need(data, PUMPSWAP_POOL_LEN, 'pumpswap');
  return {
    kind: 'pumpswap',
    lpMint: readPubkey(data, 107),
    baseMint: readPubkey(data, 43),
    quoteMint: readPubkey(data, 75),
    creator: readPubkey(data, 11),
    lpSupply: data.readBigUInt64LE(203),
    status: null,
    canonical: data.readUInt16LE(9) === 0,
    permanentLockLiquidity: null,
    totalLockedLp: null,
    lpMintSupply: null,
    vaults: [], // vault offsets unverified for this kind — not guessed
  };
}

function readU128LE(data: Buffer, offset: number): bigint {
  const lo = data.readBigUInt64LE(offset);
  const hi = data.readBigUInt64LE(offset + 8);
  return (hi << 64n) | lo;
}

export function parseDlmmPairState(data: Buffer): ParsedPoolState {
  need(data, DLMM_PAIR_LEN, 'meteora-dlmm');
  return {
    kind: 'meteora-dlmm',
    lpMint: null, // DLMM has no LP mint — liquidity lives in BinArrays.
    baseMint: readPubkey(data, 88),
    quoteMint: readPubkey(data, 120),
    creator: readPubkey(data, 848),
    lpSupply: null,
    status: data.readUInt8(82),
    canonical: null,
    permanentLockLiquidity: null,
    totalLockedLp: null,
    lpMintSupply: null,
    vaults: [], // vault offsets unverified for this kind — not guessed
  };
}

export function parseDammV2PoolState(data: Buffer): ParsedPoolState {
  need(data, DAMM_V2_POOL_LEN, 'meteora-damm-v2');
  return {
    kind: 'meteora-damm-v2',
    lpMint: null, // DAMM v2 has no LP mint — NFT positions instead.
    baseMint: readPubkey(data, 168),
    quoteMint: readPubkey(data, 200),
    creator: readPubkey(data, 648),
    lpSupply: null,
    status: data.readUInt8(481),
    canonical: null,
    permanentLockLiquidity: readU128LE(data, 552),
    totalLockedLp: null,
    lpMintSupply: null,
    vaults: [], // vault offsets unverified for this kind — not guessed
  };
}

export function parseDammV1PoolState(data: Buffer): ParsedPoolState {
  // Only offsets <= 532 are verified (see the header note on the tail discrepancy).
  need(data, DAMM_V1_VERIFIED_LEN, 'meteora-damm');
  return {
    kind: 'meteora-damm',
    lpMint: readPubkey(data, 8),
    baseMint: readPubkey(data, 40),
    quoteMint: readPubkey(data, 72),
    creator: null, // DAMM v1 pools are permissionless; no creator field.
    lpSupply: null,
    status: data.readUInt8(233),
    canonical: null,
    permanentLockLiquidity: null,
    totalLockedLp: data.readBigUInt64LE(395),
    lpMintSupply: data.readBigUInt64LE(532),
    vaults: [], // vault offsets unverified for this kind — not guessed
  };
}

/** Parse a pool account by kind. 'bonding-curve' and 'unknown' have no pool state to parse. */
export function parsePoolState(kind: PoolKind, data: Buffer): ParsedPoolState {
  switch (kind) {
    case 'raydium-cpmm':
      return parseCpmmPoolState(data);
    case 'raydium-amm-v4':
      return parseAmmV4PoolState(data);
    case 'pumpswap':
      return parsePumpSwapPoolState(data);
    case 'meteora-dlmm':
      return parseDlmmPairState(data);
    case 'meteora-damm-v2':
      return parseDammV2PoolState(data);
    case 'meteora-damm':
      return parseDammV1PoolState(data);
    case 'bonding-curve':
      throw new PoolStateError('bonding-curve tokens have no AMM pool state');
    case 'unknown':
    default:
      throw new PoolStateError('unknown pool program — layout unverified, do not guess');
  }
}

export type LpBurnStatus = 'burned' | 'partial' | 'held' | 'unknown';

/**
 * LP burn/lock verdict from on-chain numbers only.
 *  - lpMintSupply 0 (while the pool records lpSupply > 0) = the initial LP
 *    was burned: nobody holds LP right now (verified on mihao's PumpSwap
 *    pool: supply 0 vs lp_supply 4,193,388,314,922).
 *  - lpMintSupply > 0 = someone holds LP; whether the creator holds it
 *    needs the LP top-holders check (a separate step).
 *  - Either input null = unknown (never assume).
 */
export function lpBurnStatus(lpMintSupply: bigint | null, lpSupply: bigint | null): LpBurnStatus {
  if (lpMintSupply === null || lpSupply === null) return 'unknown';
  if (lpMintSupply === 0n) return lpSupply > 0n ? 'burned' : 'unknown';
  if (lpMintSupply < lpSupply) return 'partial';
  return 'held';
}
