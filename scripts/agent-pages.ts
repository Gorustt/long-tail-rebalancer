/**
 * Agent pages ap1: build snapshot/agent-pages.json for the site's Agent
 * menu (Running · Strategies · History) from the state logs, their devnet
 * anchors and the other snapshot files. Display only: no API call, no log
 * row, no rule. A missing file becomes null and the site says "No data yet".
 *
 *   node dist/scripts/agent-pages.js --stateDir state --snapshot snapshot --out snapshot/agent-pages.json
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildAgentPages, type Inputs, type LogRow, type Anchor } from '../src/agent/pages';

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function readJsonl<T>(file: string): T[] | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const out: T[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      /* a torn last line is skipped */
    }
  }
  return out;
}

/** Every .jsonl file of a log folder, oldest day first; null when the folder is missing. */
function readLogDir<T>(dir: string): T[] | null {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort();
  } catch {
    return null;
  }
  return names.flatMap((n) => readJsonl<T>(path.join(dir, n)) ?? []);
}

export function loadInputs(stateDir: string, snapDir: string, configDir: string, now: Date): Inputs {
  const st = (...p: string[]) => path.join(stateDir, ...p);
  const sn = (f: string) => path.join(snapDir, f);
  const cf = (f: string) => readJson<any>(path.join(configDir, f));
  const day = now.toISOString().slice(0, 10);
  const historyDays = [0, 1, 2].map((d) => new Date(now.getTime() - d * 864e5).toISOString().slice(0, 10));

  const openBooks = readJson<{ at: string; positions: any[] }>(st('books', 'open.json'));
  const openS = readJson<{ at: string; positions: any[]; passed?: any[] }>(st('books-s', 'open.json'));
  const pf = readJson<any>(sn('portfolio.json'));
  const books = readJson<any>(sn('books.json'));
  const bookS = readJson<any>(sn('book-s.json'));
  const sm = readJson<any>(sn('smart-money.json'));
  const snipers = readJson<any>(sn('snipers.json'));
  const radar = readJson<any>(sn('radar.json'));
  const lock = readJson<Record<string, { at: string; tx?: string | null }>>(st('scoreboard', 'rules-lock.json')) ?? {};
  const flagRows = historyDays.flatMap((d) => readJsonl<any>(st('flags', `${d}.jsonl`)) ?? []);
  const configs = {
    bk1: cf('books-bk1.json'), bk21: cf('books-bk2.1.json'), pf3: cf('portfolio-pf3.json'), sc2: cf('scout-sc2.json'),
    sm1: cf('smart-money-sm1.json'), ra1: cf('rug-alarm-ra1.json'), pg1: cf('price-guard-pg1.json'), fl1: cf('fill-rule-fl1.json'),
    rp1: cf('report-rules-rp1.json'), sn21: cf('snipers-sn2.1.json'),
  };
  const stat = (x: any) => (x ? { book: x.book, name: x.name, closed: x.closed, open: x.open, medianPct: x.medianPct ?? null, winPct: x.winPct ?? null, rugs: x.rugs ?? 0, tooEarly: !!x.tooEarly, excludedCount: x.excludedCount ?? 0 } : null);
  return {
    nowIso: now.toISOString(),
    checksCycle: readJson(st('books', 'checks-cycle.json')),
    funnel: readJson(st('discovery', 'p4', 'funnel', 'latest.json')),
    radar: radar?.tokens ?? null,
    bookRows: readLogDir<LogRow>(st('books', 'log')),
    sRows: readLogDir<LogRow>(st('books-s', 'log')),
    mainRows: readLogDir<LogRow>(st('portfolio', 'log')),
    scoutRows: readLogDir(st('scout', 'log')),
    smRows: readLogDir(st('smart-money', 'log')),
    sPassed: openS?.passed ?? null,
    flagBlocks: flagRows.filter((f) => f.kind === 'block' && f.preset === (configs.pf3?.entry?.guardian?.preset ?? 'balanced')).map((f) => ({ ts: f.ts, mint: f.mint, symbol: f.symbol ?? null, reason: f.reason })),
    anchors: {
      books: readJsonl<Anchor>(st('books', 'anchors.jsonl')),
      bookS: readJsonl<Anchor>(st('books-s', 'anchors.jsonl')),
      main: readJsonl<Anchor>(st('portfolio', 'anchors.jsonl')),
      scout: readJsonl<Anchor>(st('scout', 'anchors.jsonl')),
      smartMoney: readJsonl<Anchor>(st('smart-money', 'anchors.jsonl')),
      snipers: readJsonl<Anchor>(st('books', 'snipers', 'anchors.jsonl')),
      flags: readLogDir<Anchor>(st('flag-anchors')),
    },
    openABC: openBooks?.positions ?? null,
    openS: openS?.positions ?? null,
    mainOpen: pf?.books?.guardian?.open ?? null,
    mainPeaks: readJson(st('portfolio', 'peaks.json')),
    exits: { abc: configs.bk1?.exit ?? null, s: configs.bk21?.exit ?? null, main: configs.pf3?.exit ?? null },
    books: books ? { day: books.today?.day ?? day, today: (books.today?.books ?? []).map(stat), sinceStart: (books.sinceStart ?? []).map(stat) } : null,
    bookS: bookS?.bookS ? { today: stat(bookS.bookS.today), sinceStart: stat(bookS.bookS.sinceStart) } : null,
    smartMoney: sm?.today ? { signals: sm.today.signals, n: sm.today.n, median6hPct: sm.today.median6hPct ?? null, rugs: sm.today.rugs ?? 0, tooEarly: !!sm.today.tooEarly, walletsPassed: sm.today.walletsPassed } : null,
    snipers: snipers?.byBook ? { version: snipers.version, byBook: snipers.byBook } : null,
    configs,
    locks: lock,
    ruleChanges: readJsonl(st('rule-changes', 'log.jsonl')),
    historyDays,
  };
}

function main(argv = process.argv.slice(2)): number {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const snapDir = path.resolve(arg('--snapshot', 'snapshot'));
  const out = path.resolve(arg('--out', path.join(snapDir, 'agent-pages.json')));
  const configDir = path.resolve(arg('--config', 'config'));
  const pages = buildAgentPages(loadInputs(stateDir, snapDir, configDir, new Date()));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(pages) + '\n');
  const r = pages.running as any;
  console.log(`agent pages ${pages.version}: cycle ${r.cycle?.at ?? 'none'}, ${r.holding?.length ?? 0} holdings, ${((pages.history as any)?.days ?? []).reduce((s: number, d: any) => s + d.rows.length, 0)} history rows`);
  return 0;
}

if (require.main === module) process.exit(main());
