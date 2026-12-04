/**
 * AI Chat context builder — reads the four Guardian components.
 * Temp stateDir fixtures: state.json via `saveAgentState`,
 * decisions.jsonl via `DecisionLog.append`, intelligence.json via
 * `writeSnapshot`; policy via a temp policy.json (targets sum to 100).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildChatContext, renderChatContext } from '../src/chat/context';
import { defaultState, saveAgentState } from '../src/agent/state';
import { DecisionLog, type LogEntry } from '../src/agent/decision-log';
import { writeSnapshot } from '../src/intelligence/snapshot';
import type { RadarSnapshot } from '../src/intelligence/types';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lt-chat-context-'));
}

function fixtureSnapshot(): RadarSnapshot {
  return {
    generatedAt: '2026-12-02T13:31:06.691Z',
    mode: 'live',
    screenedOut: [],
    source: 'coingecko-pro',
    stats: { apiCalls: 97, discoveredPools: 20, distinctTokens: 19, scored: 6, screenedOut: 13 },
    tokens: [
      {
        advice: 'INVESTIGATE',
        components: [
          { band: null, evidence: [], key: 'M', missing: [], name: 'Momentum', score: 85, status: 'COMPUTABLE', weight: 15 },
          { band: null, evidence: [], key: 'L', missing: [], name: 'Liquidity Quality', score: 100, status: 'COMPUTABLE', weight: 20 },
          { band: null, evidence: [], key: 'O', missing: ['trades'], name: 'Organic Activity', score: null, status: 'NOT_COMPUTABLE', weight: 15 },
          { band: null, evidence: [], key: 'H', missing: [], name: 'Holder Distribution', score: 81.2, status: 'COMPUTABLE', weight: 20 },
          { band: null, evidence: [], key: 'D', missing: ['dev'], name: 'Developer Risk', score: null, status: 'NOT_COMPUTABLE', weight: 10 },
          { band: null, evidence: [], key: 'A', missing: ['anomalies'], name: 'Trading Anomalies', score: null, status: 'NOT_COMPUTABLE', weight: 10 },
        ],
        composite: 89.1,
        confidenceBand: 'FULL',
        confidencePct: 100,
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
        mint: 'DEW9dSN6QpWy111111111111111111111111111111',
        missing: [],
        name: 'Super Inu',
        oldestPool: null,
        primaryPool: null,
        scoreStatus: 'PROVISIONAL',
        symbol: 'SI',
      },
    ],
    version: 1,
  };
}

function baseEntry(): LogEntry {
  return {
    breakerTrips: [],
    decision: 'rebalance',
    details: {},
    execution: 'dry-run',
    mode: 'demo',
    reason: 'SOL drifted 36.48pp beyond the ±5% threshold.',
    recommendedExit: [{ amountUsd: 40.5, asset: 'JUP', reason: 'Circuit breaker tripped.' }],
    smartMoneySignals: [],
    timestamp: '2026-12-03T04:00:00.000Z',
    totalUsd: 1039.5,
    trades: [{ status: 'dry-run-planned', trade: { amountUsd: 211.85, from: 'SOL', to: 'USDC' } }],
    txConfirmed: [],
    txOutcomes: [],
    txSignatures: [],
  };
}

function policyFile(): string {
  const dir = tmpDir();
  const file = path.join(dir, 'policy.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      circuitBreaker: { enabled: true, priceDrop15mPct: -25, priceDrop1hPct: -40 },
      dca: { amountUsd: 5, buyCoin: 'SOL', enabled: true, intervalHours: 24, payWith: 'USDC' },
      driftThresholdPct: 5,
      maxSlippageBps: 50,
      minTradeUsd: 1,
      smartMoney: { enabled: false, maxMirrorUsd: 0, minPnl30dPct: 0, watchWallets: [] },
      targets: {
        JUP: { coinId: 'jupiter-exchange-solana', targetPct: 20 },
        SOL: { coinId: 'solana', targetPct: 50 },
        USDC: { coinId: 'usd-coin', targetPct: 30 },
      },
      version: 1,
    }),
  );
  return file;
}

/** stateDir with all three local files present. */
function fullDir(): string {
  const dir = tmpDir();
  const s = defaultState();
  s.totalUsd = 1039.5;
  s.lastCycle = '2026-12-03T04:00:00.000Z';
  s.holdings = [
    { amount: 6.2, currentPct: 86.48, driftPct: 36.48, priceUsd: 145, symbol: 'SOL', targetPct: 50, valueUsd: 899 },
    { amount: 100, currentPct: 9.62, driftPct: -20.38, priceUsd: 1, symbol: 'USDC', targetPct: 30, valueUsd: 100 },
  ];
  s.trips = [{ exitTo: 'USDC', reasons: ['Price fell -28% in 15 min (threshold -25%).'], symbol: 'JUP', tripped: true }];
  saveAgentState(dir, s);
  new DecisionLog(dir).append(baseEntry());
  writeSnapshot(dir, fixtureSnapshot());
  return dir;
}

