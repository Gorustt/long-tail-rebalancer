/**
 * Guardian AI v2 — Chat tool loop tests (P2A / P3).
 *
 * The engine offers the LLM the 10 read-only registry tools and
 * executes the calls it requests. All providers are scripted fakes
 * (no network, no real keys). Fixtures are temp dirs with a minimal
 * valid radar snapshot, agent state, a decision log, analysis
 * day-files, a policy file, and an analysis config.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import bs58 from 'bs58';
import { answerQuestion, CHAT_FOOTER, MAX_TOOL_CALLS, MAX_TOOL_ROUNDS, type ChatTools } from '../src/chat/engine';
import {
  ChatProviderError,
  OpenAICompatibleProvider,
  type ChatMessage,
  type ChatProvider,
  type ChatProviderConfig,
  type ChatToolCall,
  type ChatToolDefinition,
  type ToolCompletion,
} from '../src/chat/provider';
import { callTool, toolDefinitions, TOOL_REGISTRY, type ToolContext, type ToolName } from '../src/server/tools';
import { saveAgentState } from '../src/agent/state';
import { DecisionLog } from '../src/agent/decision-log';
import type { AnalysisRecord } from '../src/analysis/history';
import type { RadarSnapshot, ScoredToken } from '../src/intelligence/types';

/** A base58 mint decoding to exactly 32 bytes (byte `fill` repeated). */
function mint(fill: number): string {
  return bs58.encode(Buffer.alloc(32, fill));
}

const MINT_A = mint(1);
const MINT_B = mint(2);
const MINT_MISSING = mint(9);

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function components(): ScoredToken['components'] {
  const mk = (
    key: 'M' | 'L' | 'O' | 'H' | 'D' | 'A',
    score: number | null,
    status: 'COMPUTABLE' | 'NOT_COMPUTABLE',
    missing: string[],
  ): ScoredToken['components'][number] => ({
    band: null,
    evidence: [],
    key,
    missing,
    name: key,
    score,
    status,
    weight: 10,
  });
  return [
    mk('M', 85, 'COMPUTABLE', []),
    mk('L', 100, 'COMPUTABLE', []),
    mk('O', null, 'NOT_COMPUTABLE', ['organic activity inputs not available']),
    mk('H', 81.2, 'COMPUTABLE', []),
    mk('D', null, 'NOT_COMPUTABLE', ['developer inputs not available']),
    mk('A', null, 'NOT_COMPUTABLE', ['anomaly inputs not available']),
  ];
}

function token(overrides: Partial<ScoredToken> & { mint: string }): ScoredToken {
  return {
    advice: 'INVESTIGATE',
    components: components(),
    composite: 89.1,
    confidenceBand: 'LOW_CONFIDENCE',
    confidencePct: 61.1,
    coveragePct: 61.1,
    facts: {
      holderCount: 1200,
      holderTrend7dPct: 3.0,
      marketCapUsd: 500000,
      mcLiqRatio: 2.5,
      poolCount: 3,
      poolCreatedAt: '2026-11-01T00:00:00.000Z',
      priceUsd: 0.05,
      top10SumPct: 22.1,
      top1Pct: 5.0,
      totalReserveUsd: 200000,
      uniqueTradersH24: 450,
      volumeH24Usd: 2578725.49,
    },
    fetchedAt: '2026-12-02T13:31:06.691Z',
    flags: [],
    lifecycle: 'MATURE',
    missing: [],
    name: 'Token',
    oldestPool: null,
    primaryPool: null,
    scoreStatus: 'PROVISIONAL',
    symbol: 'TOK',
    ...overrides,
  };
}

function snapshot(tokens: ScoredToken[]): RadarSnapshot {
  return {
    generatedAt: '2026-12-02T13:31:06.691Z',
    mode: 'live',
    screenedOut: [],
    source: 'coingecko-pro',
    stats: { apiCalls: 10, discoveredPools: 2, distinctTokens: tokens.length, scored: tokens.length, screenedOut: 0 },
    tokens,
    version: 1,
  };
}

function record(overrides: Partial<AnalysisRecord> & { runId: string; mint: string }): AnalysisRecord {
  return {
    endpoint: `/onchain/networks/solana/tokens/${overrides.mint}`,
    fetchedAt: '2026-12-02T13:31:06.691Z',
    freshness: 'fresh',
    policyVersion: '1.0.0',
    reasons: ['stored reason'],
    scorerVersion: 'v0',
    analysisRuleVersion: 'v1.4',
    source: 'coingecko-pro',
    status: 'TUNGGU',
    timestamp: '2026-12-02T13:31:06.691Z',
    validPoolCount: 3,
    // P0-5b: this factory builds fixture records.
    origin: 'fixture',
    ...overrides,
  };
}

