/**
 * P4 — Proof of Decision: the Guardian's allow/block decision,
 * its auditable record, and the record's hash.
 *
 * A decision is computed by the ENGINE, never by the model: a token
 * is allowed for a preset iff it passes that preset's locked
 * thresholds AND carries no danger signal AND a live Jupiter
 * quote-only shows a price impact below the locked limit. Anything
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
 * Price-impact limits (percent), per preset — LOCKED in config,
 * never restated here. They live in config/radar.json under
 * `decision` (version d1-v1, owner approval 2026-12-05): Safe 1,
 * Balanced 2, Degen 5. The service reads them from the loaded
 * config and passes the limit in; the pure decision below takes
 * it as a required input so no hidden default can ever decide.
 * (Before the lock they lived here as PROPOSED_...; the proposal
 * is now the locked value.)
 */

/** Wrapped SOL mint (Jupiter input mint for SOL). */
export const SOL_MINT = 'So11111111111111111111111111111111111111112';

/** Memo program (Solana Memo program, same on devnet and mainnet).
 * Verified live on devnet 2026-12-05 via getAccountInfo:
 * executable, owned by BPFLoader2. NOTE: the address ending
 * `...HyDzeBnC6E4iYr6` (same 29-char prefix, different tail) does
 * NOT exist on devnet — it was used here until 2026-12-05 and every
 * sendMemo simulation failed with "program does not exist". Do not
 * "fix" this back to that tail. */
export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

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
  /** The price-impact limit applied (percent) — from the locked decision config (d1-v1), passed in by the caller. */
  priceImpactLimitPct: number;
  /** Config versions the decision was computed under: radar version / decision version (e.g. 'p2-v2/d1-v1'). */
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
  /** The price-impact limit applied (percent) — required, read from the locked decision config by the caller. */
  priceImpactLimitPct: number;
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
  const limit = input.priceImpactLimitPct;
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
    priceImpactLimitPct: input.priceImpactLimitPct,
    configVersion: input.configVersion,
    decidedAt: input.decidedAt,
  };
}
