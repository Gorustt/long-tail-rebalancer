/**
 * AI Chat context builder — the grounded data the chat answers from.
 *
 * Reads the four Guardian components, read-only, from local files:
 *   - Portfolio: `<stateDir>/state.json` via `loadAgentState`
 *   - Strategy/policy: `config/policy.json` via `loadPolicy`
 *     (default path mirrors the agent: `POLICY_PATH` env or
 *     `config/policy.json` relative to the working directory)
 *   - Decisions + trade engine: `<stateDir>/decisions.jsonl`
 *     via `DecisionLog.readAll` (the audit trail: decision, reason,
 *     trades + statuses, tx outcomes, approvals, router)
 *   - Token Radar: `<stateDir>/intelligence.json`, parsed and
 *     validated with `validateSnapshot` (full snapshot, not just the
 *     top-5 summary — the chat needs component scores and facts)
 *
 * Every section degrades to "not available" when its file is missing
 * or invalid. Nothing is invented: a missing file never produces a
 * number, and a corrupt file is reported as unavailable, never
 * papered over. A transaction counts as successful ONLY when the
 * decision log shows a CONFIRMED on-chain outcome — "sent" is never
 * "succeeded", and an UNKNOWN outcome is never a success.
 */
import * as fs from 'fs';
import * as path from 'path';
import { loadAgentState } from '../agent/state';
import { envString, valueOr } from '../util/env';
import { DecisionLog, type LogEntry } from '../agent/decision-log';
import { loadPolicy, type Policy } from '../agent/policy';
import { validateSnapshot } from '../intelligence/snapshot';
import type { RadarSnapshot, ScoredToken } from '../intelligence/types';
import type { AnalysisRecord } from '../analysis/history';

export interface ChatContext {
  portfolio: string;
  strategy: string;
  lastDecision: string;
  tradeEngine: string;
  radar: string;
  /**
   * Analysis Engine section, verbatim from a STORED AnalysisRecord
   * (never recomputed — the stored status is the authoritative
   * backend status). Absent when no record was supplied.
   */
  analysis?: string;
  /**
   * True when the portfolio section carries personal holdings
   * data AND demo mode is not explicitly enabled. The engine
   * must never send such a context to an LLM provider (privacy
   * fail-closed, Stage D2).
   *
   * Demo mode is an EXPLICIT operator assertion (the `demoMode`
   * option on buildChatContext) that the state dir holds
   * synthetic demo data. It is never inferred from a directory
   * name: a path segment such as `state-demo` classifies
   * nothing. Anything not explicitly demo is treated as
   * personal by default.
   */
  containsPersonalData: boolean;
}

function fmtUsd(v: number | null | undefined): string {
  return typeof v === 'number' ? `$${v}` : '—';
}

function fmtNum(v: number | null | undefined, digits = 1): string {
  return typeof v === 'number' ? v.toFixed(digits) : '—';
}

/** A score at 1 decimal, without a trailing ".0" (80, 70.8, 66.7 — the radar's own display style). */
function fmtScore(v: number | null | undefined): string {
  if (typeof v !== 'number') return '—';
  return String(Math.round(v * 10) / 10);
}

function portfolioSection(stateDir: string): string {
  const { state, stateKnown } = loadAgentState(stateDir);
  if (!stateKnown) return 'Portfolio: not available yet — no state file has been written.';
  const total = typeof state.totalUsd === 'number' ? `total ${fmtUsd(state.totalUsd)}` : 'total not available yet';
  const cycle = state.lastCycle ? `, last cycle ${state.lastCycle}` : '';
  const rows = Array.isArray(state.holdings) ? (state.holdings as Record<string, unknown>[]) : [];
  const lines = rows.map((h) => {
    const symbol = typeof h.symbol === 'string' ? h.symbol : '—';
    const amount = typeof h.amount === 'number' ? String(h.amount) : '—';
    const current = typeof h.currentPct === 'number' ? `${h.currentPct.toFixed(1)}%` : '—';
    const target = typeof h.targetPct === 'number' ? `${h.targetPct}%` : '—';
    const drift = typeof h.driftPct === 'number' ? `${h.driftPct >= 0 ? '+' : ''}${h.driftPct.toFixed(2)}pp` : '—';
    const value = typeof h.valueUsd === 'number' ? fmtUsd(h.valueUsd) : '—';
    return `  - ${symbol}: ${amount} (${value}), current ${current} vs target ${target}, drift ${drift}`;
  });
  const trips = Array.isArray(state.trips) ? (state.trips as Record<string, unknown>[]) : [];
  const tripped = trips.filter((t) => t.tripped === true);
  const tripText =
    tripped.length > 0
      ? `\n  Breaker trips: ${tripped
          .map((t) => {
            const symbol = typeof t.symbol === 'string' ? t.symbol : '—';
            const reasons = Array.isArray(t.reasons) ? (t.reasons as unknown[]).filter((r): r is string => typeof r === 'string') : [];
            return `${symbol} TRIPPED (${reasons.join(' ')})`;
          })
          .join('; ')}`
      : '\n  Breaker trips: none recorded.';
  return `Portfolio (${total}${cycle}):\n${lines.length > 0 ? lines.join('\n') : '  No holdings recorded yet.'}${tripText}`;
}

