/**
 * Guardian Radar safety inputs (P2-3) — gathers the on-chain facts the
 * Safety score needs, then leaves the scoring to radar-scores.ts.
 *
 * Sources (all live, never guessed):
 *  - Solana RPC `getParsedAccountInfo` on the mint: mint/freeze authority.
 *  - Solana RPC `getAccountInfo` on the primary pool: owner program ->
 *    pool kind -> layout parse (pool-state.ts). The LP mint and the
 *    internal LP total come from the parsed pool state.
 *  - Solana RPC `getParsedAccountInfo` on the LP mint: LP supply.
 *  - CoinGecko top_holders (already fetched by the radar): top 1 / top 10
 *    holder percentages, excluding the burn address and the pool address.
 *
 * Owner rules (2026-12-05):
 *  - Data unavailable != danger. Every signal that cannot be computed is
 *    null (scoreSafety lowers confidence only, never the score).
 *  - Danger is only for clear scams: active mint/freeze authority, LP
 *    held by the creator and not locked, top holder (outside pool + burn)
 *    very large.
 *  - DLMM and DAMM v2 have no LP mint — no LP-holder check is run on
 *    them. DAMM v2's lock signal is permanent_lock_liquidity; DAMM v1's
 *    is total_locked_lp vs lp_mint_supply.
 *  - LP creator-held is computable ONLY when the LP supply is 0 (burned)
 *    or the LP is (near-)fully locked. Otherwise the holder of the
 *    unlocked LP is unknown — the RPC largest-accounts endpoint is
 *    throttled on free endpoints and CoinGecko top_holders 404s on LP
 *    mints — so it stays null instead of guessing.
 */
import { Connection, PublicKey } from '@solana/web3.js';
import {
  detectPoolKind,
  lpBurnStatus,
  parsePoolState,
  PoolKind,
  ParsedPoolState,
  PoolStateError,
} from './pool-state';
import {
  SafetyInput,
  RadarConfig,
  DEFAULT_RADAR_CONFIG,
} from './radar-scores';
import { TopHoldersData } from './fetch';

/** The well-known burn address — excluded from top-holder percentages. */
export const BURN_ADDRESS = '11111111111111111111111111111111';

export interface MintAuthorityInfo {
  mintAuthority: string | null;
  freezeAuthority: string | null;
}

export interface PoolAccountInfo {
  owner: string;
  data: Buffer;
}

export interface LpMintInfo {
  supply: bigint;
  mintAuthority: string | null;
}

/**
 * Minimal RPC surface the safety gatherer needs. A real Connection is
 * adapted by connectionToSafetyRpc; tests pass a fake.
 */
export interface SafetyRpc {
  getMintAuthorities(mint: string): Promise<MintAuthorityInfo | null>;
  getPoolAccount(address: string): Promise<PoolAccountInfo | null>;
  getLpMintInfo(lpMint: string): Promise<LpMintInfo | null>;
}

export function connectionToSafetyRpc(connection: Connection): SafetyRpc {
  return {
    async getMintAuthorities(mint: string): Promise<MintAuthorityInfo | null> {
      const info = await connection.getParsedAccountInfo(new PublicKey(mint));
      const parsed = info.value?.data;
      if (!parsed || typeof parsed !== 'object' || !('parsed' in parsed)) return null;
      const p = (parsed as { parsed: { info?: { mintAuthority?: string | null; freezeAuthority?: string | null } } }).parsed;
      const i = p?.info ?? {};
      return {
        mintAuthority: i.mintAuthority ?? null,
        freezeAuthority: i.freezeAuthority ?? null,
      };
    },
    async getPoolAccount(address: string): Promise<PoolAccountInfo | null> {
      const info = await connection.getAccountInfo(new PublicKey(address));
      if (!info) return null;
      return { owner: info.owner.toBase58(), data: Buffer.from(info.data) };
    },
    async getLpMintInfo(lpMint: string): Promise<LpMintInfo | null> {
      const info = await connection.getParsedAccountInfo(new PublicKey(lpMint));
      const parsed = info.value?.data;
      if (!parsed || typeof parsed !== 'object' || !('parsed' in parsed)) return null;
      const p = (parsed as { parsed: { info?: { supply?: string | number | bigint | null; mintAuthority?: string | null } } }).parsed;
      const i = p?.info ?? {};
      if (i.supply === null || i.supply === undefined) return null;
      return { supply: BigInt(i.supply), mintAuthority: i.mintAuthority ?? null };
    },
  };
}

