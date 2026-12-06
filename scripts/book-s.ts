/**
 * Book S (Scout), rules bk2: one collector step (after the Scout step), plus
 * the daily Scout report.
 *
 *   node dist/scripts/book-s.js [--stateDir state] [--snapshot snapshot] [--out snapshot/book-s.json]
 *
 * Buys on paper only on a fresh Scout sc1 "Looks good" signal, sized by
 * quote-only Jupiter sell tests ($100, else $50, else $25 under 5% loss),
 * and exits with the pf3 exits. Writes the hash-chained log
 * (state/books-s/log), anchors its tip on devnet about once an hour, and
 * writes the report the daily routine reads:
 *
 *   state/scout/summary.json            (rolling: today, last 24h, since start)
 *   state/scout/daily/YYYY-MM-DD.json   (one per UTC day)
 *
 * Nothing trades until the exact bk2 config hash is in the devnet rules lock.
 * No swap is ever built, signed or sent.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Connection } from '@solana/web3.js';
import { CoinGeckoClient } from '../src/coingecko/client';
import { loadDevnetKeypair, sendMemo } from '../src/decision/memo';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';
import { guardFile, lockedPriceGuard } from '../src/portfolio/price-guard';
import { lockedFillRule, type FillRule } from '../src/portfolio/fill-rule';
import { lockedRugAlarm, readAlarms } from '../src/portfolio/rug-alarm';
import { REPORT_RULES_PATH, loadReportRules, type ReportRules } from '../src/report/data-check';
import { EXIT_CHECK_CONFIG_PATH, WSOL_MINT, loadExitCheckConfig, sellQuote } from '../src/intelligence/exit-check';
import { pickScoutConfig, readScoutLog, summarizeScout, verifyScoutLog, type ScoutRow } from '../src/scout/scout';
import type { SellTest, Track } from '../src/portfolio/strategy-books';
import {
  BOOK_S_CONFIG_PATH,
  BOOK_S_PREV_CONFIG_PATH,
  appendSLog,
  bookSMemoText,
  buyableSignals,
  loadBookSConfig,
  pickSize,
  planBookS,
  readSLog,
  replaySLog,
  sTip,
  summarizeS,
  verifySLog,
  type SizeTest,
  type SRow,
} from '../src/portfolio/scout-book';

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function readJsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  const out: T[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      /* torn line */
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Market {
  priceUsd: number | null;
  poolUsd: number | null;
  decimals: number | null;
}

async function readMarket(mints: string[]): Promise<Record<string, Market>> {
  const out: Record<string, Market> = {};
  if (!mints.length) return out;
  const client = new CoinGeckoClient();
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    try {
      const res = await client.get<{ data?: { attributes?: { address?: string; price_usd?: string | null; total_reserve_in_usd?: string | null; decimals?: number | null } }[] }>(
        `/onchain/networks/solana/tokens/multi/${chunk.join(',')}`,
      );
      for (const d of res.data ?? []) {
        const a = d.attributes ?? {};
        if (!a.address) continue;
        const p = Number(a.price_usd);
        const pool = Number(a.total_reserve_in_usd);
        out[a.address] = { priceUsd: p > 0 ? p : null, poolUsd: pool > 0 ? pool : null, decimals: typeof a.decimals === 'number' ? a.decimals : null };
      }
    } catch (e) {
      console.log(`book S: price read failed for ${chunk.length} tokens (${e instanceof Error ? e.name : 'error'})`);
    }
  }
  return out;
}

interface AnchorRow {
  anchoredAt: string;
  tipHash: string;
  rows: number;
  memo: string;
  memoTx: string | null;
  status: 'sent' | 'failed';
}

type BookStatsLite = { book: string; [k: string]: unknown };

