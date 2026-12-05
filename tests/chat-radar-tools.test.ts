/**
 * Guardian AI v2 — P3 radar chat tools tests.
 *
 * The 4 radar tools read the radar's own files (local-first) and the
 * engine rules around them: no invented numbers, the Low-confidence
 * label, the footer, the 429 busy message, and the P4 decision-card
 * placeholder. All providers are scripted fakes (no network, no real
 * keys). The one live CoinGecko fallback uses a fake transport.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import bs58 from 'bs58';
import { AnswerCache, answerQuestion, CHAT_BUSY_MESSAGE, CHAT_FOOTER, ProviderCooldown, SYSTEM_PROMPT, type ChatTools } from '../src/chat/engine';
import { ChatProviderError, type ChatMessage, type ChatProvider, type ChatToolCall, type ChatToolDefinition, type ToolCompletion } from '../src/chat/provider';
import { CoinGeckoClient, CoinGeckoError, type CoinGeckoTransport } from '../src/intelligence/coingecko';
import { loadRadarConfig } from '../src/intelligence/radar-scores';
import { readOutcomesForFlagIds } from '../src/intelligence/outcomes';
import { callRadarTool, confidenceLabelFor, findTokenInQuestion, notCheckedPlainWords, presetVerdicts, radarToolDefinitions, type RadarToolContext } from '../src/chat/radar-tools';
import { saveAgentState } from '../src/agent/state';
import { DecisionLog } from '../src/agent/decision-log';
import { DecisionService } from '../src/decision/service';
import type { Connection } from '@solana/web3.js';
import type { RadarSnapshot, ScoredToken } from '../src/intelligence/types';
import type { FlagRow } from '../src/intelligence/flags';
import type { OutcomeRow } from '../src/intelligence/outcomes';
import type { UniverseRow } from '../src/intelligence/universe';

/** A base58 mint decoding to exactly 32 bytes (byte `fill` repeated). */
function mint(fill: number): string {
  return bs58.encode(Buffer.alloc(32, fill));
}

