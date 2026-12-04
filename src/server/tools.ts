/**
 * Guardian AI v2 — read-only Tool Registry (Stage D1, Shape A).
 *
 * A closed allowlist of exactly 10 tools. No dynamic registration:
 * a tool either exists in TOOL_REGISTRY or the call is rejected
 * with UNKNOWN_TOOL. Every tool reads local files only and returns
 * data that is actually stored — missing data is reported with
 * NOT_FOUND or UNAVAILABLE, never invented.
 *
 * Import discipline (Stage D1): this module imports ONLY the
 * read-only helpers it needs. It never imports the analysis
 * orchestration, the quote path, the strategy layer, the
 * Jupiter/execution layer, the actions layer, or any wallet or
 * approval material. The transitive imports of every module used
 * here were verified by hand before this file was written:
 *   - ../analysis/history  -> fs, path, ./types, type-only
 *     ../intelligence/types (erased at compile time)
 *   - ../intelligence/snapshot -> fs, path, ./types
 *   - ../agent/state      -> fs, path
 *   - ../agent/decision-log -> fs, path
 *   - ../agent/policy     -> fs, type-only ./exit-approval
 *     (erased at compile time)
 *   - ../analysis/config  -> fs, bs58, ./types
 * None of those reaches execution or wallet material.
 */
import * as fs from 'fs';
import * as path from 'path';
import bs58 from 'bs58';
import {
  findAnalysisByRunId,
  findLatestAnalysisByMint,
  type AnalysisRecord,
} from '../analysis/history';
import { validateSnapshot } from '../intelligence/snapshot';
import type { RadarSnapshot, ScoredToken } from '../intelligence/types';
import { loadAgentState } from '../agent/state';
import { DecisionLog, type LogEntry } from '../agent/decision-log';
import { loadPolicy } from '../agent/policy';
import { loadAnalysisConfig } from '../analysis/config';

/** Everything a tool needs: local dirs and config paths. */
export interface ToolContext {
  stateDir: string;
  analysisDir: string;
  policyPath: string;
  analysisConfigPath: string;
}

export type ToolName =
  | 'get_radar_token'
  | 'list_radar_top'
  | 'compare_tokens'
  | 'explain_analysis_status'
  | 'get_analysis_result'
  | 'get_quote_metadata'
  | 'get_strategies_policy'
  | 'get_portfolio_trade_status'
  | 'explain_rejection'
  | 'lookup_run';

export interface Tool {
  name: ToolName;
  description: string;
  /**
   * JSON Schema (object) for the tool's arguments, sent to the LLM
   * so it can call the tool. Must match inputSchema exactly: every
   * field inputSchema accepts is described here, and `required`
   * lists exactly the fields inputSchema requires.
   */
  parameters: Record<string, unknown>;
  /**
   * Validate the raw input and return the typed input. Throws an
   * Error on any invalid input (the message names the bad field).
   */
  inputSchema: (input: unknown) => Record<string, unknown>;
  call: (input: Record<string, unknown>, ctx: ToolContext) => unknown;
}

function notFound(what: string): Error {
  return new Error(`NOT_FOUND: ${what}`);
}

function unavailable(what: string): Error {
  return new Error(`UNAVAILABLE: ${what}`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A mint must be base58 decoding to exactly 32 bytes. */
export function isValidMint(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return bs58.decode(value).length === 32;
  } catch {
    return false;
  }
}

function requireMint(input: Record<string, unknown>, field: string): string {
  const v = input[field];
  if (!isValidMint(v)) throw new Error(`INVALID_INPUT: ${field} must be a base58 address (32 bytes)`);
  return v;
}

/** A runId is a non-empty string without '/' or '..'. */
export function isValidRunId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !value.includes('/') &&
    !value.includes('..')
  );
}

