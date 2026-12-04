/**
 * Guardian AI v2 — Tool Registry tests (Stage D1).
 *
 * All fixtures are built in temp dirs: a minimal valid radar
 * snapshot, agent state, a decision log, analysis day-files with
 * stored records, a policy file, and an analysis config. No live
 * CoinGecko / Jupiter / Gemini calls; no real keys.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import bs58 from 'bs58';
import { callTool, TOOL_REGISTRY, type ToolContext, type ToolName } from '../src/server/tools';
import { findAnalysisByRunId, findLatestAnalysisByMint, type AnalysisRecord } from '../src/analysis/history';
import { saveAgentState } from '../src/agent/state';
import { DecisionLog, type LogEntry } from '../src/agent/decision-log';
import type { RadarSnapshot, ScoredToken } from '../src/intelligence/types';

const REPO = path.join(__dirname, '..', '..');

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

function baseEntry(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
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
    ...overrides,
  };
}

interface Fixture {
  ctx: ToolContext;
  stateDir: string;
  analysisDir: string;
}

/** Full fixture: snapshot (2 tokens), state, decisions, 2 analysis records, policy, config. */
function fixture(): Fixture {
  const stateDir = tmpDir('lt-tools-state-');
  const analysisDir = tmpDir('lt-tools-analysis-');
  fs.writeFileSync(
    path.join(stateDir, 'intelligence.json'),
    JSON.stringify(
      snapshot([
        token({ mint: MINT_A, name: 'Alpha', symbol: 'ALPHA', composite: 89.1 }),
        token({ mint: MINT_B, name: 'Beta', symbol: 'BETA', composite: 55.8, facts: { ...token({ mint: MINT_B }).facts, priceUsd: 0.01, marketCapUsd: 100000 } }),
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
  log.append(
    baseEntry({
      decision: 'rebalance',
      reason: 'SOL drifted 7.50pp beyond the ±5% threshold.',
      router: 'jupiter',
      approvalId: 'appr-1',
      trades: [{ status: 'blocked', trade: { amountUsd: 5, from: 'SOL', to: 'USDC' } }],
      txOutcomes: [
        { outcome: 'confirmed', signature: 'CONFIRMED_SIG_ABC' },
        { outcome: 'unknown', signature: 'UNKNOWN_SIG_XYZ' },
      ],
      txSignatures: ['CONFIRMED_SIG_ABC', 'UNKNOWN_SIG_XYZ'],
      txConfirmed: ['CONFIRMED_SIG_ABC'],
      recommendedExit: { amountUsd: 50, asset: 'SOL', reason: 'breaker trip' },
      dcaHalted: true,
    }),
  );
  const dayFile = path.join(analysisDir, '2026-12-02.jsonl');
  const recA = record({
    runId: 'analysis-2026-12-02T13:31:06.691Z-aaaaaa',
    mint: MINT_A,
    status: 'TUNGGU',
    // Reasons the current rules would NOT produce for this mint —
    // the tool must return them verbatim from storage.
    reasons: ['stored verdict: TUNGGU because the stored cycle saw a thin-pool-only momentum pattern'],
    quote: { deviationBps: -120, referencePrice: 0.05, quotePrice: 0.0494, inputAmount: 5, deviationMode: 'absolute' },
  });
  const recB = record({
    runId: 'analysis-2026-12-02T14:00:00.000Z-bbbbbb',
    mint: MINT_B,
    status: 'DATA BELUM CUKUP',
    reasons: ['stored verdict: market cap was null at record time'],
    timestamp: '2026-12-02T14:00:00.000Z',
  });
  fs.writeFileSync(dayFile, `${JSON.stringify(recA)}\n{malformed line\n${JSON.stringify(recB)}\n`);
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
  return {
    ctx: { stateDir, analysisDir, policyPath, analysisConfigPath },
    stateDir,
    analysisDir,
  };
}

test('registry: exactly the 10 expected tools exist', () => {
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
  assert.deepEqual(Object.keys(TOOL_REGISTRY).sort(), expected.sort());
});

test('get_radar_token: full T1 output, O/D/A NOT_COMPUTABLE', () => {
  const { ctx } = fixture();
  const out = callTool('get_radar_token', { mint: MINT_A }, ctx) as Record<string, unknown>;
  assert.equal(out.mint, MINT_A);
  assert.equal(out.symbol, 'ALPHA');
  assert.equal(out.composite, 89.1);
  assert.equal(out.coveragePct, 61.1);
  assert.equal((out.facts as Record<string, unknown>).priceUsd, 0.05);
  assert.equal((out.facts as Record<string, unknown>).poolCount, 3);
  const comps = out.components as Array<{ key: string; score: number | null; status: string }>;
  for (const key of ['O', 'D', 'A']) {
    const c = comps.find((x) => x.key === key);
    assert.ok(c, `${key} present`);
    assert.equal(c.status, 'NOT_COMPUTABLE');
    assert.equal(c.score, null);
  }
});

test('get_radar_token: unknown mint -> NOT_FOUND; missing snapshot -> UNAVAILABLE', () => {
  const { ctx } = fixture();
  assert.throws(() => callTool('get_radar_token', { mint: MINT_MISSING }, ctx), /NOT_FOUND/);
  const empty = tmpDir('lt-tools-empty-');
  assert.throws(
    () => callTool('get_radar_token', { mint: MINT_A }, { ...ctx, stateDir: empty }),
    /UNAVAILABLE/,
  );
  fs.writeFileSync(path.join(empty, 'intelligence.json'), '{bad json');
  assert.throws(
    () => callTool('get_radar_token', { mint: MINT_A }, { ...ctx, stateDir: empty }),
    /UNAVAILABLE/,
  );
});

test('list_radar_top: sorted desc, default 5, n respected', () => {
  const { ctx } = fixture();
  const out = callTool('list_radar_top', {}, ctx) as Record<string, unknown>;
  assert.equal(out.source, 'coingecko-pro');
  assert.equal(out.mode, 'live');
  assert.equal((out.stats as Record<string, unknown>).scored, 2);
  const tokens = out.tokens as Array<Record<string, unknown>>;
  assert.equal(tokens.length, 2);
  assert.equal(tokens[0].mint, MINT_A);
  assert.equal(tokens[1].mint, MINT_B);
  const one = callTool('list_radar_top', { n: 1 }, ctx) as Record<string, unknown>;
  assert.equal((one.tokens as unknown[]).length, 1);
});

test('compare_tokens: shared/differing/missing fields, no winner', () => {
  const { ctx } = fixture();
  const out = callTool('compare_tokens', { mintA: MINT_A, mintB: MINT_B }, ctx) as Record<string, unknown>;
  assert.equal((out.tokenA as Record<string, unknown>).mint, MINT_A);
  assert.equal((out.tokenB as Record<string, unknown>).mint, MINT_B);
  assert.ok((out.sharedFields as string[]).includes('composite'));
  assert.ok(
    (out.differingFields as Array<Record<string, unknown>>).some((d) => d.field === 'composite'),
  );
  assert.ok(!('winner' in out), 'comparison never declares a winner');
  assert.throws(() => callTool('compare_tokens', { mintA: MINT_A, mintB: MINT_MISSING }, ctx), /NOT_FOUND/);
});

test('explain_analysis_status: returns the STORED status verbatim', () => {
  const { ctx } = fixture();
  const out = callTool('explain_analysis_status', { mint: MINT_A }, ctx) as Record<string, unknown>;
  assert.equal(out.status, 'TUNGGU');
  assert.deepEqual(out.reasons, [
    'stored verdict: TUNGGU because the stored cycle saw a thin-pool-only momentum pattern',
  ]);
  assert.equal(out.runId, 'analysis-2026-12-02T13:31:06.691Z-aaaaaa');
  assert.equal(out.validPoolCount, 3);
  assert.equal(out.scorerVersion, 'v0');
  const byRun = callTool(
    'explain_analysis_status',
    { mint: MINT_B, runId: 'analysis-2026-12-02T14:00:00.000Z-bbbbbb' },
    ctx,
  ) as Record<string, unknown>;
  assert.equal(byRun.status, 'DATA BELUM CUKUP');
  assert.throws(() => callTool('explain_analysis_status', { mint: MINT_MISSING }, ctx), /NOT_FOUND/);
});

test('get_analysis_result: full stored record', () => {
  const { ctx } = fixture();
  const out = callTool('get_analysis_result', { mint: MINT_B }, ctx) as AnalysisRecord;
  assert.equal(out.runId, 'analysis-2026-12-02T14:00:00.000Z-bbbbbb');
  assert.equal(out.status, 'DATA BELUM CUKUP');
});

test('get_quote_metadata: metadata only, no transaction material', () => {
  const { ctx } = fixture();
  const out = callTool('get_quote_metadata', { mint: MINT_A }, ctx) as Record<string, unknown>;
  assert.equal(out.deviationBps, -120);
  assert.equal(out.referencePrice, 0.05);
  assert.equal(out.note, 'quote-only; no transaction exists');
  // No transaction material as FIELDS (the note above names the
  // absence in words, which is required — the keys must not exist).
  for (const banned of ['transaction', 'requestId', 'unsignedTx', 'unsignedTransaction', 'signature']) {
    assert.ok(!(banned in out), `quote metadata must not have a ${banned} field`);
  }
  assert.throws(() => callTool('get_quote_metadata', { mint: MINT_B }, ctx), /NOT_FOUND/);
});

test('get_strategies_policy: values incl. nulls reported as undecided', () => {
  const { ctx } = fixture();
  const out = callTool('get_strategies_policy', {}, ctx) as Record<string, unknown>;
  assert.equal((out.targets as Record<string, { targetPct: number }>).SOL.targetPct, 50);
  assert.equal(out.driftThresholdPct, 5);
  assert.equal(out.quoteDeviationBps, 300);
  assert.equal(out.deviationMode, 'absolute');
  assert.equal(out.maxQuoteNominalUsdc, '5000000');
  assert.equal(out.absoluteLiquidityThresholdUsd, null);
  assert.equal((out.momentum as Record<string, unknown>).poolScope, null);
  assert.equal((out.momentum as Record<string, unknown>).minChangePct, null);
  assert.throws(
    () => callTool('get_strategies_policy', {}, { ...ctx, policyPath: path.join(ctx.stateDir, 'nope.json') }),
    /UNAVAILABLE/,
  );
});

test('get_portfolio_trade_status: confirmed only, unknown never success', () => {
  const { ctx } = fixture();
  const out = callTool('get_portfolio_trade_status', {}, ctx) as Record<string, unknown>;
  assert.equal(out.totalUsd, 100);
  assert.equal((out.lastDecision as Record<string, unknown>).decision, 'rebalance');
  assert.equal((out.lastDecision as Record<string, unknown>).router, 'jupiter');
  assert.deepEqual(out.txOutcomes, { confirmed: 1, failed: 0, unknown: 1 });
  assert.equal(out.lastTxSignature, 'CONFIRMED_SIG_ABC');
  assert.ok(!(JSON.stringify(out).includes('UNKNOWN_SIG_XYZ') && (out.lastTxSignature as string) === 'UNKNOWN_SIG_XYZ'));
  const exit = out.recommendedExit as Record<string, unknown>;
  assert.ok(exit && typeof exit.note === 'string' && exit.note.includes('EXIT_APPROVED'));
  const empty = tmpDir('lt-tools-nostate-');
  assert.throws(() => callTool('get_portfolio_trade_status', {}, { ...ctx, stateDir: empty }), /UNAVAILABLE/);
});

test('explain_rejection: signals + gates from the last decision', () => {
  const { ctx } = fixture();
  const out = callTool('explain_rejection', {}, ctx) as Record<string, unknown>;
  const signals = out.signals as string[];
  assert.ok(signals.some((s) => s.includes('SOL drifted 7.50pp')));
  assert.ok(signals.some((s) => s.includes('unknown tx outcome: UNKNOWN_SIG_XYZ')));
  assert.ok(signals.some((s) => s.includes('DCA was halted')));
  const gates = out.gates as string[];
  assert.ok(gates.some((g) => g.includes('EXIT_APPROVED')));
  const empty = tmpDir('lt-tools-nolog-');
  saveAgentState(empty, { cycleSeq: 0, lastDcaAtMs: null, pendingUnknownTx: [], version: 1 });
  assert.throws(() => callTool('explain_rejection', {}, { ...ctx, stateDir: empty }), /NOT_FOUND/);
});

test('lookup_run: found by runId, unknown -> NOT_FOUND', () => {
  const { ctx } = fixture();
  const out = callTool('lookup_run', { runId: 'analysis-2026-12-02T13:31:06.691Z-aaaaaa' }, ctx) as AnalysisRecord;
  assert.equal(out.mint, MINT_A);
  assert.throws(() => callTool('lookup_run', { runId: 'analysis-nope' }, ctx), /NOT_FOUND/);
});

test('callTool: unknown tool -> UNKNOWN_TOOL', () => {
  const { ctx } = fixture();
  assert.throws(() => callTool('buy_token', {}, ctx), /UNKNOWN_TOOL/);
  assert.throws(() => callTool('', {}, ctx), /UNKNOWN_TOOL/);
});

test('input validation: bad mint / bad n / bad runId rejected', () => {
  const { ctx } = fixture();
  assert.throws(() => callTool('get_radar_token', { mint: 'not-a-mint' }, ctx), /INVALID_INPUT/);
  assert.throws(() => callTool('get_radar_token', { mint: 'So11111111111111111111111111111111111111112' }, ctx), /NOT_FOUND/);
  assert.throws(() => callTool('list_radar_top', { n: 0 }, ctx), /INVALID_INPUT/);
  assert.throws(() => callTool('list_radar_top', { n: 6 }, ctx), /INVALID_INPUT/);
  assert.throws(() => callTool('list_radar_top', { n: 2.5 }, ctx), /INVALID_INPUT/);
  assert.throws(() => callTool('lookup_run', { runId: '../etc/passwd' }, ctx), /INVALID_INPUT/);
  assert.throws(() => callTool('lookup_run', { runId: '' }, ctx), /INVALID_INPUT/);
  assert.throws(() => callTool('get_radar_token', 'not-an-object', ctx), /INVALID_INPUT/);
});

test('history lookups: malformed lines skipped, newest record wins', () => {
  const { analysisDir } = fixture();
  assert.equal(findAnalysisByRunId(analysisDir, 'analysis-2026-12-02T13:31:06.691Z-aaaaaa')?.mint, MINT_A);
  assert.equal(findAnalysisByRunId(analysisDir, 'nope'), null);
  // A newer record for MINT_A on a later day wins over the older one.
  const recNew = record({
    runId: 'analysis-2026-12-03T09:00:00.000Z-cccccc',
    mint: MINT_A,
    status: 'LAYAK DIPANTAU',
    reasons: ['newer stored verdict'],
    timestamp: '2026-12-03T09:00:00.000Z',
  });
  fs.writeFileSync(path.join(analysisDir, '2026-12-03.jsonl'), `${JSON.stringify(recNew)}\n`);
  assert.equal(findLatestAnalysisByMint(analysisDir, MINT_A)?.runId, 'analysis-2026-12-03T09:00:00.000Z-cccccc');
  assert.equal(findLatestAnalysisByMint(analysisDir, MINT_MISSING), null);
  assert.equal(findAnalysisByRunId(tmpDir('lt-tools-nodir-'), 'x'), null);
});

test('import boundary: tools.ts source has no forbidden import or signing name', () => {
  const src = fs.readFileSync(path.join(REPO, 'src', 'server', 'tools.ts'), 'utf-8');
  const forbiddenSubstrings = [
    'src/analysis/analyze',
    'src/analysis/quote',
    'src/analysis/strategies',
    'src/analysis/forbidden-takers',
    'src/solana/jupiter',
    'src/actions/',
    'src/agent/index',
    'Keypair',
    'loadKeypair',
    'executeOrder',
  ];
  for (const s of forbiddenSubstrings) {
    assert.ok(!src.includes(s), `tools.ts must not contain ${s}`);
  }
  // 'sign' as a whole word (a signing call or import). A plain
  // substring check would also match the spec-mandated `signals`
  // output key and the stored record's `signature` field name, so
  // the boundary is the word, not the substring.
  assert.ok(!/\bsign\b/i.test(src.replace(/signals/g, '').replace(/signature/g, '')), 'tools.ts must not contain a signing call');
  assert.ok(!/signTransaction|signMessage|signAllTransactions|sendTransaction/.test(src), 'tools.ts must not name a signing helper');
});

test('import boundary (runtime): no forbidden module is loaded by the tools module', () => {
  // Method used: require the COMPILED tools module in a FRESH node
  // process and inspect require.cache — the runtime truth, not a
  // static guess. Type-only imports are erased at compile time, so
  // they correctly do not appear here.
  const script = [
    "const m = require(process.argv[1]);",
    "void m;",
    "for (const k of Object.keys(require.cache)) console.log(k);",
  ].join('\n');
  const toolsJs = path.join(REPO, 'dist', 'src', 'server', 'tools.js');
  const out = execFileSync(process.execPath, ['-e', script, toolsJs], { encoding: 'utf-8' });
  const loaded = out.split('\n').filter(Boolean);
  assert.ok(loaded.length > 0, 'the fresh process must have loaded the tools module');
  assert.ok(loaded.some((p) => p.endsWith(`${path.sep}tools.js`)), 'tools.js itself must be loaded');
  for (const p of loaded) {
    const rel = path.relative(REPO, p).replace(/\\/g, '/');
    for (const banned of ['jupiter', 'actions', 'sign', 'wallet']) {
      assert.ok(!rel.includes(banned), `tools runtime graph must not load ${rel} (banned: ${banned})`);
    }
  }
});
