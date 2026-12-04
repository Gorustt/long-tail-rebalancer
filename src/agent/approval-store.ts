/**
 * Durable approval store (Item 5 — D-P0-3 Policy B).
 *
 * Storage: `stateDir/approvals.json`, atomically rewritten on every
 * mutation (atomicWriteFile from state.ts). One record per approval:
 * `{ approvalId, intentId, state: 'locked' | 'consumed' | 'released',
 * createdAt, updatedAt }`.
 *
 * Policy B lifecycle:
 *   LOCKED    — set when the intent is persisted (Stage A). A locked
 *               approval can be released, but only if its intent is
 *               cancelled BEFORE the broadcast attempt marker.
 *   CONSUMED  — set when the attempt marker is persisted (Stage D,
 *               immediately before /execute). CONSUMED IS PERMANENT:
 *               no API in this module may ever set it back. A consumed
 *               approval can never be re-locked, released, or reused.
 *   RELEASED  — a locked approval whose intent was cancelled before
 *               broadcast. A released approval may be locked again for
 *               a new intent (the owner approval itself is still valid
 *               until its own expiry, checked at match time).
 *
 * D-P0-3 corrections applied here:
 *   (B) The UNKNOWN lock lives in the intent store (findPendingUnknown)
 *       and is NOT scoped to an approvalId or cycleId — a new approval
 *       does not bypass it (enforced by Item 6).
 *   (C) Policy B removes the risk of reusing an OLD approval; it does
 *       not claim to remove every possibility of duplicate execution.
 *   (D) EXPIRED_UNRESOLVED is an operational conclusion, not proof the
 *       tx never landed — it maps to intent status 'unknown' (see
 *       intent.ts updateResult), never to 'failed'.
 */
import * as fs from 'fs';
import * as path from 'path';
import { atomicWriteFile } from './state';

export interface ApprovalRecord {
  approvalId: string;
  intentId: string;
  state: 'locked' | 'consumed' | 'released';
  createdAt: string;
  updatedAt: string;
}

function approvalsFile(stateDir: string): string {
  return path.join(stateDir, 'approvals.json');
}

function loadApprovals(stateDir: string): ApprovalRecord[] {
  const file = approvalsFile(stateDir);
  if (!fs.existsSync(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`approvals file ${file} must contain a JSON array`);
  return parsed as ApprovalRecord[];
}

function saveApprovals(stateDir: string, records: ApprovalRecord[]): void {
  atomicWriteFile(approvalsFile(stateDir), JSON.stringify(records, null, 2));
}

/**
 * Lock an approval to an intent (Stage A). Throws if this approvalId
 * is already 'consumed' (never re-lock a consumed approval). Re-locking
 * the same approvalId for the same intentId while 'locked' is a no-op.
 * Locking a 'released' approval again (new intent) is allowed.
 * Locking a 'locked' approval for a DIFFERENT intentId throws — the
 * approval is already committed to another intent.
 */
export function lockApproval(stateDir: string, approvalId: string, intentId: string): void {
  const records = loadApprovals(stateDir);
  const now = new Date().toISOString();
  const existing = records.find((r) => r.approvalId === approvalId);
  if (existing) {
    if (existing.state === 'consumed') {
      throw new Error(`Approval ${approvalId} is already consumed and can never be locked again`);
    }
    if (existing.state === 'locked') {
      if (existing.intentId === intentId) return; // no-op: same lock
      throw new Error(`Approval ${approvalId} is already locked to intent ${existing.intentId}`);
    }
    // 'released' — re-lock for the new intent.
    existing.intentId = intentId;
    existing.state = 'locked';
    existing.updatedAt = now;
    saveApprovals(stateDir, records);
    return;
  }
  records.push({ approvalId, createdAt: now, intentId, state: 'locked', updatedAt: now });
  saveApprovals(stateDir, records);
}

/**
 * Consume an approval permanently (Stage D, before /execute). Throws
 * if not found or already 'consumed'. CONSUMED is permanent: no API
 * may ever set it back.
 */
export function consumeApproval(stateDir: string, approvalId: string): void {
  const records = loadApprovals(stateDir);
  const existing = records.find((r) => r.approvalId === approvalId);
  if (!existing) throw new Error(`Approval not found: ${approvalId}`);
  if (existing.state === 'consumed') throw new Error(`Approval ${approvalId} is already consumed`);
  existing.state = 'consumed';
  existing.updatedAt = new Date().toISOString();
  saveApprovals(stateDir, records);
}

/** Missing record => false (no approval on file is not a consumed approval). */
export function isApprovalConsumed(stateDir: string, approvalId: string): boolean {
  return loadApprovals(stateDir).some((r) => r.approvalId === approvalId && r.state === 'consumed');
}

/**
 * Release a locked approval (intent cancelled before broadcast).
 * Throws if 'consumed' (consumed can never be released). Missing
 * record => no-op.
 */
export function releaseApproval(stateDir: string, approvalId: string): void {
  const records = loadApprovals(stateDir);
  const existing = records.find((r) => r.approvalId === approvalId);
  if (!existing) return;
  if (existing.state === 'consumed') {
    throw new Error(`Approval ${approvalId} is consumed and can never be released`);
  }
  if (existing.state !== 'locked') return; // already released: no-op
  existing.state = 'released';
  existing.updatedAt = new Date().toISOString();
  saveApprovals(stateDir, records);
}
