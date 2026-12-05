/**
 * P4 — devnet memo transport: keypair loading, memo broadcast,
 * the pending-memo queue, and the flag-log anchor. All chain
 * access is a fake connection (no devnet, no real keypair file in
 * the repo). The one real keypair here is generated in a temp dir
 * OUTSIDE the fake repo root, and its secret is asserted to never
 * appear in any stored record.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import bs58 from 'bs58';
import { Connection, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import {
  anchorFlagLog,
  appendDecisionRecord,
  appendFlagAnchor,
  drainPendingDecisionMemos,
  loadDevnetKeypair,
  markDecisionAnchored,
  readFlagTipHash,
  readPendingDecisionRecords,
  sendMemo,
  waitForMemoConfirmation,
  type FlagAnchorRow,
} from '../src/decision/memo';
import { MEMO_PROGRAM_ID, hashDecisionRecord, type DecisionRecord, type StoredDecisionRecord } from '../src/decision/decision';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function storedRecord(overrides: Partial<DecisionRecord> = {}): StoredDecisionRecord {
  const record: DecisionRecord = {
    configVersion: 'p2-v2/d1-v2',
    decidedAt: '2026-12-05T04:00:00.000Z',
    mint: 'BB84mint11111111111111111111111111111111',
    opportunityConfidence: 75,
    opportunityScore: 70.8,
    preset: 'balanced',
    priceImpactLimitPct: 2,
    quote: null,
    reasons: [],
    recordType: 'decision',
    safetyConfidence: 50,
    safetyScore: 80,
    schemaVersion: 1,
    symbol: 'BB84',
    verdict: 'block',
    ...overrides,
  };
  return { ...record, memoTx: null, proofStatus: 'pending', recordHash: hashDecisionRecord(record) };
}

/** A fake devnet connection: records every memo tx it is asked to send, never touches a network — and deliberately has NO confirmTransaction method, so any websocket-based confirmation path fails loudly. Confirmation is HTTP polling via getSignatureStatuses. */
class FakeConnection {
  public sent: Buffer[] = [];
  public balanceLamports: number;
  public statusCalls = 0;
  private sigCounter = 0;
  /** Statuses returned in order by getSignatureStatuses; null = not yet known. Defaults to confirmed at once. */
  public statuses: ({ confirmationStatus: string; err: unknown } | null)[] = [{ confirmationStatus: 'confirmed', err: null }];

  constructor(balanceLamports: number) {
    this.balanceLamports = balanceLamports;
  }

  async getBalance(): Promise<number> {
    return this.balanceLamports;
  }

  async getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    return { blockhash: bs58.encode(Buffer.alloc(32, 7)), lastValidBlockHeight: 100 };
  }

  async sendRawTransaction(serialized: Uint8Array): Promise<string> {
    this.sent.push(Buffer.from(serialized));
    this.sigCounter += 1;
    return `sig-test-${this.sigCounter}`;
  }

  async getSignatureStatuses(): Promise<{ value: ({ confirmationStatus: string; err: unknown } | null)[] }> {
    const i = Math.min(this.statusCalls, this.statuses.length - 1);
    this.statusCalls += 1;
    return { value: [this.statuses[i]] };
  }
}

function asConnection(fake: FakeConnection): Connection {
  return fake as unknown as Connection;
}

test('loadDevnetKeypair: loads a valid 64-byte keypair file outside the repo and returns its public key', () => {
  const repoRoot = tmpDir('lt-memo-repo-');
  const outside = tmpDir('lt-memo-keys-');
  const kp = Keypair.generate();
  const file = path.join(outside, 'devnet-keypair.json');
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  const loaded = loadDevnetKeypair(file, repoRoot);
  assert.equal(loaded.publicKey.toBase58(), kp.publicKey.toBase58());
});

test('loadDevnetKeypair: refuses a keypair path inside the repo', () => {
  const repoRoot = tmpDir('lt-memo-repo-');
  const inside = path.join(repoRoot, 'devnet-keypair.json');
  fs.writeFileSync(inside, JSON.stringify(Array.from(Keypair.generate().secretKey)));
  assert.throws(() => loadDevnetKeypair(inside, repoRoot), /inside the repo/);
  assert.throws(() => loadDevnetKeypair(path.join(repoRoot, 'sub', 'k.json'), repoRoot), /inside the repo/);
});

test('loadDevnetKeypair: refuses an unset path, a missing file, bad JSON, and a non-64-byte secret', () => {
  const repoRoot = tmpDir('lt-memo-repo-');
  assert.throws(() => loadDevnetKeypair(undefined, repoRoot), /not set/);
  assert.throws(() => loadDevnetKeypair('', repoRoot), /not set/);
  assert.throws(() => loadDevnetKeypair(path.join(repoRoot, '..', 'nope.json'), repoRoot), /cannot read/);
  const bad = path.join(tmpDir('lt-memo-keys-'), 'bad.json');
  fs.writeFileSync(bad, 'not json');
  assert.throws(() => loadDevnetKeypair(bad, repoRoot), /not valid JSON/);
  const short = path.join(tmpDir('lt-memo-keys-'), 'short.json');
  fs.writeFileSync(short, JSON.stringify(Array.from(Keypair.generate().secretKey.slice(0, 32))));
  assert.throws(() => loadDevnetKeypair(short, repoRoot), /64 bytes/);
});

