import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_RADAR_CONFIG } from '../src/intelligence/radar-scores';
import { ScoredToken } from '../src/intelligence/types';
import type { TradeData } from '../src/intelligence/fetch';
import { readFlagRows, verifyFlagChain } from '../src/intelligence/flags';
import { launchFeatures, LaunchFeatures } from '../src/intelligence/launch-trades';
import {
  loadP4Config,
  evaluateP4,
  p4FlagRows,
  guardianListCandidates,
  launchTodo,
  P4Inputs,
  p4Dir,
} from '../src/intelligence/radar-p4';
import { runP4Cycle } from '../src/intelligence/radar-p4-cycle';
import type { RadarRun } from '../src/intelligence/radar';
import { rulesLockPath } from '../src/scoreboard/rules-lock';
import { fakeClient } from './fake-coingecko';

const { cfg, sha256 } = loadP4Config(path.join(process.cwd(), 'config', 'radar-p4.json'));
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const CREATED = '2026-12-05T10:00:00.000Z';

function tok(o: {
  mint?: string;
  opp?: number;
  oppConf?: number;
  saf?: number;
  safConf?: number;
  dangers?: string[];
  phase?: 'bonding-curve' | 'migrated' | 'other';
  holders?: number | null;
  reserve?: number;
}): ScoredToken {
  return {
    mint: o.mint ?? 'Mint111111111111111111111111111111111111111',
    symbol: 'TKN',
    name: 'Token',
    lifecycle: 'NEW',
    primaryPool: 'PoolA',
    oldestPool: 'PoolL',
    components: [],
    composite: 50,
    coveragePct: 60,
    scoreStatus: 'PROVISIONAL',
    confidencePct: 80,
    confidenceBand: 'FULL',
    advice: 'INVESTIGATE',
    flags: [],
    missing: [],
    facts: {
      priceUsd: 0.001,
      marketCapUsd: 100_000,
      totalReserveUsd: o.reserve ?? 60_000,
      volumeH24Usd: 100_000,
      top10SumPct: 20,
      top1Pct: 5,
      holderCount: o.holders === undefined ? 1000 : o.holders,
      holderTrend7dPct: 10,
      uniqueTradersH24: 100,
      poolCreatedAt: CREATED,
      poolCount: 1,
      mcLiqRatio: 2,
    },
    fetchedAt: '2026-12-05T12:00:00.000Z',
    phase: o.phase ?? 'migrated',
    safety: { score: o.saf ?? 90, confidence: o.safConf ?? 80, dangers: o.dangers ?? [], reasons: [], unavailable: [] },
    opportunity: { score: o.opp ?? 75, confidence: o.oppConf ?? 80, components: [], fading: false, reasons: [], unavailable: [] },
  } as unknown as ScoredToken;
}

function inp(t: ScoredToken, o: Partial<P4Inputs> & { ageH?: number } = {}): P4Inputs {
  const created = new Date(NOW_MS - (o.ageH ?? 48) * 3_600_000).toISOString();
  return {
    token: t,
    safetyInput: { totalReserveUsd: t.facts.totalReserveUsd, top10Pct: 20, topHolderPctExclPoolBurn: 5, lpCreatorHeldUnlocked: false },
    early: null,
    oldest: { address: 'PoolL', createdAt: created },
    info: { devHoldingPct: 1, holdersCount: 1000 } as P4Inputs['info'],
    launch: null,
    source: 'guardian',
    ...o,
  };
}

function trade(sec: number, block: number, wallet: string, kind: 'buy' | 'sell', usd: number, base = CREATED): TradeData {
  return {
    blockNumber: block,
    blockTimestamp: new Date(Date.parse(base) + sec * 1000).toISOString(),
    txHash: null,
    txFromAddress: wallet,
    kind,
    fromTokenAddress: null,
    toTokenAddress: null,
    fromTokenAmount: null,
    toTokenAmount: null,
    priceFromUsd: null,
    priceToUsd: null,
    volumeUsd: usd,
  };
}

const goodLaunch: LaunchFeatures = {
  measured: true,
  why: 'first minute complete',
  trades: 20,
  firstTradeDelaySec: 2,
  sniperBuySharePct: 10,
  sniperWallets: 2,
  bundledBlocks: 0,
  pool: 'PoolL',
  poolCreatedAt: CREATED,
  checkedAt: CREATED,
};

