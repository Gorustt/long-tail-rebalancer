/**
 * P4 — Proof of Decision: engine decision, record hash, and the
 * quote-only Jupiter path. All network is fake (no devnet, no
 * Jupiter, no keypair file). The one live shape asserted here is
 * the /order response the service accepts — it mirrors the real
 * SOL→QI quote probed live on 2026-12-05 (transaction: null,
 * router metis, gasless false, priceImpactPct present).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildDecisionRecord,
  canonicalJson,
  hashDecisionRecord,
  type ComputeDecisionInput,
  type DecisionQuote,
  type DecisionRecord,
} from '../src/decision/decision';
import { DEFAULT_RADAR_CONFIG } from '../src/intelligence/radar-scores';
import { DecisionService } from '../src/decision/service';
import type { Connection } from '@solana/web3.js';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function quote(overrides: Partial<DecisionQuote> = {}): DecisionQuote {
  return {
    inAmountLamports: 500_000_000,
    outAmountRaw: '29132935344',
    priceImpactPct: -0.010876562218546947,
    quotedAt: '2026-12-05T04:00:00.000Z',
    routeLabels: ['Meteora DLMM'],
    router: 'metis',
    ...overrides,
  };
}

function input(overrides: Partial<ComputeDecisionInput> = {}): ComputeDecisionInput {
  return {
    configVersion: 'p2-v2/d1-v2',
    dangers: [],
    decidedAt: '2026-12-05T04:00:00.000Z',
    mint: 'BB84mint11111111111111111111111111111111',
    opportunityConfidence: 75,
    opportunityScore: 70.8,
    preset: 'balanced',
    presetVerdict: { reason: 'Safety 80 >= 70, Opportunity 70.8 >= 60', verdict: 'pass' },
    priceImpactLimitPct: 2,
    quote: quote(),
    safetyConfidence: 50,
    safetyScore: 80,
    symbol: 'BB84',
    ...overrides,
  };
}

function record(overrides: Partial<ComputeDecisionInput> = {}): DecisionRecord {
  return buildDecisionRecord(input(overrides));
}

test('canonicalJson sorts keys recursively, so the same record hashes the same way', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 4, c: 3 } }), '{"a":{"c":3,"d":4},"b":1}');
  assert.equal(canonicalJson([3, { b: 1, a: 2 }]), '[3,{"a":2,"b":1}]');
  const r1 = record();
  const r2 = buildDecisionRecord(
    input({
      // Same content, built through a different object order.
      symbol: 'BB84',
      safetyScore: 80,
    }),
  );
  assert.equal(hashDecisionRecord(r1), hashDecisionRecord(r2));
  assert.match(hashDecisionRecord(r1), /^[0-9a-f]{64}$/);
});

test('hashDecisionRecord changes when any decision field changes', () => {
  const base = hashDecisionRecord(record());
  assert.notEqual(hashDecisionRecord(record({ opportunityScore: 70.9 })), base);
  assert.notEqual(hashDecisionRecord(record({ preset: 'safe' })), base);
  assert.notEqual(hashDecisionRecord(record({ decidedAt: '2026-12-05T04:00:01.000Z' })), base);
});

test('computeDecision: allow when the preset passes, no danger, and the quote impact is inside the locked limit', () => {
  const r = record();
  assert.equal(r.verdict, 'allow');
  assert.deepEqual(r.reasons, []);
  assert.equal(r.priceImpactLimitPct, 2);
  assert.equal(r.configVersion, 'p2-v2/d1-v2');
});

test('computeDecision: block with the preset reason when the preset fails', () => {
  const r = record({
    preset: 'safe',
    presetVerdict: { reason: 'Safety 80 < 85', verdict: 'fail' },
  });
  assert.equal(r.verdict, 'block');
  assert.ok(r.reasons.some((reason) => reason.includes('Safety 80 < 85')));
});

test('computeDecision: danger blocks even when the preset passes', () => {
  const r = record({ dangers: ['mint authority active'] });
  assert.equal(r.verdict, 'block');
  assert.ok(r.reasons.some((reason) => reason.includes('Danger: mint authority active')));
});

test('computeDecision: a missing quote blocks — the Guardian never decides blind', () => {
  const r = record({ quote: null });
  assert.equal(r.verdict, 'block');
  assert.ok(r.reasons.some((reason) => reason.includes('quote unavailable')));
});

test('computeDecision: a quote without price impact blocks', () => {
  const r = record({ quote: quote({ priceImpactPct: null }) });
  assert.equal(r.verdict, 'block');
  assert.ok(r.reasons.some((reason) => reason.includes('no price impact')));
});

test('computeDecision: impact at the limit blocks, below it allows (the rule is "below the limit")', () => {
  const at = record({ quote: quote({ priceImpactPct: 2.0 }) });
  assert.equal(at.verdict, 'block');
  assert.ok(at.reasons.some((reason) => reason.includes('2.00% >= 2%')));
  const below = record({ quote: quote({ priceImpactPct: 1.99 }) });
  assert.equal(below.verdict, 'allow');
});

test('computeDecision: a missing score blocks', () => {
  const r = record({ safetyScore: null });
  assert.equal(r.verdict, 'block');
  assert.ok(r.reasons.some((reason) => reason.includes('Missing score')));
});

// --- d1-v2 low-confidence guard (owner approval 2026-12-05) ---

test('guard: light + low confidence -> Not enough data, never an allow, with the missing parts listed', () => {
  // Demo-shaped token: high scores, thin data (BB84 Demo was
  // Safety 100/conf 50, Opportunity 62.8/conf 45).
  const r = record({
    notChecked: ['holder concentration', 'holder growth'],
    opportunityConfidence: 30,
    opportunityScore: 90.2,
    safetyConfidence: 45,
    safetyScore: 100,
  });
  assert.equal(r.verdict, 'not_enough_data');
  assert.equal(r.reasons.length, 1);
  assert.match(r.reasons[0], /Not enough data to decide/);
  assert.match(r.reasons[0], /Safety confidence 45 < 50/);
  assert.match(r.reasons[0], /Opportunity confidence 30 < 50/);
  assert.match(r.reasons[0], /Not checked: holder concentration, holder growth/);
  assert.equal(r.opportunityConfidence, 30);
  assert.equal(r.configVersion, 'p2-v2/d1-v2');
});

test('guard: a danger blocks even on thin data — the guard never hides a danger', () => {
  const r = record({
    dangers: ['mintAuthorityActive'],
    notChecked: ['holder concentration', 'holder growth'],
    opportunityConfidence: 30,
    safetyConfidence: 45,
  });
  assert.equal(r.verdict, 'block');
  assert.ok(r.reasons.some((reason) => reason.includes('Danger: mintAuthorityActive')));
  assert.ok(!r.reasons.some((reason) => reason.includes('Not enough data')));
});

test('guard: a Safety failure blocks even on thin data (measured danger wins)', () => {
  const r = record({
    notChecked: ['holder concentration'],
    opportunityConfidence: 30,
    preset: 'safe',
    presetVerdict: { reason: 'Safety 40 (confidence 45) < 85', verdict: 'fail', failedOn: 'safety' },
    safetyConfidence: 45,
    safetyScore: 40,
  });
  assert.equal(r.verdict, 'block');
  assert.ok(r.reasons.some((reason) => reason.includes('Safety 40 (confidence 45) < 85')));
  assert.ok(!r.reasons.some((reason) => reason.includes('Not enough data')));
});

test('guard: an Opportunity-only failure does not outrank Not enough data', () => {
  const r = record({
    notChecked: ['holder growth'],
    opportunityConfidence: 30,
    opportunityScore: 55,
    presetVerdict: { reason: 'Opportunity 55 (confidence 30) < 60', verdict: 'fail', failedOn: 'opportunity' },
    safetyConfidence: 66.7,
    safetyScore: 100,
  });
  assert.equal(r.verdict, 'not_enough_data');
  assert.match(r.reasons[0], /Opportunity confidence 30 < 50/);
});

test('guard: full + high confidence is unchanged — a passing preset still allows', () => {
  const r = record({
    opportunityConfidence: 100,
    opportunityScore: 68.6,
    safetyConfidence: 83.3,
    safetyScore: 100,
  });
  assert.equal(r.verdict, 'allow');
  assert.deepEqual(r.reasons, []);
});

test('guard: confidence exactly 50 does NOT trigger — the threshold is strictly below 50', () => {
  const r = record({ opportunityConfidence: 50, safetyConfidence: 50 });
  assert.equal(r.verdict, 'allow');
});

test('computeDecision: the price-impact limit is an input, not a hidden default — the same quote blocks at 1% and allows at 2%', () => {
  const impact = quote({ priceImpactPct: 1.5 });
  assert.equal(record({ priceImpactLimitPct: 1, quote: impact }).verdict, 'block');
  assert.equal(record({ priceImpactLimitPct: 2, quote: impact }).verdict, 'allow');
});

test('locked decision limits (config d1-v2) are tiered: Safe strictest, Degen loosest', () => {
  const lim = DEFAULT_RADAR_CONFIG.decision.priceImpactLimitsPct;
  assert.deepEqual(lim, { safe: 1, balanced: 2, degen: 5 });
  assert.equal(DEFAULT_RADAR_CONFIG.decision.version, 'd1-v2');
  assert.ok(lim.safe < lim.balanced);
  assert.ok(lim.balanced < lim.degen);
  for (const v of Object.values(lim)) {
    assert.equal(typeof v, 'number');
    assert.ok(v > 0 && v <= 10);
  }
});

/** A fake Jupiter /order response in the live shape (taker-less quote-only). The live API sends priceImpactPct as a STRING. */
function jupiterQuoteResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    gasless: false,
    outAmount: '29132935344',
    priceImpactPct: '-0.010876562218546947',
    requestId: 'test-request',
    routePlan: [{ percent: 100, swapInfo: { ammKey: 'x', inputMint: 'So11111111111111111111111111111111111111112', label: 'Meteora DLMM', outAmount: '29132935344', outputMint: 'BB84mint' } }],
    router: 'metis',
    transaction: null,
    ...overrides,
  };
}