interface Fixture {
  ctx: ToolContext;
  stateDir: string;
  analysisDir: string;
  policyPath: string;
}

function fixture(): Fixture {
  const stateDir = tmpDir('lt-chat-tools-state-');
  const analysisDir = tmpDir('lt-chat-tools-analysis-');
  fs.writeFileSync(
    path.join(stateDir, 'intelligence.json'),
    JSON.stringify(
      snapshot([
        token({ mint: MINT_A, name: 'Alpha', symbol: 'ALPHA', composite: 89.1 }),
        token({ mint: MINT_B, name: 'Beta', symbol: 'BETA', composite: 55.8 }),
      ]),
    ),
  );
  saveAgentState(stateDir, {
    cycleSeq: 1,
    lastCycle: 'p0-2026-12-02T13:31:06.691Z-abcdef',
    lastDcaAtMs: null,
    lastTxSignature: 'CONFIRMED_SIG_ABC',
    pendingUnknownTx: [],
    totalUsd: 100,
    version: 1,
  });
  const log = new DecisionLog(stateDir);
  log.append({
    breakerTrips: [],
    decision: 'hold',
    details: {},
    execution: 'dry-run',
    mode: 'demo',
    reason: 'All holdings within drift threshold.',
    recommendedExit: undefined,
    revalidation: undefined,
    smartMoneySignals: [],
    trades: [],
    txConfirmed: [],
    txOutcomes: [],
    txSignatures: [],
    totalUsd: 100,
    timestamp: '2026-12-02T13:31:06.691Z',
  });
  const dayFile = path.join(analysisDir, '2026-12-02.jsonl');
  fs.writeFileSync(
    dayFile,
    `${JSON.stringify(record({ runId: 'analysis-2026-12-02T13:31:06.691Z-aaaaaa', mint: MINT_A, status: 'TUNGGU' }))}\n` +
      `${JSON.stringify(record({ runId: 'analysis-2026-12-02T14:00:00.000Z-bbbbbb', mint: MINT_B, status: 'DATA BELUM CUKUP' }))}\n`,
  );
  const policyPath = path.join(stateDir, 'policy.json');
  fs.writeFileSync(
    policyPath,
    JSON.stringify({
      version: 1,
      targets: { SOL: { coinId: 'solana', targetPct: 50 }, USDC: { coinId: 'usd-coin', targetPct: 30 }, JUP: { coinId: 'jupiter-exchange-solana', targetPct: 20 } },
      driftThresholdPct: 5,
      minTradeUsd: 1,
      maxSlippageBps: 50,
      dca: { enabled: true, buyCoin: 'SOL', amountUsd: 5, intervalHours: 24, payWith: 'USDC' },
      circuitBreaker: { enabled: true, priceDrop15mPct: -25, priceDrop1hPct: -40 },
      smartMoney: { enabled: false, watchWallets: [], minPnl30dPct: 0, maxMirrorUsd: 0 },
    }),
  );
  const analysisConfigPath = path.join(stateDir, 'analysis.json');
  fs.writeFileSync(
    analysisConfigPath,
    JSON.stringify({
      version: '1.0.0',
      analysisRuleVersion: 'v1.4',
      minPools: 3,
      maxPools: 5,
      thinPoolPct: 10,
      momentumWindowH: 24,
      quoteDeviationBps: 300,
      jupiterTaker: null,
      deviationMode: 'absolute',
      maxQuoteNominalUsdc: '5000000',
      absoluteLiquidityThresholdUsd: null,
      momentum: { minPools: 3, windowH: 24, poolScope: null, minChangePct: null },
    }),
  );
  return { ctx: { stateDir, analysisDir, policyPath, analysisConfigPath }, stateDir, analysisDir, policyPath };
}

function toolsFor(fx: Fixture, counter?: { calls: number }): ChatTools {
  return {
    call: (name, input) => {
      if (counter !== undefined) counter.calls += 1;
      return callTool(name, input, fx.ctx);
    },
    definitions: toolDefinitions(),
  };
}

interface ScriptedRound {
  text?: string | null;
  toolCalls?: ChatToolCall[];
  error?: ChatProviderError;
}

interface Seen {
  calls: number;
  messages: ChatMessage[] | null;
  tools: ChatToolDefinition[] | null;
}