const MINT_BB84 = mint(11);
const MINT_QI = mint(12);
const MINT_JESUS = mint(13);
const MINT_WIND = mint(14);
const MINT_BLOCKED = mint(15);
const MINT_DANGER = mint(16);
const MINT_RIGHT = mint(17); // Universe-only token whose symbol is an ordinary word ('right').
const MINT_LIVE = mint(18); // Nowhere in the local files — only reachable by address, for the live fallback.
const MINT_UNKNOWN = mint(19);

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function components(): ScoredToken['components'] {
  const mk = (
    key: 'M' | 'L' | 'O' | 'H' | 'D' | 'A',
    score: number | null,
    status: 'COMPUTABLE' | 'NOT_COMPUTABLE',
  ): ScoredToken['components'][number] => ({
    band: null,
    evidence: [],
    key,
    missing: [],
    name: key,
    score,
    status,
    weight: 10,
  });
  return [
    mk('M', 85, 'COMPUTABLE'),
    mk('L', 100, 'COMPUTABLE'),
    mk('O', null, 'NOT_COMPUTABLE'),
    mk('H', 81.2, 'COMPUTABLE'),
    mk('D', null, 'NOT_COMPUTABLE'),
    mk('A', null, 'NOT_COMPUTABLE'),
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
      top10SumPct: 61.5,
      top1Pct: 11.55,
      totalReserveUsd: 200000,
      uniqueTradersH24: 450,
      volumeH24Usd: 2578725.49,
    },
    fetchedAt: '2026-12-05T02:00:00.000Z',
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

function safety(overrides: Partial<NonNullable<ScoredToken['safety']>>): NonNullable<ScoredToken['safety']> {
  return {
    score: 100,
    confidence: 66.7,
    dangers: [],
    reasons: ['Mint authority revoked', 'Freeze authority revoked'],
    unavailable: [],
    ...overrides,
  };
}

function opportunity(overrides: Partial<NonNullable<ScoredToken['opportunity']>>): NonNullable<ScoredToken['opportunity']> {
  return {
    score: 60,
    confidence: 66.7,
    components: [
      { key: 'age', reason: 'pool age 10h', score: 90, weight: 15 },
      { key: 'holderGrowth', reason: 'holders +12%', score: 70, weight: 20 },
    ],
    fading: false,
    reasons: ['holders +12%'],
    unavailable: [],
    ...overrides,
  };
}

function snapshot(tokens: ScoredToken[]): RadarSnapshot {
  return {
    generatedAt: '2026-12-05T02:00:00.000Z',
    mode: 'live',
    screenedOut: [],
    source: 'coingecko-pro',
    stats: { apiCalls: 57, discoveredPools: 112, distinctTokens: tokens.length, scored: tokens.length, screenedOut: 0 },
    tokens,
    version: 1,
  };
}

interface Fixture {
  ctx: RadarToolContext;
  stateDir: string;
  configPath: string;
  flagIds: { jesusDegen: string; bb84Balanced: string; bb84SafeBlock: string };
}

function flagRow(overrides: Partial<FlagRow> & { flagId: string; mint: string }): FlagRow {
  return {
    kind: 'flag',
    ts: new Date().toISOString(),
    preset: 'degen',
    symbol: null,
    pool: null,
    phase: 'other',
    graduationPct: null,
    priceUsd: 0.01,
    marketCapUsd: 100000,
    liquidityUsd: 50000,
    holders: 500,
    safety: 100,
    safetyConfidence: 28.6,
    opportunity: 57.8,
    opportunityConfidence: 50,
    confidence: 61.1,
    reason: 'opportunity 57.8 >= 50, safety 100 >= 50',
    earlyTrades: null,
    safetyVersion: 'safety-v1',
    opportunityVersion: 'opportunity-v1',
    configHash: 'abc',
    prevHash: '',
    hash: '',
    ...overrides,
  };
}

function outcomeRow(overrides: Partial<OutcomeRow> & { flagId: string }): OutcomeRow {
  return {
    ts: new Date().toISOString(),
    checkpoint: '1h',
    status: 'PENDING',
    leadTimeMin: null,
    peakMultiple: null,
    late: false,
    runAtMin: null,
    rugAtMin: null,
    reason: 'still inside the 24h window',
    pool: null,
    liquidityMinUsd: null,
    candlesChecked: 4,
    ...overrides,
  };
}

function universeRow(overrides: Partial<UniverseRow> & { mint: string; pool: string }): UniverseRow {
  return {
    ts: new Date().toISOString(),
    runId: 'radar-test',
    symbol: null,
    dexId: 'raydium',
    priceUsd: 0.01,
    liquidityUsd: 50000,
    volumeH24Usd: 100000,
    poolCreatedAt: new Date(Date.now() - 3_600_000).toISOString(),
    ageHours: 1,
    source: 'trending_pools',
    trendingRank: null,
    ...overrides,
  };
}

function fixture(quotaUsed = 100): Fixture {
  const stateDir = tmpDir('lt-chat-radar-state-');
  const nowIso = new Date().toISOString();
  const tokens = [
    token({
      mint: MINT_BB84,
      name: 'BB84',
      symbol: 'BB84',
      safety: safety({ score: 80, confidence: 50, reasons: ['Top 10 holders 61.5% (-20)', 'Mint authority revoked', 'Freeze authority revoked'], unavailable: ['LP lock/burn state'] }),
      opportunity: opportunity({ score: 70.8, confidence: 66.7 }),
      trendingRank: 1,
      facts: {
        holderCount: 1200,
        holderTrend7dPct: 3.0,
        marketCapUsd: 500000,
        mcLiqRatio: 2.5,
        poolCount: 3,
        poolCreatedAt: '2026-12-04T10:00:00.000Z',
        priceUsd: 0.05,
        top10SumPct: 61.5,
        top1Pct: 11.55,
        totalReserveUsd: 200000,
        uniqueTradersH24: 450,
        volumeH24Usd: 2578725.49,
      },
    }),
    token({
      mint: MINT_QI,
      name: 'QI',
      symbol: 'QI',
      safety: safety({ score: 100, confidence: 66.7 }),
      opportunity: opportunity({ score: 60.3, confidence: 66.7 }),
      trendingRank: 2,
    }),
    token({
      mint: MINT_JESUS,
      name: 'Jesus',
      symbol: 'Jesus',
      safety: safety({ score: 100, confidence: 28.6, reasons: ['Mint authority revoked', 'Freeze authority revoked'], unavailable: ['mint authority', 'LP lock/burn state'] }),
      opportunity: opportunity({ score: 57.8, confidence: 28.6 }),
      trendingRank: null,
    }),
    token({
      mint: MINT_WIND,
      name: 'wind',
      symbol: 'wind',
      safety: safety({ score: 100, confidence: 28.6 }),
      opportunity: opportunity({ score: 50.6, confidence: 28.6 }),
      trendingRank: null,
    }),
    token({
      mint: MINT_BLOCKED,
      name: 'Blocked',
      symbol: 'BLOCKED',
      safety: safety({ score: 40, confidence: 66.7 }),
      opportunity: opportunity({ score: 65, confidence: 66.7 }),
      trendingRank: null,
    }),
    token({
      mint: MINT_DANGER,
      name: 'Danger',
      symbol: 'DANGER',
      safety: safety({ score: 20, confidence: 66.7, dangers: ['mintAuthorityActive'], reasons: ['Mint authority active (-60)'] }),
      opportunity: opportunity({ score: 70, confidence: 66.7 }),
      trendingRank: null,
    }),
  ];
  fs.writeFileSync(path.join(stateDir, 'intelligence.json'), JSON.stringify(snapshot(tokens)));
  const day = nowIso.slice(0, 10);
  const universeDir = path.join(stateDir, 'universe');
  fs.mkdirSync(universeDir, { recursive: true });
  fs.writeFileSync(
    path.join(universeDir, `${day}.jsonl`),
    [
      universeRow({ mint: MINT_BB84, pool: 'pool-bb84', symbol: 'BB84', trendingRank: 1, source: 'trending_pools' }),
      universeRow({ mint: MINT_QI, pool: 'pool-qi', symbol: 'QI', trendingRank: 2, source: 'trending_pools' }),
      universeRow({ mint: MINT_JESUS, pool: 'pool-jesus', symbol: 'Jesus', trendingRank: null, source: 'new_pools' }),
      // Universe-only token whose symbol is an ordinary English word:
      // the word 'right' in "What's trending ... right now?" must
      // never hijack a list question (live 2026-12-05).
      universeRow({ mint: MINT_RIGHT, pool: 'pool-right', symbol: 'right', trendingRank: null, source: 'new_pools' }),
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );
  const jesusFlagId = `flag-${MINT_JESUS.slice(0, 8)}-degen-${Date.parse(nowIso)}`;
  const bb84FlagId = `flag-${MINT_BB84.slice(0, 8)}-balanced-${Date.parse(nowIso)}`;
  const bb84BlockId = `block-${MINT_BB84.slice(0, 8)}-safe-${Date.parse(nowIso)}`;
  const flagsDir = path.join(stateDir, 'flags');
  fs.mkdirSync(flagsDir, { recursive: true });
  fs.writeFileSync(
    path.join(flagsDir, `${day}.jsonl`),
    [
      flagRow({ flagId: jesusFlagId, mint: MINT_JESUS, symbol: 'Jesus', preset: 'degen' }),
      flagRow({ flagId: bb84FlagId, mint: MINT_BB84, symbol: 'BB84', preset: 'balanced', safety: 80, safetyConfidence: 50, opportunity: 70.8, reason: 'opportunity 70.8 >= 60, safety 80 >= 70' }),
      flagRow({ flagId: bb84BlockId, kind: 'block', mint: MINT_BB84, symbol: 'BB84', preset: 'safe', safety: 80, safetyConfidence: 50, opportunity: 70.8, reason: 'opportunity 70.8 >= 70 but safety 80 < 85' }),
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );
  const outcomesDir = path.join(stateDir, 'outcomes');
  fs.mkdirSync(outcomesDir, { recursive: true });
  fs.writeFileSync(
    path.join(outcomesDir, `${day}.jsonl`),
    [
      outcomeRow({ flagId: jesusFlagId, checkpoint: '1h', status: 'RUG', peakMultiple: 0, rugAtMin: 5, reason: 'rug within 6h at +5 min' }),
      outcomeRow({ flagId: bb84FlagId, checkpoint: '1h', status: 'PENDING', peakMultiple: 1 }),
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(stateDir, 'quota-counter.json'),
    JSON.stringify({ period: '2026-12', used: quotaUsed, monthlyLimit: 500000, lastKeyUsed: quotaUsed }),
  );
  // The locked config, copied from the repo (the test reads the real file).
  const configPath = path.join(stateDir, 'radar.json');
  fs.copyFileSync(path.join(process.cwd(), 'config', 'radar.json'), configPath);
  // Minimal agent state + decision log so the chat context builder
  // sees a normal (non-personal) state, like the chat-tools tests.
  saveAgentState(stateDir, {
    cycleSeq: 1,
    lastCycle: 'p0-2026-12-05T02:00:00.000Z-abcdef',
    lastDcaAtMs: null,
    lastTxSignature: null,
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
    timestamp: '2026-12-05T02:00:00.000Z',
  });
  return {
    ctx: { liveClient: null, radarConfigPath: configPath, stateDir },
    stateDir,
    configPath,
    flagIds: { jesusDegen: jesusFlagId, bb84Balanced: bb84FlagId, bb84SafeBlock: bb84BlockId },
  };
}

/** Fake live CoinGecko client: serves one token's attributes; counts calls. */
function fakeLiveClient(attrs: Record<string, unknown>, status = 200): { client: CoinGeckoClient; calls: string[] } {
  const calls: string[] = [];
  const transport: CoinGeckoTransport = {
    get: async (path) => {
      calls.push(path);
      if (status !== 200) throw new CoinGeckoError(`CoinGecko request rejected for ${path}`, status);
      return { status, body: { data: { attributes: attrs } } };
    },
  };
  return { client: new CoinGeckoClient(transport), calls };
}

function liveAttrs(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    address: MINT_LIVE,
    name: 'Live Only',
    symbol: 'LIVEONLY',
    price_usd: '0.0025',
    market_cap_usd: '25000',
    fdv_usd: '25000',
    total_reserve_in_usd: '12000',
    volume_usd: { h24: '8000' },
    launchpad_details: null,
    ...overrides,
  };
}

function radarTools(fx: Fixture, counter?: { calls: number }): ChatTools {
  return {
    call: async (name, input) => {
      if (counter !== undefined) counter.calls += 1;
      return callRadarTool(name, input, fx.ctx);
    },
    definitions: radarToolDefinitions(),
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
      return { completionTokens: 10, text: round.text ?? null, toolCalls: round.toolCalls ?? [] } as ToolCompletion;
    },
  };
}

function toolCall(id: string, name: string, args: string): ChatToolCall {
  return { arguments: args, id, name };
}

// --- get_token ---

test('get_token by symbol returns Safety + confidence + Opportunity + reasons from the snapshot', async () => {
  const fx = fixture();
  const out = (await callRadarTool('get_token', { query: 'BB84' }, fx.ctx)) as Record<string, unknown>;
  assert.equal(out.source, 'snapshot');
  assert.equal(out.symbol, 'BB84');
  assert.equal((out.safety as Record<string, unknown>).score, 80);
  assert.equal((out.safety as Record<string, unknown>).confidence, 50);
  assert.equal((out.opportunity as Record<string, unknown>).score, 70.8);
  assert.equal(out.lowConfidence, false); // confidence 50 is not below 50
  assert.ok(((out.safety as Record<string, unknown>).reasons as string[]).some((r) => r.includes('61.5%')));
  assert.equal(out.trendingRank, 1);
});

test('get_token by mint marks a low-confidence token (Safety 100, confidence 28.6)', async () => {
  const fx = fixture();
  const out = (await callRadarTool('get_token', { query: MINT_JESUS }, fx.ctx)) as Record<string, unknown>;
  assert.equal(out.symbol, 'Jesus');
  assert.equal((out.safety as Record<string, unknown>).score, 100);
  assert.equal((out.safety as Record<string, unknown>).confidence, 28.6);
  assert.equal(out.lowConfidence, true);
});

test('get_token for an unknown symbol reports NOT_FOUND, never invented data', async () => {
  const fx = fixture();
  await assert.rejects(callRadarTool('get_token', { query: 'NOPE' }, fx.ctx), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.match(e.message, /NOT_FOUND/);
    return true;
  });
});

test('get_token falls back to the flag log (no live call) when the token left the latest snapshot', async () => {
  const fx = fixture();
  // Remove Jesus from the snapshot — it stays in the flag log.
  const snap = JSON.parse(fs.readFileSync(path.join(fx.stateDir, 'intelligence.json'), 'utf-8')) as RadarSnapshot;
  snap.tokens = snap.tokens.filter((t) => t.mint !== MINT_JESUS);
  fs.writeFileSync(path.join(fx.stateDir, 'intelligence.json'), JSON.stringify(snap));
  const { client, calls } = fakeLiveClient(liveAttrs());
  const ctx = { ...fx.ctx, liveClient: client };
  const out = (await callRadarTool('get_token', { query: 'Jesus' }, ctx)) as Record<string, unknown>;
  assert.equal(out.source, 'flag-log');
  assert.equal((out.safety as Record<string, unknown>).score, 100);
  assert.equal((out.safety as Record<string, unknown>).confidence, 28.6);
  assert.equal(out.lowConfidence, true);
  assert.match((out.note as string) ?? '', /not in the latest snapshot/);
  assert.equal(calls.length, 0); // local data first — no live call was needed
});

// --- engine-computed verdict (P3 cleanup) ---

test('notCheckedPlainWords maps scorer labels to plain words, dedupes, and never drops an unknown label', () => {
  // Demo-shaped light row: top_holders + holders_chart + trades/range missing.
  assert.deepEqual(
    notCheckedPlainWords(
      ['top holder share', 'top-10 holder share', 'early buyer concentration'],
      ['holderGrowth', 'uniqueBuyers'],
    ),
    ['holder concentration', 'early-buyer concentration', 'holder growth', 'buyer wallets'],
  );
  assert.deepEqual(notCheckedPlainWords([], []), []);
  assert.deepEqual(notCheckedPlainWords(['mint authority', 'LP lock/burn state'], ['age']), [
    'mint authority',
    'LP lock status',
    'pool age',
  ]);
  // An unknown label passes through as-is — a missing part is never silently dropped.
  assert.deepEqual(notCheckedPlainWords(['some future signal'], []), ['some future signal']);
});

test('presetVerdicts: BB84 fails Safe on Safety, passes Balanced and Degen', () => {
  const cfg = loadRadarConfig(path.join(process.cwd(), 'config', 'radar.json'));
  // Confidences match the real BB84 flag row (Safety 50, Opportunity 75).
  const v = presetVerdicts({ score: 80, confidence: 50, dangers: [] }, { score: 70.8, confidence: 75 }, cfg);
  assert.deepEqual(v.safe, { verdict: 'fail', reason: 'Safety 80 (confidence 50) < 85', failedOn: 'safety' });
  assert.deepEqual(v.balanced, { verdict: 'pass', reason: 'Safety 80 (confidence 50) >= 70, Opportunity 70.8 (confidence 75) >= 60' });
  assert.deepEqual(v.degen, { verdict: 'pass', reason: 'Safety 80 (confidence 50) >= 50, Opportunity 70.8 (confidence 75) >= 50' });
});

test('presetVerdicts: Jesus fails Safe and Balanced on Opportunity, passes Degen; danger beats the numbers', () => {
  const cfg = loadRadarConfig(path.join(process.cwd(), 'config', 'radar.json'));
  // Confidences match the fixture Jesus (28.6 / 28.6).
  const jesus = presetVerdicts({ score: 100, confidence: 28.6, dangers: [] }, { score: 57.8, confidence: 28.6 }, cfg);
  assert.deepEqual(jesus.safe, { verdict: 'fail', reason: 'Opportunity 57.8 (confidence 28.6) < 70', failedOn: 'opportunity' });
  assert.deepEqual(jesus.balanced, { verdict: 'fail', reason: 'Opportunity 57.8 (confidence 28.6) < 60', failedOn: 'opportunity' });
  assert.deepEqual(jesus.degen, { verdict: 'pass', reason: 'Safety 100 (confidence 28.6) >= 50, Opportunity 57.8 (confidence 28.6) >= 50' });
  const danger = presetVerdicts({ score: 20, confidence: 66.7, dangers: ['mintAuthorityActive'] }, { score: 70, confidence: 66.7 }, cfg);
  assert.equal(danger.safe.verdict, 'fail');
  assert.equal(danger.safe.reason, 'Danger: mintAuthorityActive');
  assert.equal(danger.degen.reason, 'Danger: mintAuthorityActive');
  const unknown = presetVerdicts(null, null, cfg);
  assert.equal(unknown.safe.verdict, 'unknown');
  assert.equal(unknown.safe.reason, 'Safety unavailable');
  assert.equal(confidenceLabelFor(true), 'Low confidence · not enough data');
  assert.equal(confidenceLabelFor(false), '');
});

test('get_token carries the engine verdict: BB84 (snapshot), Jesus (flag log), live fallback', async () => {
  const fx = fixture();
  const bb84 = (await callRadarTool('get_token', { query: 'BB84' }, fx.ctx)) as Record<string, unknown>;
  assert.equal(bb84.confidenceLabel, '');
  const bb84Presets = bb84.presets as Record<string, Record<string, string>>;
  // Fixture BB84: Safety 80 (confidence 50), Opportunity 70.8 (confidence 66.7).
  assert.deepEqual(bb84Presets.safe, { verdict: 'fail', reason: 'Safety 80 (confidence 50) < 85', failedOn: 'safety' });
  assert.deepEqual(bb84Presets.balanced, { verdict: 'pass', reason: 'Safety 80 (confidence 50) >= 70, Opportunity 70.8 (confidence 66.7) >= 60' });
  assert.deepEqual(bb84Presets.degen, { verdict: 'pass', reason: 'Safety 80 (confidence 50) >= 50, Opportunity 70.8 (confidence 66.7) >= 50' });
  // Jesus via the flag log (removed from the snapshot).
  const snap = JSON.parse(fs.readFileSync(path.join(fx.stateDir, 'intelligence.json'), 'utf-8')) as RadarSnapshot;
  snap.tokens = snap.tokens.filter((t) => t.mint !== MINT_JESUS);
  fs.writeFileSync(path.join(fx.stateDir, 'intelligence.json'), JSON.stringify(snap));
  const jesus = (await callRadarTool('get_token', { query: 'Jesus' }, fx.ctx)) as Record<string, unknown>;
  assert.equal(jesus.confidenceLabel, 'Low confidence · not enough data');
  const jesusPresets = jesus.presets as Record<string, Record<string, string>>;
  // Flag-log Jesus: Safety 100 (confidence 28.6), Opportunity 57.8 (confidence 50) — flagRow defaults.
  assert.deepEqual(jesusPresets.safe, { verdict: 'fail', reason: 'Opportunity 57.8 (confidence 50) < 70', failedOn: 'opportunity' });
  assert.deepEqual(jesusPresets.balanced, { verdict: 'fail', reason: 'Opportunity 57.8 (confidence 50) < 60', failedOn: 'opportunity' });
  assert.deepEqual(jesusPresets.degen, { verdict: 'pass', reason: 'Safety 100 (confidence 28.6) >= 50, Opportunity 57.8 (confidence 50) >= 50' });
  // Live fallback: no scores at all — verdicts are unknown, label applies.
  const { client } = fakeLiveClient(liveAttrs());
  const ctx = { ...fx.ctx, liveClient: client };
  const live = (await callRadarTool('get_token', { query: MINT_LIVE }, ctx)) as Record<string, unknown>;
  assert.equal(live.confidenceLabel, 'Low confidence · not enough data');
  const livePresets = live.presets as Record<string, Record<string, string>>;
  assert.equal(livePresets.safe.verdict, 'unknown');
  assert.equal(livePresets.safe.reason, 'Safety unavailable');
});

test('get_token live fallback: one CoinGecko call for a mint known only from the flag log', async () => {
  const fx = fixture();
  const { client, calls } = fakeLiveClient(liveAttrs());
  const ctx = { ...fx.ctx, liveClient: client };
  const out = (await callRadarTool('get_token', { query: MINT_LIVE }, ctx)) as Record<string, unknown>;
  assert.equal(out.source, 'live');
  assert.equal(out.symbol, 'LIVEONLY');
  assert.equal(out.priceUsd, 0.0025);
  assert.equal(out.safety, null);
  assert.equal(out.opportunity, null);
  assert.equal(out.lowConfidence, true);
  assert.match((out.note as string) ?? '', /not computed/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0], `/onchain/networks/solana/tokens/${MINT_LIVE}`);
});

