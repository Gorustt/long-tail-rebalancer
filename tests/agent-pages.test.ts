import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildAgentPages, exitPlan, exitRule, median, stampFor, topReason, type Inputs } from '../src/agent/pages';
import { loadInputs } from '../scripts/agent-pages';

const cfg = (f: string) => JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config', f), 'utf8'));
const EXITS = cfg('books-bk1.json').exit;

function base(): Inputs {
  return {
    nowIso: '2026-12-06T18:05:00.000Z',
    checksCycle: null, funnel: null, radar: null, bookRows: null, sRows: null, mainRows: null, scoutRows: null, smRows: null, sPassed: null, flagBlocks: null,
    anchors: { books: null, bookS: null, main: null, scout: null, smartMoney: null, snipers: null, flags: null },
    openABC: null, openS: null, mainOpen: null, mainPeaks: null,
    exits: { abc: EXITS, s: EXITS, main: EXITS },
    books: null, bookS: null, smartMoney: null, snipers: null,
    configs: { bk1: cfg('books-bk1.json'), bk21: cfg('books-bk2.1.json'), pf3: cfg('portfolio-pf3.json'), sc2: cfg('scout-sc2.json'), sm1: cfg('smart-money-sm1.json'), ra1: cfg('rug-alarm-ra1.json'), pg1: cfg('price-guard-pg1.json'), fl1: cfg('fill-rule-fl1.json'), rp1: cfg('report-rules-rp1.json'), sn21: cfg('snipers-sn2.1.json') },
    locks: {}, ruleChanges: null, historyDays: ['2026-12-06', '2026-12-05'],
  };
}

const AT = '2026-12-06T18:01:15.200Z';
const TX1 = '4FX7r4xpi2iJXA4qMs2WRvQpREmEiGUrEY1Y4J3BykDFanFpmyCKa334WBCTG1UTSJMu1jeKG9mp7Q8AmCLuymAm';

test('helpers: median, grouped top reason, exit rule names, devnet stamp for a row', () => {
  assert.equal(median([]), null);
  assert.equal(median([-40, 10, 5]), 5);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.deepEqual(topReason(['Safety 45 under 50', 'Not enough data', 'Safety 30 under 50']), { text: 'Safety 30 under 50', n: 2 });
  assert.equal(exitRule('Sold half: price +52% since the buy'), 'half');
  assert.equal(exitRule('Trailing stop: price fell 26% from its high (+20% since the buy)'), 'trailing');
  assert.equal(exitRule('Stop loss: price -51% since the buy'), 'stop');
  assert.equal(exitRule('Rug alarm: 100% of the liquidity removed since the last read'), 'rug alarm');
  const a = [{ anchoredAt: '2026-12-06T16:00:00Z', memoTx: 'X', status: 'sent' }, { anchoredAt: '2026-12-06T17:00:00Z', memoTx: 'Y', status: 'sent' }];
  assert.deepEqual(stampFor(a, '2026-12-06T16:30:00Z'), { tx: 'Y', status: 'stamped' });
  assert.deepEqual(stampFor(a, '2026-12-06T17:30:00Z'), { tx: null, status: 'pending' });
  assert.deepEqual(stampFor(null, '2026-12-06T17:30:00Z'), { tx: null, status: 'none' });
});

test('pf3 exit plan from the config: half at +50%, trailing 25% from the top after it, stop -40%', () => {
  const before = exitPlan(EXITS, 1, false, null);
  assert.match(before.plan, /Sell 50% at \+50%, then trail the rest 25% from its top\. Stop −40%, out after 24h\./);
  assert.doesNotMatch(before.plan, /100%/);
  assert.equal(before.halfAtPrice, 1.5);
  assert.equal(before.stopPrice, 0.6);
  const after = exitPlan(EXITS, 1, true, 2);
  assert.equal(after.trailStopPrice, 1.5);
  assert.match(after.plan, /^Half sold\./);
});

test('no source files: every part is null or says nothing happened, never a made-up number', () => {
  const p = buildAgentPages(base()) as any;
  assert.equal(p.running.cycle, null);
  assert.equal(p.running.steps, null);
  assert.equal(p.running.holding, null);
  assert.equal(p.running.report, null);
  assert.equal(p.history, null);
  for (const c of p.strategies.cards) assert.equal(c.results, null);
});