/** Fake provider that plays back one scripted round per completeWithTools call. */
function scriptedProvider(rounds: ScriptedRound[], seen: Seen): ChatProvider {
  let i = 0;
  return {
    model: 'fake-model',
    complete: async () => {
      throw new Error('complete must not be used while completeWithTools is present');
    },
    completeWithTools: async (messages, tools) => {
      seen.calls += 1;
      seen.messages = messages;
      seen.tools = tools;
      const round = rounds[Math.min(i, rounds.length - 1)];
      i += 1;
      if (round.error !== undefined) throw round.error;
      return { completionTokens: 10, text: round.text ?? null, toolCalls: round.toolCalls ?? [] };
    },
  };
}

function toolCall(id: string, name: string, args: string): ChatToolCall {
  return { arguments: args, id, name };
}

test('T1: loop calls list_radar_top and the final answer uses the result', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider(
    [
      { toolCalls: [toolCall('call-1', 'list_radar_top', '{"n":2}')] },
      { text: 'Top token is ALPHA at 89.1.' },
    ],
    seen,
  );
  const answer = await answerQuestion('Which radar token scores highest?', fx.stateDir, {
    demoMode: true,
    policyPath: fx.policyPath,
    provider,
    tools: toolsFor(fx),
  });
  assert.equal(answer.engine, 'llm');
  assert.equal(answer.answer, `Top token is ALPHA at 89.1.\n\n${CHAT_FOOTER}`);
  assert.deepEqual(answer.toolsUsed, ['list_radar_top']);
  // Round 2 saw the tool result: it names the fixture token.
  const round2 = seen.messages ?? [];
  const toolMsg = round2.find((m) => m.role === 'tool');
  assert.ok(toolMsg !== undefined, 'a tool result message was fed back');
  assert.match(toolMsg.content, /ALPHA/);
});

test('T2: unknown tool name is rejected as an ERROR result, no throw', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider(
    [
      { toolCalls: [toolCall('call-1', 'execute_swap', '{}')] },
      { text: 'That tool does not exist, so I cannot fetch it.' },
    ],
    seen,
  );
  const counter = { calls: 0 };
  const answer = await answerQuestion('What is the top token?', fx.stateDir, {
    demoMode: true,
    policyPath: fx.policyPath,
    provider,
    tools: toolsFor(fx, counter),
  });
  assert.equal(answer.engine, 'llm');
  assert.equal(counter.calls, 0, 'no registry tool ever ran');
  assert.deepEqual(answer.toolsUsed, []);
  const round2 = seen.messages ?? [];
  const toolMsg = round2.find((m) => m.role === 'tool');
  assert.ok(toolMsg !== undefined);
  assert.match(toolMsg.content, /UNKNOWN_TOOL/);
});

test('T3: tool error (NOT_FOUND) is fed back and the model says unavailable', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider(
    [
      { toolCalls: [toolCall('call-1', 'get_radar_token', JSON.stringify({ mint: MINT_MISSING }))] },
      { text: 'That mint is not in the radar snapshot.' },
    ],
    seen,
  );
  const answer = await answerQuestion('What is the score of this mint?', fx.stateDir, {
    demoMode: true,
    policyPath: fx.policyPath,
    provider,
    tools: toolsFor(fx),
  });
  assert.equal(answer.engine, 'llm');
  assert.deepEqual(answer.toolsUsed, ['get_radar_token']);
  const round2 = seen.messages ?? [];
  const toolMsg = round2.find((m) => m.role === 'tool');
  assert.ok(toolMsg !== undefined);
  assert.match(toolMsg.content, /NOT_FOUND/);
});

test('T4: provider that always requests tools stops at the round cap and falls back to rules', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider(
    [{ toolCalls: [toolCall('call-1', 'list_radar_top', '{}')] }],
    seen,
  );
  const answer = await answerQuestion('Which radar token scores highest?', fx.stateDir, {
    demoMode: true,
    policyPath: fx.policyPath,
    provider,
    tools: toolsFor(fx),
  });
  assert.equal(answer.engine, 'rules');
  assert.equal(seen.calls, MAX_TOOL_ROUNDS, 'exactly the max rounds were attempted');
  assert.equal(answer.toolsUsed?.length, MAX_TOOL_ROUNDS);
  assert.match(answer.note ?? '', /tool rounds/);
});

test('T5: provider without completeWithTools uses the text path and never calls a tool', async () => {
  const fx = fixture();
  const counter = { calls: 0 };
  const textProvider: ChatProvider = {
    complete: async () => 'Top token is ALPHA at 89.1.',
    model: 'fake-model',
  };
  const answer = await answerQuestion('Which radar token scores highest?', fx.stateDir, {
    demoMode: true,
    policyPath: fx.policyPath,
    provider: textProvider,
    tools: toolsFor(fx, counter),
  });
  assert.equal(answer.engine, 'llm');
  assert.equal(counter.calls, 0, 'no tool ran on the text path');
  assert.deepEqual(answer.toolsUsed, []);
});

