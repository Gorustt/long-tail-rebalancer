/**
 * Guardian AI v2 — Analysis Engine shared types (P0 Stage A1).
 *
 * Baseline: Technical Specification v1.4 (§3.2, §3.7–§3.9) and
 * P0 Implementation Plan v1.1 (Stage A1).
 */

/** Solana cluster, as used by getConnection. */
export type Cluster = 'mainnet-beta' | 'devnet';

/**
 * Mint validation outcomes (v1.4 §3.2, AD-02/AD-31), in rule order:
 * INVALID_ADDRESS → RPC_UNAVAILABLE → NOT_A_MINT → VALID_MINT /
 * POOL_ADDRESS. See validateMint in validate.ts for the rule order.
 */
export type ValidationOutcome =
  | 'VALID_MINT'
  | 'INVALID_ADDRESS'
  | 'NOT_A_MINT'
  | 'POOL_ADDRESS'
  | 'RPC_UNAVAILABLE';

/**
 * Error type for Analysis Engine failures that must fail closed
 * (invalid allowlist data, invalid configuration, unusable record).
 * Carries a stable machine-readable code plus a human-readable message.
 */
export class AnalysisError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AnalysisError';
    this.code = code;
  }
}
