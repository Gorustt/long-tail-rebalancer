/**
 * P4 — DecisionService: one Guardian decision, end to end.
 *
 * decide() runs the whole chain for a token + preset:
 *   1. Live Jupiter quote-only (taker-less GET /order, SOL → token
 *      at the preset's SOL size). Quote-only by construction: the
 *      response carries transaction: null and this service never
 *      calls /execute, never builds a swap, never signs one.
 *   2. Engine decision (computeDecision): preset verdict + danger
 *      + quote + the locked price-impact limit (config d1-v1).
 *   3. The decision record is stored locally (state/decision-
 *      records/) with proofStatus 'pending'.
 *   4. The pending-memo queue drains (oldest first) when a funded
 *      devnet keypair is available; otherwise the record stays
 *      pending — the card says so, and nothing crashes.
 *
 * The service never throws for an unfunded wallet, a missing
 * keypair, or a failed quote: those are decision inputs (block
 * with a reason / proof pending), not crashes. A caller that
 * cannot build the service at all (no devnet RPC configured)
 * simply gets no decision card (the engine's pending card).
 */
import { Connection } from '@solana/web3.js';
import { envString } from '../util/env';
import { getOrder } from '../solana/jupiter';
import { validateQuoteResponse as validateQuote } from '../analysis/quote';
import { DEFAULT_RADAR_CONFIG, loadRadarConfig } from '../intelligence/radar-scores';
import * as path from 'path';
import {
  buildDecisionRecord,
  devnetExplorerTxUrl,
  hashDecisionRecord,
  PRESET_SOL_LAMPORTS,
  SOL_MINT,
  type DecisionPreset,
  type DecisionQuote,
  type DecisionRecord,
  type PresetVerdict,
  type StoredDecisionRecord,
} from './decision';
import {
  appendDecisionRecord,
  drainPendingDecisionMemos,
  getDevnetBalance,
  loadDevnetKeypair,
  MIN_BALANCE_LAMPORTS,
  readPendingDecisionRecords,
} from './memo';

export interface DecisionServiceInput {
  mint: string;
  symbol: string | null;
  preset: DecisionPreset;
  safetyScore: number | null;
  safetyConfidence: number | null;
  opportunityScore: number | null;
  presetVerdict: PresetVerdict;
  dangers: string[];
}

/** The decision card the chat shows (matches GuardianDecisionCard in src/chat/engine.ts, structurally). */
export interface DecisionCard {
  verdict: 'allow' | 'block' | 'pending';
  devnetHash: string | null;
  note: string;
  reason: string;
  quote: DecisionQuote | null;
  explorerUrl: string | null;
  proofStatus: 'anchored' | 'pending';
}

export interface DecisionOutcome {
  card: DecisionCard;
  record: StoredDecisionRecord;
}

export interface DecisionServiceOptions {
  /** Devnet RPC URL (SOLANA_RPC_URL — devnet only; the radar's mainnet RPC is never used here). */
  devnetRpcUrl: string;
  /** Path to the devnet keypair file (DEVNET_KEYPAIR_PATH, outside the repo). Undefined when not configured. */
  keypairPath: string | undefined;
  /** State dir for decision records (state/decision-records/). */
  stateDir: string;
  /** Repo root, for the keypair-path safety check. */
  repoRoot: string;
  /** Injectable Jupiter fetch (tests pass a fake; live uses global fetch). */
  fetchFn?: typeof fetch;
  /** Injectable devnet connection (tests pass a fake). */
  connection?: Connection;
}