test('get_token live fallback is blocked by the 70% quota guard (client never called)', async () => {
  const fx = fixture(400000); // 400k / 500k = 80% — above the 70% slow ceiling
  const { client, calls } = fakeLiveClient(liveAttrs());
  const ctx = { ...fx.ctx, liveClient: client };
  await assert.rejects(callRadarTool('get_token', { query: MINT_LIVE }, ctx), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.match(e.message, /UNAVAILABLE/);
    assert.match(e.message, /70%/);
    return true;
  });
  assert.equal(calls.length, 0);
});

test('get_token live fallback without a client reports UNAVAILABLE', async () => {
  const fx = fixture();
  await assert.rejects(callRadarTool('get_token', { query: MINT_LIVE }, fx.ctx), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.match(e.message, /UNAVAILABLE/);
    return true;
  });
});

// --- get_trending ---

test('get_trending returns the ranked list with Safety + Opportunity joined from the snapshot', async () => {
  const fx = fixture();
  const out = (await callRadarTool('get_trending', { n: 2 }, fx.ctx)) as Record<string, unknown>;
  const tokens = out.tokens as Record<string, unknown>[];
  assert.equal(tokens.length, 2);
  assert.equal(tokens[0].symbol, 'BB84');
  assert.equal(tokens[0].trendingRank, 1);
  assert.equal(tokens[0].safety, 80);
  assert.equal(tokens[0].opportunity, 70.8);
  assert.equal(tokens[1].symbol, 'QI');
  assert.equal(tokens[1].trendingRank, 2);
});

