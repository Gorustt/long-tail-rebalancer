/**
 * P4 — Proof of Decision: the Guardian's allow/block decision,
 * its auditable record, and the record's hash.
 *
 * A decision is computed by the ENGINE, never by the model: a token
 * is allowed for a preset iff it passes that preset's locked
 * thresholds AND carries no danger signal AND a live Jupiter
 * quote-only shows a price impact below the proposed limit. Anything
 * else blocks, with the reason spelled out. The decision record is
 * stored locally (state/decision-records/YYYY-MM-DD.jsonl) and its
 * sha256 — over a canonical JSON form — is what goes on devnet as a
 * memo. 'Sent' is never 'succeeded': a record whose memo has not
 * been confirmed on-chain stays proofStatus 'pending' until the
 * memo queue drains.
 *
 * Jupiter stays quote-only here: the quote is a taker-less GET
 * /order (transaction: null by API construction). No /execute call
 * exists in this module, and no swap is ever built or signed.
 */
import { sha256Hex } from '../intelligence/history';

/** Presets, from the locked p2-v2 config (names only — thresholds are read from config/radar.json, never restated here). */
export type DecisionPreset = 'safe' | 'balanced' | 'degen';

/** SOL size per preset (the Guardian's trade size, in lamports). From the P4 spec: Safe 0.25, Balanced 0.5, Degen 1 SOL. */
export const PRESET_SOL_LAMPORTS: Record<DecisionPreset, number> = {
  safe: 250_000_000,
  balanced: 500_000_000,
  degen: 1_000_000_000,
};

/**
 * PROPOSED price-impact limits (percent), per preset.
 *
 * PROPOSED — NOT locked. The owner has not approved these numbers
 * yet (P4 task: "usulkan batas price impact dengan alasan, jangan
 * dikunci sebelum owner setuju"). The engine uses them as the
 * default so decisions can be computed and demonstrated, but they
 * are a proposal, not a config value: they live here in code, NOT
 * in the locked p2-v2 config, and the report proposes them for the
 * owner's decision.
 *
 * Reasoning for the tiers: the Safe preset already demands the
 * highest Safety bar (85), so it also demands the cleanest
 * execution — a 1% impact on a 0.25 SOL trade means the pool is
 * deep enough that the Guardian's own entry does not move the
 * price. Balanced (2%) trades a little slippage for access to
 * younger, thinner runners. Degen (5%) accepts the worst
 * execution of the three because it chases the earliest entries,
 * where a thin pool is the norm — but 5% still caps the damage
 * from entering a pool that is mostly the Guardian's own trade.
 * Live reference: a 0.5 SOL SOL→QI quote on 2026-12-05 showed
 * |priceImpactPct| ≈ 0.011% on a Meteora DLMM route — real
 * trending tokens are far inside even the Safe limit, so these
 * limits only bind on genuinely thin pools.
 */
export const PROPOSED_PRICE_IMPACT_LIMITS_PCT: Record<DecisionPreset, number> = {
  safe: 1,
  balanced: 2,
  degen: 5,
};

/** Wrapped SOL mint (Jupiter input mint for SOL). */
export const SOL_MINT = 'So11111111111111111111111111111111111111112';

/** Memo program (Solana Memo program, same on devnet and mainnet). */
export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxHyDzeBnC6E4iYr6';

/** Devnet Explorer link for a transaction signature. */
export function devnetExplorerTxUrl(signature: string): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

/** The memo text for a decision record hash. The hash is the last 64 hex chars; the prefix labels the memo on the Explorer. */
export function memoMessageForDecision(recordHash: string): string {
  return `guardian-decision ${recordHash}`;
}

/** The memo text for a flag-log anchor (the tip hash of the flag chain). */
export function memoMessageForAnchor(tipHash: string): string {
  return `guardian-flag-anchor ${tipHash}`;
}

/** The live Jupiter quote behind a decision (quote-only: no transaction exists). */
export interface DecisionQuote {
  /** Input amount in lamports (preset SOL size). */
  inAmountLamports: number;
  /** Quoted output amount, raw units, decimal string. */
  outAmountRaw: string;
  /** Price impact as returned by Jupiter (percent; usually <= 0). The live API sends it as a STRING (e.g. "-0.00024...") — the service parses numeric strings; a non-numeric or absent value stays null. */
  priceImpactPct: number | null;
  /** Router used (metis / dflow / okx). */
  router: string;
  /** AMM labels from the route plan, in order (e.g. ["Meteora DLMM"]). Empty when the response carried no route plan. */
  routeLabels: string[];
  /** When the quote was received (ISO). */
  quotedAt: string;
}

/**
 * The decision record — the complete, auditable proof of one
 * Guardian decision. This exact object (no proof fields) is what
 * gets hashed: canonical JSON → sha256.
 */