test('last cycle replay: scan, Shield blocks, signals, decisions per book, exits and stamps come from the rows of that cycle', () => {
  const inp = base();
  inp.checksCycle = {
    at: AT,
    checks: [
      { mint: 'm1', symbol: 'AAA', dangers: ['mintAuthorityActive'], A: 'danger: mintAuthorityActive', B: 'no valid BUY NOW from the 30-minute check', C: 'danger: mintAuthorityActive' },
      { mint: 'm2', symbol: 'BBB', dangers: [], A: 'BUY', B: 'no valid BUY NOW from the 30-minute check', C: 'age 30.0h, needs under 24h' },
      { mint: 'm3', symbol: 'CCC', dangers: ['topHolderPctOver30', 'mintAuthorityActive'], A: 'Not enough data', B: 'no valid BUY NOW from the 30-minute check', C: 'Not enough data' },
    ],
  };
  inp.funnel = { at: '2026-12-06T17:59:34.399Z', counts: { listed: 78 }, leftOut: [{ mint: 'm9', symbol: 'ZZZ', droppedAt: 'safe', reasons: ['top 10 hold 61% (over 30%)'] }, { mint: 'm8', droppedAt: 'alive', reasons: ['younger than 30 min'] }] };
  inp.bookRows = [
    { ts: AT, book: 'A', kind: 'buy', mint: 'm2', symbol: 'BBB', reason: 'Mostly real volume, 36h old, $1000 sells back with 3.7% loss' },
    { ts: AT, book: 'C', kind: 'sell', part: 'close', mint: 'm5', symbol: 'EEE', reason: 'Stop loss: price -45% since the buy', returnPct: -46.2 },
    { ts: '2026-12-06T16:00:00.000Z', book: 'A', kind: 'sell', part: 'close', mint: 'm6', symbol: 'OLD', reason: 'Stop loss: price -41% since the buy', returnPct: -42 },
    { ts: AT, book: 'all', kind: 'buy', mint: 'm7', symbol: 'CTL', reason: 'Control: first time on the radar' },
  ];
  inp.scoutRows = [{ ts: '2026-12-06T18:01:17.788Z', book: '', kind: 'signal', type: 'realTraders', mint: 'm2', symbol: 'BBB', reason: 'Wash trading 1.4%, 872 buyers in 24h' }];
  inp.smRows = [];
  inp.anchors.books = [{ anchoredAt: '2026-12-06T18:01:20.000Z', memoTx: TX1, status: 'sent', rows: 400 }];
  const p = buildAgentPages(inp) as any;
  const s = Object.fromEntries(p.running.steps.map((x: any) => [x.key, x]));
  assert.deepEqual(p.running.cycle, { at: AT, nextAt: '2026-12-06T18:16:15.200Z', everyMin: 15 });
  assert.equal(s.scan.counts.tokens, 3);
  assert.equal(s.scan.counts.pools, 78);
  assert.equal(s.shield.counts.blocked, 3);
  assert.match(s.shield.summary, /Top reason: Mint: not revoked \(2\)/);
  assert.equal(s.signals.counts.scout, 1);
  assert.equal(s.decide.counts.A, 1);
  assert.deepEqual(s.decide.perBook.B.top, { text: 'no valid BUY NOW from the 30-minute check', n: 3 });
  assert.equal(s.exit.counts.stop, 1);
  assert.equal(s.exit.items.length, 1, 'only this cycle\'s sells, and not the baselines');
  assert.equal(s.stamp.items[0].tx, TX1);
});

test('holding: P/L from cash back plus what is left at the price read; the main book keeps its own P/L', () => {
  const inp = base();
  inp.openABC = [{ book: 'A', mint: 'm1', symbol: 'AAA', entryAt: AT, entryPrice: 1, stake: 100, qty: 50, halfDone: true, backUsd: 70, priceUsd: 1.2, peak: 2 }];
  inp.mainOpen = [{ mint: 'm2', symbol: 'QI', entryAt: AT, entryPrice: 1, priceUsd: 1.1, soldUsd: 80, pnlPct: 69.459 }];
  const h = (buildAgentPages(inp) as any).running.holding;
  assert.equal(h.length, 2);
  const a = h.find((x: any) => x.book === 'A');
  assert.equal(a.pnlPct, 30);
  assert.equal(a.trailStopPrice, 1.5);
  const m = h.find((x: any) => x.book === 'main');
  assert.equal(m.pnlPct, 69.5);
  assert.equal(m.halfDone, true);
});