test('T6: action request is refused before any provider or tool call', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'should never be reached' }], seen);
  const counter = { calls: 0 };
  const answer = await answerQuestion('Buy SOL now', fx.stateDir, {
    demoMode: true,
    policyPath: fx.policyPath,
    provider,
    tools: toolsFor(fx, counter),
  });
  assert.equal(answer.engine, 'rules');
  assert.match(answer.answer, /read-only/);
  assert.equal(seen.calls, 0, 'provider never called');
  assert.equal(counter.calls, 0, 'tool never called');
});

test('T7: the definitions sent to the provider are exactly the 10 registry tools', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'Top token is ALPHA at 89.1.' }], seen);
  await answerQuestion('Which radar token scores highest?', fx.stateDir, {
    demoMode: true,
    policyPath: fx.policyPath,
    provider,
    tools: toolsFor(fx),
  });
  const expected: ToolName[] = [
    'get_radar_token',
    'list_radar_top',
    'compare_tokens',
    'explain_analysis_status',
    'get_analysis_result',
    'get_quote_metadata',
    'get_strategies_policy',
    'get_portfolio_trade_status',
    'explain_rejection',
    'lookup_run',
  ];
  assert.deepEqual(
    (seen.tools ?? []).map((t) => t.name).sort(),
    [...expected].sort(),
  );
  assert.equal(Object.keys(TOOL_REGISTRY).length, 10);
  // Every definition carries a parameters object schema matching its input shape.
  for (const def of seen.tools ?? []) {
    assert.equal(typeof def.parameters, 'object');
    assert.equal((def.parameters as Record<string, unknown>).type, 'object');
  }
});

test('T8: unparseable tool arguments become an ERROR result, no throw', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider(
    [
      { toolCalls: [toolCall('call-1', 'list_radar_top', '{not json')] },
      { text: 'The tool arguments were invalid.' },
    ],
    seen,
  );
  const counter = { calls: 0 };
  const answer = await answerQuestion('What is the top token?', fx.stateDir, {
    demoMode: true,
    policyPath: fx.policyPath,
    provider,
    tools: toolsFor(fx, counter),
  });
  assert.equal(answer.engine, 'llm');
  assert.equal(counter.calls, 0, 'the tool never ran with bad arguments');
  const round2 = seen.messages ?? [];
  const toolMsg = round2.find((m) => m.role === 'tool');
  assert.ok(toolMsg !== undefined);
  assert.match(toolMsg.content, /INVALID_INPUT/);
});

test('T9: provider completeWithTools parses tool_calls from a stub fetch', async () => {
  const config: ChatProviderConfig = {
    apiKey: 'test-key-not-real',
    baseUrl: 'https://api.example.test/v1',
    model: 'fake-model',
    timeoutMs: 5000,
  };
  const body = {
    choices: [
      {
        message: {
          content: null,
          tool_calls: [
            { function: { arguments: '{"n":2}', name: 'list_radar_top' }, id: 'call-9', type: 'function' },
          ],
        },
      },
    ],
    usage: { completion_tokens: 12 },
  };
  const fetchFn = async () => ({ json: async () => body, ok: true, status: 200 });
  const provider = new OpenAICompatibleProvider(config, fetchFn as never);
  const out: ToolCompletion = await provider.completeWithTools(
    [{ content: 'hi', role: 'user' }],
    [{ description: 'Top-N scored radar tokens', name: 'list_radar_top', parameters: { type: 'object' } }],
  );
  assert.equal(out.text, null);
  assert.equal(out.completionTokens, 12);
  assert.deepEqual(out.toolCalls, [{ arguments: '{"n":2}', id: 'call-9', name: 'list_radar_top' }]);
});

test('T10: tool loop respects the per-question tool call cap', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  // 10 calls in one round exceeds the cap of 9.
  const many: ChatToolCall[] = [];
  for (let i = 0; i < MAX_TOOL_CALLS + 1; i += 1) {
    many.push(toolCall(`call-${i}`, 'list_radar_top', '{}'));
  }
  const provider = scriptedProvider([{ toolCalls: many }], seen);
  const answer = await answerQuestion('Which radar token scores highest?', fx.stateDir, {
    demoMode: true,
    policyPath: fx.policyPath,
    provider,
    tools: toolsFor(fx),
  });
  assert.equal(answer.engine, 'rules');
  assert.match(answer.note ?? '', /more than 9 tool calls/);
});