test('get_trending with no universe log reports UNAVAILABLE', async () => {
  const fx = fixture();
  fs.rmSync(path.join(fx.stateDir, 'universe'), { recursive: true, force: true });
  await assert.rejects(callRadarTool('get_trending', {}, fx.ctx), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.match(e.message, /UNAVAILABLE/);
    return true;
  });
});

// --- get_radar ---

test('get_radar balanced reads thresholds from the locked config and splits passing vs blocked', async () => {
  const fx = fixture();
  const out = (await callRadarTool('get_radar', { preset: 'balanced' }, fx.ctx)) as Record<string, unknown>;
  const thresholds = out.thresholds as Record<string, unknown>;
  assert.equal(thresholds.opportunityMin, 60);
  assert.equal(thresholds.safetyMin, 70);
  assert.equal(out.configVersion, 'p3-v1');
  const passing = (out.passing as Record<string, unknown>[]).map((t) => t.symbol);
  assert.ok(passing.includes('BB84'));
  assert.ok(passing.includes('QI'));
  assert.ok(!passing.includes('BLOCKED'));
  assert.ok(!passing.includes('DANGER'));
  const blocked = out.blocked as Record<string, unknown>[];
  const blockedBySymbol = new Map(blocked.map((t) => [t.symbol, t]));
  assert.ok(blockedBySymbol.has('BLOCKED'));
  assert.match((blockedBySymbol.get('BLOCKED')?.reason as string) ?? '', /safety 40 < 70/);
  assert.ok(blockedBySymbol.has('DANGER'));
  assert.match((blockedBySymbol.get('DANGER')?.reason as string) ?? '', /danger: mintAuthorityActive/);
});

test('get_radar rejects an unknown preset', async () => {
  const fx = fixture();
  await assert.rejects(callRadarTool('get_radar', { preset: 'yolo' }, fx.ctx), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.match(e.message, /INVALID_INPUT/);
    return true;
  });
});

test('get_radar dedupes by mint: the same mint scored twice in one snapshot appears once', async () => {
  const fx = fixture();
  const snap = JSON.parse(fs.readFileSync(path.join(fx.stateDir, 'intelligence.json'), 'utf-8')) as RadarSnapshot;
  const bb84 = snap.tokens.find((t) => t.mint === MINT_BB84);
  assert.ok(bb84 !== undefined);
  assert.ok(bb84.opportunity !== null && bb84.opportunity !== undefined);
  // The same mint, scored a second time in the same cycle (two
  // paths) — the list must show it once, not twice.
  snap.tokens.push({ ...bb84, opportunity: { ...bb84.opportunity, score: 71 } });
  fs.writeFileSync(path.join(fx.stateDir, 'intelligence.json'), JSON.stringify(snap));
  const out = (await callRadarTool('get_radar', { preset: 'balanced' }, fx.ctx)) as Record<string, unknown>;
  const passing = out.passing as Record<string, unknown>[];
  assert.equal(passing.filter((t) => t.mint === MINT_BB84).length, 1);
});

test('the real config carries the locked preset thresholds (drift guard; p3-v1 changed Safety only)', () => {
  const cfg = loadRadarConfig(path.join(process.cwd(), 'config', 'radar.json'));
  assert.equal(cfg.version, 'p3-v1');
  assert.deepEqual(
    { opportunityMin: cfg.presets.safe.opportunityMin, safetyMin: cfg.presets.safe.safetyMin },
    { opportunityMin: 70, safetyMin: 85 },
  );
  assert.deepEqual(
    { opportunityMin: cfg.presets.balanced.opportunityMin, safetyMin: cfg.presets.balanced.safetyMin },
    { opportunityMin: 60, safetyMin: 70 },
  );
  assert.deepEqual(
    { opportunityMin: cfg.presets.degen.opportunityMin, safetyMin: cfg.presets.degen.safetyMin },
    { opportunityMin: 50, safetyMin: 50 },
  );
});

// --- get_flag_history ---

test('get_flag_history joins flags with their outcomes (RUG for Jesus, PENDING for BB84)', async () => {
  const fx = fixture();
  const jesus = (await callRadarTool('get_flag_history', { query: 'Jesus' }, fx.ctx)) as Record<string, unknown>;
  const jesusFlags = jesus.flags as Record<string, unknown>[];
  assert.equal(jesusFlags.length, 1);
  assert.equal(jesusFlags[0].kind, 'flag');
  assert.equal(jesusFlags[0].preset, 'degen');
  const jesusOutcome = jesusFlags[0].outcome as Record<string, unknown>;
  assert.equal(jesusOutcome.status, 'RUG');
  assert.equal(jesusOutcome.peakMultiple, 0);
  assert.equal(jesusOutcome.checkpoint, '1h');

  const bb84 = (await callRadarTool('get_flag_history', { query: 'BB84' }, fx.ctx)) as Record<string, unknown>;
  const bb84Flags = bb84.flags as Record<string, unknown>[];
  assert.equal(bb84Flags.length, 2);
  const kinds = new Set(bb84Flags.map((f) => f.kind));
  assert.ok(kinds.has('flag'));
  assert.ok(kinds.has('block'));
  const flagged = bb84Flags.find((f) => f.kind === 'flag') as Record<string, unknown>;
  assert.equal((flagged.outcome as Record<string, unknown>).status, 'PENDING');
});