test('sendMemo: confirms over HTTP polling and never touches websockets — the fake connection has no confirmTransaction at all', async () => {
  const fake = new FakeConnection(1_000_000);
  assert.equal('confirmTransaction' in fake, false);
  const sig = await sendMemo(asConnection(fake), Keypair.generate(), 'guardian-decision abc123');
  assert.equal(sig, 'sig-test-1');
  assert.equal(fake.statusCalls, 1, 'one HTTP status poll confirms it');
});

test('waitForMemoConfirmation: polls until the tx is confirmed, throws when rejected, throws on timeout', async () => {
  const slow = new FakeConnection(1_000_000);
  slow.statuses = [null, null, { confirmationStatus: 'confirmed', err: null }];
  await waitForMemoConfirmation(asConnection(slow), 'sig-test-1', 5000, 1);
  assert.equal(slow.statusCalls, 3);
  const bad = new FakeConnection(1_000_000);
  bad.statuses = [{ confirmationStatus: 'processed', err: { InstructionError: [0, 'InvalidAccountData'] } }];
  await assert.rejects(waitForMemoConfirmation(asConnection(bad), 'sig-test-1', 5000, 1), /rejected/);
  const never = new FakeConnection(1_000_000);
  never.statuses = [null];
  await assert.rejects(waitForMemoConfirmation(asConnection(never), 'sig-test-1', 30, 5), /timed out/);
});

test('sendMemo: exactly one Memo instruction, no transfers, fee payer is the devnet wallet', async () => {
  const fake = new FakeConnection(1_000_000);
  const kp = Keypair.generate();
  const sig = await sendMemo(asConnection(fake), kp, 'guardian-decision abc123');
  assert.equal(sig, 'sig-test-1');
  assert.equal(fake.sent.length, 1);
  const tx = VersionedTransaction.deserialize(fake.sent[0]);
  assert.equal(tx.message.compiledInstructions.length, 1);
  const ix = tx.message.compiledInstructions[0];
  assert.equal(new PublicKey(tx.message.staticAccountKeys[ix.programIdIndex]).toBase58(), MEMO_PROGRAM_ID);
  // The instruction data is the memo text, carried in the serialized message.
  const messageBytes = Buffer.from(tx.message.serialize());
  assert.ok(messageBytes.includes(Buffer.from('guardian-decision abc123', 'utf-8')), 'the memo text is in the transaction');
  assert.equal(tx.message.staticAccountKeys[0].toBase58(), kp.publicKey.toBase58());
});

test('queue: an unfunded wallet sends nothing; a funded wallet drains oldest-first and marks records anchored', async () => {
  const stateDir = tmpDir('lt-memo-state-');
  const kp = Keypair.generate();
  // decidedAt is now (the read window is today + yesterday, UTC —
  // a fixed future timestamp would land the rows in a file the
  // reader never looks at, the same UTC-day convention as the
  // flag log).
  const now = new Date();
  const r1 = storedRecord({ decidedAt: now.toISOString() });
  const r2 = storedRecord({ decidedAt: new Date(now.getTime() + 1000).toISOString(), symbol: 'QI' });
  appendDecisionRecord(stateDir, r1);
  appendDecisionRecord(stateDir, r2);
  const broke = new FakeConnection(0);
  const none = await drainPendingDecisionMemos(asConnection(broke), kp, stateDir);
  assert.deepEqual(none.sent, []);
  assert.equal(none.remaining, 2);
  assert.equal(broke.sent.length, 0);
  const funded = new FakeConnection(1_000_000);
  const done = await drainPendingDecisionMemos(asConnection(funded), kp, stateDir);
  assert.equal(done.sent.length, 2);
  assert.equal(done.sent[0].recordHash, r1.recordHash, 'oldest first');
  assert.equal(done.sent[1].recordHash, r2.recordHash);
  assert.equal(done.remaining, 0);
  assert.equal(readPendingDecisionRecords(stateDir).length, 0);
  // The stored lines now carry the tx signatures; the record
  // content and hash are unchanged (the on-chain hash still matches).
  const dayFile = path.join(stateDir, 'decision-records', `${now.toISOString().slice(0, 10)}.jsonl`);
  const rows = fs.readFileSync(dayFile, 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as StoredDecisionRecord);
  assert.equal(rows[0].proofStatus, 'anchored');
  assert.equal(rows[0].memoTx, 'sig-test-1');
  assert.equal(rows[0].recordHash, r1.recordHash);
  assert.equal(rows[1].memoTx, 'sig-test-2');
  assert.ok(markDecisionAnchored(stateDir, r1.recordHash, 'sig-test-1') === false, 'an anchored record is not re-marked');
});

