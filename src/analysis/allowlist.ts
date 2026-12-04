/**
 * Guardian AI v2 — AMM/DEX program allowlist, Allowlist v1 (P0 Stage A1).
 *
 * Baseline: Technical Specification v1.4 §3.2 (AD-31) and P0
 * Implementation Plan v1.1 (Stage A1, G-1, G-4).
 *
 * Rules (v1.4 §3.2):
 * - The allowlist is the ONLY basis for a POOL_ADDRESS outcome.
 * - Never classify an unknown program as a pool automatically.
 * - Entries are keyed by cluster: an entry matches only on its listed
 *   cluster(s).
 * - No program ID is invented. Every entry is verified against an
 *   authoritative source (official docs or official repository) and its
 *   source is documented below.
 *
 * G-1 re-validation: all 18 allowlist IDs + the 2 token program IDs
 * were re-confirmed live against the cited official sources on
 * 2026-12-03 (20/20 MATCH; no source changed, no ID differs). The
 * per-entry verification table is in the Stage A final report.
 * The invalid alleged Raydium CLMM pre-upgrade ID from v1.3
 * (CAMMCzo5YL8w4VFF8KVHrK22GGUQ5nVpQDq9N4H7iW) is NOT in this data.
 *
 * D30 validation: every program ID must base58-decode to exactly
 * 32 bytes before use. Loading fails closed on any invalid entry
 * (see validateAllowlistEntries); no malformed entry may reach
 * `new PublicKey()` unchecked.
 */
import bs58 from 'bs58';
import { AnalysisError, type Cluster } from './types';

/** Allowlist version carried by this data (v1.4 §3.2). */
export const ALLOWLIST_VERSION = 1;

/** One allowlist entry: a verified AMM/DEX program ID. */
export interface AllowlistEntry {
  /** Program name (v1.4 §3.2 table). */
  name: string;
  /** Program type (AMM, CLMM, DLMM, bonding curve, launchpad, ...). */
  type: string;
  /** Clusters this entry applies to. */
  clusters: Cluster[];
  /** Exact program ID string, as verified against the source. */
  programId: string;
  /** Authoritative source (official docs or official repository). */
  source: string;
}

/** SPL Token program ID (verified public constant, v1.4 §3.2). */
export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

/** Token-2022 program ID (verified public constant, v1.4 §3.2). */
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

/** The invalid alleged Raydium CLMM pre-upgrade ID removed in v1.4 (D29). Must never appear in the data. */
export const REMOVED_V13_CLMM_ID = 'CAMMCzo5YL8w4VFF8KVHrK22GGUQ5nVpQDq9N4H7iW';

