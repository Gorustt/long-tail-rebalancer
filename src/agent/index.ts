/**
 * Agent loop — one cycle per invocation (GitHub Actions cron calls it
 * every 5 minutes).
 *
 * Cycle: load policy + persisted state -> resolve live context
 * (signing keypair, or read-only public address — no signer, dry-run
 * forced; neither without --mock refuses to run) -> fetch CoinGecko
 * prices (live Demo endpoints; a failed fetch FAILS the cycle, never
 * falls back to mock prices) -> read real balances from RPC -> circuit
 * breaker (Demo price-drop signals) -> rebalance/DCA decision (DCA
 * anchored in state, never "due now" on first sight) -> execute
 * (dry-run default) -> confirm (live only) -> log + state.json +
 * Telegram alert.
 *
 * Fail-closed rules (fixes 2026-12-01; read-only mode Tahap 0B):
 *  - No WALLET_PUBLIC_KEY, no WALLET_SECRET_KEY, no --mock: refuse to
 *    run. Mock holdings are used ONLY in explicit --mock mode.
 *  - Invalid WALLET_PUBLIC_KEY: refuse to run (fail-safe). Both wallet
 *    env vars set at once: refuse to run (ambiguous).
 *  - Read-only mode (WALLET_PUBLIC_KEY, no signer) FORCES dry-run even
 *    when EXECUTION_MODE=live is requested; no transaction can be
 *    signed or sent from it.
 *  - An RPC error reading balances fails the cycle — never a fake
 *    zero balance. Stale/unavailable balance data is never valid.
 *  - No price data: no decision, never a guess on mock prices.
 *  - DCA fires only on its persisted schedule; a missing state file
 *    anchors the schedule instead of firing.
 *  - A breaker trip halts DCA for the cycle and supersedes any
 *    rebalance sell of the same holding.
 *  - A trade is logged 'confirmed' only after the on-chain receipt is
 *    verified; sent-but-unconfirmed is 'unknown', never a success.
 *
 * Usage:
 *   node dist/agent/index.js --dry-run [--mock]
 *   node dist/agent/index.js            (live; needs WALLET_SECRET_KEY)
 *   WALLET_PUBLIC_KEY=<address> node dist/agent/index.js
 *     (read-only: real balances via RPC, no signer, dry-run forced)
 *
 * --mock uses a deterministic demo portfolio + mock prices so the loop
 * can be verified with no network and no wallet. Mock runs keep their
 * state in memory only — they never touch state/state.json.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CoinGeckoClient } from '../coingecko/client';
import { getPrices } from '../coingecko/prices';
import {
  combineDecisions,
  decideDca,
  decideRebalance,
  evaluateCircuitBreaker,
  loadPolicy,
  valueHoldings,
  Holding,
  BreakerSignals,
} from './policy';
import { DecisionLog } from './decision-log';
import { cycleGapAlarm, defaultState, generateCycleId, loadAgentState, saveAgentState } from './state';
import { createIntent, createIntentStore, findPendingUnknown, persistIntent, type IntentRecord } from './intent';
import { findBlockingUnknown } from './unknown-lock';
import { lockApproval } from './approval-store';
import { loadApprovedExits, matchApprovedExit } from './exit-approval';
import { executeTrade, MINTS, mintFor, toRaw } from '../actions/rebalance';
import type { TradeKind } from '../actions/revalidate';
import { loadJupiterApiKeyFromEnv } from './context';
import { checkSmartMoney } from '../signals/smart-money';
import { collectBreakerSignals } from '../signals/breaker';
import { loadHoldings } from './holdings';
import { effectiveExecutionMode, resolveLiveContext } from './context';import { formatFatal, installGlobalHandlers, isSanitizedLog, logErrorLine, logLine } from './log';
import { formatDecisionAlert, sendTelegram } from '../notify/telegram';

// Install FIRST: the runtime's default uncaught-exception /
// unhandled-rejection / warning printers bypass the logger and would
// dump raw errors to stderr. Installed here, before any other work.
// index.ts is only ever run as a binary (no test imports it), so
// these handlers only affect the cycle process.
installGlobalHandlers();

/** Minimal .env loader (no dependency). */
function loadEnv(): void {
  const envPath = path.join(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf-8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

// Deterministic demo portfolio: SOL overweight (+12pp) so the dry-run
// cycle actually fires a rebalance; one holding trips the breaker on
// price drops only (Demo signals — no liquidity/holder claims).
const MOCK_HOLDINGS: Holding[] = [
  { amount: 6.2, coinId: 'solana', priceUsd: 145.0, symbol: 'SOL' },
  { amount: 100, coinId: 'usd-coin', priceUsd: 1.0, symbol: 'USDC' },
  { amount: 45, coinId: 'jupiter-exchange-solana', priceUsd: 0.9, symbol: 'JUP' },
];

const MOCK_PRICES: Record<string, number> = { SOL: 145.0, USDC: 1.0, JUP: 0.9 };

const MOCK_BREAKER_SIGNALS: BreakerSignals[] = [
  { priceDrop15mPct: -2, priceDrop1hPct: -4, symbol: 'SOL' },
  { priceDrop15mPct: -28, priceDrop1hPct: -31, symbol: 'JUP' },
];

async function main(): Promise<void> {
  loadEnv();
  const args = new Set(process.argv.slice(2));
  const requestedMode = args.has('--dry-run') || process.env.EXECUTION_MODE !== 'live' ? 'dry-run' : 'live';
  // SANITIZED_LOG=1 (set by CI): the console summary prints only a
  // sanitized technical summary — no wallet address, balances,
  // holdings, or trade amounts. Local runs (unset) keep the full
  // summary for debugging. The decision log file is unaffected.
  const sanitizedLog = isSanitizedLog();
  const mock = args.has('--mock');
  const stateDir = process.env.STATE_DIR || 'state';
  const policyPath = process.env.POLICY_PATH || 'config/policy.json';
  const policyFile = fs.existsSync(policyPath) ? policyPath : 'config/policy.example.json';
  const policy = loadPolicy(policyFile);
  const cluster = process.env.SOLANA_CLUSTER || 'devnet';
  const nowMs = Date.now();

  // --- 0. Live context + persisted state. Mock runs are hermetic:
  // in-memory state only, never read/write state/state.json. ---
  const live = resolveLiveContext({ cluster, mock, rpcUrl: process.env.SOLANA_RPC_URL });
  // Read-only mode (public address, no signer) can never execute: force
  // dry-run even if EXECUTION_MODE=live was requested.
  const dryRun = effectiveExecutionMode(live, requestedMode) === 'dry-run';
  const { state: agentState, stateKnown } = mock
    ? { state: defaultState(), stateKnown: false }
    : loadAgentState(stateDir);
  // Item 5: every cycle gets a cycleId; the state records it, and the
  // gap alarm warns (never fails the cycle) when scheduled runs stop
  // arriving for more than 15 minutes.
  const cycleId = generateCycleId(nowMs);
  agentState.lastCycleId = cycleId;
  if (process.env.GITHUB_EVENT_NAME === 'schedule') {
    agentState.lastScheduledCycle = new Date(nowMs).toISOString();
  }
  const gap = cycleGapAlarm(agentState, nowMs);
  if (gap.alarm) {
    logLine(`WARNING: scheduled cycle gap ${gap.gapMs}ms since last scheduled cycle ${agentState.lastScheduledCycle} — exceeds 15 minutes.`);
  }
  // Anchor the DCA schedule on first sight — never fire "due now".
  if (agentState.lastDcaAtMs === null) agentState.lastDcaAtMs = nowMs;

  const client = new CoinGeckoClient();
  const log = new DecisionLog(stateDir);
  const coinIds = Object.values(policy.targets).map((t) => t.coinId);

  // --- 1. Prices. Non-mock runs use live Demo endpoints only: a failed
  // or incomplete fetch fails the cycle — never decide on mock prices. ---
  let prices: Record<string, number> = {};
  let priceSource = 'mock';
  if (!mock) {
    const livePrices = await getPrices(client, coinIds);
    const bySymbol: Record<string, number> = {};
    for (const [symbol, target] of Object.entries(policy.targets)) {
      const p = livePrices[target.coinId]?.usd;
      if (p) bySymbol[symbol] = p;
    }
    if (Object.keys(bySymbol).length !== Object.keys(policy.targets).length) {
      throw new Error(
        `Live price fetch incomplete (${Object.keys(bySymbol).length}/${Object.keys(policy.targets).length} prices). ` +
          'Refusing to decide on partial or mock prices.',
      );
    }
    prices = bySymbol;
    priceSource = `live-demo (CoinGecko ${client.mode} mode, ${client.callCount} calls)`;
  } else {
    prices = { ...MOCK_PRICES };
  }

  // --- 2. Holdings. Mock mode only: deterministic demo portfolio.
  // Every other mode reads REAL balances from RPC for the resolved
  // wallet address (keypair public key, or the read-only public
  // address — no signer involved). An RPC error fails the cycle here,
  // never a fake zero balance. ---
  const holdings: Holding[] = mock
    ? MOCK_HOLDINGS.map((h) => ({ ...h, priceUsd: prices[h.symbol] ?? h.priceUsd }))
    : await loadHoldings(live!.connection, live!.publicKey, cluster, prices, policy);
  const valued = valueHoldings(policy, holdings);
  const totalUsd = valued.reduce((s, h) => s + h.valueUsd, 0);

  // --- 3. Circuit breaker (Demo price-drop signals only). ---
  const breakerSignals: BreakerSignals[] = mock
    ? MOCK_BREAKER_SIGNALS
    : await collectBreakerSignals(client, valued);
  const trips = breakerSignals
    .map((s) => evaluateCircuitBreaker(policy, s))
    .filter((t) => t.tripped);

  // --- 4. Decisions (DCA from persisted state; breaker halts DCA). ---
  const rebalance = decideRebalance(policy, valued);
  const usdcValue = valued.find((h) => h.symbol === policy.dca.payWith)?.valueUsd ?? 0;
  const dca = decideDca(policy, nowMs, agentState.lastDcaAtMs, usdcValue);
  const combined = combineDecisions(policy, rebalance, dca, trips, valued, { cycleId, nowMs });

  // --- 4b. EXIT_APPROVED wiring (Item 2 / D4): a breaker trip only
  // produces a recommendedExit. An exit trade is created ONLY when a
  // valid, unexpired owner approval matches (A2/A3) — otherwise the
  // recommendation is logged and skipped, and nothing executes. ---
  const exitApprovalByTrade = new Map<object, string>();
  const exitApprovalIds: string[] = [];
  if (combined.recommendedExits.length > 0) {
    const approvals = loadApprovedExits(process.env.APPROVED_EXITS_PATH || 'config/approved-exits.json');
    for (const exit of combined.recommendedExits) {
      const approval = matchApprovedExit(exit, approvals, nowMs);
      if (!approval) {
        logLine(`EXIT_APPROVED: no matching owner approval for recommended exit ${exit.asset} $${exit.amountUsd} — exit NOT executed.`);
        continue;
      }
      const exitTrade = {
        amountUsd: Math.min(exit.amountUsd, approval.maxAmountUsd),
        from: exit.asset,
        reason: `EXIT_APPROVED ${approval.id}: ${exit.reason}`,
        to: 'USDC',
      };
      combined.trades.push(exitTrade);
      exitApprovalByTrade.set(exitTrade, approval.id);
      exitApprovalIds.push(approval.id);
    }
  }

  // --- 5. Persist intents FIRST (Stage A, Item 5), then execute. ---
  // Mock mode is hermetic: no intents persisted, no approvals locked.
  const intents: (IntentRecord | undefined)[] = [];
  const intentStore = mock ? undefined : createIntentStore(stateDir);
  for (const trade of combined.trades) {
    if (mock) {
      intents.push(undefined);
      continue;
    }
    const isDcaTrade = trade.from === policy.dca.payWith && trade.to === policy.dca.buyCoin;
    const approvalId = exitApprovalByTrade.get(trade);
    const intent = createIntent({
      amountRaw: String(toRaw(trade.amountUsd, prices[trade.from] ?? 0, MINTS[trade.from].decimals)),
      approvalId,
      cycleId,
      fromMint: mintFor(trade.from, cluster),
      kind: approvalId ? 'exit' : isDcaTrade ? 'dca' : 'rebalance',
      reason: trade.reason,
      toMint: mintFor(trade.to, cluster),
    });
    persistIntent(stateDir, intent);
    // Dry-run never locks: no broadcast will happen, and locking
    // would strand the approval as LOCKED. Lock only when a real
    // broadcast is possible.
    if (!dryRun && approvalId) lockApproval(stateDir, approvalId, intent.intentId);
    intents.push(intent);
  }

  // --- 5b. Execute (dry-run default; live confirms each tx). ---
  const results = [];
  const txSignatures: string[] = [];
  for (let i = 0; i < combined.trades.length; i++) {
    const trade = combined.trades[i];
    // Item 6 UNKNOWN lock (D-P0-3 correction B): a pending UNKNOWN
    // intent for the same kind + mint pair blocks this trade — even
    // when a fresh approval exists for it. Skip this trade ONLY; other
    // trades still execute. Mock runs are hermetic (no intents
    // persisted), so the lock check is skipped in mock mode.
    const intent = intents[i];
    if (intent) {
      const blocker = findBlockingUnknown(stateDir, { fromMint: intent.fromMint, kind: intent.kind, toMint: intent.toMint });
      if (blocker) {
        logLine(
          `UNKNOWN lock: skipping trade ${trade.from} -> ${trade.to} $${trade.amountUsd} — blocked by pending unknown intent ${blocker.intentId} (same ${blocker.kind} ${trade.from}->${trade.to}); a new approval does not lift the lock.`,
        );
        continue;
      }
    }
    const isDcaTrade = trade.from === policy.dca.payWith && trade.to === policy.dca.buyCoin;
    // Item 4 (MVP): revalidation kind mirrors the intent-kind rule in
    // §5 above (exit > dca > rebalance) — the drift check applies to
    // rebalance trades only; DCA and exit trades skip it.
    const kind: TradeKind = exitApprovalByTrade.has(trade) ? 'exit' : isDcaTrade ? 'dca' : 'rebalance';
    const result = await executeTrade(trade, {
      cluster,
      connection: live?.connection,
      driftThresholdPct: policy.driftThresholdPct,
      executionMode: dryRun ? 'dry-run' : 'live',
      fetchFn: undefined,
      holdings: valued,
      intentId: intents[i]?.intentId,
      intentStore,
      jupiterApiKey: loadJupiterApiKeyFromEnv(),
      keypair: live?.keypair,
      kind,
      maxSlippageBps: policy.maxSlippageBps,
      minTradeUsd: policy.minTradeUsd,
      mockQuotes: mock,
      prices,
      stateDir,
    });
    results.push(result);
    if (result.txSignature) txSignatures.push(result.txSignature);
  }

  // DCA schedule advances only when a DCA trade was actually planned
  // (dry-run) or confirmed (live) — a failed quote does not consume it.
  // Item 4 (MVP): a revalidation-aborted DCA returns 'quote-failed', which never advances the clock — the DCA stays due next cycle.
  // 'unknown' and 'expired-unresolved' NEVER advance the clock: the
  // outcome is unresolved, so the DCA stays due next cycle (fail-closed).
  const dcaActioned = results.some(
    (r) => r.trade.from === policy.dca.payWith && r.trade.to === policy.dca.buyCoin && (r.status === 'dry-run-planned' || r.status === 'confirmed'),
  );
  if (dcaActioned) agentState.lastDcaAtMs = nowMs;
  const confirmedSigs = results.filter((r) => r.status === 'confirmed').map((r) => r.txSignature as string);
  if (confirmedSigs.length > 0) {
    agentState.lastTxSignature = confirmedSigs[confirmedSigs.length - 1];
    agentState.lastActionAt = new Date(nowMs).toISOString();
  }

  // --- 6. Smart-money signal (optional, never trades) ---
  const smartMoney = policy.smartMoney.enabled
    ? await checkSmartMoney(client, policy.smartMoney.watchWallets, policy.smartMoney.minPnl30dPct)
    : { available: false, note: 'Smart-money signal disabled in policy.', signals: [] };

  // --- 7. Log + state + alert ---
  log.append({
    approvalId: exitApprovalIds.length > 0 ? exitApprovalIds[0] : undefined,
    breakerTrips: trips,
    chain: cluster,
    cycleId,
    dcaHalted: combined.dcaHalted,
    decision: combined.kind,
    details: { dcaStateKnown: stateKnown, priceSource, trigger: rebalance.details },
    execution: dryRun ? 'dry-run' : 'live',
    intentId: intents.find((i) => i !== undefined)?.intentId,
    mode: client.mode,
    reason: combined.reasonParts.join(' '),
    recommendedExit: combined.recommendedExits,
    requestId: results[0]?.requestId,
    router: results[0]?.quote?.router,
    smartMoneySignals: smartMoney.signals,
    timestamp: new Date(nowMs).toISOString(),
    totalUsd: Math.round(totalUsd * 100) / 100,
    trades: results,
    txConfirmed: confirmedSigs,
    txOutcomes: results
      .filter((r) => r.txSignature)
      .map((r) => ({
        error: r.error,
        outcome:
          r.status === 'confirmed' ? ('confirmed' as const)
          : r.status === 'failed' ? ('failed' as const)
          : ('unknown' as const),
        signature: r.txSignature as string,
      })),
    txSignatures,
  });

  if (!mock) {
    agentState.lastCycle = new Date(nowMs).toISOString();
    agentState.totalUsd = Math.round(totalUsd * 100) / 100;
    agentState.priceSource = priceSource;
    agentState.holdings = valued;
    agentState.trips = trips;
    // Item 5: counter of committed cycles (incremented only when the
    // cycle reaches the save) + UNKNOWN backlog, recomputed from the
    // intent store so state.json never drifts from intents.json.
    agentState.cycleSeq = (agentState.cycleSeq ?? 0) + 1;
    agentState.pendingUnknownTx = findPendingUnknown(stateDir).map((i) => i.intentId);
    saveAgentState(stateDir, agentState);
  }

  const summary = sanitizedLog
    ? [
        `Decision: ${combined.kind} (${dryRun ? 'dry-run' : 'LIVE'})`,
        `Prices: ${priceSource}`,
        `Trades planned: ${results.length}`,
        `txSignatures: ${txSignatures.length}`,
      ].join('\n')
    : [
        `Decision: ${combined.kind} (${dryRun ? 'dry-run' : 'LIVE'})`,
        `Prices: ${priceSource}`,
        `Total: $${totalUsd.toFixed(2)}`,
        ...valued.map(
          (h) => `  ${h.symbol}: ${h.amount} @ $${h.priceUsd} = $${h.valueUsd.toFixed(2)} (${h.currentPct.toFixed(1)}% vs target ${h.targetPct}%, drift ${h.driftPct.toFixed(2)}pp)`,
        ),
        `Reason: ${combined.reasonParts.join(' ')}`,
        ...(combined.dcaHalted ? [`  DCA halted this cycle (breaker tripped).`] : []),
        ...results.map(
          (r) => `  Trade ${r.trade.from} -> ${r.trade.to} $${r.trade.amountUsd}: ${r.status}${r.quote ? ` (quoted out ${r.quote.outAmount}, impact ${r.quote.priceImpactPct}%)` : ''}${r.txSignature ? ` tx=${r.txSignature}` : ''}${r.error ? ` ERROR: ${r.error}` : ''}`,
        ),
        `Smart money: ${smartMoney.note}`,
        `Log: ${log.path}`,
      ].join('\n');
  logLine(summary);
  await sendTelegram(formatDecisionAlert(combined.kind, combined.reasonParts.join(' '), combined.trades, txSignatures));
}

main().catch((err) => {
  logErrorLine(formatFatal(err));
  process.exit(1);
});
