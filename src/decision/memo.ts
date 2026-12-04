/**
 * P4 — devnet memo transport: keypair loading, memo broadcast,
 * the pending-memo queue, and the hourly flag-log anchor.
 *
 * Safety rules (never relaxed):
 * - The keypair file lives OUTSIDE the repo; the loader refuses
 *   any path inside the repo root, and refuses a missing or
 *   malformed file. The secret is never logged, printed, or put
 *   in any record — only the public key leaves this module.
 * - Only hash memos are ever sent: `guardian-decision <sha256>`
 *   or `guardian-flag-anchor <sha256>`. No funds ever move: a
 *   memo tx carries one Memo instruction and nothing else; its
 *   only cost is the ~5,000-lamport network fee.
 * - A memo is 'anchored' only after the tx is CONFIRMED on
 *   devnet. Until then the record stays 'pending' in the local
 *   file — that file IS the queue, drained oldest-first whenever
 *   a funded keypair is available.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import { MEMO_PROGRAM_ID, memoMessageForAnchor, memoMessageForDecision, type StoredDecisionRecord } from './decision';

/** A memo tx costs ~5,000 lamports; require twice that before attempting, so a send never strands the wallet at zero. */
export const MIN_BALANCE_LAMPORTS = 10_000;

/** Day file for decision records: state/decision-records/YYYY-MM-DD.jsonl (UTC day, same convention as the flag log). */
export function decisionDayFile(stateDir: string, day: string): string {
  return path.join(stateDir, 'decision-records', `${day}.jsonl`);
}

/** Day file for flag anchors: state/flag-anchors/YYYY-MM-DD.jsonl. */
export function anchorDayFile(stateDir: string, day: string): string {
  return path.join(stateDir, 'flag-anchors', `${day}.jsonl`);
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function readJsonlFile<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as T);
}

/**
 * Load the devnet keypair from its file. The path must come from
 * the DEVNET_KEYPAIR_PATH env var (set in .env, outside the repo).
 * Refuses: an unset/empty path, a path inside the repo root, a
 * missing file, a file that is not a 64-byte secret-key array.
 * Returns the Keypair; the secret bytes never leave this function
 * except inside the Keypair object itself.
 */