/** Allowlist v1 — 18 entries, in v1.4 §3.2 order. */
export const ALLOWLIST_V1: AllowlistEntry[] = [
  {
    name: 'Raydium AMM v4',
    type: 'AMM (constant-product, hybrid + OpenBook)',
    clusters: ['mainnet-beta'],
    programId: '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8',
    source: 'Raydium Docs — Program addresses (docs.raydium.io/reference/program-addresses); raydium-amm GitHub',
  },
  {
    name: 'Raydium AMM v4',
    type: 'AMM',
    clusters: ['devnet'],
    programId: 'DRaya7Kj3aMWQSy19kSjvmuwq9docCHofyP9kanQGaav',
    source: 'Raydium Docs — Program addresses (Devnet)',
  },
  {
    name: 'Raydium CPMM',
    type: 'AMM (constant-product)',
    clusters: ['mainnet-beta'],
    programId: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
    source: 'Raydium Docs — Program addresses; raydium-cp-swap GitHub',
  },
  {
    name: 'Raydium CPMM',
    type: 'AMM',
    clusters: ['devnet'],
    programId: 'DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb',
    source: 'Raydium Docs — Program addresses (Devnet)',
  },
  {
    name: 'Raydium CLMM (current)',
    type: 'CLMM (concentrated liquidity)',
    clusters: ['mainnet-beta'],
    programId: 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',
    source: 'Raydium Docs — Program addresses',
  },
  {
    name: 'Raydium CLMM',
    type: 'CLMM',
    clusters: ['devnet'],
    programId: 'DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH',
    source: 'Raydium Docs — Program addresses (Devnet)',
  },
  {
    name: 'Raydium Stable AMM',
    type: 'AMM (StableSwap-style)',
    clusters: ['mainnet-beta'],
    programId: '5quBtoiQqxF9Jv6KYKctB59NT3gtJD2Y65kdnB1Uev3h',
    source: 'Raydium Docs — Program addresses',
  },
  {
    name: 'Raydium Stable AMM',
    type: 'AMM',
    clusters: ['devnet'],
    programId: 'DRayDdXc1NZQ9C3hRWmoSf8zK4iapgMnjdNZWrfwsP8m',
    source: 'Raydium Docs — Program addresses (Devnet)',
  },
  {
    name: 'Raydium LaunchLab',
    type: 'Launchpad (bonding curve)',
    clusters: ['mainnet-beta'],
    programId: 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj',
    source: 'Raydium Docs — Program addresses',
  },
  {
    name: 'Raydium LaunchLab',
    type: 'Launchpad',
    clusters: ['devnet'],
    programId: 'DRay6fNdQ5J82H7xV6uq2aV3mNrUZ1J4PgSKsWgptcm6',
    source: 'Raydium Docs — Program addresses (Devnet)',
  },
  {
    name: 'Orca Whirlpool',
    type: 'CLMM',
    clusters: ['mainnet-beta', 'devnet'],
    programId: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
    source: 'Orca Docs — docs.orca.so (Whirlpools Program ID, all networks)',
  },
  {
    name: 'Meteora DLMM (lb_clmm)',
    type: 'DLMM (bin-based concentrated liquidity)',
    clusters: ['mainnet-beta', 'devnet'],
    programId: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
    source: 'Meteora Docs — docs.meteora.ag (Active Programs)',
  },
  {
    name: 'Meteora DLMM Pro',
    type: 'DLMM Pro',
    clusters: ['mainnet-beta', 'devnet'],
    programId: 'dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n',
    source: 'Meteora Docs — docs.meteora.ag (Active Programs; DLMM Pro TS SDK Reference)',
  },
  {
    name: 'Meteora DAMM v2 (cp_amm)',
    type: 'AMM (constant-product)',
    clusters: ['mainnet-beta', 'devnet'],
    programId: 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG',
    source: 'Meteora Docs — docs.meteora.ag (Active Programs; DBC TS SDK Reference)',
  },
  {
    name: 'Meteora DAMM v1 (amm)',
    type: 'AMM (legacy)',
    clusters: ['mainnet-beta', 'devnet'],
    programId: 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB',
    source: 'Meteora Docs — docs.meteora.ag (Legacy Programs; DBC TS SDK Reference)',
  },
  {
    name: 'Meteora DBC (dynamic_bonding_curve)',
    type: 'Bonding curve (launch)',
    clusters: ['mainnet-beta', 'devnet'],
    programId: 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN',
    source: 'Meteora Docs — docs.meteora.ag (Active Programs; DBC TS SDK Reference)',
  },
  {
    name: 'Pump.fun (Pump)',
    type: 'Bonding curve (launchpad)',
    clusters: ['mainnet-beta', 'devnet'],
    programId: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
    source: 'pump.fun Public Docs — docs/PUMP_PROGRAM_README.md; idl/pump.json',
  },
  {
    name: 'PumpSwap AMM',
    type: 'AMM (constant-product)',
    clusters: ['mainnet-beta', 'devnet'],
    programId: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
    source: 'pump.fun Public Docs — docs/PUMP_SWAP_README.md; idl/pump_amm.json',
  },
];

/**
 * D30 validation: every program ID must base58-decode to exactly
 * 32 bytes. Throws AnalysisError (code INVALID_ALLOWLIST_ENTRY)
 * identifying the invalid entry (program name + offending value) —
 * loading fails closed, never silently skips the entry.
 * The same validation applies to the SPL Token and Token-2022 IDs.
 */
export function validateAllowlistEntries(entries: AllowlistEntry[]): void {
  for (const entry of entries) {
    let decoded: Uint8Array;
    try {
      decoded = bs58.decode(entry.programId);
    } catch {
      throw new AnalysisError(
        'INVALID_ALLOWLIST_ENTRY',
        `Allowlist v${ALLOWLIST_VERSION} entry "${entry.name}" has a program ID that is not valid base58: "${entry.programId}"`,
      );
    }
    if (decoded.length !== 32) {
      throw new AnalysisError(
        'INVALID_ALLOWLIST_ENTRY',
        `Allowlist v${ALLOWLIST_VERSION} entry "${entry.name}" has a program ID that decodes to ${decoded.length} bytes, not 32: "${entry.programId}"`,
      );
    }
  }
  for (const [label, id] of [
    ['SPL Token', TOKEN_PROGRAM_ID],
    ['Token-2022', TOKEN_2022_PROGRAM_ID],
  ] as const) {
    let decoded: Uint8Array;
    try {
      decoded = bs58.decode(id);
    } catch {
      throw new AnalysisError(
        'INVALID_ALLOWLIST_ENTRY',
        `Token program "${label}" has a program ID that is not valid base58: "${id}"`,
      );
    }
    if (decoded.length !== 32) {
      throw new AnalysisError(
        'INVALID_ALLOWLIST_ENTRY',
        `Token program "${label}" has a program ID that decodes to ${decoded.length} bytes, not 32: "${id}"`,
      );
    }
  }
}

/**
 * Load Allowlist v1 for a cluster: validates the data (D30,
 * fail-closed) and returns the entries that apply to that cluster.
 * The built-in data is validated on every call so a corrupted entry
 * can never slip through.
 */
export function getAllowlist(cluster: Cluster): AllowlistEntry[] {
  validateAllowlistEntries(ALLOWLIST_V1);
  return ALLOWLIST_V1.filter((entry) => entry.clusters.includes(cluster));
}

/** True when the program ID is in Allowlist v1 for the given cluster. */
export function isAllowlisted(programId: string, cluster: Cluster): boolean {
  return getAllowlist(cluster).some((entry) => entry.programId === programId);
}