test('get_flag_history for a token with no flags returns an empty list, not an error', async () => {
  const fx = fixture();
  const out = (await callRadarTool('get_flag_history', { query: 'QI' }, fx.ctx)) as Record<string, unknown>;
  assert.deepEqual(out.flags, []);
  assert.match((out.note as string) ?? '', /no flags or blocks/);
});

test('get_flag_history for an unknown token reports NOT_FOUND', async () => {
  const fx = fixture();
  await assert.rejects(callRadarTool('get_flag_history', { query: 'NOPE' }, fx.ctx), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.match(e.message, /NOT_FOUND/);
    return true;
  });
});

test('readOutcomesForFlagIds returns only the rows for the given flags', () => {
  const fx = fixture();
  const rows = readOutcomesForFlagIds(fx.stateDir, new Set([fx.flagIds.jesusDegen]));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'RUG');
  assert.equal(readOutcomesForFlagIds(fx.stateDir, new Set(['flag-nonexistent'])).length, 0);
});

test('unknown radar tool names are rejected', async () => {
  const fx = fixture();
  await assert.rejects(callRadarTool('get_price', {}, fx.ctx), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.match(e.message, /UNKNOWN_TOOL/);
    return true;
  });
  assert.equal(radarToolDefinitions().length, 4);
});

// --- Engine rules ---

test('findTokenInQuestion matches a symbol case-insensitively, a mint address, or nothing — and tiers the match', () => {
  const fx = fixture();
  const bySymbol = findTokenInQuestion(fx.stateDir, 'Is bb84 safe?');
  assert.ok(bySymbol !== null);
  assert.equal(bySymbol.mint, MINT_BB84);
  assert.equal(bySymbol.symbol, 'BB84');
  assert.equal(bySymbol.strong, true, 'a snapshot token is a strong match');
  const byMint = findTokenInQuestion(fx.stateDir, `What about ${MINT_JESUS}?`);
  assert.ok(byMint !== null);
  assert.equal(byMint.mint, MINT_JESUS);
  assert.equal(byMint.strong, true, 'a mint address is always a strong match');
  // The universe-only token 'right' IS matched (it is a real token),
  // but only weakly — it must never hijack a list question whose
  // phrasing happens to contain the word (live 2026-12-05).
  const weak = findTokenInQuestion(fx.stateDir, 'What is trending right now?');
  assert.ok(weak !== null);
  assert.equal(weak.symbol, 'right');
  assert.equal(weak.strong, false, 'a universe-only token is a weak match');
  assert.equal(findTokenInQuestion(fx.stateDir, 'Hello?'), null);
});

test('engine: grounding pre-fetch hands the token data to the provider even when the model calls no tool', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  // The model answers in text immediately, without any tool call.
  const provider = scriptedProvider([{ text: 'BB84 has Safety 80 with confidence 50. Top 10 holders 61.5%.' }], seen);
  const result = await answerQuestion('Is BB84 safe?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  assert.equal(result.engine, 'llm');
  const userMessage = (seen.messages ?? []).find((m) => m.role === 'user');
  assert.ok(userMessage !== undefined);
  assert.match(userMessage.content, /Grounded token data for BB84/);
  assert.match(userMessage.content, /get_token result:/);
  assert.match(userMessage.content, /"score":80/);
  assert.match(userMessage.content, /get_flag_history result:/);
  assert.match(userMessage.content, /safety 80 < 85/);
  // The engine-computed verdict rides with the grounding: the
  // model states these lines instead of comparing numbers itself.
  // d1-v2: every Safety/Opportunity number carries its confidence,
  // and the block lists what was not checked.
  assert.match(userMessage.content, /Verdict \(computed by the engine/);
  assert.match(userMessage.content, /Safe: fail, Safety 80 \(confidence 50\) < 85/);
  assert.match(userMessage.content, /Balanced: pass, Safety 80 \(confidence 50\) >= 70, Opportunity 70\.8 \(confidence 66\.7\) >= 60/);
  assert.match(userMessage.content, /Not checked: LP lock status/);
  assert.match(userMessage.content, /confidenceLabel: \(none — confidence is 50 or above\)/);
  const verdictBlock = userMessage.content.slice(
    userMessage.content.indexOf('Verdict (computed by the engine'),
    userMessage.content.indexOf('get_token result:'),
  );
  assert.doesNotMatch(verdictBlock, /is safe|is not safe/i);
});

test('engine: pre-fetch verdict for Jesus carries the Low-confidence label and the preset lines', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'Jesus is low confidence.' }], seen);
  await answerQuestion('Is Jesus safe?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  const userMessage = (seen.messages ?? []).find((m) => m.role === 'user');
  assert.ok(userMessage !== undefined);
  assert.match(userMessage.content, /confidenceLabel: Low confidence · not enough data/);
  assert.match(userMessage.content, /Safe: fail, Opportunity 57\.8 \(confidence 28\.6\) < 70/);
  assert.match(userMessage.content, /Balanced: fail, Opportunity 57\.8 \(confidence 28\.6\) < 60/);
  assert.match(userMessage.content, /Degen: pass, Safety 100 \(confidence 28\.6\) >= 50, Opportunity 57\.8 \(confidence 28\.6\) >= 50/);
  const verdictBlock = userMessage.content.slice(
    userMessage.content.indexOf('Verdict (computed by the engine'),
    userMessage.content.indexOf('get_token result:'),
  );
  assert.doesNotMatch(verdictBlock, /is safe|is not safe/i);
});

test('engine: intent pre-fetch fetches the trending list for a question that names no token', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'BB84 leads the trending list.' }], seen);
  await answerQuestion("What's trending on Solana right now?", fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  const userMessage = (seen.messages ?? []).find((m) => m.role === 'user');
  assert.ok(userMessage !== undefined);
  assert.match(userMessage.content, /Grounded radar data/);
  assert.match(userMessage.content, /get_trending result:/);
  assert.match(userMessage.content, /"symbol":"BB84"/);
  assert.doesNotMatch(userMessage.content, /get_token result:/);
  // The header quotes the banned phrases in its prohibition; the
  // tool-result data itself must carry no "is safe" verdict.
  const dataPart = userMessage.content.slice(userMessage.content.indexOf('get_trending result:'));
  assert.doesNotMatch(dataPart, /is safe|is not safe/i);
});

test('engine: intent pre-fetch fetches the Balanced preset list for "Which tokens pass the Balanced preset?"', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'BB84 passes Balanced.' }], seen);
  await answerQuestion('Which tokens pass the Balanced preset?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  const userMessage = (seen.messages ?? []).find((m) => m.role === 'user');
  assert.ok(userMessage !== undefined);
  assert.match(userMessage.content, /Grounded radar data/);
  assert.match(userMessage.content, /get_radar result:/);
  assert.match(userMessage.content, /"preset":"balanced"/);
  assert.doesNotMatch(userMessage.content, /get_token result:/);
});

test('engine: no pre-fetch for a question that names no token and carries no trending/preset intent', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'The Guardian is a Solana portfolio agent.' }], seen);
  await answerQuestion('What is the Guardian?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  const userMessage = (seen.messages ?? []).find((m) => m.role === 'user');
  assert.ok(userMessage !== undefined);
  assert.doesNotMatch(userMessage.content, /Grounded token data/);
  assert.doesNotMatch(userMessage.content, /Grounded radar data/);
});

