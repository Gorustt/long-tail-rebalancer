import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { buildAgentPages, type Inputs } from '../src/agent/pages';
import { buildScoutRadar } from '../src/agent/scout-radar';

const cfg = (f: string) => JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config', f), 'utf8'));
const EXITS = cfg('books-bk1.json').exit;
function base(): Inputs {
  return {
    nowIso: '2026-12-06T20:00:00.000Z',
    checksCycle: null, funnel: null, radar: null, bookRows: null, sRows: null, mainRows: null, scoutRows: null, smRows: null, sPassed: null, flagBlocks: null,
    anchors: { books: null, bookS: null, main: null, scout: null, smartMoney: null, snipers: null, flags: null },
    openABC: null, openS: null, mainOpen: null, mainPeaks: null, exits: { abc: EXITS, s: EXITS, main: EXITS },
    books: null, bookS: null, smartMoney: null, snipers: null,
    configs: { bk1: cfg('books-bk1.json'), bk21: cfg('books-bk2.1.json'), pf3: cfg('portfolio-pf3.json'), sc2: cfg('scout-sc2.json'), sm1: cfg('smart-money-sm1.json'), ra1: cfg('rug-alarm-ra1.json'), pg1: cfg('price-guard-pg1.json'), fl1: cfg('fill-rule-fl1.json'), rp1: cfg('report-rules-rp1.json'), sn21: cfg('snipers-sn2.1.json') },
    locks: {}, ruleChanges: null, historyDays: ['2026-12-06'],
  };
}
const M1 = 'So1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const M2 = 'So1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

test('scout radar: no Scout or Smart Money log is null, never made-up numbers', () => {
  assert.equal(buildScoutRadar(base()), null);
  assert.equal((buildAgentPages(base()) as any).scout, null);
});

test('scout radar: signals of the last 24h with their 6h grade, report counts only the running rules', () => {
  const inp = base();
  inp.scoutRows = [
    { ts: '2026-12-06T10:00:00.000Z', book: '', kind: 'signal', type: 'newPair', mint: M1, symbol: 'AAA', reason: 'young', rulesVersion: 'sc2', hash: 'h1' },
    { ts: '2026-12-06T16:05:00.000Z', book: '', kind: 'grade', type: 'newPair', mint: M1, symbol: 'AAA', reason: '+25%', signalHash: 'h1', grade: 'up', changePct: 25, rug: false } as any,
    { ts: '2026-12-06T19:00:00.000Z', book: '', kind: 'signal', type: 'newPair', mint: M2, symbol: 'BBB', reason: 'young', rulesVersion: 'sc2', hash: 'h2' },
    { ts: '2026-12-06T09:00:00.000Z', book: '', kind: 'signal', type: 'realTraders', mint: M2, symbol: 'BBB', reason: 'old rules', rulesVersion: 'sc1', hash: 'h3' },
    { ts: '2026-12-05T09:00:00.000Z', book: '', kind: 'signal', type: 'retest', mint: M2, symbol: 'BBB', reason: 'two days ago', rulesVersion: 'sc2', hash: 'h4' },
    { ts: '2026-12-05T15:00:00.000Z', book: '', kind: 'grade', type: 'retest', mint: M2, symbol: 'BBB', reason: '-90%, rug', signalHash: 'h4', grade: 'crash', changePct: -90, rug: true } as any,
  ];
  const s = buildScoutRadar(inp) as any;
  assert.deepEqual(s.signals.map((x: any) => x.symbol + ':' + x.detector), ['BBB:newPair', 'AAA:newPair', 'BBB:realTraders']);
  assert.deepEqual(s.signals[1].outcome, { grade: 'up', changePct: 25, rug: false, at: '2026-12-06T16:05:00.000Z' });
  assert.equal(s.signals[0].outcome, null);
  assert.equal(s.signals[0].dueAt, '2026-12-07T01:00:00.000Z');
  const by = Object.fromEntries(s.report.map((r: any) => [r.detector, r]));
  assert.deepEqual([by.newPair.signals, by.newPair.n, by.newPair.median6hPct, by.newPair.rugs, by.newPair.tooEarly], [2, 1, 25, 0, true]);
  assert.equal(by.realTraders.signals, 0, 'an sc1 signal is not counted under sc2');
  assert.deepEqual([by.retest.signals, by.retest.n, by.retest.median6hPct, by.retest.rugs], [1, 1, -90, 1]);
  assert.equal(by.smartMoney.signals, 0);
  assert.equal(s.last24h.signals, 3);
});

test('scout radar: Smart Money signals sit beside the Scout ones under their own detector', () => {
  const inp = base();
  inp.smRows = [{ ts: '2026-12-06T15:00:00.000Z', book: '', kind: 'signal', mint: M1, symbol: 'CCC', reason: '2 proven wallets bought within 2h', rulesVersion: 'sm1' } as any];
  const s = buildScoutRadar(inp) as any;
  assert.equal(s.signals[0].detectorName, 'Smart Money');
  assert.equal(s.report.find((r: any) => r.detector === 'smartMoney').signals, 1);
  assert.ok(s.detectors.every((d: any) => typeof d.what === 'string' && d.what.length > 10));
});