export interface GatheredSafety {
  input: SafetyInput;
  poolKind: PoolKind;
  poolState: ParsedPoolState | null;
  /** Human-readable evidence lines (which checks ran, which were unavailable). */
  evidence: string[];
}

function safe<T>(p: Promise<T>, fallback: T): Promise<T> {
  return p.catch(() => fallback);
}

/**
 * Gather the Safety score inputs for one token. Never throws for a
 * missing signal — the input carries nulls and the evidence explains why.
 */
export async function gatherSafety(args: {
  mint: string;
  /** Primary pool address (largest by reserve). null when no pool is known. */
  primaryPoolAddress: string | null;
  /** Primary pool dex id from CoinGecko (secondary signal). */
  primaryPoolDexId?: string | null;
  holders: TopHoldersData | null;
  totalReserveUsd: number | null;
  rpc: SafetyRpc;
  config?: RadarConfig;
  /**
   * P2-4: first-5-minutes trade features (top-3 buyer concentration).
   * Only meaningful for young tokens; see `isYoung` below.
   */
  earlyTrades?: { top3BuyerConcentrationPct: number | null } | null;
  /**
   * P2-4: true when the token is young (bonding curve, or pool age
   * < 1h). When false the early-buyer signal does not apply (the
   * field stays undefined — not counted in the confidence
   * denominator); when true and the features are missing it is null
   * (unavailable — confidence down, score never down).
   */
  isYoung?: boolean;
}): Promise<GatheredSafety> {
  const cfg = args.config ?? DEFAULT_RADAR_CONFIG;
  const evidence: string[] = [];
  const input: SafetyInput = {
    mintAuthorityActive: null,
    freezeAuthorityActive: null,
    lpCreatorHeldUnlocked: null,
    totalReserveUsd: null,
    topHolderPctExclPoolBurn: null,
    top10Pct: null,
  };
  let poolKind: PoolKind = 'unknown';
  let poolState: ParsedPoolState | null = null;

  // 1. Mint / freeze authority (RPC).
  const auth = await safe(args.rpc.getMintAuthorities(args.mint), null);
  if (auth === null) {
    evidence.push('mint/freeze authority: unavailable (RPC read failed)');
  } else {
    input.mintAuthorityActive = auth.mintAuthority !== null;
    input.freezeAuthorityActive = auth.freezeAuthority !== null;
    evidence.push(
      `mint authority ${auth.mintAuthority === null ? 'revoked' : 'ACTIVE'}; freeze authority ${auth.freezeAuthority === null ? 'revoked' : 'ACTIVE'}`,
    );
  }

  // 2. Pool kind + state (RPC account -> owner program -> layout parse).
  if (args.primaryPoolAddress) {
    const poolAccount = await safe(args.rpc.getPoolAccount(args.primaryPoolAddress), null);
    if (poolAccount === null) {
      evidence.push('pool state: unavailable (RPC read failed)');
    } else {
      poolKind = detectPoolKind(poolAccount.owner, args.primaryPoolDexId ?? null);
      if (poolKind === 'bonding-curve') {
        evidence.push('pool phase: bonding curve (no AMM pool state)');
      } else if (poolKind === 'unknown') {
        evidence.push(`pool state: unavailable (unknown program ${poolAccount.owner})`);
      } else {
        try {
          poolState = parsePoolState(poolKind, poolAccount.data);
          evidence.push(`pool state: ${poolKind} parsed`);
        } catch (err) {
          evidence.push(
            `pool state: unavailable (${err instanceof PoolStateError ? err.message : 'parse failed'})`,
          );
        }
      }
    }
  } else {
    evidence.push('pool state: unavailable (no pool address)');
  }

  // 3. LP burn / lock verdict (depends on the pool kind).
  if (poolState !== null) {
    if (poolState.kind === 'meteora-dlmm') {
      evidence.push('LP check: not run (DLMM has no LP mint)');
    } else if (poolState.kind === 'meteora-damm-v2') {
      const locked = poolState.permanentLockLiquidity;
      evidence.push(
        `LP check: not run (DAMM v2 has no LP mint); permanent_lock_liquidity ${locked === null ? 'unknown' : locked.toString()}`,
      );
    } else if (poolState.kind === 'meteora-damm') {
      const locked = poolState.totalLockedLp;
      const supply = poolState.lpMintSupply;
      if (locked !== null && supply !== null && supply > 0n) {
        const lockedPct = Number((locked * 10000n) / supply) / 100;
        evidence.push(`LP lock (DAMM v1): ${lockedPct}% of LP supply locked`);
        if (lockedPct >= 99) input.lpCreatorHeldUnlocked = false;
      } else {
        evidence.push('LP lock (DAMM v1): unavailable (lock fields missing)');
      }
    } else if (poolState.lpMint !== null) {
      const lp = await safe(args.rpc.getLpMintInfo(poolState.lpMint), null);
      if (lp === null) {
        evidence.push('LP supply: unavailable (RPC read failed)');
      } else {
        const burn = lpBurnStatus(lp.supply, poolState.lpSupply);
        evidence.push(`LP supply ${lp.supply.toString()} vs pool lp_supply ${poolState.lpSupply === null ? 'unknown' : poolState.lpSupply.toString()}: ${burn}`);
        if (burn === 'burned') input.lpCreatorHeldUnlocked = false;
        // burn 'partial'/'held': the holder of the unlocked LP is
        // unknown (largest-accounts throttled, CG top_holders 404s on
        // LP mints) — stays null, never guessed.
      }
    }
  }

  // 4. Liquidity + top holders (CoinGecko data already fetched).
  // A bonding curve has no AMM pool: "thin liquidity" does not apply
  // to it (a curve's reserve is small by nature) — leave the reserve
  // null instead of penalising the earliest runners.
  if (poolKind === 'bonding-curve') {
    input.totalReserveUsd = null;
    evidence.push('thin liquidity: not applicable (bonding curve)');
  } else {
    input.totalReserveUsd = args.totalReserveUsd;
  }
  if (args.holders !== null) {
    const filtered = args.holders.holders.filter(
      (h) => h.address !== BURN_ADDRESS && h.address !== args.primaryPoolAddress,
    );
    if (filtered.length > 0) {
      input.topHolderPctExclPoolBurn = Math.max(...filtered.map((h) => h.percentage));
      const top10 = filtered.slice(0, 10).reduce((s, h) => s + h.percentage, 0);
      input.top10Pct = Math.round(top10 * 10000) / 10000;
    } else {
      evidence.push('top holders: unavailable (no holders after exclusions)');
    }
  } else {
    evidence.push('top holders: unavailable (top_holders fetch failed)');
  }

  // 5. Early-buyer concentration (P2-4, young tokens only). The
  // first-5-minutes features are computed by the radar from the
  // trades/range fetch; when the token is young and the features are
  // missing, the signal is null (unavailable). When the token is not
  // young the field stays undefined — the signal does not apply and
  // is not counted in the confidence denominator.
  if (args.isYoung === true) {
    input.earlyBuyerConcentrationPct = args.earlyTrades?.top3BuyerConcentrationPct ?? null;
    if (input.earlyBuyerConcentrationPct === null) {
      evidence.push('early buyer concentration: unavailable (first-5-min trades not captured)');
    }
  }

  return { input, poolKind, poolState, evidence };
}