test('engine: pre-fetch is skipped when the injected tools have no radar tools', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'An answer.' }], seen);
  // Only the 10 registry tools (no get_token): the pre-fetch finds nothing to call.
  const { callTool, toolDefinitions } = await import('../src/server/tools');
  const registryTools: ChatTools = {
    call: (name, input) => callTool(name, input, { analysisConfigPath: 'config/analysis.json', analysisDir: fx.stateDir, policyPath: 'config/policy.json', stateDir: fx.stateDir }),
    definitions: toolDefinitions(),
  };
  await answerQuestion('Is BB84 safe?', fx.stateDir, { provider, tools: registryTools, demoMode: true });
  const userMessage = (seen.messages ?? []).find((m) => m.role === 'user');
  assert.ok(userMessage !== undefined);
  assert.doesNotMatch(userMessage.content, /Grounded token data/);
});

test('system prompt carries the P3 answer rules (English, Safety + confidence, Low-confidence label, footer)', () => {
  assert.match(SYSTEM_PROMPT, /Answer in English/);
  assert.match(SYSTEM_PROMPT, /Safety score TOGETHER with its Safety confidence/);
  assert.match(SYSTEM_PROMPT, /Low confidence · not enough data/);
  assert.match(SYSTEM_PROMPT, /never invent a price/);
  assert.match(SYSTEM_PROMPT, /Never recommend buying or selling/);
  assert.match(SYSTEM_PROMPT, /Simulation only · not financial advice · Data by CoinGecko API/);
  assert.match(SYSTEM_PROMPT, /call the radar tools FIRST/);
  assert.match(SYSTEM_PROMPT, /v0 composite score is NOT the Safety score/);
  // P3 cleanup: the verdict is engine-computed, and "is safe" /
  // "is not safe" must never be written — only preset verdicts.
  assert.match(SYSTEM_PROMPT, /Never write "is safe" or "is not safe"/);
  assert.match(SYSTEM_PROMPT, /passes the Balanced preset/);
  assert.match(SYSTEM_PROMPT, /fails the Safe preset/);
  assert.match(SYSTEM_PROMPT, /do not compare Safety or Opportunity numbers against thresholds yourself/);
  assert.doesNotMatch(SYSTEM_PROMPT, /never call the token safe/);
});

test('engine: tool loop answers a token question from get_token and ends with the footer', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider(
    [
      { toolCalls: [toolCall('c1', 'get_token', JSON.stringify({ query: 'BB84' }))] },
      { text: 'BB84 has Safety 80 with confidence 50 and Opportunity 70.8. The biggest reason is the top-10 holders at 61.5%.' },
    ],
    seen,
  );
  const result = await answerQuestion('Is BB84 safe?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  assert.equal(result.engine, 'llm');
  assert.deepEqual(result.toolsUsed, ['get_token']);
  assert.match(result.answer, /61\.5%/);
  assert.ok(result.answer.endsWith(CHAT_FOOTER));
  assert.deepEqual(result.decisionCard, {
    verdict: 'pending',
    devnetHash: null,
    note: 'Decision card arrives in P4 — allow/block + devnet memo hash.',
    reason: 'No decision computed for this question.',
    quote: null,
    explorerUrl: null,
    proofStatus: 'pending',
    mint: undefined,
    symbol: null,
    preset: 'balanced',
    safetyScore: null,
    safetyConfidence: null,
    opportunityScore: null,
    opportunityConfidence: null,
    notChecked: [],
    scoring: 'full',
    configVersion: undefined,
    decidedAt: undefined,
    priceImpactLimitPct: undefined,
  });
  // The model was offered exactly the 4 radar tools.
  assert.equal(seen.tools?.length, 4);
  assert.deepEqual(
    (seen.tools ?? []).map((t) => t.name).sort(),
    ['get_flag_history', 'get_radar', 'get_token', 'get_trending'],
  );
});

test('engine: a low-confidence token answer carries the Low-confidence label', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider(
    [
      { toolCalls: [toolCall('c1', 'get_token', JSON.stringify({ query: 'Jesus' }))] },
      { text: 'Jesus has Safety 100 with confidence 28.6. Low confidence · not enough data — do not call it safe.' },
    ],
    seen,
  );
  const result = await answerQuestion('Is Jesus safe?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  assert.equal(result.engine, 'llm');
  assert.match(result.answer, /Low confidence · not enough data/);
  assert.ok(result.answer.endsWith(CHAT_FOOTER));
});

test('engine: no invented numbers — a NOT_FOUND tool result becomes "not available", not a price', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider(
    [
      { toolCalls: [toolCall('c1', 'get_token', JSON.stringify({ query: 'NOPE' }))] },
      { text: "I don't have data for that token — it is not in the radar snapshot, so I cannot give a price or a score." },
    ],
    seen,
  );
  const result = await answerQuestion('What is the price of NOPE?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  assert.equal(result.engine, 'llm');
  assert.match(result.answer, /not in the radar snapshot/);
  assert.doesNotMatch(result.answer, /\$\d/);
  assert.ok(result.answer.endsWith(CHAT_FOOTER));
  // The tool result fed back to the model was the NOT_FOUND error, not invented data.
  const toolMessage = (seen.messages ?? []).find((m) => m.role === 'tool');
  assert.match(toolMessage?.content ?? '', /NOT_FOUND/);
});

test('engine: the footer is appended once, never duplicated', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: `Short answer.\n\n${CHAT_FOOTER}` }], seen);
  const result = await answerQuestion('Hello?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  assert.equal(result.answer, `Short answer.\n\n${CHAT_FOOTER}`);
});

test('engine: a rate-limited provider still answers a token question from radar data (tool loop)', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider(
    [{ error: new ChatProviderError('rate_limited', 'chat provider quota exhausted (HTTP 429)', 429) }],
    seen,
  );
  const cooldown = new ProviderCooldown(60_000);
  const result = await answerQuestion('Is BB84 safe?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true, cooldown });
  // Owner 2026-12-05: the chat must not die when the quota is gone.
  assert.notEqual(result.answer, CHAT_BUSY_MESSAGE);
  assert.match(result.answer, /^\*\*BB84\*\* · Safety/);
  assert.match(result.answer, /\| Preset \| Verdict \|/);
  assert.match(result.answer, /Last (flagged|blocked): /);
  assert.match(result.answer, /Answered from radar data \(AI summary unavailable right now\)\./);
  assert.ok(result.answer.endsWith(CHAT_FOOTER));
  assert.equal(result.engine, 'rules');
  assert.deepEqual(result.decisionCard?.verdict, 'pending');
  // The 429 started the cooldown: the next question skips the provider.
  assert.equal(cooldown.active(), true);
  const callsBefore = seen.calls;
  const again = await answerQuestion('What about BB84?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true, cooldown });
  assert.equal(seen.calls, callsBefore);
  assert.match(again.answer, /^\*\*BB84\*\*/);
});

test('engine: a rate-limited provider with nothing to answer from keeps the busy message', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider(
    [{ error: new ChatProviderError('rate_limited', 'chat provider quota exhausted (HTTP 429)', 429) }],
    seen,
  );
  const result = await answerQuestion('Hello?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  assert.equal(result.answer, CHAT_BUSY_MESSAGE);
  assert.match(result.note ?? '', /AI provider quota exhausted \(rate_limited\)/);
});

test('engine: a trending question answers with the engine list when the provider fails', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ error: new ChatProviderError('http', 'boom', 503) }, { error: new ChatProviderError('http', 'boom', 503) }], seen);
  const result = await answerQuestion("What's trending on Solana right now?", fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  assert.match(result.answer, /BB84/);
  assert.match(result.answer, /Answered from radar data/);
  assert.doesNotMatch(result.answer, /safeguards/i);
});

