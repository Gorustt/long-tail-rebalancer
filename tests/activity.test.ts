import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { activityFromState, summarizeActivity } from '../src/activity/summary';

const NOW = Date.parse('2026-12-05T19:00:00Z');
const at = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

test('activity: counts distinct pools, tokens and flags inside 24 h only', () => {
  const s = summarizeActivity(
    {
      universe: [{ ts: at(1), pool: 'p1' }, { ts: at(2), pool: 'p1' }, { ts: at(3), pool: 'p2' }, { ts: at(30), pool: 'p3' }],
      snapshots: [{ ts: at(1), mint: 'a' }, { ts: at(1), mint: 'b' }, { ts: at(25), mint: 'c' }],
      flags: [{ ts: at(1), mint: 'a', kind: 'flag' }, { ts: at(2), mint: 'a', kind: 'flag' }, { ts: at(2), mint: 'b', kind: 'block' }],
      history: [{ startedAt: at(1), recordType: 'cycle', status: 'complete' }, { startedAt: at(2), recordType: 'cycle', status: 'failed' }, { startedAt: at(2), recordType: 'observation' }],
      flagAnchors: [{ anchoredAt: at(1) }, { anchoredAt: at(40) }],
      watchAnchors: [{ anchoredAt: at(5) }],
      alerts: [{ ts: at(1) }, { ts: 'bad' }],
    },
    NOW,
  );
  assert.deepEqual(
    { pools: s.pools, tokens: s.tokens, flagged: s.flagged, blocked: s.blocked, cycles: s.cycles, failed: s.failedCycles, anchors: s.anchors, alerts: s.alerts },
    { pools: 2, tokens: 2, flagged: 1, blocked: 1, cycles: 2, failed: 1, anchors: 2, alerts: 1 },
  );
});

test('activity: reads today and yesterday from the state folders, missing ones count zero', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'act-'));
  fs.mkdirSync(path.join(dir, 'universe'));
  fs.writeFileSync(path.join(dir, 'universe', '2026-12-05.jsonl'), JSON.stringify({ ts: at(1), pool: 'p' }) + '\nnot json\n');
  fs.writeFileSync(path.join(dir, 'universe', '2026-12-04.jsonl'), JSON.stringify({ ts: at(20), pool: 'q' }) + '\n');
  const s = activityFromState(dir, NOW, []);
  assert.equal(s.pools, 2);
  assert.equal(s.tokens, 0);
});