function requireRunId(input: Record<string, unknown>, field: string): string {
  const v = input[field];
  if (!isValidRunId(v)) throw new Error(`INVALID_INPUT: ${field} must be a non-empty string without '/' or '..'`);
  return v as string;
}

function optionalRunId(input: Record<string, unknown>): string | undefined {
  const v = input.runId;
  if (v === undefined || v === null) return undefined;
  if (!isValidRunId(v)) throw new Error(`INVALID_INPUT: runId must be a non-empty string without '/' or '..'`);
  return v as string;
}

function requireRecord(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) throw new Error('INVALID_INPUT: input must be an object');
  return input;
}

/** Read + validate the radar snapshot, or throw UNAVAILABLE. */
function readSnapshot(stateDir: string): RadarSnapshot {
  const file = path.join(stateDir, 'intelligence.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    throw unavailable('radar snapshot is missing or unreadable');
  }
  const check = validateSnapshot(parsed);
  if (!check.ok) throw unavailable(`radar snapshot failed validation: ${check.errors.join('; ')}`);
  return parsed as RadarSnapshot;
}

/** The get_radar_token output shape (T1): one scored token, typed. */
export interface RadarTokenOutput {
  mint: string;
  symbol: string | null;
  name: string | null;
  composite: number | null;
  coveragePct: number;
  confidencePct: number;
  confidenceBand: string;
  advice: string;
  lifecycle: string;
  components: Array<{ key: string; score: number | null; status: string }>;
  facts: {
    priceUsd: number | null;
    marketCapUsd: number | null;
    totalReserveUsd: number | null;
    volumeH24Usd: number | null;
    top10SumPct: number | null;
    top1Pct: number | null;
    holderCount: number | null;
    holderTrend7dPct: number | null;
    uniqueTradersH24: number | null;
    poolCount: number;
    mcLiqRatio: number | null;
  };
  missing: string[];
  flags: string[];
  fetchedAt: string;
}

/** Build the T1 output for one scored token. O/D/A stay NOT_COMPUTABLE. */
function radarTokenOutput(token: ScoredToken): RadarTokenOutput {
  return {
    mint: token.mint,
    symbol: token.symbol,
    name: token.name,
    composite: token.composite,
    coveragePct: token.coveragePct,
    confidencePct: token.confidencePct,
    confidenceBand: token.confidenceBand,
    advice: token.advice,
    lifecycle: token.lifecycle,
    components: token.components.map((c) => ({ key: c.key, score: c.score, status: c.status })),
    facts: {
      priceUsd: token.facts.priceUsd,
      marketCapUsd: token.facts.marketCapUsd,
      totalReserveUsd: token.facts.totalReserveUsd,
      volumeH24Usd: token.facts.volumeH24Usd,
      top10SumPct: token.facts.top10SumPct,
      top1Pct: token.facts.top1Pct,
      holderCount: token.facts.holderCount,
      holderTrend7dPct: token.facts.holderTrend7dPct,
      uniqueTradersH24: token.facts.uniqueTradersH24,
      poolCount: token.facts.poolCount,
      mcLiqRatio: token.facts.mcLiqRatio,
    },
    missing: [...token.missing],
    flags: [...token.flags],
    fetchedAt: token.fetchedAt,
  };
}

/** Resolve a stored record by runId, else the latest record for a mint. */
function resolveRecord(
  ctx: ToolContext,
  mint: string,
  runId?: string,
): AnalysisRecord {
  if (runId !== undefined) {
    const rec = findAnalysisByRunId(ctx.analysisDir, runId);
    if (rec === null) throw notFound(`no analysis record with runId "${runId}"`);
    return rec;
  }
  const rec = findLatestAnalysisByMint(ctx.analysisDir, mint);
  if (rec === null) throw notFound(`no analysis record for mint "${mint}"`);
  return rec;
}

