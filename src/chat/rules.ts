/**
 * Rule-based AI Chat responder — deterministic, grounded, NO LIVE AI.
 *
 * This is the fallback engine used when no LLM provider is configured
 * (see `src/chat/engine.ts`). It is NOT a mock pretending to be an AI:
 * it is a keyword router over real Guardian data, and it says so in
 * its fallback text. Answers are computed from LOCAL files only:
 *   - `<stateDir>/state.json`       via `loadAgentState`
 *   - `<stateDir>/decisions.jsonl`  via `DecisionLog.readAll`
 *   - `<stateDir>/intelligence.json` via `loadRadarSummary`
 *
 * Missing files => the answer says the data is not available yet.
 * Every numeric claim comes from those files; nothing is invented —
 * no price, balance, score, or signature is ever made up. A corrupt
 * decision log or an invalid radar snapshot is reported as
 * unavailable, never papered over.
 *
 * Keyword match, case-insensitive, first match wins; anything else
 * gets the fallback. The same patterns are mirrored in-page in
 * `src/dashboard/site/app.js` (which reads the same three JSON files
 * the dashboard already fetches).
 *
 * This responder NEVER executes, approves, signs, or sends anything.
 * It only reads. Action requests are refused by `src/chat/engine.ts`
 * before this responder is even consulted.
 */
import { loadAgentState, type AgentState } from '../agent/state';
import { DecisionLog, type LogEntry } from '../agent/decision-log';
import { loadRadarSummary } from '../signals/radar-read';

export const RULE_BASED_FALLBACK =
  "I'm a rule-based assistant (no live AI connected here). I can answer about your portfolio, last decision, radar top tokens, breaker status, strategy, trade-engine status, or why an action was rejected — all from local Guardian files.";

const SAFEGUARDS_TEXT =
  'Safeguards (dry-run only): LIVE_MAINNET is OFF and no real funds are used — trades are planned, never sent. ' +
  'There is no auto-exit: a tripped breaker only produces a recommendedExit, and execution needs an explicit owner EXIT_APPROVED. ' +
  'There is no automatic retry of a failed or unknown transaction, and an UNKNOWN outcome is fail-closed (it blocks new orders that could duplicate it). ' +
  'Full P-5 risk score is Stage 2 — not enforced yet. MVP trades are gated by basic size, slippage, and balance checks only.';

interface HoldingLine {
  symbol: string;
  amount: number | null;
  priceUsd: number | null;
  valueUsd: number | null;
}

function parseHoldings(state: AgentState): HoldingLine[] {
  if (!Array.isArray(state.holdings)) return [];
  return (state.holdings as Record<string, unknown>[]).map((h) => ({
    amount: typeof h.amount === 'number' ? h.amount : null,
    priceUsd: typeof h.priceUsd === 'number' ? h.priceUsd : null,
    symbol: typeof h.symbol === 'string' ? h.symbol : '—',
    valueUsd: typeof h.valueUsd === 'number' ? h.valueUsd : null,
  }));
}

interface TripLine {
  symbol: string;
  reasons: string[];
}

function parseTrips(state: AgentState): TripLine[] {
  if (!Array.isArray(state.trips)) return [];
  return (state.trips as Record<string, unknown>[])
    .filter((t) => t.tripped === true)
    .map((t) => ({
      reasons: Array.isArray(t.reasons) ? t.reasons.filter((r): r is string => typeof r === 'string') : [],
      symbol: typeof t.symbol === 'string' ? t.symbol : '—',
    }));
}

/** `recommendedExit` on a log entry: an array (as written by index.ts) or a single object. */
function parseRecommendedExits(entry: LogEntry): { asset: string; amountUsd: number | null }[] {
  const raw = entry.recommendedExit;
  const list = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
  return (list as Record<string, unknown>[])
    .filter((e) => typeof e === 'object' && e !== null)
    .map((e) => ({
      amountUsd: typeof e.amountUsd === 'number' ? e.amountUsd : null,
      asset: typeof e.asset === 'string' ? e.asset : '—',
    }));
}

function formatTrade(trade: unknown): string {
  if (typeof trade !== 'object' || trade === null) return String(trade);
  const t = trade as Record<string, unknown>;
  const inner = t.trade as Record<string, unknown> | undefined;
  const status = typeof t.status === 'string' ? t.status : 'unknown status';
  if (inner && typeof inner.from === 'string' && typeof inner.to === 'string') {
    const amount = typeof inner.amountUsd === 'number' ? ` $${inner.amountUsd}` : '';
    return `${inner.from} → ${inner.to}${amount} (${status})`;
  }
  return `${JSON.stringify(trade)} (${status})`;
}