export interface DecisionRecord {
  schemaVersion: 1;
  recordType: 'decision';
  mint: string;
  symbol: string | null;
  preset: DecisionPreset;
  safetyScore: number | null;
  safetyConfidence: number | null;
  opportunityScore: number | null;
  verdict: 'allow' | 'block';
  /** Every reason for the verdict, in order (preset fail, danger, quote, impact). */
  reasons: string[];
  quote: DecisionQuote | null;
  /** The price-impact limit applied (percent) — from PROPOSED_PRICE_IMPACT_LIMITS_PCT until the owner locks one. */
  priceImpactLimitPct: number;
  /** Locked radar config version the thresholds came from (e.g. 'p2-v2'). */
  configVersion: string;
  /** When the decision was computed (ISO). */
  decidedAt: string;
}

/** A decision record as stored locally: the record + its hash + its on-chain proof state. */
export interface StoredDecisionRecord extends DecisionRecord {
  /** sha256 of the canonical JSON of the DecisionRecord (without these proof fields). */
  recordHash: string;
  /** 'anchored' once the memo tx is confirmed on devnet; 'pending' while the memo waits in the queue. */
  proofStatus: 'anchored' | 'pending';
  /** Devnet memo tx signature, or null while pending. */
  memoTx: string | null;
}

/**
 * Deterministic JSON: object keys sorted recursively, arrays kept
 * in order. Two records with the same content hash the same way
 * regardless of how they were built.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/** sha256 of the canonical JSON of a decision record. */
export function hashDecisionRecord(record: DecisionRecord): string {
  return sha256Hex(canonicalJson(record));
}

/** Engine-computed preset verdict (from src/chat/radar-tools presetVerdicts). */
export interface PresetVerdict {
  verdict: 'pass' | 'fail';
  reason: string;
}

export interface ComputeDecisionInput {
  mint: string;
  symbol: string | null;
  preset: DecisionPreset;
  safetyScore: number | null;
  safetyConfidence: number | null;
  opportunityScore: number | null;
  /** Engine-computed verdict for this preset (locked thresholds). */
  presetVerdict: PresetVerdict;
  /** Danger signals from the Safety assessment (empty when none). */
  dangers: string[];
  /** Live Jupiter quote, or null when no quote could be obtained. */
  quote: DecisionQuote | null;
  /** The price-impact limit applied; defaults to the proposed limit for the preset. */
  priceImpactLimitPct?: number;
  configVersion: string;
  decidedAt: string;
}

/**
 * The engine decision. Allow iff ALL of: the preset verdict passes,
 * no danger signal, a live quote exists, and |price impact| is
 * below the limit. Every failure is a block with its reason — a
 * missing quote or a missing score can never allow, because the
 * Guardian must not decide on data it does not have.
 */
export function computeDecision(input: ComputeDecisionInput): { verdict: 'allow' | 'block'; reasons: string[] } {
  const reasons: string[] = [];
  const limit = input.priceImpactLimitPct ?? PROPOSED_PRICE_IMPACT_LIMITS_PCT[input.preset];
  if (input.presetVerdict.verdict !== 'pass') {
    reasons.push(input.presetVerdict.reason);
  }
  if (input.dangers.length > 0) {
    reasons.push(`Danger: ${input.dangers.join(', ')}`);
  }
  if (input.safetyScore === null || input.opportunityScore === null) {
    reasons.push('Missing score: cannot decide without Safety and Opportunity');
  }
  if (input.quote === null) {
    reasons.push('Jupiter quote unavailable — cannot verify price impact');
  } else if (input.quote.priceImpactPct === null) {
    reasons.push('Jupiter quote carried no price impact — cannot verify execution cost');
  } else if (Math.abs(input.quote.priceImpactPct) >= limit) {
    reasons.push(
      `Price impact ${Math.abs(input.quote.priceImpactPct).toFixed(2)}% >= ${limit}% limit (${input.preset})`,
    );
  }
  return reasons.length === 0 ? { verdict: 'allow', reasons: [] } : { verdict: 'block', reasons };
}

/** Build the decision record from the engine decision (hash is computed by the caller via hashDecisionRecord). */
export function buildDecisionRecord(input: ComputeDecisionInput): DecisionRecord {
  const { verdict, reasons } = computeDecision(input);
  return {
    schemaVersion: 1,
    recordType: 'decision',
    mint: input.mint,
    symbol: input.symbol,
    preset: input.preset,
    safetyScore: input.safetyScore,
    safetyConfidence: input.safetyConfidence,
    opportunityScore: input.opportunityScore,
    verdict,
    reasons,
    quote: input.quote,
    priceImpactLimitPct: input.priceImpactLimitPct ?? PROPOSED_PRICE_IMPACT_LIMITS_PCT[input.preset],
    configVersion: input.configVersion,
    decidedAt: input.decidedAt,
  };
}