test('engine: the answer cache serves the same question once per radar snapshot', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'First answer.' }, { text: 'Second answer.' }], seen);
  const answerCache = new AnswerCache(60_000);
  const a = await answerQuestion('Hello there?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true, answerCache });
  const b = await answerQuestion('  hello   THERE? ', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true, answerCache });
  assert.equal(seen.calls, 1);
  assert.equal(b.answer, a.answer);
  // A different time zone is a different answer (times are local).
  await answerQuestion('Hello there?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true, answerCache, timeZone: 'Europe/Berlin' });
  assert.equal(seen.calls, 2);
});

test('engine: a rate-limited provider answers "Chat is busy, try again in a minute" (text path)', async () => {
  const fx = fixture();
  const provider: ChatProvider = {
    model: 'fake-model',
    complete: async () => {
      throw new ChatProviderError('rate_limited', 'chat provider quota exhausted (HTTP 429)', 429);
    },
    completeDetailed: async () => {
      throw new ChatProviderError('rate_limited', 'chat provider quota exhausted (HTTP 429)', 429);
    },
  };
  const result = await answerQuestion('Is BB84 safe?', fx.stateDir, { provider, demoMode: true });
  assert.equal(result.answer, CHAT_BUSY_MESSAGE);
});

test('engine: even the rules fallback carries the pending decision card', async () => {
  const fx = fixture();
  const result = await answerQuestion('What is my portfolio balance?', fx.stateDir, { provider: null });
  assert.equal(result.engine, 'rules');
  assert.deepEqual(result.decisionCard, {
    verdict: 'pending',
    devnetHash: null,
    note: 'Decision card arrives in P4 — allow/block + devnet memo hash.',
    reason: 'No decision computed for this question.',
    quote: null,
    explorerUrl: null,
    proofStatus: 'pending',
    mint: undefined,
    symbol: null,
    preset: 'balanced',
    safetyScore: null,
    safetyConfidence: null,
    opportunityScore: null,
    opportunityConfidence: null,
    notChecked: [],
    scoring: 'full',
    configVersion: undefined,
    decidedAt: undefined,
    priceImpactLimitPct: undefined,
  });
});

test('tools: get_trending carries the scoring field (full by default, light when the snapshot says so)', async () => {
  const fx = fixture();
  const day = new Date().toISOString().slice(0, 10);
  // Jesus is light-scored in the snapshot and ranks #3 in trending.
  const snapPath = path.join(fx.stateDir, 'intelligence.json');
  const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8')) as RadarSnapshot;
  const jesus = snap.tokens.find((t) => t.symbol === 'Jesus');
  assert.ok(jesus !== undefined);
  jesus.scoring = 'light';
  fs.writeFileSync(snapPath, JSON.stringify(snap));
  const uniPath = path.join(fx.stateDir, 'universe', `${day}.jsonl`);
  const rows = fs
    .readFileSync(uniPath, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as UniverseRow);
  const jesusRow = rows.find((r) => r.mint === MINT_JESUS);
  assert.ok(jesusRow !== undefined);
  jesusRow.source = 'trending_pools';
  jesusRow.trendingRank = 3;
  fs.writeFileSync(uniPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const result = (await callRadarTool('get_trending', { n: 3 }, fx.ctx)) as {
    tokens: { symbol: string | null; scoring: 'full' | 'light' }[];
  };
  assert.equal(result.tokens.length, 3);
  assert.equal(result.tokens[0].symbol, 'BB84');
  assert.equal(result.tokens[0].scoring, 'full');
  assert.equal(result.tokens[2].symbol, 'Jesus');
  assert.equal(result.tokens[2].scoring, 'light');
});

test('tools: get_radar entries carry the scoring field', async () => {
  const fx = fixture();
  const snapPath = path.join(fx.stateDir, 'intelligence.json');
  const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8')) as RadarSnapshot;
  const jesus = snap.tokens.find((t) => t.symbol === 'Jesus');
  assert.ok(jesus !== undefined);
  jesus.scoring = 'light';
  fs.writeFileSync(snapPath, JSON.stringify(snap));
  const result = (await callRadarTool('get_radar', { preset: 'degen' }, fx.ctx)) as {
    passing: { symbol: string | null; scoring: 'full' | 'light' }[];
  };
  const jesusEntry = result.passing.find((e) => e.symbol === 'Jesus');
  assert.ok(jesusEntry !== undefined);
  assert.equal(jesusEntry.scoring, 'light');
  const bb84Entry = result.passing.find((e) => e.symbol === 'BB84');
  assert.ok(bb84Entry !== undefined);
  assert.equal(bb84Entry.scoring, 'full');
});

test('tools: get_flag_history entries carry the scoring field (light rows are tagged)', async () => {
  const fx = fixture();
  const day = new Date().toISOString().slice(0, 10);
  // A light QI flag row appended to the same day's flag log.
  const flagsPath = path.join(fx.stateDir, 'flags', `${day}.jsonl`);
  const qiRow = flagRow({
    flagId: `flag-${MINT_QI.slice(0, 8)}-degen-${Date.parse(new Date().toISOString())}`,
    mint: MINT_QI,
    symbol: 'QI',
    preset: 'degen',
    scoring: 'light',
  });
  fs.appendFileSync(flagsPath, JSON.stringify(qiRow) + '\n');
  const result = (await callRadarTool('get_flag_history', { query: 'QI' }, fx.ctx)) as {
    flags: { flagId: string; scoring: 'full' | 'light' }[];
  };
  assert.equal(result.flags.length, 1);
  assert.equal(result.flags[0].scoring, 'light');
  // A row written before the scoring field existed reads as full.
  const bb84 = (await callRadarTool('get_flag_history', { query: 'BB84' }, fx.ctx)) as {
    flags: { flagId: string; scoring: 'full' | 'light' }[];
  };
  assert.ok(bb84.flags.length >= 1);
  assert.ok(bb84.flags.every((f) => f.scoring === 'full'));
});

test('engine: the trending answer starts with the engine-rendered list, the model only summarises', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'BB84 leads the list, followed by QI.' }], seen);
  const result = await answerQuestion("What's trending on Solana right now?", fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  assert.equal(result.engine, 'llm');
  // The engine's list is byte-identical to the tool data (the
  // 2026-12-05 Jesus 66.7 mis-copy cannot happen again).
  assert.match(result.answer, /1\. BB84: Safety 80 \(confidence 50\), Opportunity 70\.8 \(confidence 66\.7\)/);
  assert.match(result.answer, /2\. QI: Safety 100 \(confidence 66\.7\), Opportunity 60\.3 \(confidence 66\.7\)/);
  assert.ok(result.answer.indexOf('1. BB84') < result.answer.indexOf('BB84 leads the list'), 'the list comes before the model summary');
  assert.match(result.answer, /BB84 leads the list, followed by QI\./);
});

test('engine: the flag-history grounding carries WIB times and the current snapshot for contrast', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'BB84 was blocked for Safe.' }], seen);
  await answerQuestion('Why was BB84 blocked for the Safe preset?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  const userMessage = (seen.messages ?? []).find((m) => m.role === 'user');
  assert.ok(userMessage !== undefined);
  // The rendered flag history (WIB times, current snapshot line,
  // and the cite-both rule) rides with the grounding. d1-v2: every
  // Safety/Opportunity number carries its confidence.
  assert.match(userMessage.content, /Flag history for BB84 \(times are WIB/);
  assert.match(userMessage.content, /Balanced flagged: Safety 80 \(confidence 50\), Opportunity 70\.8 \(confidence 50\)\./);
  assert.match(userMessage.content, /Current snapshot: Safety 80 \(confidence 50\), Opportunity 70\.8 \(confidence 66\.7\)\./);
  assert.match(userMessage.content, /When you cite a flag-history figure, always give its time in WIB/);
  assert.match(userMessage.content, /Opportunity 70\.8 at 01:25 WIB, now 61\.6/);
});