function latestDecision(stateDir: string): LogEntry | null {
  try {
    const entries = new DecisionLog(stateDir).readAll();
    return entries.length > 0 ? entries[entries.length - 1] : null;
  } catch {
    return null; // Corrupt log: fail-closed, report as unavailable.
  }
}

/** Trade-engine status from one decision entry: execution mode, trades, tx outcomes. */
function engineStatusText(entry: LogEntry, state: AgentState): string {
  const trades = Array.isArray(entry.trades) && entry.trades.length > 0
    ? `\nTrades:\n${entry.trades.map((t) => `- ${formatTrade(t)}`).join('\n')}`
    : '\nNo trades in this decision.';
  const outcomes = Array.isArray(entry.txOutcomes) ? entry.txOutcomes : [];
  const confirmed = outcomes.filter((o) => o.outcome === 'confirmed').length;
  const failed = outcomes.filter((o) => o.outcome === 'failed').length;
  const unknown = outcomes.filter((o) => o.outcome === 'unknown').length;
  const txText =
    outcomes.length > 0
      ? `\nTransactions: ${confirmed} confirmed, ${failed} failed, ${unknown} unknown (unknown is never a success).`
      : '\nNo transactions were sent in this decision.';
  const pending = Array.isArray(state.pendingUnknownTx) ? state.pendingUnknownTx : [];
  const pendingText = pending.length > 0 ? `\nPending unknown intents (blocking new orders for the same pair): ${pending.join(', ')}` : '';
  const lastTx = typeof state.lastTxSignature === 'string' && state.lastTxSignature ? `\nLast CONFIRMED tx: ${state.lastTxSignature}` : '\nNo confirmed transaction recorded yet.';
  const router = typeof entry.router === 'string' && entry.router ? `\nRouter: ${entry.router}` : '';
  return `Trade engine (${entry.timestamp}): execution=${entry.execution}, mode=${entry.mode}${router}\nDecision: ${entry.decision} — ${entry.reason}${trades}${txText}${pendingText}${lastTx}`;
}

/**
 * Why an action was rejected, from the last decision entry.
 * Returns null when the last decision shows no rejection signal —
 * the caller then explains the gates in general instead.
 */
function rejectionText(entry: LogEntry): string | null {
  const signals: string[] = [];
  if (/refus|block|skip|unknown|quote-failed|fail|halt|abort/i.test(entry.reason)) {
    signals.push(`Reason recorded: ${entry.reason}`);
  }
  const trades = Array.isArray(entry.trades) ? entry.trades : [];
  for (const t of trades) {
    const rec = t as Record<string, unknown>;
    const status = typeof rec.status === 'string' ? rec.status : '';
    const err = typeof rec.error === 'string' ? rec.error : '';
    if (status && !/dry-run-planned|confirmed|planned/i.test(status)) {
      signals.push(`Trade status ${status}${err ? ` — ${err}` : ''}: ${formatTrade(t)}`);
    } else if (err) {
      signals.push(`Trade error — ${err}: ${formatTrade(t)}`);
    }
  }
  const outcomes = Array.isArray(entry.txOutcomes) ? entry.txOutcomes : [];
  for (const o of outcomes) {
    if (o.outcome === 'failed') signals.push(`Transaction failed: ${o.signature}${o.error ? ` — ${o.error}` : ''}`);
    if (o.outcome === 'unknown') signals.push(`Transaction outcome UNKNOWN (sent, never confirmed): ${o.signature} — this blocks new orders for the same pair until resolved.`);
  }
  if (entry.dcaHalted) signals.push('DCA was halted this cycle because the circuit breaker tripped.');
  if (signals.length === 0) return null;
  return `Why it was rejected (last decision ${entry.timestamp}):\n${signals.map((s) => `- ${s}`).join('\n')}`;
}

const REJECTION_GATES_TEXT =
  'No rejection is recorded in the last decision. The gates that can reject an action are: ' +
  'an UNKNOWN transaction outcome locks the same pair until it resolves; ' +
  'revalidation (balance / quote / slippage) must pass before any order; ' +
  'a tripped breaker only produces a recommendedExit — execution needs an explicit owner EXIT_APPROVED; ' +
  'and a trade below the minimum size or within the drift threshold is simply not planned.';

function radarSummaryText(stateDir: string): string {
  let summary;
  try {
    summary = loadRadarSummary(stateDir);
  } catch {
    return 'Radar data is not available yet — the radar snapshot failed validation, so no tokens are shown.';
  }
  if (!summary) return 'No radar data yet — no radar snapshot has been written.';
  if (summary.top.length === 0) return 'Radar data is available, but the latest snapshot has no scored tokens.';
  const lines = summary.top.slice(0, 3).map((t) => `${t.symbol} — score ${t.score} — ${t.advice} — ${t.lifecycle}`);
  return `Top radar tokens (snapshot ${summary.generatedAt}):\n${lines.join('\n')}`;
}