/** The daily report: Scout per signal type, the deployer hold-backs, book S beside books A, B and C. */
export function buildScoutReport(
  scoutRows: ScoutRow[],
  sRows: SRow[],
  held: Record<string, string[]>,
  books: { today?: { books?: BookStatsLite[] }; sinceStart?: BookStatsLite[]; last24h?: BookStatsLite[]; generatedAt?: string } | null,
  sc: { cfg: Parameters<typeof summarizeScout>[1]; sha256: string; lockAt: string | null },
  bk: { cfg: Parameters<typeof summarizeS>[1]; sha256: string; lockAt: string | null },
  rugs: Record<string, boolean>,
  nowMs: number,
  checks: ReportRules | null = null,
  fill: FillRule | null = null,
) {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const dayStart = Date.parse(`${day}T00:00:00.000Z`);
  const abc = (xs: BookStatsLite[] | undefined) => (xs ?? []).filter((b) => ['A', 'B', 'C'].includes(b.book));
  const allHeld = new Set(Object.values(held).flat());
  return {
    day,
    generatedAt: new Date(nowMs).toISOString(),
    rules: { scout: { version: sc.cfg.version, hash: sc.sha256, lockedAt: sc.lockAt }, bookS: { version: bk.cfg.version, hash: bk.sha256, lockedAt: bk.lockAt } },
    note: 'Scout: signals logged in the period and the 6-hour grades of those signals (up at +20% or more, crash at -30% or less, flat between; rug = a price read within 6 hours at 20% of the signal price or the pool at 30% of its money). Book S and books A, B, C: paper trades closed in the period; return = cash back after 3% round-trip costs against the stake. Under 30 graded signals or 30 closed trades: too early to call.',
    scout: {
      today: summarizeScout(scoutRows, sc.cfg, dayStart, nowMs + 1),
      last24h: summarizeScout(scoutRows, sc.cfg, nowMs - 864e5, nowMs + 1),
      sinceStart: summarizeScout(scoutRows, sc.cfg, 0, nowMs + 1),
    },
    heldOnlyByDeployer: {
      comment: 'New pair tokens that passed every other New pair rule but were held back only because their creator wallet was not read (unique tokens).',
      today: (held[day] ?? []).length,
      sinceStart: allHeld.size,
    },
    bookS: {
      today: summarizeS(sRows, bk.cfg, dayStart, nowMs + 1, rugs, checks, fill),
      last24h: summarizeS(sRows, bk.cfg, nowMs - 864e5, nowMs + 1, rugs, checks, fill),
      sinceStart: summarizeS(sRows, bk.cfg, 0, nowMs + 1, rugs, checks, fill),
    },
    booksABC: books
      ? { from: 'state/books/summary.json', generatedAt: books.generatedAt ?? null, today: abc(books.today?.books), last24h: abc(books.last24h), sinceStart: abc(books.sinceStart) }
      : null,
  };
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const snapDir = path.resolve(arg('--snapshot', 'snapshot'));
  const out = path.resolve(arg('--out', path.join(snapDir, 'book-s.json')));
  const dir = path.join(stateDir, 'books-s');
  const lock = readRulesLock(stateDir);
  // bk2.1 takes over the next buys once it is locked on devnet; until then bk2.
  const next = loadBookSConfig(path.join(process.cwd(), BOOK_S_CONFIG_PATH));
  const prev = loadBookSConfig(path.join(process.cwd(), BOOK_S_PREV_CONFIG_PATH));
  const { cfg, sha256 } = lockedAt(lock, next.cfg.version, next.sha256) || !lockedAt(lock, prev.cfg.version, prev.sha256) ? next : prev;
  const sc = pickScoutConfig((v, h) => lockedAt(lock, v, h));
  const lockAt = lockedAt(lock, cfg.version, sha256);
  const scLockAt = lockedAt(lock, sc.cfg.version, sc.sha256);
  const rp = loadReportRules(path.join(process.cwd(), REPORT_RULES_PATH));
  const rpLockAt = lockedAt(lock, rp.cfg.version, rp.sha256);
  const nowMs = Date.now();
  const write = (file: string, body: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body) + '\n');
  };
  if (!lockAt) {
    console.log(`book S ${cfg.version}: rules not locked on devnet yet — no trades`);
    write(out, { version: cfg.version, configHash: sha256, lockedAt: null, generatedAt: new Date(nowMs).toISOString(), note: 'rules not locked on devnet yet' });
    return 0;
  }
  const rows = readSLog(dir);
  if (!verifySLog(rows)) {
    console.log('book S: log chain is broken — no trades, nothing exported');
    return 0;
  }
  const scoutRows = readScoutLog(path.join(stateDir, 'scout'));
  const scoutOk = verifyScoutLog(scoutRows);
  if (!scoutOk) console.log('book S: Scout log chain is broken — no buys this run');
  const signals = scoutOk ? scoutRows.filter((r) => r.kind === 'signal' && nowMs - Date.parse(r.ts) <= cfg.entry.maxSignalAgeMin * 60_000) : [];
  const xc = readJson<{ tokens?: Record<string, SellTest> }>(path.join(snapDir, 'exitcheck.json'))?.tokens ?? {};
  const watch = readJson<{ alerts?: { ts: string; mint: string; level: string }[] }>(path.join(snapDir, 'watch.json'));
  const watchExits: Record<string, string[]> = {};
  for (const a of watch?.alerts ?? []) if (a.level === 'EXIT') (watchExits[a.mint] ??= []).push(a.ts);

  const trackFile = path.join(dir, 'track.json');
  const rugsFile = path.join(dir, 'rugs.json');
  const trackIn = readJson<Record<string, Track>>(trackFile) ?? {};
  const rugs = readJson<Record<string, boolean>>(rugsFile) ?? {};
  const state = replaySLog(rows, cfg);
  const cands = buyableSignals(rows, signals, cfg, nowMs).slice(0, 10);
  const mints = [...new Set([...state.open.map((p) => p.mint), ...Object.keys(trackIn).map((k) => k.split('|')[1]), ...cands.map((s) => s.mint), WSOL_MINT])];
  const marketRead = await readMarket(mints);
  // pg1: a price more than 10x the last accepted one is held one cycle (no buy, no sell, no new high).
  const pg = guardFile(path.join(dir, 'price-guard.json'), Object.fromEntries(Object.entries(marketRead).filter(([m]) => m !== WSOL_MINT).map(([m, q]) => [m, q.priceUsd])), nowMs, lockedPriceGuard((v, h) => lockedAt(lock, v, h)));
  const market = Object.fromEntries(Object.entries(marketRead).filter(([m]) => !pg.heldMints.has(m)));
  if (pg.held.length) console.log(`book S: price guard held ${pg.held.length} read(s) this run`);

  // Sell tests for sizing: $100 from a fresh honeypot check, else quote-only Jupiter sells, largest first.
  const xcCfg = loadExitCheckConfig(path.join(process.cwd(), EXIT_CHECK_CONFIG_PATH)).cfg;
  const solUsd = market[WSOL_MINT]?.priceUsd ?? null;
  const sizeTests: Record<string, SizeTest[]> = {};
  let quotes = 0;
  for (const s of cands) {
    const tests: SizeTest[] = [];
    const fromXc = xc[s.mint];
    if (fromXc && (nowMs - Date.parse(fromXc.at)) / 60_000 <= cfg.size.maxTestAgeMin) {
      const x = fromXc.sizes?.find((z) => z.usd === cfg.size.stakeUsd);
      if (x && (x.route === false || (x.route && typeof x.lossPct === 'number'))) tests.push({ usd: x.usd, route: x.route, lossPct: x.route ? x.lossPct : null });
    }
    const m = market[s.mint];
    for (let guard = 0; guard < cfg.size.sellTestSizesUsd.length; guard++) {
      const pick = pickSize(tests, cfg);
      if (pick.usd !== null || !('next' in pick) || pick.next === undefined) break;
      if (!m || m.priceUsd === null || m.decimals === null || solUsd === null) break;
      if (quotes > 0) await sleep(xcCfg.read.spacingMs);
      quotes += 1;
      const q = await sellQuote(s.mint, pick.next, m.priceUsd, m.decimals, solUsd, xcCfg, { apiKey: process.env.JUPITER_API_KEY || undefined });
      tests.push({ usd: pick.next, route: q.route, lossPct: typeof q.lossPct === 'number' ? q.lossPct : null });
      if (q.route === null) break;
    }
    sizeTests[s.mint] = tests;
  }

  // fl1: a buy is logged only when the pool holds at least 20x the buy (once locked).
  const fill = lockedFillRule((v, h) => lockedAt(lock, v, h));
  // ra1: sell on a rug alarm raised after the buy (once locked).
  const rugAlarms = readAlarms(stateDir, lockedRugAlarm((v, h) => lockedAt(lock, v, h)));
  const plan = planBookS(rows, trackIn, { nowMs, signals, quotes: market, watchExits, sellTests: xc, sizeTests, fill, rugAlarms }, cfg);
  const added = appendSLog(dir, rows, plan.rows, { version: cfg.version, hash: sha256 });
  const all = [...rows, ...added];
  Object.assign(rugs, plan.closedRugs);
  write(trackFile, plan.track);
  write(rugsFile, rugs);
  // Display only (Agent menu): open Book S positions with this run's price, and this run's passed signals.
  write(path.join(dir, 'open.json'), {
    at: new Date(nowMs).toISOString(),
    positions: replaySLog(all, cfg).open.map((p) => ({ book: 'S', mint: p.mint, symbol: p.symbol, entryAt: p.entryAt, entryPrice: p.entryPrice, stake: p.stake, qty: p.qty, halfDone: p.halfDone, backUsd: p.backUsd, priceUsd: market[p.mint]?.priceUsd ?? null, peak: plan.track[`S|${p.mint}|${p.entryAt}`]?.peak ?? null })),
    passed: plan.passed.map((p) => ({ ...p })),
  });
  if (plan.passed.length) {
    const f = path.join(dir, 'passed', `${new Date(nowMs).toISOString().slice(0, 10)}.jsonl`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, plan.passed.map((p) => JSON.stringify({ ts: new Date(nowMs).toISOString(), ...p, tests: sizeTests[p.mint] ?? [] })).join('\n') + '\n');
  }

  // Devnet anchor of the log tip, at most hourly, only when the tip moved.
  const anchorsFile = path.join(dir, 'anchors.jsonl');
  const anchors = readJsonl<AnchorRow>(anchorsFile);
  const tip = sTip(all);
  const lastSent = anchors.filter((a) => a.status === 'sent').pop();
  const due = all.length > 0 && (!lastSent || (lastSent.tipHash !== tip && nowMs - Date.parse(lastSent.anchoredAt) >= 55 * 60_000));
  const rpc = process.env.SOLANA_RPC_URL;
  if (due && rpc && /devnet/.test(rpc) && process.env.DEVNET_KEYPAIR_PATH) {
    const memo = bookSMemoText(cfg.version, sha256, tip, all.length);
    let memoTx: string | null = null;
    try {
      memoTx = await sendMemo(new Connection(rpc, 'confirmed'), loadDevnetKeypair(process.env.DEVNET_KEYPAIR_PATH, process.cwd()), memo);
    } catch {
      memoTx = null;
    }
    const row: AnchorRow = { anchoredAt: new Date(nowMs).toISOString(), tipHash: tip, rows: all.length, memo, memoTx, status: memoTx ? 'sent' : 'failed' };
    fs.appendFileSync(anchorsFile, JSON.stringify(row) + '\n');
    anchors.push(row);
  }
  const lastAnchor = anchors.filter((a) => a.status === 'sent').pop() ?? null;

  const report = buildScoutReport(
    scoutOk ? scoutRows : [],
    all,
    readJson<Record<string, string[]>>(path.join(stateDir, 'scout', 'held-deployer.json')) ?? {},
    readJson(path.join(stateDir, 'books', 'summary.json')),
    { cfg: sc.cfg, sha256: sc.sha256, lockAt: scLockAt },
    { cfg, sha256, lockAt },
    rugs,
    nowMs,
    rpLockAt ? rp.cfg : null,
    fill,
  );
  const withChain = { ...report, bookSLog: { rows: all.length, tip, chainOk: true, lastAnchor: lastAnchor ? { at: lastAnchor.anchoredAt, rows: lastAnchor.rows, tx: lastAnchor.memoTx } : null } };
  write(path.join(stateDir, 'scout', 'summary.json'), withChain);
  write(path.join(stateDir, 'scout', 'daily', `${report.day}.json`), withChain);
  write(out, {
    ...withChain,
    recent: all.slice(-20).reverse().map((r) => ({ ts: r.ts, kind: r.kind, part: r.part, symbol: r.symbol, mint: r.mint, priceUsd: r.priceUsd, usd: r.usd, reason: r.reason, ...(r.returnPct !== undefined ? { returnPct: r.returnPct } : {}) })),
  });
  console.log(`book S ${cfg.version}: ${added.length} new rows (${added.filter((r) => r.kind === 'buy').length} buys), ${cands.length} fresh signals, ${quotes} sell-test quotes, ${plan.passed.length} passed, ${all.length} rows`);
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(`book S failed: ${e instanceof Error ? e.message : 'error'}`);
      process.exit(0);
    },
  );
}