/** Fields compared by compare_tokens (scalar, present for both or reported missing). */
const COMPARE_FIELDS = [
  'symbol',
  'name',
  'composite',
  'coveragePct',
  'confidencePct',
  'confidenceBand',
  'advice',
  'lifecycle',
  'facts.priceUsd',
  'facts.marketCapUsd',
  'facts.totalReserveUsd',
  'facts.volumeH24Usd',
  'facts.top10SumPct',
  'facts.top1Pct',
  'facts.holderCount',
  'facts.holderTrend7dPct',
  'facts.uniqueTradersH24',
  'facts.poolCount',
  'facts.mcLiqRatio',
] as const;

function fieldValue(out: RadarTokenOutput, field: string): unknown {
  const parts = field.split('.');
  let cur: unknown = out;
  for (const p of parts) {
    if (typeof cur !== 'object' || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

export const TOOL_REGISTRY: Record<ToolName, Tool> = {
  get_radar_token: {
    name: 'get_radar_token',
    description: 'Read one scored token from the latest radar snapshot by mint.',
    parameters: {
      additionalProperties: false,
      properties: { mint: { description: 'Base58 token mint address (32 bytes)', type: 'string' } },
      required: ['mint'],
      type: 'object',
    },
    inputSchema: (input) => {
      const rec = requireRecord(input);
      return { mint: requireMint(rec, 'mint') };
    },
    call: (input, ctx) => {
      const snapshot = readSnapshot(ctx.stateDir);
      const token = snapshot.tokens.find((t) => t.mint === (input.mint as string));
      if (!token) throw notFound(`mint "${input.mint as string}" is not in the radar snapshot`);
      return radarTokenOutput(token);
    },
  },

  list_radar_top: {
    name: 'list_radar_top',
    description: 'Top-N scored radar tokens by composite score, descending.',
    parameters: {
      additionalProperties: false,
      properties: {
        n: { description: 'How many top tokens to return (default 5)', maximum: 5, minimum: 1, type: 'integer' },
      },
      required: [],
      type: 'object',
    },
    inputSchema: (input) => {
      const rec = requireRecord(input);
      const n = rec.n;
      if (n === undefined || n === null) return { n: 5 };
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 5) {
        throw new Error('INVALID_INPUT: n must be an integer from 1 to 5');
      }
      return { n };
    },
    call: (input, ctx) => {
      const snapshot = readSnapshot(ctx.stateDir);
      const sorted = [...snapshot.tokens].sort(
        (a, b) => (b.composite ?? -Infinity) - (a.composite ?? -Infinity),
      );
      return {
        generatedAt: snapshot.generatedAt,
        source: snapshot.source,
        mode: snapshot.mode,
        stats: { ...snapshot.stats },
        tokens: sorted.slice(0, input.n as number).map(radarTokenOutput),
      };
    },
  },

  compare_tokens: {
    name: 'compare_tokens',
    description: 'Compare two radar tokens field by field; never declares a winner.',
    parameters: {
      additionalProperties: false,
      properties: {
        mintA: { description: 'Base58 mint address of the first token', type: 'string' },
        mintB: { description: 'Base58 mint address of the second token', type: 'string' },
      },
      required: ['mintA', 'mintB'],
      type: 'object',
    },
    inputSchema: (input) => {
      const rec = requireRecord(input);
      return { mintA: requireMint(rec, 'mintA'), mintB: requireMint(rec, 'mintB') };
    },
    call: (input, ctx) => {
      const snapshot = readSnapshot(ctx.stateDir);
      const find = (mint: string): RadarTokenOutput => {
        const token = snapshot.tokens.find((t) => t.mint === mint);
        if (!token) throw notFound(`mint "${mint}" is not in the radar snapshot`);
        return radarTokenOutput(token);
      };
      const a = find(input.mintA as string);
      const b = find(input.mintB as string);
      const sharedFields: string[] = [];
      const differingFields: Array<{ field: string; mintA: unknown; mintB: unknown }> = [];
      const missingFields: string[] = [];
      for (const field of COMPARE_FIELDS) {
        const va = fieldValue(a, field);
        const vb = fieldValue(b, field);
        if (va === null || va === undefined || vb === null || vb === undefined) {
          missingFields.push(field);
          continue;
        }
        sharedFields.push(field);
        if (va !== vb) differingFields.push({ field, mintA: va, mintB: vb });
      }
      return { tokenA: a, tokenB: b, sharedFields, differingFields, missingFields };
    },
  },

  explain_analysis_status: {
    name: 'explain_analysis_status',
    description: 'The STORED status and reasons for an analysis, verbatim — never recomputed.',
    parameters: {
      additionalProperties: false,
      properties: {
        mint: { description: 'Base58 token mint address (32 bytes)', type: 'string' },
        runId: { description: 'Optional run id; omit for the latest analysis of this mint', type: 'string' },
      },
      required: ['mint'],
      type: 'object',
    },
    inputSchema: (input) => {
      const rec = requireRecord(input);
      return { mint: requireMint(rec, 'mint'), runId: optionalRunId(rec) };
    },
    call: (input, ctx) => {
      const record = resolveRecord(ctx, input.mint as string, input.runId as string | undefined);
      return {
        status: record.status,
        reasons: [...record.reasons],
        runId: record.runId,
        timestamp: record.timestamp,
        validPoolCount: record.validPoolCount,
        ...(record.quote !== undefined ? { quote: { ...record.quote } } : {}),
        scorerVersion: record.scorerVersion,
        analysisRuleVersion: record.analysisRuleVersion,
        policyVersion: record.policyVersion,
      };
    },
  },

  get_analysis_result: {
    name: 'get_analysis_result',
    description: 'The full stored analysis record for a mint (latest, or one runId).',
    parameters: {
      additionalProperties: false,
      properties: {
        mint: { description: 'Base58 token mint address (32 bytes)', type: 'string' },
        runId: { description: 'Optional run id; omit for the latest analysis of this mint', type: 'string' },
      },
      required: ['mint'],
      type: 'object',
    },
    inputSchema: (input) => {
      const rec = requireRecord(input);
      return { mint: requireMint(rec, 'mint'), runId: optionalRunId(rec) };
    },
    call: (input, ctx) => resolveRecord(ctx, input.mint as string, input.runId as string | undefined),
  },

  get_quote_metadata: {
    name: 'get_quote_metadata',
    description: 'Quote metadata only, from the stored record. No transaction ever exists here.',
    parameters: {
      additionalProperties: false,
      properties: {
        mint: { description: 'Base58 token mint address (32 bytes)', type: 'string' },
        runId: { description: 'Optional run id; omit for the latest analysis of this mint', type: 'string' },
      },
      required: ['mint'],
      type: 'object',
    },
    inputSchema: (input) => {
      const rec = requireRecord(input);
      return { mint: requireMint(rec, 'mint'), runId: optionalRunId(rec) };
    },
    call: (input, ctx) => {
      const record = resolveRecord(ctx, input.mint as string, input.runId as string | undefined);
      if (record.quote === undefined) {
        throw notFound(`no quote metadata on analysis record ${record.runId} (no quote was taken for this run)`);
      }
      return {
        deviationBps: record.quote.deviationBps,
        referencePrice: record.quote.referencePrice,
        quotePrice: record.quote.quotePrice,
        inputAmount: record.quote.inputAmount,
        deviationMode: record.quote.deviationMode,
        note: 'quote-only; no transaction exists',
      };
    },
  },

  get_strategies_policy: {
    name: 'get_strategies_policy',
    description: 'Strategy targets and analysis thresholds from policy + analysis config.',
    parameters: { additionalProperties: false, properties: {}, required: [], type: 'object' },
    inputSchema: (input) => {
      requireRecord(input);
      return {};
    },
    call: (_input, ctx) => {
      let policy;
      try {
        policy = loadPolicy(ctx.policyPath);
      } catch {
        throw unavailable(`policy file could not be read at ${ctx.policyPath}`);
      }
      let config;
      try {
        config = loadAnalysisConfig(ctx.analysisConfigPath);
      } catch {
        throw unavailable(`analysis config could not be read at ${ctx.analysisConfigPath}`);
      }
      return {
        targets: policy.targets,
        driftThresholdPct: policy.driftThresholdPct,
        maxSlippageBps: policy.maxSlippageBps,
        minTradeUsd: policy.minTradeUsd,
        dca: policy.dca,
        circuitBreaker: policy.circuitBreaker,
        smartMoney: policy.smartMoney,
        quoteDeviationBps: config.quoteDeviationBps,
        deviationMode: config.deviationMode,
        maxQuoteNominalUsdc: config.maxQuoteNominalUsdc,
        absoluteLiquidityThresholdUsd: config.absoluteLiquidityThresholdUsd,
        momentum: { poolScope: config.momentum.poolScope, minChangePct: config.momentum.minChangePct },
      };
    },
  },

  get_portfolio_trade_status: {
    name: 'get_portfolio_trade_status',
    description: 'Portfolio + last decision + tx outcomes from state and the decision log.',
    parameters: { additionalProperties: false, properties: {}, required: [], type: 'object' },
    inputSchema: (input) => {
      requireRecord(input);
      return {};
    },
    call: (_input, ctx) => {
      const { state, stateKnown } = loadAgentState(ctx.stateDir);
      if (!stateKnown) throw unavailable('agent state is missing or unreadable');
      let entries: LogEntry[];
      try {
        entries = new DecisionLog(ctx.stateDir).readAll();
      } catch {
        throw unavailable('decision log is corrupt and cannot be read');
      }
      const last = entries.length > 0 ? entries[entries.length - 1] : null;
      const outcomes = last !== null && Array.isArray(last.txOutcomes) ? last.txOutcomes : [];
      const txOutcomes = {
        confirmed: outcomes.filter((o) => o.outcome === 'confirmed').length,
        failed: outcomes.filter((o) => o.outcome === 'failed').length,
        unknown: outcomes.filter((o) => o.outcome === 'unknown').length,
      };
      // "Sent" is never "succeeded": only a CONFIRMED outcome counts,
      // and the last tx comes only from state (which stores
      // CONFIRMED transactions only).
      return {
        totalUsd: typeof state.totalUsd === 'number' ? state.totalUsd : undefined,
        lastCycle: state.lastCycle,
        holdings: Array.isArray(state.holdings) ? state.holdings : undefined,
        trips: Array.isArray(state.trips) ? state.trips : undefined,
        lastDecision:
          last === null
            ? null
            : {
                timestamp: last.timestamp,
                decision: last.decision,
                reason: last.reason,
                execution: last.execution,
                mode: last.mode,
                ...(typeof last.router === 'string' && last.router ? { router: last.router } : {}),
                ...(typeof last.approvalId === 'string' && last.approvalId ? { approvalId: last.approvalId } : {}),
              },
        txOutcomes,
        pendingUnknownTx: Array.isArray(state.pendingUnknownTx) ? [...state.pendingUnknownTx] : [],
        lastTxSignature:
          typeof state.lastTxSignature === 'string' && state.lastTxSignature ? state.lastTxSignature : null,
        recommendedExit:
          last !== null && last.recommendedExit !== undefined && last.recommendedExit !== null
            ? {
                value: last.recommendedExit,
                note: 'needs owner EXIT_APPROVED before any exit runs',
              }
            : undefined,
      };
    },
  },

  explain_rejection: {
    name: 'explain_rejection',
    description: 'Why the last decision did not trade, from the recorded decision log entry.',
    parameters: { additionalProperties: false, properties: {}, required: [], type: 'object' },
    inputSchema: (input) => {
      requireRecord(input);
      return {};
    },
    call: (_input, ctx) => {
      let entries: LogEntry[];
      try {
        entries = new DecisionLog(ctx.stateDir).readAll();
      } catch {
        throw unavailable('decision log is corrupt and cannot be read');
      }
      if (entries.length === 0) throw notFound('no decision has been logged yet');
      const last = entries[entries.length - 1];
      const { state } = loadAgentState(ctx.stateDir);
      const indicators: string[] = [];
      indicators.push(`recorded reason: ${last.reason}`);
      if (Array.isArray(last.trades)) {
        for (const t of last.trades) {
          const rec = t as Record<string, unknown>;
          const status = typeof rec.status === 'string' ? rec.status : 'unknown status';
          const error = typeof rec.error === 'string' ? ` — ${rec.error}` : '';
          indicators.push(`blocked trade: ${status}${error}`);
        }
      }
      const outcomes = Array.isArray(last.txOutcomes) ? last.txOutcomes : [];
      for (const o of outcomes) {
        if (o.outcome === 'failed') indicators.push(`failed tx: ${o.signature}${o.error ? ` — ${o.error}` : ''}`);
        if (o.outcome === 'unknown') indicators.push(`unknown tx outcome: ${o.signature} (never a success)`);
      }
      if (last.dcaHalted) indicators.push('DCA was halted this cycle (breaker tripped)');
      const gates: string[] = [];
      const pending = Array.isArray(state.pendingUnknownTx) ? state.pendingUnknownTx : [];
      if (pending.length > 0) {
        gates.push(`UNKNOWN lock: ${pending.length} pending unknown intent(s) block new orders for the same pair`);
      }
      if (last.revalidation !== undefined && last.revalidation !== null) {
        gates.push(`revalidation: ${JSON.stringify(last.revalidation)}`);
      }
      if (last.recommendedExit !== undefined && last.recommendedExit !== null) {
        gates.push('breaker exit needs owner EXIT_APPROVED before it can run');
      }
      if (/min trade|drift/i.test(last.reason)) {
        gates.push('min-size / drift gate: see the recorded reason');
      }
      return { signals: indicators, gates, runId: last.cycleId ?? null, timestamp: last.timestamp };
    },
  },

  lookup_run: {
    name: 'lookup_run',
    description: 'The full stored analysis record for one runId.',
    parameters: {
      additionalProperties: false,
      properties: { runId: { description: 'Run id of the analysis record', type: 'string' } },
      required: ['runId'],
      type: 'object',
    },
    inputSchema: (input) => {
      const rec = requireRecord(input);
      return { runId: requireRunId(rec, 'runId') };
    },
    call: (input, ctx) => {
      const record = findAnalysisByRunId(ctx.analysisDir, input.runId as string);
      if (record === null) throw notFound(`no analysis record with runId "${input.runId as string}"`);
      return record;
    },
  },
};

/**
 * The tool definitions sent to the LLM: exactly the 10 allowlisted
 * tools, nothing else. The engine never offers any other tool, and
 * any tool call naming something outside this list is rejected
 * before it runs.
 */
export function toolDefinitions(): { description: string; name: ToolName; parameters: Record<string, unknown> }[] {
  return (Object.keys(TOOL_REGISTRY) as ToolName[]).map((name) => {
    const tool = TOOL_REGISTRY[name];
    return { description: tool.description, name: tool.name, parameters: tool.parameters };
  });
}

/**
 * Call one registry tool by name. Unknown names are rejected with
 * an Error whose message contains UNKNOWN_TOOL.
 */
export function callTool(name: string, input: unknown, ctx: ToolContext): unknown {
  const tool = (TOOL_REGISTRY as Record<string, Tool | undefined>)[name];
  if (tool === undefined) throw new Error(`UNKNOWN_TOOL: "${name}" is not in the tool registry`);
  const validated = tool.inputSchema(input);
  return tool.call(validated, ctx);
}