interface FetchCall {
  url: string;
  method: string;
}

function fakeFetch(response: unknown, calls: FetchCall[], status = 200): typeof fetch {
  const fn = (async (url: unknown, init?: { method?: string }) => {
    calls.push({ method: init?.method ?? 'GET', url: String(url) });
    if (status !== 200) {
      return { ok: false, status, text: async () => 'bad request' } as unknown as Response;
    }
    return { json: async () => response, ok: true, status: 200 } as unknown as Response;
  }) as unknown as typeof fetch;
  return fn;
}

function service(stateDir: string, fetchFn: typeof fetch): DecisionService {
  const fakeConnection = { getBalance: async () => 0 } as unknown as Connection;
  return new DecisionService({
    connection: fakeConnection,
    devnetRpcUrl: 'https://api.devnet.solana.com',
    fetchFn,
    keypairPath: undefined,
    repoRoot: tmpDir('lt-decision-repo-'),
    stateDir,
  });
}

test('DecisionService: one GET /order, no /execute, no swap — the decision quote is quote-only', async () => {
  const stateDir = tmpDir('lt-decision-state-');
  const calls: FetchCall[] = [];
  const svc = service(stateDir, fakeFetch(jupiterQuoteResponse(), calls));
  const outcome = await svc.decide({
    dangers: [],
    mint: 'BB84mint11111111111111111111111111111111',
    opportunityConfidence: 75,
    opportunityScore: 70.8,
    preset: 'balanced',
    presetVerdict: { reason: 'Safety 80 >= 70, Opportunity 70.8 >= 60', verdict: 'pass' },
    safetyConfidence: 50,
    safetyScore: 80,
    symbol: 'BB84',
  });
  assert.equal(calls.length, 1, 'exactly one Jupiter call per decision');
  assert.equal(calls[0].method, 'GET');
  assert.match(calls[0].url, /^https:\/\/api\.jup\.ag\/swap\/v2\/order\?/);
  assert.match(calls[0].url, /amount=500000000/, 'Balanced size is 0.5 SOL');
  assert.match(calls[0].url, /inputMint=So11111111111111111111111111111111111111112/);
  assert.doesNotMatch(calls[0].url, /\/execute/);
  assert.equal(outcome.card.verdict, 'allow');
  assert.equal(outcome.card.quote?.router, 'metis');
  assert.deepEqual(outcome.card.quote?.routeLabels, ['Meteora DLMM']);
  // The limit and the version come from the locked config
  // (the temp repo root has no config file, so the compiled
  // defaults apply: d1-v2 limits, p2-v2/d1-v2 version).
  assert.equal(outcome.record.priceImpactLimitPct, 2);
  assert.equal(outcome.record.configVersion, 'p3-v1/d1-v2');
  // The live API sends priceImpactPct as a string — the service
  // parses it to a number (live 2026-12-05: a number-only check
  // silently dropped it and blocked every decision).
  assert.ok(outcome.card.quote?.priceImpactPct !== null && Math.abs((outcome.card.quote?.priceImpactPct ?? 0) - -0.010876562218546947) < 1e-12);
  // No keypair configured: the proof stays pending, the card says so, nothing crashes.
  assert.equal(outcome.card.proofStatus, 'pending');
  assert.equal(outcome.card.devnetHash, null);
  assert.equal(outcome.card.explorerUrl, null);
  assert.match(outcome.card.note, /Devnet proof pending/);
  // The record is stored locally and its hash matches the stored content.
  const { recordHash, memoTx, proofStatus, ...content } = outcome.record;
  assert.equal(hashDecisionRecord(content as DecisionRecord), recordHash);
  assert.equal(memoTx, null);
  assert.equal(proofStatus, 'pending');
  const file = fs.readdirSync(path.join(stateDir, 'decision-records'));
  assert.equal(file.length, 1);
});

