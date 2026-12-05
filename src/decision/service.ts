/**
 * P4 — DecisionService: one Guardian decision, end to end.
 *
 * decide() runs the whole chain for a token + preset:
 *   1. Live Jupiter quote-only (taker-less GET /order, SOL → token
 *      at the preset's SOL size). Quote-only by construction: the
 *      response carries transaction: null and this service never
 *      calls /execute, never builds a swap, never signs one.
 *   2. Engine decision (computeDecision): preset verdict + danger
 *      + quote + the locked price-impact limit (config d1-v2).
 *      When Safety or Opportunity confidence is below 50 the
 *      verdict is 'not_enough_data' — never an allow — unless a
 *      real danger is measured, which still blocks.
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
import type { CoinGeckoTier } from '../intelligence/coingecko';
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
  opportunityConfidence: number | null;
  presetVerdict: PresetVerdict;
  dangers: string[];
  /**
   * The parts that were NOT checked, in plain words (e.g.
   * "holder concentration", "holder growth"). Shown on the card
   * as "Not checked: ..." when scoring is light.
   */
  notChecked?: string[];
  /** 'full' = the full signal set, 'light' = holder / early-buyer signals missing. */
  scoring?: 'full' | 'light';
  /**
   * Which CoinGecko plan the token's data came from. When 'demo'
   * the card carries the Demo note ("holder data unavailable —
   * use an Analyst key for full checks").
   */
  coinGeckoTier?: CoinGeckoTier;
}

/**
 * The decision card the chat shows (matches GuardianDecisionCard
 * in src/chat/engine.ts, structurally).
 *
 * P6: the card carries the structured decision data the dashboard
 * needs, so the UI never has to parse the `note` string: the
 * Safety/Opportunity scores with their confidences (never a bare
 * number), the "Not checked" list when scoring is light, the
 * config version, and when the decision was made. All of it is
 * already computed for the stored record — the card just surfaces
 * it.
 */
export interface DecisionCard {
  verdict: 'allow' | 'block' | 'not_enough_data' | 'pending';
  devnetHash: string | null;
  note: string;
  reason: string;
  quote: DecisionQuote | null;
  explorerUrl: string | null;
  proofStatus: 'anchored' | 'pending';
  /** The token the decision is about. */
  mint: string;
  symbol: string | null;
  /** The preset the decision was computed under. */
  preset: DecisionPreset;
  /** Scores with their confidences — a score is never shown without its confidence. */
  safetyScore: number | null;
  safetyConfidence: number | null;
  opportunityScore: number | null;
  opportunityConfidence: number | null;
  /** Parts that were NOT checked, in plain words (empty when scoring is full). */
  notChecked: string[];
  /** 'full' = the full signal set, 'light' = holder / early-buyer signals missing. */
  scoring: 'full' | 'light';
  /** Config versions the decision was computed under, e.g. 'p2-v2/d1-v2'. */
  configVersion: string;
  /** When the decision was computed (ISO). */
  decidedAt: string;
  /** The price-impact limit applied (percent), from the locked decision config (d1-v2). */
  priceImpactLimitPct: number;
}

/** The Demo note: holder data is Analyst-only, so a Demo decision is always made on partial data. */
export const DEMO_KEY_NOTE = 'Demo key: holder data unavailable. Use an Analyst key for full checks.';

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
    // limits d1-v2), falling back to the compiled defaults
    // when the file is unreadable. The record carries both
    // versions (p2-v2/d1-v2); the limit comes from the config,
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
      notChecked: input.notChecked,
      opportunityConfidence: input.opportunityConfidence,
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
    // A Safety/Opportunity number is never shown bare — its
    // confidence always stands next to it (d1-v2). When the token
    // was scored light, the card also lists what was not checked,
    // and when the data came from a Demo key it says so. The
    // 'not_enough_data' reason already lists the missing parts, so
    // its note does not repeat the list.
    const scoresLine =
      `Safety ${input.safetyScore ?? 'n/a'} (confidence ${input.safetyConfidence ?? '?'})` +
      `, Opportunity ${input.opportunityScore ?? 'n/a'} (confidence ${input.opportunityConfidence ?? '?'})`;
    const notCheckedLine =
      (input.scoring ?? 'full') === 'light' && (input.notChecked ?? []).length > 0
        ? ` Not checked: ${(input.notChecked ?? []).join(', ')}.`
        : '';
    const demoLine = input.coinGeckoTier === 'demo' ? ` ${DEMO_KEY_NOTE}` : '';
    let note: string;
    if (record.verdict === 'allow') {
      note =
        `Guardian allows ${input.preset} (${(PRESET_SOL_LAMPORTS[input.preset] / 1_000_000_000).toFixed(2)} SOL) — ` +
        `${scoresLine}.${notCheckedLine}${demoLine}`;
    } else if (record.verdict === 'not_enough_data') {
      note = `Guardian cannot decide on ${input.preset}. ${record.reasons.join('; ')}.${demoLine}`;
    } else {
      note = `Guardian blocks ${input.preset}: ${record.reasons.join('; ')}.${notCheckedLine}${demoLine}`;
    }
    const card: DecisionCard = {
      configVersion,
      decidedAt,
      devnetHash: memoTx,
      explorerUrl: memoTx === null ? null : devnetExplorerTxUrl(memoTx),
      mint: input.mint,
      notChecked: input.notChecked ?? [],
      note,
      opportunityConfidence: input.opportunityConfidence,
      opportunityScore: input.opportunityScore,
      preset: input.preset,
      priceImpactLimitPct,
      proofStatus: anchored ? 'anchored' : 'pending',
      quote: quoteForRecord,
      reason: record.verdict === 'allow' ? 'Passes the preset, no danger, price impact inside the locked limit.' : record.reasons.join('; '),
      safetyConfidence: input.safetyConfidence,
      safetyScore: input.safetyScore,
      scoring: input.scoring ?? 'full',
      symbol: input.symbol,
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
