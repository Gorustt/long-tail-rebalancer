/**
 * Guardian Radar pool-state tests (P2-2).
 * Buffers are built from the live-verified layouts: the CPMM values are
 * the SI pool's real fields, the PumpSwap values are mihao's real pool
 * fields (both probed onchain 2026-12-05).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import {
  AMM_V4_POOL_STATE_LEN,
  CPMM_POOL_STATE_LEN,
  DAMM_V2_POOL_LEN,
  DLMM_PAIR_LEN,
  METEORA_DAMM_V1_PROGRAM,
  METEORA_DAMM_V2_PROGRAM,
  METEORA_DLMM_PROGRAM,
  PUMPSWAP_POOL_LEN,
  PUMPSWAP_PROGRAM,
  PUMP_PROGRAM,
  RAYDIUM_AMM_V4_PROGRAM,
  RAYDIUM_CPMM_PROGRAM,
  detectPoolKind,
  isBondingCurvePhase,
  lpBurnStatus,
  parseAmmV4PoolState,
  parseCpmmPoolState,
  parseDammV1PoolState,
  parseDammV2PoolState,
  parseDlmmPairState,
  parsePoolState,
  parsePumpSwapPoolState,
  PoolStateError,
} from '../src/intelligence/pool-state';

const SI_MINT = 'DEW9dSN6QpWyNthphCpMmAbZP1Q4cEKR9xQXAri98WDP';
const MIHAO_MINT = '4CxjZyMNoF1p6eXHXHv1TWpS2X47CuUmLwtGe18spump';
const SOL_MINT = 'So11111111111111111111111111111111111111112';

function putMint(buf: Buffer, offset: number, mint: string): void {
  Buffer.from(bs58.decode(mint)).copy(buf, offset);
}

test('P1: CPMM parses the SI pool fields at the verified offsets', () => {
  const buf = Buffer.alloc(CPMM_POOL_STATE_LEN);
  putMint(buf, 136, 'Dc2nrzZ5UGNXj1youxxuB9Bjf6jSzy8C7zJUkZtpvLdq'); // lp_mint (live)
  putMint(buf, 168, 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh'); // token_0_mint (live)
  putMint(buf, 200, SI_MINT); // token_1_mint (live)
  putMint(buf, 40, '5CEbueQnq1Ym2uSSx2xXds3jQAqT1BDnkA59RZobSPAG'); // pool_creator (live, SI pool)
  buf.writeBigUInt64LE(953996354715n, 333); // lp_supply (live)
  buf.writeUInt8(0, 329); // status: all enabled
  const p = parseCpmmPoolState(buf);
  assert.equal(p.kind, 'raydium-cpmm');
  assert.equal(p.lpMint, 'Dc2nrzZ5UGNXj1youxxuB9Bjf6jSzy8C7zJUkZtpvLdq');
  assert.equal(p.baseMint, 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh');
  assert.equal(p.quoteMint, SI_MINT);
  assert.equal(p.creator, '5CEbueQnq1Ym2uSSx2xXds3jQAqT1BDnkA59RZobSPAG');
  assert.equal(p.lpSupply, 953996354715n);
  assert.equal(p.status, 0);
});

test('P2: AMM v4 parses lp/base/quote at the documented offsets', () => {
  const buf = Buffer.alloc(AMM_V4_POOL_STATE_LEN);
  putMint(buf, 400, MIHAO_MINT);
  putMint(buf, 432, SOL_MINT);
  putMint(buf, 464, 'Dc2nrzZ5UGNXj1youxxuB9Bjf6jSzy8C7zJUkZtpvLdq');
  const p = parseAmmV4PoolState(buf);
  assert.equal(p.kind, 'raydium-amm-v4');
  assert.equal(p.baseMint, MIHAO_MINT);
  assert.equal(p.quoteMint, SOL_MINT);
  assert.equal(p.lpMint, 'Dc2nrzZ5UGNXj1youxxuB9Bjf6jSzy8C7zJUkZtpvLdq');
  assert.equal(p.creator, null);
});

test('P3: PumpSwap parses mihao pool fields at the verified offsets', () => {
  const buf = Buffer.alloc(PUMPSWAP_POOL_LEN);
  buf.writeUInt8(253, 8); // pool_bump (live)
  buf.writeUInt16LE(0, 9); // index 0 = canonical migrated pool (live)
  putMint(buf, 11, '8F86aZ9NTtN9Z7grP4v3twEUGN9NLkQMCAFcKA5FNQaH'); // creator (live)
  putMint(buf, 43, MIHAO_MINT); // base_mint (live)
  putMint(buf, 75, SOL_MINT); // quote_mint (live)
  putMint(buf, 107, 'B1zjCcbNFkLqcYXkmaxpaJKvRDqNzSohUcigPZA7Pcua'); // lp_mint (live)
  buf.writeBigUInt64LE(4193388314922n, 203); // lp_supply (live)
  putMint(buf, 211, '9tH2zRYdS3X7PEcsPno3GST1EHe8GX8CSNih1pKpamAp'); // coin_creator (live)
  const p = parsePumpSwapPoolState(buf);
  assert.equal(p.kind, 'pumpswap');
  assert.equal(p.baseMint, MIHAO_MINT);
  assert.equal(p.quoteMint, SOL_MINT);
  assert.equal(p.lpMint, 'B1zjCcbNFkLqcYXkmaxpaJKvRDqNzSohUcigPZA7Pcua');
  assert.equal(p.lpSupply, 4193388314922n);
  assert.equal(p.canonical, true);
  assert.equal(p.creator, '8F86aZ9NTtN9Z7grP4v3twEUGN9NLkQMCAFcKA5FNQaH');
});

test('P4: short buffers throw PoolStateError', () => {
  assert.throws(() => parseCpmmPoolState(Buffer.alloc(100)), PoolStateError);
  assert.throws(() => parseAmmV4PoolState(Buffer.alloc(100)), PoolStateError);
  assert.throws(() => parsePumpSwapPoolState(Buffer.alloc(100)), PoolStateError);
});

test('P5: detectPoolKind maps programs, bonding curve by dex id, unknown otherwise', () => {
  assert.equal(detectPoolKind(RAYDIUM_CPMM_PROGRAM), 'raydium-cpmm');
  assert.equal(detectPoolKind(RAYDIUM_AMM_V4_PROGRAM), 'raydium-amm-v4');
  assert.equal(detectPoolKind(PUMPSWAP_PROGRAM), 'pumpswap');
  assert.equal(detectPoolKind('SomeRandom111111111111111111111111111111111111'), 'unknown');
  assert.equal(detectPoolKind(null, 'pump-fun'), 'bonding-curve');
  assert.equal(detectPoolKind(RAYDIUM_CPMM_PROGRAM, 'pump-fun'), 'bonding-curve');
});

test('P6: parsePoolState dispatches; unverified kinds throw', () => {
  const cpmm = Buffer.alloc(CPMM_POOL_STATE_LEN);
  putMint(cpmm, 200, SI_MINT);
  assert.equal(parsePoolState('raydium-cpmm', cpmm).quoteMint, SI_MINT);
  const dlmm = Buffer.alloc(DLMM_PAIR_LEN);
  putMint(dlmm, 88, MIHAO_MINT);
  assert.equal(parsePoolState('meteora-dlmm', dlmm).baseMint, MIHAO_MINT);
  const dammV2 = Buffer.alloc(DAMM_V2_POOL_LEN);
  putMint(dammV2, 168, MIHAO_MINT);
  assert.equal(parsePoolState('meteora-damm-v2', dammV2).baseMint, MIHAO_MINT);
  const dammV1 = Buffer.alloc(952);
  putMint(dammV1, 40, MIHAO_MINT);
  assert.equal(parsePoolState('meteora-damm', dammV1).baseMint, MIHAO_MINT);
  assert.throws(() => parsePoolState('bonding-curve', Buffer.alloc(500)), PoolStateError);
  assert.throws(() => parsePoolState('unknown', Buffer.alloc(500)), PoolStateError);
});

test('P8: DLMM parses the verified LbPair fields (no LP mint)', () => {
  const buf = Buffer.alloc(DLMM_PAIR_LEN);
  buf.writeInt32LE(-3625, 76); // active_id (live, pool A)
  buf.writeUInt16LE(20, 80); // bin_step (live, pool A)
  buf.writeUInt8(0, 82); // status 0 (live, tradeable)
  putMint(buf, 88, '6GmAFSYs4gk3FDao5FzzySQpPZaWsa4rUJHacpMpUNgx'); // token_x (live)
  putMint(buf, 120, SOL_MINT); // token_y = WSOL (live)
  putMint(buf, 848, '3TKvfGhpcin8BerYreV4ZMtCjK8ju1XABnjECUYqGioJ'); // creator (live)
  const p = parseDlmmPairState(buf);
  assert.equal(p.kind, 'meteora-dlmm');
  assert.equal(p.lpMint, null);
  assert.equal(p.baseMint, '6GmAFSYs4gk3FDao5FzzySQpPZaWsa4rUJHacpMpUNgx');
  assert.equal(p.quoteMint, SOL_MINT);
  assert.equal(p.creator, '3TKvfGhpcin8BerYreV4ZMtCjK8ju1XABnjECUYqGioJ');
  assert.equal(p.status, 0);
});

test('P9: DAMM v2 parses the verified Pool fields (lock signal, no LP mint)', () => {
  const buf = Buffer.alloc(DAMM_V2_POOL_LEN);
  putMint(buf, 168, 'METvsvVRapdj9cFLzq4Tr43xK4tAjQfwX76z3n6mWQL'); // token_a = MET (live)
  putMint(buf, 200, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'); // token_b = USDC (live)
  buf.writeUInt8(0, 481); // pool_status 0 = Enable (live)
  buf.writeBigUInt64LE(7563700448685650312n, 552); // permanent_lock_liquidity low bits (live)
  buf.writeBigUInt64LE(0n, 560);
  putMint(buf, 648, '6HHtjZMR81LNAF5WFWE4xw72cybz3tPMQ3UJFy7FrvqH'); // creator (live)
  const p = parseDammV2PoolState(buf);
  assert.equal(p.kind, 'meteora-damm-v2');
  assert.equal(p.lpMint, null);
  assert.equal(p.baseMint, 'METvsvVRapdj9cFLzq4Tr43xK4tAjQfwX76z3n6mWQL');
  assert.equal(p.quoteMint, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  assert.equal(p.status, 0);
  assert.equal(p.permanentLockLiquidity, 7563700448685650312n);
  assert.equal(p.creator, '6HHtjZMR81LNAF5WFWE4xw72cybz3tPMQ3UJFy7FrvqH');
});

test('P10: DAMM v1 parses the verified Pool fields (lock = total_locked_lp vs supply)', () => {
  const buf = Buffer.alloc(952); // observed account size (IDL computes 925 — tail unverified)
  putMint(buf, 8, '7j8mijZNmmgoHRHbvbAFwTa3UZKAp1nk23FTVKiEdoVp'); // lp_mint (live)
  putMint(buf, 40, '2azWbP6fLe1hJzFZvkWTn9EM8j7iX96kAf8EeZdfg8iH'); // token_a (live)
  putMint(buf, 72, SOL_MINT); // token_b = WSOL (live)
  buf.writeUInt8(1, 233); // enabled = 1 (live)
  buf.writeBigUInt64LE(33909344672n, 395); // total_locked_lp (live)
  buf.writeBigUInt64LE(33909344673n, 532); // lp_mint_supply (live, == onchain LP supply)
  const p = parseDammV1PoolState(buf);
  assert.equal(p.kind, 'meteora-damm');
  assert.equal(p.lpMint, '7j8mijZNmmgoHRHbvbAFwTa3UZKAp1nk23FTVKiEdoVp');
  assert.equal(p.baseMint, '2azWbP6fLe1hJzFZvkWTn9EM8j7iX96kAf8EeZdfg8iH');
  assert.equal(p.quoteMint, SOL_MINT);
  assert.equal(p.status, 1);
  assert.equal(p.totalLockedLp, 33909344672n);
  assert.equal(p.lpMintSupply, 33909344673n);
  assert.equal(p.creator, null);
});

test('P11: detectPoolKind maps Meteora programs and the pump program', () => {
  assert.equal(detectPoolKind(METEORA_DLMM_PROGRAM), 'meteora-dlmm');
  assert.equal(detectPoolKind(METEORA_DAMM_V2_PROGRAM), 'meteora-damm-v2');
  assert.equal(detectPoolKind(METEORA_DAMM_V1_PROGRAM), 'meteora-damm');
  assert.equal(detectPoolKind(PUMP_PROGRAM), 'bonding-curve');
  assert.equal(detectPoolKind(null, 'meteora-dbc'), 'bonding-curve');
});

test('P12: bonding-curve phase comes from launchpad_details (verified rule)', () => {
  assert.equal(isBondingCurvePhase({ completed: false, graduation_percentage: 7.09 }), true);
  assert.equal(isBondingCurvePhase({ completed: true, graduation_percentage: 100 }), false);
  assert.equal(isBondingCurvePhase({ graduation_percentage: 99 }), true);
  assert.equal(isBondingCurvePhase(null), false);
  assert.equal(isBondingCurvePhase({}), false);
});

test('P7: lpBurnStatus — supply 0 with lpSupply > 0 is burned', () => {
  assert.equal(lpBurnStatus(0n, 4193388314922n), 'burned'); // mihao live case
  assert.equal(lpBurnStatus(100n, 1000n), 'partial');
  assert.equal(lpBurnStatus(1000n, 1000n), 'held');
  assert.equal(lpBurnStatus(null, 1000n), 'unknown');
  assert.equal(lpBurnStatus(0n, 0n), 'unknown');
});
