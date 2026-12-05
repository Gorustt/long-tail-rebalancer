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
 *    holder percentages, excluding pool/program accounts (the burn
 *    address, the AMM authorities/programs that own pool vaults, the
 *    pump.fun curve program, the Token program, the pool address, the
 *    LP mint, and the parsed pool vaults). Verified live 2026-12-05
 *    on BB84: the #2 top holder (11.42%) was the Raydium CPMM
 *    authority — the pool vault's owner — so the old top-10 of 72.3%
 *    counted the pool itself; the real top-10 is 61.5%.
 *
 * Owner rules (2026-12-05):
 *  - Data unavailable != danger. Every signal that cannot be computed is
 *    null (scoreSafety lowers confidence only, never the score).
 *  - Danger is only for clear scams: active mint/freeze authority, LP
 *    held by the creator and not locked, top holder (outside pool + burn)
 *    very large.
 *  - A holder that cannot be classified (e.g. the pool layout is
 *    unknown, so a vault could hide in the top holders) makes the
 *    top-holder signals unavailable — confidence down, never danger.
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
  RAYDIUM_CPMM_PROGRAM,
  RAYDIUM_AMM_V4_PROGRAM,
  RAYDIUM_CPMM_AUTHORITY,
  RAYDIUM_AMM_V4_AUTHORITY,
  PUMPSWAP_PROGRAM,
  METEORA_DLMM_PROGRAM,
  METEORA_DAMM_V2_PROGRAM,
  METEORA_DAMM_V1_PROGRAM,
  PUMP_PROGRAM,
  TOKEN_PROGRAM,
} from './pool-state';
import {
  SafetyInput,
  RadarConfig,
  DEFAULT_RADAR_CONFIG,
} from './radar-scores';
import { TopHoldersData } from './fetch';

/** The well-known burn address — excluded from top-holder percentages. */
export const BURN_ADDRESS = '11111111111111111111111111111111';

/**
 * Pool / program accounts that are NEVER real holders (owner 2026-12-05,
 * verified live 2026-12-05 on BB84: the #2 top holder, 11.42%, was the
 * Raydium CPMM authority — the pool vault's owner — so the old top-10
 * of 72.3% counted the pool itself). CoinGecko's top_holders lists a
 * pool vault by its owner address (the authority/program), not by the
 * vault token-account address, so the exclusion is on the owner:
 * the AMM authorities/programs that own pool vaults, the pump.fun
 * bonding-curve program, and the Token program itself. The per-pool
 * vault token-account addresses (from the parsed pool state, CPMM
 * only — verified offsets) are added at the call site.
 */
export const POOL_PROGRAM_HOLDER_EXCLUSIONS: ReadonlySet<string> = new Set([
  BURN_ADDRESS,
  TOKEN_PROGRAM,
  RAYDIUM_CPMM_PROGRAM,
  RAYDIUM_AMM_V4_PROGRAM,
  RAYDIUM_CPMM_AUTHORITY,
  RAYDIUM_AMM_V4_AUTHORITY,
  PUMPSWAP_PROGRAM,
  METEORA_DLMM_PROGRAM,
  METEORA_DAMM_V2_PROGRAM,
  METEORA_DAMM_V1_PROGRAM,
  PUMP_PROGRAM,
]);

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

