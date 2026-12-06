import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  RULE_CHANGES_CONFIG_PATH,
  dueRuleChanges,
  readRuleChangeDecisions,
  readRuleChanges,
  ruleChangesLogPath,
  verifyRuleChanges,
  writeRuleChanges,
  type RuleChangeDecision,
} from '../src/scoreboard/rule-changes';
import type { RulesLock } from '../src/scoreboard/rules-lock';

const lock: RulesLock = { pf3: { version: 'pf3', hash: 'h3', memo: 'm', tx: 'tx3', at: '2026-12-06T12:30:00Z' } };
const d = (over: Partial<RuleChangeDecision> = {}): RuleChangeDecision => ({ kind: 'portfolio', from: 'pf2', to: 'pf3', reason: 'Owner reason', decidedAt: '2026-12-06T12:18:50Z', ...over });

test('rule changes: a row only once the new version is locked and the reason is filled in', () => {
  assert.equal(dueRuleChanges([d()], {}, []).length, 0, 'not locked yet');
  assert.equal(dueRuleChanges([d({ reason: null })], lock, []).length, 0, 'reason still being checked');
  const rows = dueRuleChanges([d()], lock, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].lockTx, 'tx3');
  assert.equal(rows[0].lockedAt, '2026-12-06T12:30:00Z');
  assert.ok(verifyRuleChanges(rows));
});

test('rule changes: written once, appended, never rewritten; a tampered row breaks the chain', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
  assert.equal(writeRuleChanges(dir, [d()], lock), 1);
  assert.equal(writeRuleChanges(dir, [d()], lock), 0);
  const rows = readRuleChanges(dir);
  assert.equal(rows.length, 1);
  assert.ok(verifyRuleChanges(rows));
  fs.writeFileSync(ruleChangesLogPath(dir), JSON.stringify({ ...rows[0], reason: 'edited' }) + '\n');
  assert.equal(verifyRuleChanges(readRuleChanges(dir)), false);
  assert.equal(writeRuleChanges(dir, [d({ to: 'pf3', from: 'pf9' })], lock), 0, 'a broken chain writes nothing');
});

test('rule changes config: pf2 to pf3 carries the buy-based reason; radar figures only as labelled context', () => {
  const all = readRuleChangeDecisions(path.join(process.cwd(), RULE_CHANGES_CONFIG_PATH));
  const pf3 = all.find((x) => x.to === 'pf3');
  assert.equal(pf3?.from, 'pf2');
  assert.equal(pf3?.kind, 'portfolio');
  assert.match(pf3?.reason ?? '', /03:33 WIB.*−8%.*−40% stop loss.*Retest/);
  assert.doesNotMatch(pf3?.reason ?? '', /123/);
  assert.match(pf3?.context ?? '', /^Since radar first saw it \(not since the buy\)/);
  const lock = { pf3: { version: 'pf3', hash: 'h', memo: 'm', tx: 't', at: '2026-12-06T12:30:54Z' } };
  const rows = dueRuleChanges(all, lock, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].context, pf3?.context);
  assert.equal(verifyRuleChanges(rows), true);
});