test('engine: a weak symbol match ("right") never hijacks a trending question — the list wins', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'BB84 leads the list, followed by QI.' }], seen);
  const result = await answerQuestion("What's trending on Solana right now?", fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  assert.equal(result.engine, 'llm');
  const userMessage = (seen.messages ?? []).find((m) => m.role === 'user');
  assert.ok(userMessage !== undefined);
  // The grounding is the trending list, NOT the universe-only
  // token 'right' (live 2026-12-05: the 'right' token hijacked
  // this question and the list never rendered).
  assert.doesNotMatch(userMessage.content, /Grounded token data for right/);
  assert.match(userMessage.content, /Grounded radar data/);
  assert.match(userMessage.content, /get_trending result:/);
  assert.match(result.answer, /1\. BB84: Safety 80 \(confidence 50\), Opportunity 70\.8 \(confidence 66\.7\)/);
});

test('engine: a strong token match still wins over a preset mention ("Why was BB84 blocked for the Safe preset?")', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'BB84 was blocked for Safe.' }], seen);
  await answerQuestion('Why was BB84 blocked for the Safe preset?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  const userMessage = (seen.messages ?? []).find((m) => m.role === 'user');
  assert.ok(userMessage !== undefined);
  // BB84 is a snapshot token (strong): the token grounding with
  // the flag history rides along, not the Safe preset list.
  assert.match(userMessage.content, /Grounded token data for BB84/);
  assert.match(userMessage.content, /Flag history for BB84 \(times are WIB/);
  assert.doesNotMatch(userMessage.content, /Grounded radar data/);
});

// --- P4 decision card ---

/** A fake Jupiter /order response (live shape, taker-less quote-only). Records every call. */
function fakeJupiterFetch(calls: { url: string; method: string }[]): typeof fetch {
  const fn = (async (url: unknown, init?: { method?: string }) => {
    calls.push({ method: init?.method ?? 'GET', url: String(url) });
    return {
      json: async () => ({
        gasless: false,
        outAmount: '29132935344',
        priceImpactPct: '-0.010876562218546947',
        requestId: 'test-request',
        routePlan: [{ percent: 100, swapInfo: { label: 'Meteora DLMM' } }],
        router: 'metis',
        transaction: null,
      }),
      ok: true,
      status: 200,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return fn;
}

/** A real DecisionService with a fake Jupiter fetch and no keypair (proofs stay pending). */
function decisionServiceFor(fx: Fixture, jupiterCalls: { url: string; method: string }[]): DecisionService {
  const fakeConnection = { getBalance: async () => 0 } as unknown as Connection;
  return new DecisionService({
    connection: fakeConnection,
    devnetRpcUrl: 'https://api.devnet.solana.com',
    fetchFn: fakeJupiterFetch(jupiterCalls),
    keypairPath: undefined,
    repoRoot: tmpDir('lt-decision-repo-'),
    stateDir: fx.stateDir,
  });
}

test('engine: a token answer carries the P4 decision card — allow for BB84 Balanced, proof pending', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'BB84 passes the Balanced preset.' }], seen);
  const jupiterCalls: { url: string; method: string }[] = [];
  const result = await answerQuestion('Is BB84 safe?', fx.stateDir, {
    provider,
    tools: radarTools(fx),
    demoMode: true,
    decisionService: decisionServiceFor(fx, jupiterCalls),
  });
  assert.equal(result.engine, 'llm');
  // BB84 Balanced passes (Safety 80 >= 70, Opportunity 70.8 >= 60),
  // no danger, and the fake quote impact (-0.01%) is inside the
  // proposed 2% limit — so the Guardian allows.
  assert.equal(result.decisionCard?.verdict, 'allow');
  assert.equal(result.decisionCard?.proofStatus, 'pending', 'no keypair configured: the memo is queued, not anchored');
  assert.equal(result.decisionCard?.devnetHash, null);
  assert.equal(result.decisionCard?.explorerUrl, null);
  assert.equal(result.decisionCard?.quote?.router, 'metis');
  assert.match(result.decisionCard?.reason ?? '', /Passes the preset/);
  assert.match(result.decisionCard?.note ?? '', /Devnet proof pending/);
  // Exactly one Jupiter quote, at the Balanced size (0.5 SOL), and no swap call.
  assert.equal(jupiterCalls.length, 1);
  assert.match(jupiterCalls[0].url, /amount=500000000/);
  assert.doesNotMatch(jupiterCalls[0].url, /\/execute/);
  // The record was stored locally.
  const records = fs.readdirSync(path.join(fx.stateDir, 'decision-records'));
  assert.equal(records.length, 1);
});

test('engine: a token answer carries a Not-enough-data card when the preset fails on thin data — Jesus Balanced (d1-v2)', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'Jesus fails the Balanced preset.' }], seen);
  const jupiterCalls: { url: string; method: string }[] = [];
  const result = await answerQuestion('Is Jesus safe?', fx.stateDir, {
    provider,
    tools: radarTools(fx),
    demoMode: true,
    decisionService: decisionServiceFor(fx, jupiterCalls),
  });
  // d1-v2: Jesus fails Balanced on Opportunity (57.8 < 60) AND its
  // confidence is 28.6 — thin data, so the card refuses to judge
  // instead of calling it a block. The quote is still fetched (the
  // decision still records it); a real danger would still block.
  assert.equal(result.decisionCard?.verdict, 'not_enough_data');
  assert.match(result.decisionCard?.reason ?? '', /Not enough data to decide/);
  assert.match(result.decisionCard?.reason ?? '', /Opportunity confidence 28\.6 < 50/);
  assert.match(result.decisionCard?.note ?? '', /Not checked: mint authority, LP lock status/);
  assert.equal(result.decisionCard?.proofStatus, 'pending');
  assert.equal(jupiterCalls.length, 1);
});

test('engine: the preset named in the question selects the decision preset — BB84 Safe blocks at 0.25 SOL', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'BB84 fails the Safe preset.' }], seen);
  const jupiterCalls: { url: string; method: string }[] = [];
  const result = await answerQuestion('Is BB84 safe for the Safe preset?', fx.stateDir, {
    provider,
    tools: radarTools(fx),
    demoMode: true,
    decisionService: decisionServiceFor(fx, jupiterCalls),
  });
  assert.equal(result.decisionCard?.verdict, 'block');
  assert.match(result.decisionCard?.reason ?? '', /Safety 80 \(confidence 50\) < 85/);
  assert.equal(jupiterCalls.length, 1);
  assert.match(jupiterCalls[0].url, /amount=250000000/, 'Safe size is 0.25 SOL');
});

test('engine: a failing decision service leaves the pending card and the answer intact', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'BB84 passes the Balanced preset.' }], seen);
  const broken = {
    decide: async () => {
      throw new Error('devnet unreachable');
    },
  } as unknown as DecisionService;
  const result = await answerQuestion('Is BB84 safe?', fx.stateDir, {
    provider,
    tools: radarTools(fx),
    demoMode: true,
    decisionService: broken,
  });
  assert.equal(result.engine, 'llm');
  assert.equal(result.decisionCard?.verdict, 'pending');
});

test('engine: without a decision service the answer keeps the pending card', async () => {
  const fx = fixture();
  const seen: Seen = { calls: 0, messages: null, tools: null };
  const provider = scriptedProvider([{ text: 'BB84 passes the Balanced preset.' }], seen);
  const result = await answerQuestion('Is BB84 safe?', fx.stateDir, { provider, tools: radarTools(fx), demoMode: true });
  assert.equal(result.engine, 'llm');
  assert.equal(result.decisionCard?.verdict, 'pending');
  assert.equal(result.decisionCard?.devnetHash, null);
});
