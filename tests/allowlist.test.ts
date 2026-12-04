/**
 * Guardian AI v2 — Allowlist v1 tests (P0 Stage A1, D30).
 *
 * Baseline: Technical Specification v1.4 §3.2 (AD-31) and P0
 * Implementation Plan v1.1 (Stage A1, G-1).
 *
 * Proven here:
 * - All 18 allowlist IDs + the 2 token program IDs base58-decode to
 *   exactly 32 bytes (programmatic check, not a hard-coded count).
 * - The invalid alleged Raydium CLMM pre-upgrade ID removed in v1.4
 *   (D29) is absent from the data (regression test).
 * - D30 validation fails closed: an invalid entry throws an
 *   AnalysisError that names the program and the offending value.
 * - Cluster keying: entries match only on their listed cluster(s).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import {
  ALLOWLIST_V1,
  ALLOWLIST_VERSION,
  getAllowlist,
  isAllowlisted,
  REMOVED_V13_CLMM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  validateAllowlistEntries,
  type AllowlistEntry,
} from '../src/analysis/allowlist';
import { AnalysisError } from '../src/analysis/types';

test('allowlist: Allowlist v1 has exactly 18 entries', () => {
  assert.equal(ALLOWLIST_VERSION, 1);
  assert.equal(ALLOWLIST_V1.length, 18);
});

test('allowlist: all 18 program IDs decode to exactly 32 bytes', () => {
  for (const entry of ALLOWLIST_V1) {
    const decoded = bs58.decode(entry.programId);
    assert.equal(
      decoded.length,
      32,
      `entry "${entry.name}" (${entry.programId}) must decode to 32 bytes, got ${decoded.length}`,
    );
  }
});

test('allowlist: both token program IDs decode to exactly 32 bytes', () => {
  for (const [label, id] of [
    ['SPL Token', TOKEN_PROGRAM_ID],
    ['Token-2022', TOKEN_2022_PROGRAM_ID],
  ] as const) {
    assert.equal(bs58.decode(id).length, 32, `${label} program ID must decode to 32 bytes`);
  }
});

test('allowlist: the removed v1.3 alleged CLMM ID is absent (D29 regression)', () => {
  assert.equal(ALLOWLIST_V1.length, 18);
  assert.ok(
    !ALLOWLIST_V1.some((entry) => entry.programId === REMOVED_V13_CLMM_ID),
    'the invalid alleged pre-upgrade CLMM ID must not be in Allowlist v1',
  );
  const joined = ALLOWLIST_V1.map((entry) => entry.programId).join(',');
  assert.equal(joined.includes(REMOVED_V13_CLMM_ID), false);
  // The removed value itself is invalid (42 chars, 31 bytes) — it
  // must fail D30 validation if anyone tries to add it back.
  assert.equal(bs58.decode(REMOVED_V13_CLMM_ID).length, 31);
});

test('allowlist: D30 validation fails closed on a 31-byte entry, naming program and value', () => {
  const bad: AllowlistEntry = {
    name: 'Fake AMM (regression)',
    type: 'AMM',
    clusters: ['mainnet-beta'],
    programId: REMOVED_V13_CLMM_ID,
    source: 'test only',
  };
  assert.throws(
    () => validateAllowlistEntries([bad]),
    (err: unknown) => {
      assert.ok(err instanceof AnalysisError);
      assert.equal(err.code, 'INVALID_ALLOWLIST_ENTRY');
      assert.match(err.message, /Fake AMM \(regression\)/);
      assert.match(err.message, /31 bytes/);
      assert.ok(err.message.includes(REMOVED_V13_CLMM_ID));
      return true;
    },
  );
});

test('allowlist: D30 validation fails closed on a non-base58 value', () => {
  const bad: AllowlistEntry = {
    name: 'Fake AMM (non-base58)',
    type: 'AMM',
    clusters: ['mainnet-beta'],
    programId: 'not base58!!',
    source: 'test only',
  };
  assert.throws(
    () => validateAllowlistEntries([bad]),
    (err: unknown) => {
      assert.ok(err instanceof AnalysisError);
      assert.equal(err.code, 'INVALID_ALLOWLIST_ENTRY');
      assert.match(err.message, /not valid base58/);
      return true;
    },
  );
});

test('allowlist: the built-in data passes D30 validation', () => {
  assert.doesNotThrow(() => validateAllowlistEntries(ALLOWLIST_V1));
});

test('allowlist: cluster keying — 13 entries per cluster, 18 distinct total', () => {
  const mainnet = getAllowlist('mainnet-beta');
  const devnet = getAllowlist('devnet');
  assert.equal(mainnet.length, 13);
  assert.equal(devnet.length, 13);
  const distinct = new Set([...mainnet, ...devnet].map((entry) => entry.programId));
  assert.equal(distinct.size, 18);
  // Every entry's clusters list matches the cluster it appears in.
  for (const entry of mainnet) assert.ok(entry.clusters.includes('mainnet-beta'));
  for (const entry of devnet) assert.ok(entry.clusters.includes('devnet'));
});

test('allowlist: isAllowlisted respects cluster keying and rejects unknowns', () => {
  const mainnetAmm = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8'; // Raydium AMM v4, mainnet only
  assert.equal(isAllowlisted(mainnetAmm, 'mainnet-beta'), true);
  assert.equal(isAllowlisted(mainnetAmm, 'devnet'), false);
  const both = 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc'; // Orca Whirlpool, both clusters
  assert.equal(isAllowlisted(both, 'mainnet-beta'), true);
  assert.equal(isAllowlisted(both, 'devnet'), true);
  // A random valid public key is not allowlisted anywhere.
  const unknown = Keypair.generate().publicKey.toBase58();
  assert.equal(isAllowlisted(unknown, 'mainnet-beta'), false);
  assert.equal(isAllowlisted(unknown, 'devnet'), false);
});
