/**
 * Policy engine — the decision brain.
 *
 * Concept 1 (core): target allocation + drift threshold + DCA schedule.
 * Concept 3 (rule on the same execution path): circuit breaker per holding.
 * Concept 2 (signal only): see src/signals/smart-money.ts — it NEVER
 * produces a trade here.
 *
 * Every decision cites the numbers that triggered it (price, drift %,
 * threshold). No price data -> no decision, never a guess.
 *
 * Risk Guardian signals are DEMO-ONLY: 15m/1h price drops derived from
 * GET /coins/{id}/market_chart (free Demo, verified live). There is NO
 * liquidity-removal, holder-dump, or pool sell-volume detection in this
 * file — those need Analyst-key endpoints that are unverified for the
 * hackathon key (live-probed 2026-12-01: the onchain pool endpoints
 * return 401 without a key). Do not re-add them without a verified
 * endpoint + a probe.
 */
import * as fs from 'fs';
import type { RecommendedExit } from './exit-approval';

export interface TargetAsset {
  coinId: string;
  targetPct: number;
}

export interface DcaPolicy {
  enabled: boolean;
  buyCoin: string;
  amountUsd: number;
  intervalHours: number;
  payWith: string;
}

export interface CircuitBreakerPolicy {
  enabled: boolean;
  /** Trip when the price falls this much in 15 min (Demo market_chart). */
  priceDrop15mPct: number;
  /** Trip when the price falls this much in 1h (Demo market_chart). */
  priceDrop1hPct: number;
}

export interface Policy {
  version: number;
  targets: Record<string, TargetAsset>;
  driftThresholdPct: number;
  minTradeUsd: number;
  maxSlippageBps: number;
  dca: DcaPolicy;
  circuitBreaker: CircuitBreakerPolicy;
  smartMoney: { enabled: boolean; watchWallets: string[]; minPnl30dPct: number; maxMirrorUsd: number };
}

export function loadPolicy(path: string): Policy {
  const raw = fs.readFileSync(path, 'utf-8');
  const policy = JSON.parse(raw) as Policy;
  const total = Object.values(policy.targets).reduce((s, t) => s + t.targetPct, 0);
  if (Math.abs(total - 100) > 0.01) {
    throw new Error(`policy targets must sum to 100, got ${total}`);
  }
  return policy;
}

export interface Holding {
  symbol: string;
  coinId: string;
  amount: number; // token units
  priceUsd: number; // live CoinGecko price
  priceChange24hPct?: number;
}

export interface HoldingValue extends Holding {
  valueUsd: number;
  currentPct: number;
  targetPct: number;
  driftPct: number; // currentPct - targetPct, in percentage points
}

export function valueHoldings(policy: Policy, holdings: Holding[]): HoldingValue[] {
  const totalUsd = holdings.reduce((s, h) => s + h.amount * h.priceUsd, 0);
  return holdings.map((h) => {
    const valueUsd = h.amount * h.priceUsd;
    const targetPct = policy.targets[h.symbol]?.targetPct ?? 0;
    const currentPct = totalUsd > 0 ? (valueUsd / totalUsd) * 100 : 0;
    return { ...h, valueUsd, currentPct, targetPct, driftPct: currentPct - targetPct };
  });
}

export interface RebalanceTrade {
  from: string;
  to: string;
  amountUsd: number;
  reason: string;
}

export interface Decision {
  kind: 'hold' | 'rebalance' | 'dca' | 'circuit-breaker' | 'no-data';
  reason: string;
  trades: RebalanceTrade[];
  details: Record<string, unknown>;
}

