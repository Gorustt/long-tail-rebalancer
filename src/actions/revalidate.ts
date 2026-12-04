/**
 * Item 4 (MVP BASIC) — pre-execution revalidation, per-trade only.
 *
 * Pure functions, no I/O. Called by executeTrade (src/actions/
 * rebalance.ts) immediately before an order is requested (pre-order)
 * and immediately after a validated order is obtained (post-order).
 *
 * MVP scope (owner MVP priority update 2026-12-03): basic guardrails
 * ONLY — order size, balance, drift-still-valid, slippage. There is
 * NO systemic halt here (RPC failure / uncomputable risk /
 * inconsistent state halting the whole cycle) and NO thorough
 * revalidation — those are Stage 2.
 *
 * On ANY failed check the trade aborts with status 'quote-failed'
 * (returned by executeTrade). Other trades in the same cycle are
 * unaffected — per-trade abort only, no systemic halt in MVP.
 */
import type { HoldingValue, Policy, RebalanceTrade } from '../agent/policy';

export type TradeKind = 'rebalance' | 'dca' | 'exit';

export type RevalidationResult = { ok: true } | { ok: false; reason: string };

/**
 * Pre-order revalidation, checks in order (a) -> (b) -> (c); the
 * first failure wins.
 *  (a) size: trade.amountUsd must be >= policy.minTradeUsd.
 *  (b) balance: the `from` holding must exist and its USD value must
 *      cover trade.amountUsd (the balance ceiling — a trade may not
 *      exceed the available value of its `from` holding).
 *  (c) drift (rebalance trades ONLY): the `from` holding's |driftPct|
 *      must still be > policy.driftThresholdPct — the reason for the
 *      trade must still exist at revalidation time. DCA trades are
 *      schedule-driven and exit trades are breaker-driven, so both
 *      skip the drift check.
 * `prices` is accepted for future use (Stage 2 quote revalidation);
 * it is not needed by the MVP checks and no extra check is invented
 * from it.
 */
export function revalidateTrade(input: {
  trade: RebalanceTrade;
  kind: TradeKind;
  holdings: HoldingValue[];
  prices: Record<string, number>;
  policy: Policy;
}): RevalidationResult {
  const { trade, kind, holdings, policy } = input;
  // (a) Order size limits.
  if (trade.amountUsd < policy.minTradeUsd) {
    return {
      ok: false,
      reason: `trade amount $${trade.amountUsd} ${trade.from} -> ${trade.to} is below minTradeUsd $${policy.minTradeUsd}`,
    };
  }
  // (b) Balance check against the `from` holding.
  const holding = holdings.find((h) => h.symbol === trade.from);
  if (!holding) {
    return {
      ok: false,
      reason: `no holding for ${trade.from} — cannot verify balance for $${trade.amountUsd} trade`,
    };
  }
  if (holding.valueUsd < trade.amountUsd) {
    return {
      ok: false,
      reason: `insufficient balance for ${trade.from}: $${holding.valueUsd.toFixed(2)} available, $${trade.amountUsd} required`,
    };
  }
  // (c) Drift still valid — rebalance trades only.
  if (kind === 'rebalance' && Math.abs(holding.driftPct) <= policy.driftThresholdPct) {
    return {
      ok: false,
      reason: `drift back within threshold for ${trade.from}: |${holding.driftPct.toFixed(2)}pp| <= ${policy.driftThresholdPct}pp — reason for the trade is gone`,
    };
  }
  return { ok: true };
}

/**
 * Post-order slippage check: the quoted price impact must stay
 * within the policy slippage budget (maxSlippageBps, in basis
 * points; 50 bps = 0.5%). A non-finite impact is uncomputable and
 * aborts fail-closed — never sign a quote whose impact cannot be
 * verified.
 */
export function revalidateQuote(input: { priceImpactPct: number; maxSlippageBps: number }): RevalidationResult {
  const { priceImpactPct, maxSlippageBps } = input;
  if (!Number.isFinite(priceImpactPct)) {
    return { ok: false, reason: `price impact ${priceImpactPct} is not finite — cannot verify slippage, refusing to sign` };
  }
  const maxImpactPct = maxSlippageBps / 100;
  if (priceImpactPct > maxImpactPct) {
    return {
      ok: false,
      reason: `price impact ${priceImpactPct}% exceeds max slippage ${maxImpactPct}% (${maxSlippageBps} bps)`,
    };
  }
  return { ok: true };
}