test('queue: a record never contains key material — the secret key bytes appear nowhere in the stored file', async () => {
  const stateDir = tmpDir('lt-memo-state-');
  const repoRoot = tmpDir('lt-memo-repo-');
  const outside = tmpDir('lt-memo-keys-');
  const kp = Keypair.generate();
  const file = path.join(outside, 'devnet-keypair.json');
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  const loaded = loadDevnetKeypair(file, repoRoot);
  assert.equal(loaded.publicKey.toBase58(), kp.publicKey.toBase58());
  const record = storedRecord();
  appendDecisionRecord(stateDir, record);
  const stored = fs.readFileSync(path.join(stateDir, 'decision-records', '2026-12-05.jsonl'), 'utf-8');
  const secretB58 = bs58.encode(kp.secretKey);
  assert.ok(!stored.includes(secretB58), 'base58 secret must never appear in a stored record');
  assert.ok(!stored.includes(JSON.stringify(Array.from(kp.secretKey.slice(0, 8))).slice(1, -1)), 'secret key bytes must never appear in a stored record');
});

test('anchor: readFlagTipHash returns the last flag row hash; anchorFlagLog queues when unfunded and anchors when funded', async () => {
  const stateDir = tmpDir('lt-memo-state-');
  const flagsDir = path.join(stateDir, 'flags');
  fs.mkdirSync(flagsDir, { recursive: true });
  fs.writeFileSync(
    path.join(flagsDir, '2026-12-04.jsonl'),
    [
      JSON.stringify({ hash: 'aaa111', prevHash: '', ts: '2026-12-04T20:00:00.000Z' }),
      JSON.stringify({ hash: 'bbb222', prevHash: 'aaa111', ts: '2026-12-04T21:00:00.000Z' }),
    ].join('\n') + '\n',
  );
  assert.equal(readFlagTipHash(stateDir, new Date('2026-12-05T04:00:00.000Z')), 'bbb222');
  const kp = Keypair.generate();
  // Unfunded: the anchor row is stored pending, nothing is sent.
  const broke = new FakeConnection(0);
  const queued = await anchorFlagLog(asConnection(broke), kp, stateDir, new Date('2026-12-05T04:30:00.000Z'));
  assert.ok(queued.row !== null);
  assert.equal(queued.row?.tipHash, 'bbb222');
  assert.equal(queued.row?.proofStatus, 'pending');
  assert.equal(queued.row?.memoTx, null);
  assert.equal(queued.sent, 0);
  assert.equal(queued.remaining, 1);
  // Funded: the same tip anchors, and the memo text names it.
  const funded = new FakeConnection(1_000_000);
  const done = await anchorFlagLog(asConnection(funded), kp, stateDir, new Date('2026-12-05T05:30:00.000Z'));
  assert.equal(done.row?.proofStatus, 'anchored');
  assert.ok(done.row?.memoTx?.startsWith('sig-test-'));
  assert.equal(done.sent, 2, 'the queued anchor and the new one both send');
  assert.equal(done.remaining, 0);
  const memoTexts = funded.sent.map((buf) => {
    const tx = VersionedTransaction.deserialize(buf);
    return tx.message.serialize().toString('utf-8');
  });
  assert.ok(memoTexts.some((t) => t.includes('guardian-flag-anchor bbb222')));
  // The anchor rows live in their own day file, with the tip hash recorded.
  const anchorFile = path.join(stateDir, 'flag-anchors', '2026-12-05.jsonl');
  const rows = fs.readFileSync(anchorFile, 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as FlagAnchorRow);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.tipHash === 'bbb222' && r.proofStatus === 'anchored'));
});

test('anchor: an empty flag log anchors nothing', async () => {
  const stateDir = tmpDir('lt-memo-state-');
  const fake = new FakeConnection(1_000_000);
  const out = await anchorFlagLog(asConnection(fake), Keypair.generate(), stateDir, new Date('2026-12-05T04:30:00.000Z'));
  assert.equal(out.row, null);
  assert.equal(out.sent, 0);
  assert.equal(fake.sent.length, 0);
});

test('anchor: appendFlagAnchor stores the row for the "How we measure" docs', () => {
  const stateDir = tmpDir('lt-memo-state-');
  appendFlagAnchor(stateDir, {
    anchoredAt: '2026-12-05T04:30:00.000Z',
    memoTx: 'sig-test-9',
    proofStatus: 'anchored',
    recordType: 'flag-anchor',
    schemaVersion: 1,
    tipHash: 'ccc333',
  });
  const rows = fs.readFileSync(path.join(stateDir, 'flag-anchors', '2026-12-05.jsonl'), 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as FlagAnchorRow);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tipHash, 'ccc333');
});