test('full context carries real numbers from all four components', () => {
  const ctx = buildChatContext(fullDir(), policyFile());
  assert.match(ctx.portfolio, /1039\.5/);
  assert.match(ctx.portfolio, /SOL.*86\.5% vs target 50%/);
  assert.match(ctx.portfolio, /JUP TRIPPED/);
  assert.match(ctx.strategy, /JUP 20% \/ SOL 50% \/ USDC 30%/);
  assert.match(ctx.strategy, /±5pp/);
  assert.match(ctx.strategy, /buy \$5 SOL with USDC every 24h/);
  assert.match(ctx.lastDecision, /rebalance/);
  assert.match(ctx.lastDecision, /SOL drifted 36\.48pp/);
  assert.match(ctx.lastDecision, /SOL → USDC \$211\.85/);
  assert.match(ctx.lastDecision, /Recommended exits.*JUP/);
  assert.match(ctx.tradeEngine, /execution=dry-run, mode=demo/);
  assert.match(ctx.tradeEngine, /No transactions were sent/);
  assert.match(ctx.radar, /SI.*composite 89\.1.*INVESTIGATE.*MATURE/);
  assert.match(ctx.radar, /M:85 L:100 O:— H:81\.2/);
  assert.match(ctx.radar, /vol24h \$2578725\.49/);
  const rendered = renderChatContext(ctx);
  assert.match(rendered, /Guardian context — read-only/);
  assert.match(rendered, /1039\.5/);
  assert.match(rendered, /89\.1/);
});

test('radar section shows the P2 Safety/Opportunity and labels the v0 composite as NOT the Safety score', () => {
  const dir = tmpDir();
  const snap = fixtureSnapshot();
  const token = snap.tokens[0];
  token.safety = {
    score: 80,
    confidence: 50,
    dangers: [],
    reasons: ['Top 10 holders 61.5% (-20)'],
    unavailable: [],
  };
  token.opportunity = {
    score: 70.8,
    confidence: 66.7,
    components: [{ key: 'age', reason: 'pool age 10h', score: 90, weight: 15 }],
    fading: false,
    reasons: ['holders +12%'],
    unavailable: [],
  };
  token.trendingRank = 1;
  writeSnapshot(dir, snap);
  const ctx = buildChatContext(dir, policyFile());
  assert.match(ctx.radar, /SI.*Safety 80 \(confidence 50\), Opportunity 70\.8 \(confidence 66\.7\)/);
  assert.match(ctx.radar, /v0 composite 89\.1 \(PROVISIONAL, NOT the Safety score\)/);
  assert.match(ctx.radar, /v0 components \(NOT Safety reasons\) M:85/);
  assert.match(ctx.radar, /trending rank 1/);
});

test('missing files degrade to "not available", never invented numbers', () => {
  const dir = tmpDir(); // empty stateDir, no policy file
  const ctx = buildChatContext(dir, path.join(dir, 'no-such-policy.json'));
  assert.match(ctx.portfolio, /not available yet/);
  assert.match(ctx.strategy, /not available/);
  assert.match(ctx.lastDecision, /none logged yet/);
  assert.match(ctx.tradeEngine, /no decisions logged yet/);
  assert.match(ctx.radar, /no radar data yet/);
  const rendered = renderChatContext(ctx);
  assert.doesNotMatch(rendered, /\$1039/);
  assert.doesNotMatch(rendered, /89\.1/);
});

test('malformed radar snapshot is reported unavailable, never invented', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'intelligence.json'), '{broken');
  const ctx = buildChatContext(dir, policyFile());
  assert.match(ctx.radar, /not available/);
  assert.doesNotMatch(ctx.radar, /SI/);
});

test('corrupt decision log is reported unavailable, never invented', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'decisions.jsonl'), '{broken\n');
  const ctx = buildChatContext(dir, policyFile());
  assert.match(ctx.lastDecision, /not available/);
  assert.match(ctx.tradeEngine, /not available/);
});

test('trade engine reports confirmed vs unknown outcomes honestly', () => {
  const dir = fullDir();
  const entry = baseEntry();
  entry.execution = 'live';
  entry.txSignatures = ['sig-confirmed', 'sig-unknown'];
  entry.txConfirmed = ['sig-confirmed'];
  entry.txOutcomes = [
    { outcome: 'confirmed', signature: 'sig-confirmed' },
    { outcome: 'unknown', signature: 'sig-unknown' },
  ];
  new DecisionLog(dir).append(entry);
  const ctx = buildChatContext(dir, policyFile());
  assert.match(ctx.tradeEngine, /execution=live/);
  assert.match(ctx.tradeEngine, /1 confirmed, 0 failed, 1 unknown/);
  assert.match(ctx.lastDecision, /execution=live/);
});