test('p4 config: version, changelog with the v0 ordering regression, confidence guard 50/50', () => {
  assert.equal(cfg.version, 'p4-v2');
  assert.equal(cfg.status, 'test');
  assert.ok(cfg.changelog.some((l) => /v0 composite/.test(l) && /not rewritten/.test(l)));
  assert.deepEqual(cfg.confidenceMin, { safety: 50, opportunity: 50 });
  // Same Opportunity/Safety minimums as the locked presets.
  assert.deepEqual([cfg.presets.safe.opportunityMin, cfg.presets.safe.safetyMin], [70, 85]);
  assert.deepEqual([cfg.presets.balanced.opportunityMin, cfg.presets.balanced.safetyMin], [60, 70]);
  assert.deepEqual([cfg.presets.degen.opportunityMin, cfg.presets.degen.safetyMin], [50, 50]);
  assert.match(sha256, /^[0-9a-f]{64}$/);
});

test('launch: complete first minute measures early-block share and bundles; later trades are dropped', () => {
  const page = [
    trade(1, 100, 'A', 'buy', 50),
    trade(1, 100, 'B', 'buy', 50),
    trade(1, 100, 'C', 'buy', 100), // block 100: 3 buyers = bundled
    trade(3, 101, 'D', 'buy', 0),
    trade(20, 110, 'E', 'buy', 800),
    trade(30, 111, 'F', 'sell', 500),
    trade(90, 140, 'G', 'buy', 10_000), // outside the 60s window
  ];
  const f = launchFeatures(page, CREATED, 'PoolL', cfg.launch, CREATED);
  assert.equal(f.measured, true);
  assert.equal(f.trades, 6);
  assert.equal(f.firstTradeDelaySec, 1);
  assert.equal(f.sniperBuySharePct, 20); // 200 of 1000 buy USD in blocks 100-103
  assert.equal(f.sniperWallets, 4);
  assert.equal(f.bundledBlocks, 1);
});

test('launch: a full page that starts late is "not measured", never guessed', () => {
  const page = Array.from({ length: 100 }, (_, i) => trade(30 + (i % 30), 200 + i, `W${i}`, 'buy', 10));
  const f = launchFeatures(page, CREATED, 'PoolL', cfg.launch, CREATED);
  assert.equal(f.measured, false);
  assert.equal(f.sniperBuySharePct, null);
  assert.match(f.why, /page full/);
});

test('launch: a full page whose earliest trade is at creation counts as measured', () => {
  const page = Array.from({ length: 100 }, (_, i) => trade(i < 5 ? 0 : 10 + (i % 40), 300 + Math.floor(i / 2), `W${i}`, 'buy', 10));
  const f = launchFeatures(page, CREATED, 'PoolL', cfg.launch, CREATED);
  assert.equal(f.measured, true);
  assert.equal(f.why, 'start of the first minute covered');
});

test('presets differ in kind: Safe never looks at a bonding-curve token, a young pool or unlocked LP', () => {
  const bc = evaluateP4(inp(tok({ phase: 'bonding-curve' })), cfg.presets.safe, 'safe', cfg, NOW_MS);
  assert.equal(bc.kind, 'out');
  const young = evaluateP4(inp(tok({}), { ageH: 5 }), cfg.presets.safe, 'safe', cfg, NOW_MS);
  assert.equal(young.kind, 'out');
  const lp = evaluateP4(inp(tok({}), { safetyInput: { lpCreatorHeldUnlocked: null, totalReserveUsd: 60_000 } }), cfg.presets.safe, 'safe', cfg, NOW_MS);
  assert.equal(lp.kind, 'out');
  // Balanced takes the 5h-old pool, Degen takes the bonding curve.
  assert.notEqual(evaluateP4(inp(tok({}), { ageH: 5 }), cfg.presets.balanced, 'balanced', cfg, NOW_MS).kind, 'out');
  assert.notEqual(evaluateP4(inp(tok({ phase: 'bonding-curve', reserve: 15_000 })), cfg.presets.degen, 'degen', cfg, NOW_MS).kind, 'out');
});

test('confidence guard: Safety or Opportunity confidence under 50 is a block, never a flag', () => {
  for (const t of [tok({ safConf: 49 }), tok({ oppConf: 45 })]) {
    const v = evaluateP4(inp(t), cfg.presets.balanced, 'balanced', cfg, NOW_MS);
    assert.equal(v.kind, 'block');
    assert.match(v.reason, /not enough data/);
  }
});

test('holder and developer checks block; a missing input is "not checked", not a fail', () => {
  const few = evaluateP4(inp(tok({ holders: 100 }), { info: { devHoldingPct: 1, holdersCount: 100 } as P4Inputs['info'] }), cfg.presets.balanced, 'balanced', cfg, NOW_MS);
  assert.equal(few.kind, 'block');
  assert.match(few.reason, /holders 100 vs 150/);
  const dev = evaluateP4(inp(tok({}), { info: { devHoldingPct: 12, holdersCount: 1000 } as P4Inputs['info'] }), cfg.presets.degen, 'degen', cfg, NOW_MS);
  assert.equal(dev.kind, 'block');
  assert.match(dev.reason, /dev 12% vs 10%/);
  const missing = evaluateP4(inp(tok({}), { safetyInput: { totalReserveUsd: 60_000, lpCreatorHeldUnlocked: false } }), cfg.presets.balanced, 'balanced', cfg, NOW_MS);
  assert.equal(missing.kind, 'flag');
  assert.match(missing.reason, /not checked: top10, topHolder/);
});