/** The Jupiter quote for one decision, or null when no quote could be obtained (with the reason). */
async function fetchSolQuote(
  mint: string,
  preset: DecisionPreset,
  fetchFn: typeof fetch | undefined,
): Promise<{ quote: DecisionQuote | null; failure: string | null }> {
  const inAmountLamports = PRESET_SOL_LAMPORTS[preset];
  try {
    const resp = await getOrder(
      { amount: String(inAmountLamports), inputMint: SOL_MINT, outputMint: mint },
      { fetchFn },
    );
    // Taker-less quote-only validation (same fail-closed checks as
    // the P0 quote path). Note: validateQuoteResponse in
    // jupiter.ts is the EXECUTION validator (requires a
    // transaction) — the quote validator lives in analysis/quote.
    validateQuote(resp);
    // priceImpactPct is carried only when the response has a
    // valid numeric value. The live API sends it as a STRING
    // (e.g. "-0.00024...") — numeric strings are accepted too
    // (same rule as the P0 quote path in src/analysis/quote.ts).
    // A non-numeric or absent value stays null, and the engine
    // blocks the decision on it (fail-closed).
    const raw = resp as unknown as { priceImpactPct?: unknown; routePlan?: unknown };
    const rawImpact = raw.priceImpactPct;
    const priceImpactPct =
      typeof rawImpact === 'number' && Number.isFinite(rawImpact)
        ? rawImpact
        : typeof rawImpact === 'string' && rawImpact.trim() !== '' && Number.isFinite(Number(rawImpact))
          ? Number(rawImpact)
          : null;
    const routeLabels: string[] = [];
    if (Array.isArray(raw.routePlan)) {
      for (const leg of raw.routePlan as { swapInfo?: { label?: unknown } }[]) {
        if (typeof leg?.swapInfo?.label === 'string') routeLabels.push(leg.swapInfo.label);
      }
    }
    return {
      failure: null,
      quote: {
        inAmountLamports,
        outAmountRaw: resp.outAmount,
        priceImpactPct,
        quotedAt: new Date().toISOString(),
        routeLabels,
        router: resp.router,
      },
    };
  } catch (e) {
    return { failure: e instanceof Error ? e.message : String(e), quote: null };
  }
}

export class DecisionService {
  private readonly connection: Connection;
  private readonly devnetRpcUrl: string;
  private readonly fetchFn: typeof fetch | undefined;
  private readonly keypairPath: string | undefined;
  private readonly repoRoot: string;
  private readonly stateDir: string;

  constructor(opts: DecisionServiceOptions) {
    this.connection = opts.connection ?? new Connection(opts.devnetRpcUrl, 'confirmed');
    this.devnetRpcUrl = opts.devnetRpcUrl;
    this.fetchFn = opts.fetchFn;
    this.keypairPath = opts.keypairPath;
    this.repoRoot = opts.repoRoot;
    this.stateDir = opts.stateDir;
  }

  /** Devnet public key of the memo wallet, or null when the keypair is not configured/readable. Never exposes the secret. */
  publicKey(): string | null {
    try {
      return loadDevnetKeypair(this.keypairPath, this.repoRoot).publicKey.toBase58();
    } catch {
      return null;
    }
  }

  /** Devnet SOL balance of the memo wallet (lamports), or null when the keypair/connection is unavailable. */
  async balanceLamports(): Promise<number | null> {
    try {
      const keypair = loadDevnetKeypair(this.keypairPath, this.repoRoot);
      return await getDevnetBalance(this.connection, keypair.publicKey);
    } catch {
      return null;
    }
  }

  /** Pending memo count (decision records waiting for their devnet memo). */
  pendingCount(): number {
    return readPendingDecisionRecords(this.stateDir).length;
  }