export function ruleBasedReply(question: string, stateDir: string): string {
  const q = question.toLowerCase();
  const { state, stateKnown } = loadAgentState(stateDir);

  if (/portfolio|holdings|\bbalance\b/.test(q)) {
    if (!stateKnown) return 'Portfolio data is not available yet — no state file has been written.';
    const lines = parseHoldings(state).map((h) => {
      const amount = h.amount !== null ? String(h.amount) : '—';
      const price = h.priceUsd !== null ? ` @ $${h.priceUsd}` : '';
      const value = h.valueUsd !== null ? ` = $${h.valueUsd}` : '';
      return `${h.symbol}: ${amount}${price}${value}`;
    });
    const total = typeof state.totalUsd === 'number' ? `Total: $${state.totalUsd}` : 'Total: not available yet';
    const lastCycle = state.lastCycle ? ` (last cycle ${state.lastCycle})` : '';
    return lines.length > 0 ? `${total}${lastCycle}\n${lines.join('\n')}` : `${total}${lastCycle}\nNo holdings recorded yet.`;
  }

  if (/reject|block|denied|refus|quote-failed|why (wasn|didn|not|is)|why no|not executed|failed/.test(q)) {
    const last = latestDecision(stateDir);
    if (!last) return 'Last-decision data is not available yet — no decision has been logged, so no rejection can be explained.';
    return rejectionText(last) ?? REJECTION_GATES_TEXT;
  }

  if (/engine|execution|executed|\btx\b|transaction|signature|jupiter|swap|trade engine/.test(q)) {
    const last = latestDecision(stateDir);
    if (!last) return 'Trade-engine data is not available yet — no decision has been logged.';
    return engineStatusText(last, state);
  }

  if (/last decision|what did you do|trade/.test(q)) {
    const last = latestDecision(stateDir);
    if (!last) return 'Last-decision data is not available yet — no decision has been logged.';
    const trades = Array.isArray(last.trades) && last.trades.length > 0
      ? `\nTrades:\n${last.trades.map((t) => `- ${formatTrade(t)}`).join('\n')}`
      : '\nNo trades in this decision.';
    return `Last decision (${last.timestamp}): ${last.decision} — ${last.reason}${trades}`;
  }

  if (/radar|top token|best token/.test(q)) {
    return radarSummaryText(stateDir);
  }

  if (/strategy|strategi|rebalance|dca|target|drift|allocation/.test(q)) {
    if (!stateKnown) return 'Strategy data is not available yet — no state file has been written.';
    const rows = Array.isArray(state.holdings) ? (state.holdings as Record<string, unknown>[]) : [];
    const driftLines = rows.map((h) => {
      const symbol = typeof h.symbol === 'string' ? h.symbol : '—';
      const current = typeof h.currentPct === 'number' ? `${h.currentPct.toFixed(1)}%` : '—';
      const target = typeof h.targetPct === 'number' ? `${h.targetPct}%` : '—';
      const drift = typeof h.driftPct === 'number' ? `${h.driftPct >= 0 ? '+' : ''}${h.driftPct.toFixed(2)}pp` : '—';
      return `${symbol}: current ${current} vs target ${target} (drift ${drift})`;
    });
    const last = latestDecision(stateDir);
    const decisionText = last ? `\nLast decision (${last.timestamp}): ${last.decision} — ${last.reason}` : '\nNo decision has been logged yet.';
    const dcaText = last && last.dcaHalted ? '\nDCA is halted this cycle (breaker tripped).' : '';
    return `Strategy — rebalance when a holding drifts beyond the threshold, plus a scheduled DCA buy.\n${driftLines.length > 0 ? driftLines.join('\n') : 'No holdings recorded yet.'}${decisionText}${dcaText}`;
  }

  if (/breaker|risk|exit/.test(q)) {
    const trips = parseTrips(state);
    const tripText = trips.length > 0
      ? trips.map((t) => `${t.symbol} TRIPPED — ${t.reasons.join(' ')}`).join('\n')
      : 'No breaker trip recorded in the current state.';
    const last = latestDecision(stateDir);
    const exits = last ? parseRecommendedExits(last) : [];
    const exitText = exits.length > 0
      ? exits.map((e) => `Recommended exit (needs owner approval): ${e.asset}${e.amountUsd !== null ? ` $${e.amountUsd}` : ''}`).join('\n')
      : 'No recommended exit is awaiting owner approval.';
    return `Circuit breaker:\n${tripText}\n${exitText}`;
  }

  if (/dry-run|dry run|real money|safe|safeguard/.test(q)) {
    return SAFEGUARDS_TEXT;
  }

  return RULE_BASED_FALLBACK;
}