export function loadDevnetKeypair(keypairPath: string | undefined, repoRoot: string): Keypair {
  if (keypairPath === undefined || keypairPath.trim() === '') {
    throw new Error('loadDevnetKeypair: DEVNET_KEYPAIR_PATH is not set (set it in .env to the keypair file outside the repo)');
  }
  const resolved = path.resolve(keypairPath);
  const root = path.resolve(repoRoot);
  if (resolved === root || resolved.startsWith(root + path.sep)) {
    throw new Error(`loadDevnetKeypair: keypair path ${resolved} is inside the repo (${root}) — the keypair must live outside the repo`);
  }
  let raw: string;
  try {
    raw = fs.readFileSync(resolved, 'utf-8');
  } catch {
    throw new Error(`loadDevnetKeypair: cannot read keypair file at ${resolved}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('loadDevnetKeypair: keypair file is not valid JSON');
  }
  if (!Array.isArray(parsed) || parsed.length !== 64 || !parsed.every((n) => typeof n === 'number' && n >= 0 && n <= 255)) {
    throw new Error('loadDevnetKeypair: keypair file must be a JSON array of 64 bytes (Solana CLI keypair format)');
  }
  return Keypair.fromSecretKey(Uint8Array.from(parsed));
}

/** Devnet balance of a public key, in lamports. */
export async function getDevnetBalance(connection: Connection, publicKey: PublicKey): Promise<number> {
  return connection.getBalance(publicKey, 'confirmed');
}

/**
 * Wait for a signature to confirm WITHOUT websockets. The stock
 * confirmTransaction() subscribes over wss, and this VM's egress
 * breaks wss (TLS "wrong version number" — live 2026-12-05: a
 * memo tx landed on devnet and was confirmed, but
 * confirmTransaction hung in a reconnect loop for 3+ minutes
 * while the tx was already on-chain, and the caller never
 * returned). Poll getSignatureStatuses over plain HTTPS instead.
 * Throws when the tx is rejected on-chain, or when the timeout
 * elapses without a confirmed/finalized status.
 */
export async function waitForMemoConfirmation(
  connection: Connection,
  signature: string,
  timeoutMs = 60_000,
  pollMs = 1000,
): Promise<void> {
  const started = Date.now();
  for (;;) {
    const { value } = await connection.getSignatureStatuses([signature]);
    const status = value[0];
    if (status !== null && status !== undefined) {
      if (status.err !== null && status.err !== undefined) {
        throw new Error(`sendMemo: devnet rejected the memo tx: ${JSON.stringify(status.err)}`);
      }
      if (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized') return;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error('sendMemo: timed out waiting for devnet confirmation');
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * Send one hash memo to devnet. Builds a transaction with a
 * SINGLE Memo instruction (no transfers, no other instructions),
 * signs with the devnet keypair, sends, and waits for
 * confirmation (HTTP polling — see waitForMemoConfirmation).
 * Returns the transaction signature. Throws on any failure —
 * the caller keeps the record 'pending' and retries later; a
 * failed broadcast is never reported as anchored.
 */
export async function sendMemo(
  connection: Connection,
  keypair: Keypair,
  message: string,
  confirmTimeoutMs = 60_000,
): Promise<string> {
  const instruction = new TransactionInstruction({
    data: Buffer.from(message, 'utf-8'),
    keys: [],
    programId: new PublicKey(MEMO_PROGRAM_ID),
  });
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  const tx = new Transaction({ blockhash, feePayer: keypair.publicKey, lastValidBlockHeight });
  tx.add(instruction);
  tx.sign(keypair);
  const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  await waitForMemoConfirmation(connection, signature, confirmTimeoutMs);
  return signature;
}

/** Append a stored decision record to its day file. */
export function appendDecisionRecord(stateDir: string, record: StoredDecisionRecord): void {
  const file = decisionDayFile(stateDir, utcDay(new Date(record.decidedAt)));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf-8');
}

/** All stored decision records from the last two UTC days (today + yesterday), in file order. */
export function readRecentDecisionRecords(stateDir: string, now: Date = new Date()): StoredDecisionRecord[] {
  const days = [utcDay(now), utcDay(new Date(now.getTime() - 24 * 60 * 60 * 1000))];
  const out: StoredDecisionRecord[] = [];
  for (const day of days) out.push(...readJsonlFile<StoredDecisionRecord>(decisionDayFile(stateDir, day)));
  return out;
}

/** Records still waiting for their memo (the queue), oldest first. */
export function readPendingDecisionRecords(stateDir: string, now: Date = new Date()): StoredDecisionRecord[] {
  return readRecentDecisionRecords(stateDir, now).filter((r) => r.proofStatus === 'pending');
}

/**
 * Mark a record anchored: rewrite its line in its day file with
 * proofStatus 'anchored' and the memo tx signature. The record
 * content and recordHash are NOT changed — the on-chain hash
 * still matches the stored record byte for byte.
 */
export function markDecisionAnchored(stateDir: string, recordHash: string, memoTx: string): boolean {
  const days = [utcDay(new Date()), utcDay(new Date(Date.now() - 24 * 60 * 60 * 1000))];
  for (const day of days) {
    const file = decisionDayFile(stateDir, day);
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, 'utf-8').split('\n');
    let changed = false;
    const next = lines.map((line) => {
      if (line.trim() === '') return line;
      const row = JSON.parse(line) as StoredDecisionRecord;
      if (row.recordHash === recordHash && row.proofStatus === 'pending') {
        changed = true;
        return JSON.stringify({ ...row, memoTx, proofStatus: 'anchored' });
      }
      return line;
    });
    if (changed) {
      fs.writeFileSync(file, next.join('\n'), 'utf-8');
      return true;
    }
  }
  return false;
}

/**
 * Drain the pending-memo queue, oldest first: for each pending
 * record, send its memo (if the balance allows) and mark it
 * anchored. Returns the memos sent (record hash + tx signature)
 * and how many remain. Never throws for an unfunded wallet — an
 * empty queue result is the normal "devnet proof pending" state,
 * not an error.
 */
export async function drainPendingDecisionMemos(
  connection: Connection,
  keypair: Keypair,
  stateDir: string,
): Promise<{ sent: { recordHash: string; memoTx: string }[]; remaining: number }> {
  const pending = readPendingDecisionRecords(stateDir);
  const sent: { recordHash: string; memoTx: string }[] = [];
  for (const record of pending) {
    const balance = await getDevnetBalance(connection, keypair.publicKey);
    if (balance < MIN_BALANCE_LAMPORTS) break;
    const signature = await sendMemo(connection, keypair, memoMessageForDecision(record.recordHash));
    markDecisionAnchored(stateDir, record.recordHash, signature);
    sent.push({ memoTx: signature, recordHash: record.recordHash });
  }
  return { sent, remaining: readPendingDecisionRecords(stateDir).length };
}

/** One flag-log anchor row, as stored locally. */
export interface FlagAnchorRow {
  schemaVersion: 1;
  recordType: 'flag-anchor';
  /** ISO time of the anchor. */
  anchoredAt: string;
  /** Tip hash of the flag-log hash chain at anchor time (last row's hash). */
  tipHash: string;
  proofStatus: 'anchored' | 'pending';
  memoTx: string | null;
}

/**
 * Tip hash of the flag-log hash chain: the `hash` of the last row
 * of the newest non-empty flag day file (today, else yesterday).
 * Null when the flag log is empty — there is nothing to anchor.
 */
export function readFlagTipHash(stateDir: string, now: Date = new Date()): string | null {
  const days = [utcDay(now), utcDay(new Date(now.getTime() - 24 * 60 * 60 * 1000))];
  for (const day of days) {
    const file = path.join(stateDir, 'flags', `${day}.jsonl`);
    if (!fs.existsSync(file)) continue;
    const rows = readJsonlFile<{ hash?: unknown }>(file);
    if (rows.length === 0) continue;
    const last = rows[rows.length - 1];
    if (typeof last.hash === 'string' && last.hash !== '') return last.hash;
  }
  return null;
}

/** Append an anchor row to its day file. */
export function appendFlagAnchor(stateDir: string, row: FlagAnchorRow): void {
  const file = anchorDayFile(stateDir, utcDay(new Date(row.anchoredAt)));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf-8');
}

/** Anchor rows still waiting for their memo, oldest first. */
export function readPendingFlagAnchors(stateDir: string, now: Date = new Date()): FlagAnchorRow[] {
  const days = [utcDay(now), utcDay(new Date(now.getTime() - 24 * 60 * 60 * 1000))];
  const out: FlagAnchorRow[] = [];
  for (const day of days) out.push(...readJsonlFile<FlagAnchorRow>(anchorDayFile(stateDir, day)));
  return out.filter((r) => r.proofStatus === 'pending');
}

/** Mark an anchor row anchored (same rewrite-one-line rule as decision records: content unchanged). */
export function markAnchorAnchored(stateDir: string, tipHash: string, anchoredAt: string, memoTx: string): boolean {
  const days = [utcDay(new Date(anchoredAt)), utcDay(new Date(new Date(anchoredAt).getTime() - 24 * 60 * 60 * 1000))];
  for (const day of days) {
    const file = anchorDayFile(stateDir, day);
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, 'utf-8').split('\n');
    let changed = false;
    const next = lines.map((line) => {
      if (line.trim() === '') return line;
      const row = JSON.parse(line) as FlagAnchorRow;
      if (row.tipHash === tipHash && row.anchoredAt === anchoredAt && row.proofStatus === 'pending') {
        changed = true;
        return JSON.stringify({ ...row, memoTx, proofStatus: 'anchored' });
      }
      return line;
    });
    if (changed) {
      fs.writeFileSync(file, next.join('\n'), 'utf-8');
      return true;
    }
  }
  return false;
}

/**
 * Anchor the flag log now: read the chain tip, append the anchor
 * row (pending), then try to send its memo — and drain any older
 * pending anchors first. Returns the row (anchored with its tx,
 * or pending when the wallet is unfunded / the keypair is absent).
 * Never throws for an unfunded wallet.
 */
export async function anchorFlagLog(
  connection: Connection,
  keypair: Keypair | null,
  stateDir: string,
  now: Date = new Date(),
): Promise<{ row: FlagAnchorRow | null; sent: number; remaining: number }> {
  const tipHash = readFlagTipHash(stateDir, now);
  if (tipHash === null) return { row: null, sent: 0, remaining: readPendingFlagAnchors(stateDir, now).length };
  const row: FlagAnchorRow = {
    anchoredAt: now.toISOString(),
    memoTx: null,
    proofStatus: 'pending',
    recordType: 'flag-anchor',
    schemaVersion: 1,
    tipHash,
  };
  appendFlagAnchor(stateDir, row);
  if (keypair === null) return { row, sent: 0, remaining: readPendingFlagAnchors(stateDir, now).length };
  let sent = 0;
  for (const pending of readPendingFlagAnchors(stateDir, now)) {
    const balance = await getDevnetBalance(connection, keypair.publicKey);
    if (balance < MIN_BALANCE_LAMPORTS) break;
    const signature = await sendMemo(connection, keypair, memoMessageForAnchor(pending.tipHash));
    markAnchorAnchored(stateDir, pending.tipHash, pending.anchoredAt, signature);
    sent += 1;
  }
  // Read the row back: it is anchored now (no longer in the
  // pending list), or still pending when the wallet ran out.
  const days = [utcDay(now), utcDay(new Date(now.getTime() - 24 * 60 * 60 * 1000))];
  for (const day of days) {
    const found = readJsonlFile<FlagAnchorRow>(anchorDayFile(stateDir, day)).find(
      (r) => r.tipHash === tipHash && r.anchoredAt === row.anchoredAt,
    );
    if (found !== undefined) {
      return { row: found, sent, remaining: readPendingFlagAnchors(stateDir, now).length };
    }
  }
  return { row, sent, remaining: readPendingFlagAnchors(stateDir, now).length };
}