/** Build the rebalance plan: sell overweight assets, buy underweight ones. */
export function decideRebalance(policy: Policy, valued: HoldingValue[]): Decision {
  const totalUsd = valued.reduce((s, h) => s + h.valueUsd, 0);
  if (totalUsd <= 0) {
    return { kind: 'no-data', reason: 'Total portfolio value is 0 — no prices or no holdings, no decision.', trades: [], details: {} };
  }
  const worst = valued.reduce((a, b) => (Math.abs(b.driftPct) > Math.abs(a.driftPct) ? b : a));
  if (Math.abs(worst.driftPct) <= policy.driftThresholdPct) {
    return {
      kind: 'hold',
      reason: `All holdings within ±${policy.driftThresholdPct}% drift. Largest drift: ${worst.symbol} ${worst.driftPct.toFixed(2)}pp.`,
      trades: [],
      details: { totalUsd, largestDrift: { symbol: worst.symbol, driftPct: worst.driftPct } },
    };
  }
  // Sell the overweight, buy the most underweight, in USD terms.
  const sellers = valued.filter((h) => h.driftPct > 0).sort((a, b) => b.driftPct - a.driftPct);
  const buyers = valued.filter((h) => h.driftPct < 0).sort((a, b) => a.driftPct - b.driftPct);
  const trades: RebalanceTrade[] = [];
  let sellPool = 0;
  for (const s of sellers) {
    const excessUsd = (s.driftPct / 100) * totalUsd;
    if (excessUsd >= policy.minTradeUsd) sellPool += excessUsd;
  }
  for (const b of buyers) {
    const deficitUsd = (-b.driftPct / 100) * totalUsd;
    if (deficitUsd < policy.minTradeUsd || sellPool <= 0) continue;
    const amountUsd = Math.min(deficitUsd, sellPool);
    const from = sellers[0].symbol;
    trades.push({
      amountUsd: Math.round(amountUsd * 100) / 100,
      from,
      reason: `${b.symbol} is ${b.driftPct.toFixed(2)}pp under target (${b.currentPct.toFixed(1)}% vs ${b.targetPct}%), ${from} is ${sellers[0].driftPct.toFixed(2)}pp over.`,
      to: b.symbol,
    });
    sellPool -= amountUsd;
  }
  return {
    details: {
      totalUsd,
      trigger: { symbol: worst.symbol, driftPct: worst.driftPct, thresholdPct: policy.driftThresholdPct },
    },
    kind: 'rebalance',
    reason: `${worst.symbol} drifted ${worst.driftPct.toFixed(2)}pp beyond the ±${policy.driftThresholdPct}% threshold.`,
    trades,
  };
}

/**
 * DCA: due when the last DCA was >= intervalHours ago.
 *
 * FAIL-CLOSED rule: when lastDcaAtMs is null (never ran / state missing),
 * DCA is NOT due. The caller must anchor the schedule at nowMs and
 * persist it — the first DCA fires only after a full interval has
 * elapsed. Never default to "due now": that was the bug that fired a
 * $5 DCA every 5-minute cycle (~$1,440/day live).
 */
export function decideDca(
  policy: Policy,
  nowMs: number,
  lastDcaAtMs: number | null,
  usdcBalanceUsd: number,
): Decision | null {
  if (!policy.dca.enabled) return null;
  if (lastDcaAtMs === null) {
    return {
      details: { intervalHours: policy.dca.intervalHours },
      kind: 'no-data',
      reason: `DCA has never run — anchoring the schedule now; first DCA is due after ${policy.dca.intervalHours}h, not immediately.`,
      trades: [],
    };
  }
  if (nowMs - lastDcaAtMs < policy.dca.intervalHours * 3_600_000) return null;
  if (usdcBalanceUsd < policy.dca.amountUsd) {
    return {
      details: { neededUsd: policy.dca.amountUsd, haveUsd: usdcBalanceUsd },
      kind: 'no-data',
      reason: `DCA due but only $${usdcBalanceUsd.toFixed(2)} ${policy.dca.payWith} available, need $${policy.dca.amountUsd}. Skipping.`,
      trades: [],
    };
  }
  return {
    details: { amountUsd: policy.dca.amountUsd, buyCoin: policy.dca.buyCoin, payWith: policy.dca.payWith },
    kind: 'dca',
    reason: `DCA schedule due: buy $${policy.dca.amountUsd} ${policy.dca.buyCoin} with ${policy.dca.payWith}.`,
    trades: [{ amountUsd: policy.dca.amountUsd, from: policy.dca.payWith, reason: 'Scheduled DCA buy.', to: policy.dca.buyCoin }],
  };
}

// ---------------------------------------------------------------------------
// Circuit breaker (Concept 3 as a rule on the same execution path)
// ---------------------------------------------------------------------------

export interface BreakerSignals {
  symbol: string;
  /**
   * % price change over the last 15 min, from Demo market_chart
   * (5-min points). Negative = falling.
   */
  priceDrop15mPct?: number;
  /** % price change over the last 1h, from Demo market_chart. */
  priceDrop1hPct?: number;
}

export interface BreakerTrip {
  symbol: string;
  tripped: boolean;
  reasons: string[];
  exitTo: string;
}