/**
 * Retry a single RPC read once after a short pause. The free
 * public endpoint rate-limits during the radar cycle burst
 * (verified 2026-12-05: QI + BB84 mint/freeze reads failed in the
 * cycle while the identical calls succeed in isolation, 3/3
 * rounds) — a transient failure must not cost the signal. Only
 * the data changes (confidence up when the read lands clean);
 * thresholds are untouched. The delay is 0 in tests.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRpcRetry<T>(fn: () => Promise<T>, delayMs: number): Promise<T> {
  try {
    return await fn();
  } catch {
    await sleep(delayMs);
    return fn();
  }
}

export function connectionToSafetyRpc(
  connection: Connection,
  retryDelayMs = 750,
  paceMs = 200,
): SafetyRpc {
  // Pace the reads: at most one RPC call starts per `paceMs`
  // (default 200ms). The cycle scores up to 8 full + 10 light tokens
  // and the full path fetches 4 tokens concurrently — without
  // pacing, the burst 429s on the free public endpoint (the QI/BB84
  // failures of 2026-12-05) and the signals silently become
  // unavailable. A paced read that still fails is retried once
  // (above); a read that fails twice stays unavailable, never
  // silently skipped. Tests pass paceMs 0 (no pacing).
  let lastStart = 0;
  let paceChain: Promise<void> = Promise.resolve();
  const pace = (): Promise<void> => {
    const run = paceChain.then(async () => {
      const wait = paceMs - (Date.now() - lastStart);
      if (wait > 0) await sleep(wait);
      lastStart = Date.now();
    });
    paceChain = run.catch(() => undefined);
    return run;
  };
  const paced = <T>(fn: () => Promise<T>): Promise<T> =>
    pace().then(() => withRpcRetry(fn, retryDelayMs));
  return {
    async getMintAuthorities(mint: string): Promise<MintAuthorityInfo | null> {
      return paced(async () => {
        const info = await connection.getParsedAccountInfo(new PublicKey(mint));
        const parsed = info.value?.data;
        if (!parsed || typeof parsed !== 'object' || !('parsed' in parsed)) return null;
        const p = (parsed as { parsed: { info?: { mintAuthority?: string | null; freezeAuthority?: string | null } } }).parsed;
        const i = p?.info ?? {};
        return {
          mintAuthority: i.mintAuthority ?? null,
          freezeAuthority: i.freezeAuthority ?? null,
        };
      });
    },
    async getPoolAccount(address: string): Promise<PoolAccountInfo | null> {
      return paced(async () => {
        const info = await connection.getAccountInfo(new PublicKey(address));
        if (!info) return null;
        return { owner: info.owner.toBase58(), data: Buffer.from(info.data) };
      });
    },
    async getLpMintInfo(lpMint: string): Promise<LpMintInfo | null> {
      return paced(async () => {
        const info = await connection.getParsedAccountInfo(new PublicKey(lpMint));
        const parsed = info.value?.data;
        if (!parsed || typeof parsed !== 'object' || !('parsed' in parsed)) return null;
        const p = (parsed as { parsed: { info?: { supply?: string | number | bigint | null; mintAuthority?: string | null } } }).parsed;
        const i = p?.info ?? {};
        if (i.supply === null || i.supply === undefined) return null;
        return { supply: BigInt(i.supply), mintAuthority: i.mintAuthority ?? null };
      });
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
    // Unclassifiable pool: a primary pool exists but its program is
    // unknown, so a pool vault could sit in the top holders
    // unrecognised. Owner rule (2026-12-05): unclassifiable =
    // confidence down, never danger — the signals stay null instead
    // of counting the pool as a real holder. (No pool address at all
    // means no pool to confuse with, so the holders are counted.)
    const poolUnclassifiable = args.primaryPoolAddress !== null && poolKind === 'unknown';
    if (poolUnclassifiable) {
      evidence.push('top holders: unavailable (pool layout unknown — cannot tell pool vaults from real holders)');
    } else {
      const excluded = new Set<string>(POOL_PROGRAM_HOLDER_EXCLUSIONS);
      if (args.primaryPoolAddress) excluded.add(args.primaryPoolAddress);
      if (poolState?.lpMint) excluded.add(poolState.lpMint);
      for (const v of poolState?.vaults ?? []) excluded.add(v);
      const before = args.holders.holders.length;
      const filtered = args.holders.holders.filter((h) => !excluded.has(h.address));
      const nExcluded = before - filtered.length;
      if (filtered.length > 0) {
        input.topHolderPctExclPoolBurn = Math.max(...filtered.map((h) => h.percentage));
        const top10 = filtered.slice(0, 10).reduce((s, h) => s + h.percentage, 0);
        input.top10Pct = Math.round(top10 * 10000) / 10000;
        // Shadow (never scored): the same exclusions over 20 holders, plus GeckoTerminal's "LP" label.
        const ext = args.holders.extended;
        if (ext && ext.length > 0) {
          const kept = ext.filter((h) => !excluded.has(h.address) && !(h.label && /^lp$/i.test(h.label.trim())));
          input.top10PctOf20 = kept.length > 0 ? Math.round(kept.slice(0, 10).reduce((s, h) => s + h.percentage, 0) * 10000) / 10000 : null;
        }
        if (nExcluded > 0) {
          evidence.push(`top holders: excluded ${nExcluded} pool/program account(s) from the top-10`);
        }
      } else {
        evidence.push('top holders: unavailable (no holders after exclusions)');
      }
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
