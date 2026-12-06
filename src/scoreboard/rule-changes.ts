/**
 * Rule changes (2026-12-06): an append-only, hash-chained record of each
 * time a locked rule file was replaced by a new version, with the owner's
 * reason. It feeds "What I changed" in the Report later.
 *
 * The owner's decision lives in config/rule-changes.json. A row is written
 * here (state/rule-changes/log.jsonl) only once the new version is locked
 * on devnet (the lock time and tx come from the rules lock) and only when
 * the entry has a reason, so a reason still being checked is never put in
 * the permanent record. Rows are never rewritten.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { RulesLock } from './rules-lock';

export const RULE_CHANGES_CONFIG_PATH = 'config/rule-changes.json';
const GENESIS = '0'.repeat(64);

export interface RuleChangeDecision {
  /** Which rule file: portfolio, books, guard... */
  kind: string;
  from: string;
  to: string;
  /** The owner's reason, in their words. Null while it is still being checked: no row is written. */
  reason: string | null;
  /** Optional context the owner allowed beside the reason, with its own label (e.g. "since radar first saw it"). */
  context?: string | null;
  decidedAt: string;
}

export interface RuleChangeRow {
  kind: string;
  from: string;
  to: string;
  reason: string;
  context?: string;
  decidedAt: string;
  /** When the new version was locked on devnet, and the lock tx. */
  lockedAt: string;
  lockTx: string;
  rulesHash: string;
  prevHash: string;
  hash: string;
}

export const ruleChangesLogPath = (stateDir: string): string => path.join(stateDir, 'rule-changes', 'log.jsonl');

export function readRuleChangeDecisions(file: string): RuleChangeDecision[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { changes?: RuleChangeDecision[] };
    return Array.isArray(raw.changes) ? raw.changes : [];
  } catch {
    return [];
  }
}

export function readRuleChanges(stateDir: string): RuleChangeRow[] {
  const f = ruleChangesLogPath(stateDir);
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RuleChangeRow);
}

const rowHash = (r: Omit<RuleChangeRow, 'hash'>): string => crypto.createHash('sha256').update(JSON.stringify(r), 'utf8').digest('hex');

export function verifyRuleChanges(rows: RuleChangeRow[]): boolean {
  let prev = GENESIS;
  for (const r of rows) {
    const { hash, ...rest } = r;
    if (r.prevHash !== prev || rowHash(rest) !== hash) return false;
    prev = hash;
  }
  return true;
}

/** New rows for decisions whose new version is locked and that have a reason. Pure. */
export function dueRuleChanges(decisions: RuleChangeDecision[], lock: RulesLock, rows: RuleChangeRow[]): RuleChangeRow[] {
  const out: RuleChangeRow[] = [];
  let prev = rows.length ? rows[rows.length - 1].hash : GENESIS;
  const done = new Set(rows.map((r) => `${r.kind}|${r.from}|${r.to}`));
  for (const d of decisions) {
    const l = lock[d.to];
    if (!l || typeof d.reason !== 'string' || !d.reason.trim() || done.has(`${d.kind}|${d.from}|${d.to}`)) continue;
    const base = {
      kind: d.kind, from: d.from, to: d.to, reason: d.reason,
      ...(typeof d.context === 'string' && d.context.trim() ? { context: d.context } : {}),
      decidedAt: d.decidedAt, lockedAt: l.at, lockTx: l.tx, rulesHash: l.hash, prevHash: prev };
    const row = { ...base, hash: rowHash(base) };
    out.push(row);
    done.add(`${d.kind}|${d.from}|${d.to}`);
    prev = row.hash;
  }
  return out;
}

/** Appends due rows (never rewrites); returns how many were written. A broken chain writes nothing. */
export function writeRuleChanges(stateDir: string, decisions: RuleChangeDecision[], lock: RulesLock): number {
  const rows = readRuleChanges(stateDir);
  if (!verifyRuleChanges(rows)) return 0;
  const add = dueRuleChanges(decisions, lock, rows);
  if (!add.length) return 0;
  const f = ruleChangesLogPath(stateDir);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.appendFileSync(f, add.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return add.length;
}