export function evaluateCircuitBreaker(policy: Policy, signals: BreakerSignals): BreakerTrip {
  const cb = policy.circuitBreaker;
  const reasons: string[] = [];
  if (!cb.enabled) return { exitTo: 'USDC', reasons, symbol: signals.symbol, tripped: false };
  if (signals.priceDrop15mPct !== undefined && signals.priceDrop15mPct <= cb.priceDrop15mPct) {
    reasons.push(`Price fell ${signals.priceDrop15mPct}% in 15 min (threshold ${cb.priceDrop15mPct}%).`);
  }
  if (signals.priceDrop1hPct !== undefined && signals.priceDrop1hPct <= cb.priceDrop1hPct) {
    reasons.push(`Price fell ${signals.priceDrop1hPct}% in 1h (threshold ${cb.priceDrop1hPct}%).`);
  }
  return { exitTo: 'USDC', reasons, symbol: signals.symbol, tripped: reasons.length > 0 };
}

// ---------------------------------------------------------------------------
// Decision merge: rebalance + DCA + breaker trips into one trade list.
// A breaker trip for a holding OVERRIDES everything else for that holding:
// its rebalance sell is dropped (never re-buy what is exiting) — but the
// breaker itself produces NO trade. Per D4 / A2 / A3, a trip only produces
// a RecommendedExit; execution requires an explicit owner EXIT_APPROVED
// matched by src/agent/exit-approval.ts (wired in index.ts, Item 5).
// DCA is halted for the whole cycle while any risk is detected.
// ---------------------------------------------------------------------------

export interface CombinedDecision {
  kind: Decision['kind'];
  trades: RebalanceTrade[];
  /** Breaker trips as recommendations only — NEVER trades (D4 / A2). */
  recommendedExits: RecommendedExit[];
  /** True when a breaker trip halted DCA this cycle. */
  dcaHalted: boolean;
  haltReason?: string;
  reasonParts: string[];
}

export function combineDecisions(
  policy: Policy,
  rebalance: Decision,
  dca: Decision | null,
  trips: BreakerTrip[],
  valued: HoldingValue[],
  opts?: { cycleId?: string; nowMs?: number },
): CombinedDecision {
  const trippedSymbols = new Set(trips.map((t) => t.symbol));
  // Breaker trip supersedes ANY rebalance trade touching the tripped
  // holding — selling it (already exiting) or buying it (would re-buy
  // what the breaker just exited).
  const trades = rebalance.trades.filter((t) => !trippedSymbols.has(t.from) && !trippedSymbols.has(t.to));
  // D4: a trip produces a recommendedExit, NOT a trade. The exit trade
  // itself is created by index.ts (Item 5) ONLY when matchApprovedExit
  // returns an owner approval — never here.
  const nowMs = opts?.nowMs ?? Date.now();
  const cycleId = opts?.cycleId ?? '';
  const recommendedExits: RecommendedExit[] = [];
  for (const trip of trips) {
    const holding = valued.find((h) => h.symbol === trip.symbol);
    if (holding && holding.valueUsd >= policy.minTradeUsd) {
      recommendedExits.push({
        amountUsd: Math.round(holding.valueUsd * 100) / 100,
        asset: trip.symbol,
        breakerSignal: trip.reasons.join(' '),
        createdAt: new Date(nowMs).toISOString(),
        cycleId,
        expiresAt: new Date(nowMs + 24 * 3600 * 1000).toISOString(),
        reason: 'Circuit breaker tripped: ' + trip.reasons.join(' '),
      });
    }
  }
  const dcaHalted = trips.length > 0;
  let haltReason: string | undefined;
  if (dca && dca.kind === 'dca') {
    if (dcaHalted) {
      haltReason = `DCA halted: circuit breaker tripped for ${trips.map((t) => t.symbol).join(', ')} — no DCA buy while risk is detected.`;
    } else {
      trades.push(...dca.trades);
    }
  }
  const kind: Decision['kind'] =
    trips.length > 0
      ? 'circuit-breaker'
      : rebalance.kind === 'rebalance' || (dca?.kind === 'dca' && !dcaHalted)
        ? (rebalance.kind === 'rebalance' ? 'rebalance' : 'dca')
        : rebalance.kind;
  const reasonParts = [rebalance.reason];
  if (dca) reasonParts.push(dca.reason);
  if (haltReason) reasonParts.push(haltReason);
  for (const t of trips) reasonParts.push(`BREAKER ${t.symbol}: ${t.reasons.join(' ')}`);
  return { dcaHalted, haltReason, kind, reasonParts, recommendedExits, trades };
}