function strategySection(policyPath: string | undefined): string {
  // valueOr (not ??): an empty POLICY_PATH="" must mean "unset"
  // (the default), not the empty string (2026-12-05).
  const resolved = valueOr(policyPath ?? envString('POLICY_PATH'), 'config/policy.json');
  let policy: Policy;
  try {
    policy = loadPolicy(resolved);
  } catch {
    return 'Strategy/policy: not available — policy file could not be read or failed validation.';
  }
  const targets = Object.entries(policy.targets)
    .map(([symbol, t]) => `${symbol} ${t.targetPct}%`)
    .join(' / ');
  return (
    `Strategy/policy (from ${resolved}):\n` +
    `  Targets: ${targets}; rebalance when a holding drifts beyond ±${policy.driftThresholdPct}pp.\n` +
    `  DCA: ${policy.dca.enabled ? `buy ${fmtUsd(policy.dca.amountUsd)} ${policy.dca.buyCoin} with ${policy.dca.payWith} every ${policy.dca.intervalHours}h` : 'disabled'}.\n` +
    `  Circuit breaker: ${policy.circuitBreaker.enabled ? `trip at ${policy.circuitBreaker.priceDrop15mPct}% in 15m or ${policy.circuitBreaker.priceDrop1hPct}% in 1h — a trip only produces a recommendedExit, execution needs owner EXIT_APPROVED` : 'disabled'}.\n` +
    `  Limits: min trade ${fmtUsd(policy.minTradeUsd)}, max slippage ${policy.maxSlippageBps}bps. Smart-money signals: ${policy.smartMoney.enabled ? 'enabled (signal only, never trades)' : 'disabled'}.`
  );
}

function formatTradeLine(trade: unknown): string {
  if (typeof trade !== 'object' || trade === null) return String(trade);
  const t = trade as Record<string, unknown>;
  const inner = t.trade as Record<string, unknown> | undefined;
  const status = typeof t.status === 'string' ? t.status : 'unknown status';
  const error = typeof t.error === 'string' ? ` — ${t.error}` : '';
  if (inner && typeof inner.from === 'string' && typeof inner.to === 'string') {
    const amount = typeof inner.amountUsd === 'number' ? ` $${inner.amountUsd}` : '';
    return `${inner.from} → ${inner.to}${amount} (${status})${error}`;
  }
  return `${JSON.stringify(trade)} (${status})${error}`;
}