test('Degen: a bonding-curve token needs a measured, clean launch', () => {
  const t = tok({ phase: 'bonding-curve', opp: 60, saf: 60, reserve: 15_000 });
  assert.equal(evaluateP4(inp(t), cfg.presets.degen, 'degen', cfg, NOW_MS).kind, 'block');
  assert.equal(evaluateP4(inp(t, { launch: { ...goodLaunch, measured: false, why: 'page full' } }), cfg.presets.degen, 'degen', cfg, NOW_MS).kind, 'block');
  assert.equal(evaluateP4(inp(t, { launch: goodLaunch }), cfg.presets.degen, 'degen', cfg, NOW_MS).kind, 'flag');
  const sniped = evaluateP4(inp(t, { launch: { ...goodLaunch, sniperBuySharePct: 55 } }), cfg.presets.degen, 'degen', cfg, NOW_MS);
  assert.equal(sniped.kind, 'block');
  assert.match(sniped.reason, /launch first 4 blocks 55%/);
  // A migrated token without a launch measure is not blocked for it.
  assert.equal(evaluateP4(inp(tok({ opp: 60, saf: 60 })), cfg.presets.degen, 'degen', cfg, NOW_MS).kind, 'flag');
});

test('p4 rows: ordered by Opportunity then Safety, own id prefix and config hash, nothing below the minimum', () => {
  const a = inp(tok({ mint: 'AAAA1111111111111111111111111111111111111111', opp: 65, saf: 95 }));
  const b = inp(tok({ mint: 'BBBB1111111111111111111111111111111111111111', opp: 80, saf: 90 }));
  const c = inp(tok({ mint: 'CCCC1111111111111111111111111111111111111111', opp: 65, saf: 99 }));
  const low = inp(tok({ mint: 'DDDD1111111111111111111111111111111111111111', opp: 40 }));
  const { rows } = p4FlagRows([a, low, b, c], cfg, sha256, NOW_MS);
  const order = [...new Set(rows.map((r) => r.mint.slice(0, 4)))];
  assert.deepEqual(order, ['BBBB', 'CCCC', 'AAAA']);
  assert.ok(rows.every((r) => r.flagId.startsWith('p4-') && r.configHash === `${cfg.version}:${sha256}`));
  // b meets Safe (80/90); a and c only Balanced and Degen.
  assert.deepEqual(rows.filter((r) => r.mint.startsWith('BBBB')).map((r) => r.preset), ['safe', 'balanced', 'degen']);
  assert.deepEqual(rows.filter((r) => r.mint.startsWith('AAAA')).map((r) => r.preset), ['balanced', 'degen']);
});

test('Guardian list: top passing tokens of a fresh latest.json; a stale list gives nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-list-'));
  const f = path.join(dir, 'discovery', 'shadow', 'latest.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tokens = [
    { mint: 'M1', pool: 'P1', pass: true, score: 40, sources: [{ tag: 'mf-fresh-5m', rank: 1 }] },
    { mint: 'M2', pool: 'P2', pass: true, score: 90, sources: [{ tag: 'trend-1h', rank: 2 }] },
    { mint: 'M3', pool: 'P3', pass: false, score: 99 },
    { mint: 'M4', pool: 'P4', pass: true, score: null },
  ];
  fs.writeFileSync(f, JSON.stringify({ fetchedAt: new Date(NOW_MS - 20 * 60_000).toISOString(), tokens }));
  const g = guardianListCandidates(dir, cfg, NOW_MS);
  assert.deepEqual(g.candidates.map((c) => c.mint), ['M2', 'M1']);
  assert.equal(g.candidates[0].discoverySource, 'trending_pools');
  assert.equal(g.candidates[1].discoverySource, 'new_pools');
  assert.equal(guardianListCandidates(dir, cfg, NOW_MS + 60 * 60_000).candidates.length, 0);
});

test('launch todo: only uncached tokens with a launch pool and Opportunity at the lowest minimum', () => {
  const a = inp(tok({ mint: 'A', opp: 55 }));
  const b = inp(tok({ mint: 'B', opp: 30 }));
  const c = inp(tok({ mint: 'C', opp: 70 }), { oldest: null });
  const d = inp(tok({ mint: 'D', opp: 70 }));
  assert.deepEqual(launchTodo([a, b, c, d], { D: goodLaunch }, cfg).map((i) => i.token.mint), ['A']);
});