  /**
   * Compute one decision and anchor its proof. Never throws for
   * a missing quote, an unfunded wallet, or a missing keypair —
   * those become a block reason / a pending proof on the card.
   * Throws only on a local storage failure (the record must be
   * stored before anything else happens).
   */
  async decide(input: DecisionServiceInput): Promise<DecisionOutcome> {
    const decidedAt = new Date().toISOString();
    // A failed quote is recorded as a null quote; the engine
    // blocks with the reason. The failure text itself is kept out
    // of the record (a transport detail, not decision data) — the
    // block reason says the quote was unavailable.
    const { quote } = await fetchSolQuote(input.mint, input.preset, this.fetchFn);
    const quoteForRecord: DecisionQuote | null = quote;
    // Config the decision was computed under: the locked
    // config/radar.json (radar thresholds p2-v2 + decision
    // limits d1-v1), falling back to the compiled defaults
    // when the file is unreadable. The record carries both
    // versions (p2-v2/d1-v1); the limit comes from the config,
    // never from a constant in code.
    let cfg = DEFAULT_RADAR_CONFIG;
    try {
      cfg = loadRadarConfig(path.join(this.repoRoot, 'config', 'radar.json'));
    } catch {
      cfg = DEFAULT_RADAR_CONFIG;
    }
    const configVersion = `${cfg.version}/${cfg.decision.version}`;
    const priceImpactLimitPct = cfg.decision.priceImpactLimitsPct[input.preset];
    const record: DecisionRecord = buildDecisionRecord({
      configVersion,
      dangers: input.dangers,
      decidedAt,
      mint: input.mint,
      opportunityScore: input.opportunityScore,
      preset: input.preset,
      presetVerdict: input.presetVerdict,
      priceImpactLimitPct,
      quote: quoteForRecord,
      safetyConfidence: input.safetyConfidence,
      safetyScore: input.safetyScore,
      symbol: input.symbol,
    });
    const recordHash = hashDecisionRecord(record);
    const stored: StoredDecisionRecord = { ...record, memoTx: null, proofStatus: 'pending', recordHash };
    appendDecisionRecord(this.stateDir, stored);
    // Drain the queue (oldest first, this record included when
    // its turn comes). A missing keypair or an unfunded wallet
    // leaves everything pending — the card says so.
    let memoTx: string | null = null;
    try {
      const keypair = loadDevnetKeypair(this.keypairPath, this.repoRoot);
      const balance = await getDevnetBalance(this.connection, keypair.publicKey);
      if (balance >= MIN_BALANCE_LAMPORTS) {
        const drained = await drainPendingDecisionMemos(this.connection, keypair, this.stateDir);
        memoTx = drained.sent.find((s) => s.recordHash === recordHash)?.memoTx ?? null;
      }
    } catch {
      // Keypair unreadable / devnet unreachable: proof stays pending.
      memoTx = null;
    }
    const anchored = memoTx !== null;
    const card: DecisionCard = {
      devnetHash: memoTx,
      explorerUrl: memoTx === null ? null : devnetExplorerTxUrl(memoTx),
      note:
        record.verdict === 'allow'
          ? `Guardian allows ${input.preset} (${(PRESET_SOL_LAMPORTS[input.preset] / 1_000_000_000).toFixed(2)} SOL) — ` +
            `Safety ${input.safetyScore ?? 'n/a'}, Opportunity ${input.opportunityScore ?? 'n/a'}.`
          : `Guardian blocks ${input.preset}: ${record.reasons.join('; ')}.`,
      proofStatus: anchored ? 'anchored' : 'pending',
      quote: quoteForRecord,
      reason: record.verdict === 'allow' ? 'Passes the preset, no danger, price impact inside the locked limit.' : record.reasons.join('; '),
      verdict: record.verdict,
    };
    if (!anchored) {
      card.note += ' Devnet proof pending — the memo is queued and will be sent once the devnet wallet is funded.';
    }
    return { card, record: { ...stored, memoTx, proofStatus: anchored ? 'anchored' : 'pending' } };
  }
}

/** Build a DecisionService from the process env (SOLANA_RPC_URL devnet + DEVNET_KEYPAIR_PATH), or null when the devnet RPC is not configured. */
export function decisionServiceFromEnv(stateDir: string, repoRoot: string): DecisionService | null {
  const devnetRpcUrl = envString('SOLANA_RPC_URL');
  if (devnetRpcUrl === undefined) return null;
  return new DecisionService({
    devnetRpcUrl,
    keypairPath: envString('DEVNET_KEYPAIR_PATH'),
    repoRoot,
    stateDir,
  });
}