test('DecisionService: a non-numeric priceImpactPct is treated as missing — the decision blocks', async () => {
  const stateDir = tmpDir('lt-decision-state-');
  const calls: FetchCall[] = [];
  const svc = service(stateDir, fakeFetch(jupiterQuoteResponse({ priceImpactPct: 'n/a' }), calls));
  const outcome = await svc.decide({
    dangers: [],
    mint: 'BB84mint11111111111111111111111111111111',
    opportunityConfidence: 75,
    opportunityScore: 70.8,
    preset: 'balanced',
    presetVerdict: { reason: 'Safety 80 >= 70, Opportunity 70.8 >= 60', verdict: 'pass' },
    safetyConfidence: 50,
    safetyScore: 80,
    symbol: 'BB84',
  });
  assert.equal(outcome.card.verdict, 'block');
  assert.equal(outcome.card.quote?.priceImpactPct, null);
  assert.ok(outcome.card.reason.includes('no price impact'));
});

test('DecisionService: a failed quote blocks with the reason, and still stores the record', async () => {
  const stateDir = tmpDir('lt-decision-state-');
  const calls: FetchCall[] = [];
  const svc = service(stateDir, fakeFetch({}, calls, 400));
  const outcome = await svc.decide({
    dangers: [],
    mint: 'BB84mint11111111111111111111111111111111',
    opportunityConfidence: 75,
    opportunityScore: 70.8,
    preset: 'balanced',
    presetVerdict: { reason: 'Safety 80 >= 70, Opportunity 70.8 >= 60', verdict: 'pass' },
    safetyConfidence: 50,
    safetyScore: 80,
    symbol: 'BB84',
  });
  assert.equal(outcome.card.verdict, 'block');
  assert.ok(outcome.card.reason.includes('quote unavailable'));
  assert.equal(outcome.card.quote, null);
  assert.equal(outcome.record.quote, null);
  assert.equal(calls.length, 1);
});