test('history: grouped by day, newest first, each row with the stamp that covers it; obscene tickers masked in text too', () => {
  const inp = base();
  inp.mainRows = [
    { ts: '2026-12-05T22:00:00.000Z', book: 'guardian', kind: 'buy', mint: '8qaUqpEvLPLL7Yy8Qrh9U3Bm2XfQgaHRRSc3iDe7pump', symbol: 'P=NIS', reason: 'Balanced: Safety 72, Upside 64' },
    { ts: '2026-12-05T22:47:58.064Z', book: 'guardian', kind: 'sell', mint: '8qaUqpEvLPLL7Yy8Qrh9U3Bm2XfQgaHRRSc3iDe7pump', symbol: 'P=NIS', reason: 'Stop loss: price -40% since the buy', pnlUsd: -41.5 },
    { ts: '2026-12-06T10:00:00.000Z', book: 'trending', kind: 'buy', mint: 'x', symbol: 'T', reason: 'baseline' },
  ];
  inp.flagBlocks = [{ ts: '2026-12-06T17:36:19.401Z', mint: 'm4', symbol: 'WASH', reason: 'opportunity 60.9 >= 60 but safety 65 < 70 (P=NIS copy)' }];
  inp.anchors.main = [{ anchoredAt: '2026-12-05T23:00:00.000Z', memoTx: TX1, status: 'sent' }];
  const h = (buildAgentPages(inp) as any).history;
  assert.deepEqual(h.days.map((d: any) => d.day), ['2026-12-06', '2026-12-05']);
  const [block] = h.days[0].rows;
  assert.equal(block.kind, 'block');
  assert.match(block.reason, /^Upside 60\.9 >= 60 but safety 65 < 70/);
  assert.doesNotMatch(JSON.stringify(h), /P=NIS/);
  assert.equal(block.stamp, 'none');
  const sell = h.days[1].rows[0];
  assert.equal(sell.returnPct, -41.5);
  assert.equal(sell.tx, TX1);
  assert.ok(!h.days.some((d: any) => d.rows.some((r: any) => r.book === 'trending')), 'baselines are not decisions');
});

test('strategies: A, B, C, S cards with the locked version and devnet tx, losses as they are, rule changes newest first', () => {
  const inp = base();
  inp.locks = { bk1: { at: '2026-12-06T11:30:55.270Z', tx: TX1 }, 'bk2.1': { at: '2026-12-06T14:06:20.460Z', tx: TX1 } };
  inp.books = { day: '2026-12-06', today: [], sinceStart: [{ book: 'C', name: 'C', closed: 3, open: 1, medianPct: -35.6, winPct: 0, rugs: 1, tooEarly: true }] };
  inp.bookRows = [{ ts: AT, book: 'C', kind: 'sell', part: 'close', mint: 'm5', symbol: 'EEE', reason: 'Stop loss: price -45% since the buy', returnPct: -46.2 }];
  inp.ruleChanges = [{ kind: 'snipers', from: 'sn2', to: 'sn2.1', reason: 'Count net per wallet. More text.', lockedAt: '2026-12-06T17:45:16.159Z', lockTx: TX1 }];
  const s = (buildAgentPages(inp) as any).strategies;
  assert.deepEqual(s.cards.map((c: any) => c.book), ['A', 'B', 'C', 'S']);
  const c = s.cards.find((x: any) => x.book === 'C');
  assert.equal(c.rules.tx, TX1);
  assert.deepEqual(c.results, { medianPct: -35.6, n: 3, open: 1, winPct: 0, rugs: 1, tooEarly: true, leftOut: 0 });
  assert.equal(c.losses[0].returnPct, -46.2);
  assert.ok(c.method.some((m: string) => /pumpswap pools only/.test(m)), 'ra1 limit is written out');
  assert.deepEqual(s.ruleChanges.map((r: any) => r.version), ['sn2.1', 'bk1']);
  assert.equal(s.ruleChanges[0].reason, 'Count net per wallet.');
});

test('loader: reads a state folder; missing files stay null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap1-'));
  fs.mkdirSync(path.join(dir, 'state', 'books', 'log'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state', 'books', 'log', '2026-12-06.jsonl'), JSON.stringify({ ts: AT, book: 'A', kind: 'buy', mint: 'm', symbol: 'S', reason: 'r' }) + '\n{torn');
  const inp = loadInputs(path.join(dir, 'state'), path.join(dir, 'snapshot'), path.join(process.cwd(), 'config'), new Date('2026-12-06T18:05:00Z'));
  assert.equal(inp.bookRows?.length, 1);
  assert.equal(inp.sRows, null);
  assert.equal(inp.books, null);
  assert.equal(inp.configs.bk1.version, 'bk1');
  fs.rmSync(dir, { recursive: true, force: true });
});
