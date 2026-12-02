/**
 * Meme Radar history — Stage 1 tests (Gate 1, Part A).
 *
 * Covers: record validation (observation / score / cycle), the
 * complete/partial/failed status derivation + invariant, and the
 * payload-hash helpers. No filesystem, no lock, no radar — pure
 * in-memory validation. Uses node:test (repo harness).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  HISTORY_SCHEMA_VERSION,
  SCORER_VERSION,
  HISTORY_CHAIN_ID,
  EMPTY_HASH,
  sha256Hex,
  computePayloadHash,
  validateObservationRecord,
  validateScoreRecord,
  validateCycleRecord,
  validateHistoryRecord,
  deriveCycleStatus,
  checkCycleStatusInvariant,
} from '../src/intelligence/history';
import type { ObservationRecord, ScoreRecord, CycleRecord } from '../src/intelligence/history';

const STARTED_AT = '2026-12-02T10:00:00.000Z';
const OBSERVED_AT = '2026-12-02T10:01:30.000Z';
const GENERATED_AT = '2026-12-02T10:02:00.000Z';

function validFacts(): ObservationRecord['facts'] {
  return {
    priceUsd: 0.0012,
    marketCapUsd: 1200000,
    totalReserveUsd: 356576,
    volumeH24Usd: 10580000,
    top10SumPct: 18.8715,
    top1Pct: 4.4658,
    holderCount: 12000,
    holderTrend7dPct: 2.5,
    uniqueTradersH24: 12764,
    poolCreatedAt: '2026-10-07T00:00:00.000Z',
    poolCount: 3,
    mcLiqRatio: 3.36,
  };
}

function validObservation(mint = 'MintA111111111111111111111111111111111111111'): ObservationRecord {
  return {
    recordType: 'observation',
    schemaVersion: 1,
    runId: 'radar-2026-12-02T10:00:00.000Z-abcdef',
    chainId: 'solana',
    mint,
    startedAt: STARTED_AT,
    observedAt: OBSERVED_AT,
    facts: validFacts(),
    provenance: [
      { endpoint: '/onchain/networks/solana/trending_pools', fetchedAt: OBSERVED_AT, timeSource: 'receipt' },
      { endpoint: '/onchain/networks/solana/tokens/{addr}', fetchedAt: OBSERVED_AT, timeSource: 'receipt' },
    ],
  };
}

function validScore(mint = 'MintA111111111111111111111111111111111111111'): ScoreRecord {
  return {
    recordType: 'score',
    schemaVersion: 1,
    scorerVersion: SCORER_VERSION,
    runId: 'radar-2026-12-02T10:00:00.000Z-abcdef',
    chainId: 'solana',
    mint,
    startedAt: STARTED_AT,
    observedAt: OBSERVED_AT,
    symbol: 'SI',
    name: 'Test Token',
    lifecycle: 'MATURE',
    primaryPool: 'PoolA111111111111111111111111111111111111111',
    oldestPool: 'PoolA111111111111111111111111111111111111111',
    components: [
      { key: 'M', name: 'Momentum', weight: 15, status: 'COMPUTABLE', score: 85, band: 'M:both positive', missing: [] },
      { key: 'L', name: 'Liquidity Quality', weight: 20, status: 'COMPUTABLE', score: 70, band: 'L:reserve 200k', missing: [] },
      { key: 'O', name: 'Organic Activity', weight: 15, status: 'NOT_COMPUTABLE', score: null, band: null, missing: ['O:aggregation-undefined'] },
      { key: 'H', name: 'Holder Distribution', weight: 20, status: 'COMPUTABLE', score: 80, band: 'H:top10 18.9%', missing: [] },
      { key: 'D', name: 'Developer Risk', weight: 10, status: 'NOT_COMPUTABLE', score: null, band: null, missing: ['D:dev-unknown'] },
      { key: 'A', name: 'Trading Anomalies', weight: 10, status: 'NOT_COMPUTABLE', score: null, band: null, missing: ['A:wash-needs-trades'] },
    ],
    composite: 80.9,
    coveragePct: 61.1,
    scoreStatus: 'PROVISIONAL',
    confidencePct: 100,
    confidenceBand: 'FULL',
    advice: 'INVESTIGATE',
    flags: [],
    missing: ['O:aggregation-undefined', 'D:dev-unknown', 'A:wash-needs-trades'],
  };
}

const HASH_A = 'a'.repeat(64);

function validCycle(overrides: Partial<CycleRecord> = {}): CycleRecord {
  return {
    recordType: 'cycle',
    schemaVersion: 1,
    runId: 'radar-2026-12-02T10:00:00.000Z-abcdef',
    chainId: 'solana',
    startedAt: STARTED_AT,
    generatedAt: GENERATED_AT,
    status: 'complete',
    scoredMints: ['MintA111111111111111111111111111111111111111'],
    orphanMints: [],
    failedMints: [],
    errors: [],
    expectedRecordCount: 2,
    payloadHash: HASH_A,
    screenedOut: [{ mint: 'MintX111111111111111111111111111111111111111', reasons: ['pool age > 90d'] }],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

describe('payload hash', () => {
  it('sha256 of the empty string is the known empty hash', () => {
    assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(EMPTY_HASH, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('sha256 of a known input matches the known digest', () => {
    assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('computePayloadHash joins row bytes in order (order matters)', () => {
    const rows = ['{"a":1}\n', '{"b":2}\n'];
    assert.equal(computePayloadHash(rows), sha256Hex('{"a":1}\n{"b":2}\n'));
    assert.notEqual(computePayloadHash(rows), computePayloadHash([rows[1], rows[0]]));
  });

  it('computePayloadHash of zero rows is the empty hash', () => {
    assert.equal(computePayloadHash([]), EMPTY_HASH);
  });
});

// ---------------------------------------------------------------------------
// Status derivation
// ---------------------------------------------------------------------------

describe('deriveCycleStatus', () => {
  it('pairs only, no failures -> complete', () => {
    assert.equal(deriveCycleStatus(['A', 'B'], [], [], []), 'complete');
  });

  it('all screened out (nothing appended, nothing failed) -> complete', () => {
    assert.equal(deriveCycleStatus([], [], [], []), 'complete');
  });

  it('pairs + failures -> partial', () => {
    assert.equal(deriveCycleStatus(['A'], [], ['B'], []), 'partial');
  });

  it('pairs + orphan -> partial', () => {
    assert.equal(deriveCycleStatus(['A'], ['B'], ['B'], []), 'partial');
  });

  it('orphans only (no pairs) -> partial, never failed', () => {
    assert.equal(deriveCycleStatus([], ['B'], ['B'], []), 'partial');
  });

  it('no records + failedMints -> failed', () => {
    assert.equal(deriveCycleStatus([], [], ['B'], []), 'failed');
  });

  it('no records + errors only -> failed', () => {
    assert.equal(deriveCycleStatus([], [], [], ['fetch-failed: timeout']), 'failed');
  });

  it('no records + failedMints + errors -> failed', () => {
    assert.equal(deriveCycleStatus([], [], ['B'], ['validation-failed: bad pool']), 'failed');
  });
});

// ---------------------------------------------------------------------------
// Status invariant
// ---------------------------------------------------------------------------

describe('checkCycleStatusInvariant', () => {
  it('valid complete cycle has no violations', () => {
    assert.deepEqual(checkCycleStatusInvariant(validCycle()), []);
  });

  it('valid complete cycle with all tokens screened out has no violations', () => {
    const c = validCycle({
      scoredMints: [],
      expectedRecordCount: 0,
      payloadHash: EMPTY_HASH,
      screenedOut: [{ mint: 'X', reasons: ['pool age > 90d'] }],
    });
    assert.deepEqual(checkCycleStatusInvariant(c), []);
  });

  it('valid partial cycle (pairs + failures) has no violations', () => {
    const c = validCycle({
      status: 'partial',
      scoredMints: ['A'],
      failedMints: ['B'],
      expectedRecordCount: 2,
    });
    assert.deepEqual(checkCycleStatusInvariant(c), []);
  });

  it('valid partial cycle (orphans only) has no violations', () => {
    const c = validCycle({
      status: 'partial',
      scoredMints: [],
      orphanMints: ['B'],
      failedMints: ['B'],
      expectedRecordCount: 1,
    });
    assert.deepEqual(checkCycleStatusInvariant(c), []);
  });

  it('valid partial cycle (pairs + orphan) has no violations', () => {
    const c = validCycle({
      status: 'partial',
      scoredMints: ['A'],
      orphanMints: ['B'],
      failedMints: ['B'],
      expectedRecordCount: 3,
    });
    assert.deepEqual(checkCycleStatusInvariant(c), []);
  });

  it('valid failed cycle (failedMints) has no violations', () => {
    const c = validCycle({
      status: 'failed',
      scoredMints: [],
      failedMints: ['B'],
      expectedRecordCount: 0,
      payloadHash: null,
    });
    assert.deepEqual(checkCycleStatusInvariant(c), []);
  });

  it('valid failed cycle (errors only) has no violations', () => {
    const c = validCycle({
      status: 'failed',
      scoredMints: [],
      failedMints: [],
      errors: ['fetch-failed: timeout'],
      expectedRecordCount: 0,
      payloadHash: null,
    });
    assert.deepEqual(checkCycleStatusInvariant(c), []);
  });

  it('complete with errors non-empty is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({ errors: ['fetch-failed: x'] }));
    assert.ok(v.some((m) => m.includes('complete requires errors empty')));
    assert.ok(v.some((m) => m.includes('status complete != derived partial')));
  });

  it('complete with failedMints non-empty is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({ failedMints: ['B'] }));
    assert.ok(v.some((m) => m.includes('complete requires failedMints empty')));
  });

  it('complete with payloadHash null is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({ payloadHash: null }));
    assert.ok(v.some((m) => m.includes('complete requires payloadHash non-null')));
  });

  it('partial with failedMints empty is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({ status: 'partial' }));
    assert.ok(v.some((m) => m.includes('partial requires failedMints non-empty')));
  });

  it('partial with neither scored nor orphans is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({
      status: 'partial', scoredMints: [], failedMints: ['B'], expectedRecordCount: 0, payloadHash: HASH_A,
    }));
    assert.ok(v.some((m) => m.includes('partial requires scoredMints or orphanMints non-empty')));
  });

  it('failed with orphanMints non-empty is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({
      status: 'failed', scoredMints: [], orphanMints: ['B'], failedMints: ['B'],
      expectedRecordCount: 1, payloadHash: HASH_A,
    }));
    assert.ok(v.some((m) => m.includes('failed requires orphanMints empty')));
  });

  it('failed with expectedRecordCount non-zero is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({
      status: 'failed', scoredMints: [], expectedRecordCount: 2, payloadHash: null,
    }));
    assert.ok(v.some((m) => m.includes('failed requires expectedRecordCount 0')));
  });

  it('failed with payloadHash non-null is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({
      status: 'failed', scoredMints: [], payloadHash: HASH_A, expectedRecordCount: 0,
    }));
    assert.ok(v.some((m) => m.includes('failed requires payloadHash null')));
  });

  it('failed with neither failedMints nor errors is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({
      status: 'failed', scoredMints: [], expectedRecordCount: 0, payloadHash: null,
    }));
    assert.ok(v.some((m) => m.includes('failed requires failedMints or errors non-empty')));
  });

  it('orphan not in failedMints is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({
      status: 'partial', scoredMints: ['A'], orphanMints: ['C'], failedMints: ['B'], expectedRecordCount: 3,
    }));
    assert.ok(v.some((m) => m.includes('orphanMint C is not in failedMints')));
  });

  it('scored mint also in failedMints is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({
      status: 'partial', scoredMints: ['B'], failedMints: ['B'], expectedRecordCount: 2,
    }));
    assert.ok(v.some((m) => m.includes('scoredMint B is also in failedMints')));
  });

  it('expectedRecordCount mismatch is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({ expectedRecordCount: 5 }));
    assert.ok(v.some((m) => m.includes('expectedRecordCount 5 != 2*1+0')));
  });

  it('duplicate mint inside a list is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({
      scoredMints: ['A', 'A'], expectedRecordCount: 4,
    }));
    assert.ok(v.some((m) => m.includes('scoredMints has duplicates')));
  });

  it('non-64-hex payloadHash is a violation', () => {
    const v = checkCycleStatusInvariant(validCycle({ payloadHash: 'xyz' }));
    assert.ok(v.some((m) => m.includes('payloadHash to be 64-hex')));
  });
});

// ---------------------------------------------------------------------------
// Observation record validation
// ---------------------------------------------------------------------------

describe('validateObservationRecord', () => {
  it('valid observation passes', () => {
    assert.equal(validateObservationRecord(validObservation()).ok, true);
  });

  it('null facts are accepted (unavailable, never 0)', () => {
    const o = validObservation();
    o.facts = {
      priceUsd: null, marketCapUsd: null, totalReserveUsd: null, volumeH24Usd: null,
      top10SumPct: null, top1Pct: null, holderCount: null, holderTrend7dPct: null,
      uniqueTradersH24: null, poolCreatedAt: null, poolCount: 0, mcLiqRatio: null,
    };
    assert.equal(validateObservationRecord(o).ok, true);
  });

  it('wrong recordType fails', () => {
    const o = { ...validObservation(), recordType: 'score' };
    assert.equal(validateObservationRecord(o).ok, false);
  });

  it('wrong schemaVersion fails', () => {
    const o = { ...validObservation(), schemaVersion: 2 };
    assert.equal(validateObservationRecord(o).ok, false);
  });

  it('wrong chainId fails', () => {
    const o = { ...validObservation(), chainId: 'ethereum' };
    assert.equal(validateObservationRecord(o).ok, false);
  });

  it('empty mint fails', () => {
    const o = { ...validObservation(), mint: '' };
    assert.equal(validateObservationRecord(o).ok, false);
  });

  it('non-ISO startedAt fails', () => {
    const o = { ...validObservation(), startedAt: 'not-a-date' };
    assert.equal(validateObservationRecord(o).ok, false);
  });

  it('non-ISO observedAt fails', () => {
    const o = { ...validObservation(), observedAt: 'yesterday' };
    assert.equal(validateObservationRecord(o).ok, false);
  });

  it('non-numeric fact fails', () => {
    const o = validObservation();
    (o.facts as unknown as Record<string, unknown>).priceUsd = 'high';
    assert.equal(validateObservationRecord(o).ok, false);
  });

  it('NaN fact fails', () => {
    const o = validObservation();
    o.facts.priceUsd = Number.NaN;
    assert.equal(validateObservationRecord(o).ok, false);
  });

  it('negative poolCount fails', () => {
    const o = validObservation();
    o.facts.poolCount = -1;
    assert.equal(validateObservationRecord(o).ok, false);
  });

  it('non-ISO poolCreatedAt fails', () => {
    const o = validObservation();
    o.facts.poolCreatedAt = 'soon';
    assert.equal(validateObservationRecord(o).ok, false);
  });

  it('provenance entry with bad timeSource fails', () => {
    const o = validObservation();
    (o.provenance[0] as unknown as Record<string, unknown>).timeSource = 'guess';
    assert.equal(validateObservationRecord(o).ok, false);
  });

  it('provenance entry with non-ISO fetchedAt fails', () => {
    const o = validObservation();
    o.provenance[0].fetchedAt = 'later';
    assert.equal(validateObservationRecord(o).ok, false);
  });

  it('missing facts fails', () => {
    const o = validObservation() as unknown as Record<string, unknown>;
    delete o.facts;
    assert.equal(validateObservationRecord(o).ok, false);
  });
});

// ---------------------------------------------------------------------------
// Score record validation
// ---------------------------------------------------------------------------

describe('validateScoreRecord', () => {
  it('valid score passes', () => {
    assert.equal(validateScoreRecord(validScore()).ok, true);
  });

  it('empty scorerVersion fails', () => {
    const s = { ...validScore(), scorerVersion: '' };
    assert.equal(validateScoreRecord(s).ok, false);
  });

  it('COMPUTABLE component with null score fails', () => {
    const s = validScore();
    s.components[0].score = null;
    assert.equal(validateScoreRecord(s).ok, false);
  });

  it('NOT_COMPUTABLE component with a numeric score fails', () => {
    const s = validScore();
    s.components[2].score = 50;
    assert.equal(validateScoreRecord(s).ok, false);
  });

  it('unknown component key fails', () => {
    const s = validScore();
    (s.components[0] as unknown as Record<string, unknown>).key = 'Z';
    assert.equal(validateScoreRecord(s).ok, false);
  });

  it('invalid advice fails', () => {
    const s = { ...validScore(), advice: 'BUY' };
    assert.equal(validateScoreRecord(s).ok, false);
  });

  it('invalid lifecycle fails', () => {
    const s = { ...validScore(), lifecycle: 'ANCIENT' };
    assert.equal(validateScoreRecord(s).ok, false);
  });

  it('composite out of range fails', () => {
    const s = { ...validScore(), composite: 101 };
    assert.equal(validateScoreRecord(s).ok, false);
  });

  it('coveragePct out of range fails', () => {
    const s = { ...validScore(), coveragePct: -1 };
    assert.equal(validateScoreRecord(s).ok, false);
  });

  it('invalid scoreStatus fails', () => {
    const s = { ...validScore(), scoreStatus: 'DRAFT' };
    assert.equal(validateScoreRecord(s).ok, false);
  });

  it('invalid confidenceBand fails', () => {
    const s = { ...validScore(), confidenceBand: 'HIGH' };
    assert.equal(validateScoreRecord(s).ok, false);
  });
});

// ---------------------------------------------------------------------------
// Cycle record validation
// ---------------------------------------------------------------------------

describe('validateCycleRecord', () => {
  it('valid complete cycle passes', () => {
    assert.equal(validateCycleRecord(validCycle()).ok, true);
  });

  it('valid partial cycle passes', () => {
    const c = validCycle({
      status: 'partial', scoredMints: ['A'], orphanMints: ['B'], failedMints: ['B'], expectedRecordCount: 3,
    });
    assert.equal(validateCycleRecord(c).ok, true);
  });

  it('valid failed cycle passes', () => {
    const c = validCycle({
      status: 'failed', scoredMints: [], failedMints: ['B'], expectedRecordCount: 0, payloadHash: null,
    });
    assert.equal(validateCycleRecord(c).ok, true);
  });

  it('cycle record whose status contradicts its fields fails', () => {
    const c = validCycle({ status: 'complete', failedMints: ['B'] });
    const res = validateCycleRecord(c);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('complete requires failedMints empty')));
  });

  it('non-64-hex payloadHash fails', () => {
    const c = validCycle({ payloadHash: 'not-a-hash' });
    assert.equal(validateCycleRecord(c).ok, false);
  });

  it('negative expectedRecordCount fails', () => {
    const c = validCycle({ expectedRecordCount: -1 });
    assert.equal(validateCycleRecord(c).ok, false);
  });

  it('screenedOut entry without reasons fails', () => {
    const c = validCycle({ screenedOut: [{ mint: 'X', reasons: 'old' } as unknown as { mint: string; reasons: string[] }] });
    assert.equal(validateCycleRecord(c).ok, false);
  });

  it('non-ISO generatedAt fails', () => {
    const c = validCycle({ generatedAt: 'never' });
    assert.equal(validateCycleRecord(c).ok, false);
  });
});

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

describe('validateHistoryRecord', () => {
  it('dispatches observation / score / cycle', () => {
    assert.equal(validateHistoryRecord(validObservation()).ok, true);
    assert.equal(validateHistoryRecord(validScore()).ok, true);
    assert.equal(validateHistoryRecord(validCycle()).ok, true);
  });

  it('unknown recordType fails (fail-closed)', () => {
    assert.equal(validateHistoryRecord({ recordType: 'mystery' }).ok, false);
  });

  it('non-object fails', () => {
    assert.equal(validateHistoryRecord('nope').ok, false);
    assert.equal(validateHistoryRecord(null).ok, false);
    assert.equal(validateHistoryRecord([]).ok, false);
  });

  it('schema version constants are as designed', () => {
    assert.equal(HISTORY_SCHEMA_VERSION, 1);
    assert.equal(SCORER_VERSION, 'tahap2-s8-v0');
    assert.equal(HISTORY_CHAIN_ID, 'solana');
  });
});