test('DecisionService: low confidence on a Demo key -> Not enough data card with the missing parts and the Demo note', async () => {
  const stateDir = tmpDir('lt-decision-state-');
  const calls: FetchCall[] = [];
  const svc = service(stateDir, fakeFetch(jupiterQuoteResponse(), calls));
  const outcome = await svc.decide({
    coinGeckoTier: 'demo',
    dangers: [],
    mint: 'BB84mint11111111111111111111111111111111',
    notChecked: ['holder concentration', 'holder growth'],
    opportunityConfidence: 30,
    opportunityScore: 90.2,
    preset: 'balanced',
    presetVerdict: { reason: 'Safety 100 >= 70, Opportunity 90.2 >= 60', verdict: 'pass' },
    safetyConfidence: 45,
    safetyScore: 100,
    scoring: 'light',
    symbol: 'BB84',
  });
  assert.equal(outcome.card.verdict, 'not_enough_data');
  assert.equal(outcome.record.verdict, 'not_enough_data');
  assert.match(outcome.card.note, /Guardian cannot decide on balanced/);
  assert.match(outcome.card.note, /Not checked: holder concentration, holder growth/);
  assert.match(outcome.card.note, /Demo key: holder data unavailable\. Use an Analyst key for full checks\./);
  assert.match(outcome.card.reason, /Not enough data to decide/);
  // The record is stored (proof pending — no keypair in the test).
  assert.equal(outcome.card.proofStatus, 'pending');
  assert.equal(outcome.record.configVersion, 'p3-v1/d1-v2');
});

test('DecisionService: an allow card shows each score with its confidence, never bare', async () => {
  const stateDir = tmpDir('lt-decision-state-');
  const calls: FetchCall[] = [];
  const svc = service(stateDir, fakeFetch(jupiterQuoteResponse(), calls));
  const outcome = await svc.decide({
    dangers: [],
    mint: 'BB84mint11111111111111111111111111111111',
    opportunityConfidence: 100,
    opportunityScore: 68.6,
    preset: 'balanced',
    presetVerdict: { reason: 'Safety 100 >= 70, Opportunity 68.6 >= 60', verdict: 'pass' },
    safetyConfidence: 83.3,
    safetyScore: 100,
    symbol: 'BB84',
  });
  assert.equal(outcome.card.verdict, 'allow');
  assert.match(outcome.card.note, /Safety 100 \(confidence 83\.3\), Opportunity 68\.6 \(confidence 100\)/);
});