function decisionSection(stateDir: string): { last: string; engine: string } {
  let entries: LogEntry[];
  try {
    entries = new DecisionLog(stateDir).readAll();
  } catch {
    return {
      engine: 'Trade engine: not available — the decision log is corrupt and cannot be read.',
      last: 'Last decision: not available — the decision log is corrupt and cannot be read.',
    };
  }
  if (entries.length === 0) {
    return {
      engine: 'Trade engine: no decisions logged yet — no trades planned, sent, or confirmed.',
      last: 'Last decision: none logged yet.',
    };
  }
  const last = entries[entries.length - 1];
  const trades = Array.isArray(last.trades) && last.trades.length > 0
    ? `\n  Trades:\n${last.trades.map((t) => `    - ${formatTradeLine(t)}`).join('\n')}`
    : '\n  Trades: none in this decision.';
  const exits = last.recommendedExit !== undefined && last.recommendedExit !== null
    ? `\n  Recommended exits (need owner EXIT_APPROVED): ${JSON.stringify(last.recommendedExit)}`
    : '';
  const lastText =
    `Last decision (${last.timestamp}, ${entries.length} logged total):\n` +
    `  kind=${last.decision}, execution=${last.execution}, mode=${last.mode}\n` +
    `  reason: ${last.reason}${trades}${exits}` +
    (last.dcaHalted ? '\n  DCA was halted this cycle (breaker tripped).' : '') +
    (typeof last.approvalId === 'string' && last.approvalId ? `\n  approvalId: ${last.approvalId}` : '');
  const outcomes = Array.isArray(last.txOutcomes) ? last.txOutcomes : [];
  const confirmed = outcomes.filter((o) => o.outcome === 'confirmed').length;
  const failed = outcomes.filter((o) => o.outcome === 'failed').length;
  const unknown = outcomes.filter((o) => o.outcome === 'unknown').length;
  const { state } = loadAgentState(stateDir);
  const pending = Array.isArray(state.pendingUnknownTx) ? state.pendingUnknownTx : [];
  const engineText =
    `Trade engine (last decision ${last.timestamp}):\n` +
    `  execution=${last.execution}, mode=${last.mode}${typeof last.router === 'string' && last.router ? `, router=${last.router}` : ''}\n` +
    `  Transactions in this decision: ${confirmed} confirmed, ${failed} failed, ${unknown} unknown.` +
    (outcomes.length === 0 ? ' No transactions were sent.' : '') +
    (pending.length > 0 ? `\n  Pending unknown intents (blocking new orders for the same pair): ${pending.join(', ')}` : '\n  Pending unknown intents: none.') +
    (typeof state.lastTxSignature === 'string' && state.lastTxSignature ? `\n  Last CONFIRMED tx: ${state.lastTxSignature}` : '\n  Last confirmed tx: none recorded.');
  return { engine: engineText, last: lastText };
}

function componentLine(c: ScoredToken['components'][number]): string {
  if (c.status !== 'COMPUTABLE') return `${c.key}:—`;
  return `${c.key}:${typeof c.score === 'number' ? c.score : '—'}`;
}

function radarSection(stateDir: string): string {
  const file = path.join(stateDir, 'intelligence.json');
  if (!fs.existsSync(file)) return 'Token Radar: no radar data yet — no radar snapshot has been written.';
  let snapshot: RadarSnapshot;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const check = validateSnapshot(parsed);
    if (!check.ok) return 'Token Radar: not available — the radar snapshot failed validation, so no tokens are shown.';
    snapshot = parsed as RadarSnapshot;
  } catch {
    return 'Token Radar: not available — the radar snapshot is malformed and cannot be read.';
  }
  if (snapshot.tokens.length === 0) return `Token Radar (snapshot ${snapshot.generatedAt}): available, but no tokens scored.`;
  const top = [...snapshot.tokens]
    .sort((a, b) => (typeof b.composite === 'number' ? b.composite : 0) - (typeof a.composite === 'number' ? a.composite : 0))
    .slice(0, 5);
  const lines = top.map((t) => {
    const comps = t.components.map(componentLine).join(' ');
    const f = t.facts;
    // P3: the P2 two-score layer is the one the chat explains — the
    // v0 composite is NOT the Safety score, and the model must never
    // present it as one. Show both, labelled, so a no-tool answer
    // still uses the right numbers.
    const safety =
      t.safety !== undefined
        ? `Safety ${fmtScore(t.safety.score)} (confidence ${fmtScore(t.safety.confidence)})`
        : 'Safety not computed';
    const opportunity =
      t.opportunity !== undefined
        ? `Opportunity ${fmtScore(t.opportunity.score)} (confidence ${fmtScore(t.opportunity.confidence)})`
        : 'Opportunity not computed';
    return (
      `  - ${t.symbol ?? '—'} (${t.name ?? '—'}): ${safety}, ${opportunity}, ` +
      `v0 composite ${fmtNum(t.composite)} (${t.scoreStatus}, NOT the Safety score), ${t.advice}, ${t.lifecycle}, ` +
      `confidence ${fmtNum(t.confidencePct, 0)}, coverage ${fmtNum(t.coveragePct)} — v0 components (NOT Safety reasons) ${comps} — ` +
      `vol24h ${fmtUsd(f.volumeH24Usd)}, reserve ${fmtUsd(f.totalReserveUsd)}, mcap ${fmtUsd(f.marketCapUsd)}, ` +
      `holder trend 7d ${typeof f.holderTrend7dPct === 'number' ? `${f.holderTrend7dPct >= 0 ? '+' : ''}${f.holderTrend7dPct}%` : '—'}` +
      (t.trendingRank !== undefined && t.trendingRank !== null ? `, trending rank ${t.trendingRank}` : '')
    );
  });
  return (
    `Token Radar (snapshot ${snapshot.generatedAt}, source ${snapshot.source}, mode ${snapshot.mode}, ` +
    `stats: ${snapshot.stats.scored} scored / ${snapshot.stats.screenedOut} screened out / ${snapshot.stats.discoveredPools} pools discovered, ${snapshot.stats.apiCalls} API calls):\n` +
    lines.join('\n')
  );
}