function fakeRun(tokens: ScoredToken[], extra: ScoredToken[]): RadarRun {
  const oldest = { address: 'PoolL', createdAt: new Date(NOW_MS - 48 * 3_600_000).toISOString() };
  const si = { totalReserveUsd: 60_000, top10Pct: 20, topHolderPctExclPoolBurn: 5, lpCreatorHeldUnlocked: false };
  return {
    scored: tokens,
    generatedAt: new Date(NOW_MS).toISOString(),
    flagRows: [],
    extra: extra.map((token) => ({ token, safetyInput: si, early: null, oldest })),
    liveInputs: new Map(tokens.map((t) => [t.mint, { safetyInput: si, early: null, oldest }])),
  } as unknown as RadarRun;
}

test('p4 cycle: writes nothing before the devnet lock, then its own chained log; the locked log is untouched', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-cycle-'));
  const live = tok({ mint: 'LIVE111111111111111111111111111111111111111', opp: 80, saf: 90 });
  const g = tok({ mint: 'GUAR111111111111111111111111111111111111111', opp: 65, saf: 80 });
  const run = fakeRun([live], [g]);
  const { client, calls } = fakeClient((p) => {
    if (p.endsWith('/trades/range')) return { data: [] };
    return null;
  });
  const args = { client, stateDir, run, runId: 'r1', cfg, sha256, radarConfig: DEFAULT_RADAR_CONFIG, nowMs: NOW_MS, allowCalls: true };

  const r1 = await runP4Cycle(args);
  assert.equal(r1.locked, null);
  assert.equal(r1.written, 0);
  assert.ok(r1.flags > 0);
  assert.ok(r1.notes.some((n) => /not anchored/.test(n)));
  assert.equal(fs.existsSync(path.join(p4Dir(stateDir), 'flags')), false);
  assert.equal(r1.launchCalls, 2);
  assert.equal(calls.filter((c) => c.endsWith('/trades/range')).length, 2);

  // Anchor this exact config, then run again: rows go to state/discovery/p4 only.
  fs.mkdirSync(path.dirname(rulesLockPath(stateDir)), { recursive: true });
  fs.writeFileSync(rulesLockPath(stateDir), JSON.stringify({ [cfg.version]: { version: cfg.version, hash: sha256, memo: 'm', tx: 'tx', at: '2026-12-05T11:00:00.000Z' } }));
  const r2 = await runP4Cycle({ ...args, nowMs: NOW_MS + 1000 });
  assert.equal(r2.locked, '2026-12-05T11:00:00.000Z');
  assert.equal(r2.launchCalls, 0); // cached
  const rows = readFlagRows(p4Dir(stateDir), NOW_MS - 3_600_000, NOW_MS + 3_600_000);
  assert.equal(rows.length, r2.written);
  assert.ok(rows.length > 0);
  assert.ok(verifyFlagChain(rows));
  assert.equal(fs.existsSync(path.join(stateDir, 'flags')), false);
  assert.deepEqual(r2.flagged.map((f) => f.mint).sort(), [g.mint, live.mint].sort());
  // Snapshot history for the Guardian-list token only.
  const snap = fs.readFileSync(path.join(p4Dir(stateDir), 'snapshots', '2026-12-05.jsonl'), 'utf8').trim().split('\n');
  assert.equal(snap.length, 2);
  assert.ok(snap.every((l) => JSON.parse(l).mint === g.mint));
  const latest = JSON.parse(fs.readFileSync(path.join(p4Dir(stateDir), 'latest.json'), 'utf8'));
  assert.equal(latest.config, cfg.version);
  assert.equal(latest.tokens.length, 2);

  // Cooldown: a third cycle writes no new flag for the same tokens.
  const r3 = await runP4Cycle({ ...args, nowMs: NOW_MS + 2000 });
  assert.equal(r3.written, 0);
  assert.deepEqual(r3.flagged, []);
});

test('p4 cycle: no launch calls and no outcome checks when the quota says slow down', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-quota-'));
  const run = fakeRun([tok({ mint: 'LIVE111111111111111111111111111111111111111' })], []);
  const { client, calls } = fakeClient(() => ({ data: [] }));
  const r = await runP4Cycle({ client, stateDir, run, runId: 'r', cfg, sha256, radarConfig: DEFAULT_RADAR_CONFIG, nowMs: NOW_MS, allowCalls: false });
  assert.equal(r.launchCalls, 0);
  assert.equal(calls.length, 0);
  assert.ok(r.notes.includes('launch checks paused (quota)'));
});

test('rules lock: p4-v1 and dsc-v1 get their own devnet memo', async () => {
  const { memoFor } = await import('../src/scoreboard/rules-lock');
  assert.equal(memoFor('radar', 'p4-v1', sha256), `guardian-radar-rules|p4-v1:${sha256}`);
  assert.equal(memoFor('discovery', 'dsc-v1', 'abc'), 'guardian-discovery-rules|dsc-v1:abc');
});