// NOTE (Stage D follow-up): demo-ness is NEVER inferred from a
// directory name. An earlier version classified any path
// containing a `state-demo` segment as demo data, which let
// personal data bypass the privacy guard by sitting in a
// directory of that name. The classification now comes only
// from the explicit `demoMode` option on buildChatContext.

/**
 * Analysis Engine section, verbatim from a STORED AnalysisRecord.
 * The status and reasons are copied, never recomputed and never
 * paraphrased — the stored record is the authoritative backend
 * status, and the model must explain it, not override it.
 */
function analysisSection(record: AnalysisRecord): string {
  const lines = [
    `Analysis (run ${record.runId}, ${record.timestamp}):`,
    `  status: ${record.status}`,
    '  reasons:',
    ...record.reasons.map((r) => `    - ${r}`),
    `  provenance: source ${record.source}, endpoint ${record.endpoint}, fetched ${record.fetchedAt}, freshness ${record.freshness}`,
    `  valid pools: ${record.validPoolCount}; scorer ${record.scorerVersion}, analysis rules ${record.analysisRuleVersion}, policy ${record.policyVersion}`,
  ];
  if (record.quote !== undefined) {
    const q = record.quote;
    lines.push(
      `  quote (quote-only, no transaction exists): deviation ${q.deviationBps === undefined ? '—' : `${q.deviationBps} bps`}, ` +
        `reference ${q.referencePrice === undefined ? '—' : `$${q.referencePrice}`}, ` +
        `quoted ${q.quotePrice === undefined ? '—' : `$${q.quotePrice}`}, ` +
        `input ${q.inputAmount === undefined ? '—' : `${q.inputAmount} USDC`}, ` +
        `mode ${q.deviationMode === undefined || q.deviationMode === null ? 'undecided' : q.deviationMode}`,
    );
  } else {
    lines.push('  quote: none taken for this run.');
  }
  if (record.failureReason !== undefined) {
    lines.push(`  failure reason: ${record.failureReason}`);
  }
  return lines.join('\n');
}

/**
 * Build the grounded chat context from a state dir.
 *
 * @param demoMode  Explicit operator assertion that the state dir
 *   holds SYNTHETIC demo data, so holdings may be sent to the
 *   provider. Default false (fail-closed): without it, any
 *   holdings count as personal data. Never inferred from a path.
 */
export function buildChatContext(
  stateDir: string,
  policyPath?: string,
  analysisRecord?: AnalysisRecord | null,
  demoMode = false,
): ChatContext {
  const { last, engine } = decisionSection(stateDir);
  const { state, stateKnown } = loadAgentState(stateDir);
  const hasHoldings =
    stateKnown &&
    (typeof state.totalUsd === 'number' ||
      (Array.isArray(state.holdings) && state.holdings.length > 0));
  return {
    analysis: analysisRecord !== undefined && analysisRecord !== null ? analysisSection(analysisRecord) : undefined,
    containsPersonalData: hasHoldings && !demoMode,
    lastDecision: last,
    portfolio: portfolioSection(stateDir),
    radar: radarSection(stateDir),
    strategy: strategySection(policyPath),
    tradeEngine: engine,
  };
}

/** The single text block handed to the LLM: all sections, in order. */
export function renderChatContext(ctx: ChatContext): string {
  const analysis = ctx.analysis !== undefined ? `\n\n${ctx.analysis}` : '';
  return (
    '[Guardian context — read-only data from local files. Every number below comes from these files; "not available" means the file is missing or invalid.]\n\n' +
    `${ctx.portfolio}\n\n${ctx.strategy}\n\n${ctx.lastDecision}\n\n${ctx.tradeEngine}\n\n${ctx.radar}${analysis}`
  );
}
