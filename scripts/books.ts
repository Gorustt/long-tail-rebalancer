/**
 * Strategy books bk1: one collector step (after the portfolio and Strategy steps).
 *
 *   node dist/scripts/books.js [--stateDir state] [--snapshot snapshot] [--out snapshot/books.json]
 *
 * Reads this run's radar, Real Volume, exit-check and Watch snapshots,
 * the Strategy s1-v2 verdicts and the previous radar reads, reads fresh
 * CoinGecko prices for open positions, writes paper buys and sells to the
 * hash-chained log (state/books/log), one check row per radar token
 * (state/books/checks/YYYY-MM-DD.jsonl: dangers, volume label, age, buys,
 * sell test and why each book bought or passed), and the per-book summary
 * (state/books/summary.json, plus state/books/daily/YYYY-MM-DD.json per UTC
 * day). The log tip is anchored on devnet about once an hour. Nothing
 * trades until the exact bk1 config hash is in the devnet rules lock.
 * Paper only: no swap is ever built, signed or sent.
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
import { STRATEGY_CONFIG_PATH, loadStrategyConfig } from '../src/strategy/wait-rule';
import {
  ALL_BOOKS,
  BOOKS_CONFIG_PATH,
  appendBookLog,
  bookTip,
  booksMemoText,
  loadBooksConfig,
  planBooks,
  readBookLog,
  replayBookLog,
  summarizeBooks,
  verifyBookLog,
  type BookInputs,
  type BookRadarRow,
  type BookRow,
  type BooksConfig,
  type Quote,
  type SellTest,
  type Track,
} from '../src/portfolio/strategy-books';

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

async function readQuotes(mints: string[]): Promise<Record<string, Quote>> {
  const out: Record<string, Quote> = {};
  if (!mints.length) return out;
  const client = new CoinGeckoClient();
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    try {
      const res = await client.get<{ data?: { attributes?: { address?: string; price_usd?: string | null; total_reserve_in_usd?: string | null } }[] }>(
        `/onchain/networks/solana/tokens/multi/${chunk.join(',')}`,
      );
      for (const d of res.data ?? []) {
        const a = d.attributes ?? {};
        if (!a.address) continue;
        const p = Number(a.price_usd);
        const pool = Number(a.total_reserve_in_usd);
        out[a.address] = { mint: a.address, priceUsd: p > 0 ? p : null, poolUsd: pool > 0 ? pool : null };
      }
    } catch (e) {
      console.log(`books: price read failed for ${chunk.length} tokens (${e instanceof Error ? e.name : 'error'})`);
    }
  }
  return out;
}

/** Buys in the last hour at each mint's latest radar read before `beforeIso` (today's and yesterday's snapshot rows). */
export function prevBuysFrom(stateDir: string, radar: BookRadarRow[], nowMs: number): Record<string, { ts: string; buysH1: number | null }> {
  const days = [new Date(nowMs - 864e5).toISOString().slice(0, 10), new Date(nowMs).toISOString().slice(0, 10)];
  const rows = days.flatMap((d) => readJsonl<{ ts: string; mint: string; market?: { buysH1?: number | null } }>(path.join(stateDir, 'snapshots', `${d}.jsonl`)));
  const want = new Map(radar.map((t) => [t.mint, Date.parse(t.ts ?? new Date(nowMs).toISOString())]));
  const out: Record<string, { ts: string; buysH1: number | null }> = {};
  for (const r of rows) {
    const cur = want.get(r.mint);
    if (cur === undefined || !(Date.parse(r.ts) < cur - 60_000)) continue;
    const have = out[r.mint];
    if (!have || Date.parse(r.ts) > Date.parse(have.ts)) out[r.mint] = { ts: r.ts, buysH1: typeof r.market?.buysH1 === 'number' ? r.market.buysH1 : null };
  }
  return out;
}

/** Strategy s1-v2 BUY NOW verdicts still valid at nowMs. */
export function strategyBuysFrom(stateDir: string, nowMs: number, validMin: number): BookInputs['strategyBuys'] {
  const chain = readJsonl<{ record?: { mint: string; verdict: string; checkAt: string } }>(path.join(stateDir, 'strategy', 'verdicts.jsonl'));
  return chain
    .map((c) => c.record)
    .filter((r): r is { mint: string; verdict: string; checkAt: string } => !!r && r.verdict === 'BUY NOW')
    .map((r) => ({ mint: r.mint, checkAt: r.checkAt, validUntil: new Date(Date.parse(r.checkAt) + validMin * 60_000).toISOString() }))
    .filter((r) => Date.parse(r.validUntil) >= nowMs);
}

interface AnchorRow {
  anchoredAt: string;
  tipHash: string;
  rows: number;
  memo: string;
  memoTx: string | null;
  status: 'sent' | 'failed';
}

export function buildSummary(
  all: BookRow[],
  cfg: BooksConfig,
  sha256: string,
  lockAt: string,
  rugs: Record<string, boolean>,
  nowMs: number,
  rp: { cfg: ReportRules; sha256: string; lockAt: string | null } | null = null,
  fill: FillRule | null = null,
) {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const dayStart = Date.parse(`${day}T00:00:00.000Z`);
  // Report data checks apply only once their own config is locked on devnet.
  const checks = rp && rp.lockAt ? rp.cfg : null;
  return {
    version: cfg.version,
    configHash: sha256,
    lockedAt: lockAt,
    generatedAt: new Date(nowMs).toISOString(),
    note: 'Paper trades only. Return = cash back after 3% round-trip costs against the stake. Rug = a price read in the first 6 hours at 20% of the buy or the pool at 30% of its money at the buy. Under 30 closed trades: too early to call. Controls buy every radar token / every trending token with the same exits.',
    fillRule: fill ? { version: fill.version, minPoolVsBuy: fill.minPoolVsBuy, comment: `A buy counts only when the pool held at least ${fill.minPoolVsBuy}x the buy at the buy (unknown liquidity = can't fill). Earlier trades that fail it are left out; cantFillCount says how many.` } : null,
    dataChecks: rp ? { version: rp.cfg.version, hash: rp.sha256, lockedAt: rp.lockAt, comment: 'Read medianPct first: one extreme trade moves the mean. Closed trades with a broken price read (price missing or 0, pool under the stake at the buy, sell over 1,000x the buy) are left out of every number; excludedCount says how many, excluded says which and why.' } : null,
    last24h: summarizeBooks(all, cfg, nowMs - 864e5, nowMs + 1, rugs, checks, fill),
    today: { day, books: summarizeBooks(all, cfg, dayStart, nowMs + 1, rugs, checks, fill) },
    sinceStart: summarizeBooks(all, cfg, 0, nowMs + 1, rugs, checks, fill),
    source: 'Prices and pool money: GET /onchain/networks/solana/tokens/multi/{mints} and the radar snapshot (CoinGecko API); sell test: Jupiter quotes (xc1)',
  };
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const snapDir = path.resolve(arg('--snapshot', 'snapshot'));
  const out = path.resolve(arg('--out', path.join(snapDir, 'books.json')));
  const dir = path.join(stateDir, 'books');
  const { cfg, sha256 } = loadBooksConfig(path.join(process.cwd(), BOOKS_CONFIG_PATH));
  const lock = readRulesLock(stateDir);
  const lockAt = lockedAt(lock, cfg.version, sha256);
  const rpLoaded = loadReportRules(path.join(process.cwd(), REPORT_RULES_PATH));
  const rp = { ...rpLoaded, lockAt: lockedAt(lock, rpLoaded.cfg.version, rpLoaded.sha256) };
  const nowMs = Date.now();
  const write = (file: string, body: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body) + '\n');
  };
  if (!lockAt) {
    console.log(`books ${cfg.version}: rules not locked on devnet yet — no trades`);
    write(out, { version: cfg.version, configHash: sha256, lockedAt: null, generatedAt: new Date(nowMs).toISOString(), note: 'rules not locked on devnet yet' });
    return 0;
  }
  const rows = readBookLog(dir);
  if (!verifyBookLog(rows)) {
    console.log('books: log chain is broken — no trades, nothing exported');
    return 0;
  }
  const radar = readJson<{ tokens?: BookRadarRow[] }>(path.join(snapDir, 'radar.json'))?.tokens ?? [];
  const rv = readJson<{ tokens?: Record<string, { ts: string; label: string }> }>(path.join(snapDir, 'real-volume.json'))?.tokens ?? {};
  const xc = readJson<{ tokens?: Record<string, SellTest> }>(path.join(snapDir, 'exitcheck.json'))?.tokens ?? {};
  const watch = readJson<{ alerts?: { ts: string; mint: string; level: string }[] }>(path.join(snapDir, 'watch.json'));
  const watchExits: Record<string, string[]> = {};
  for (const a of watch?.alerts ?? []) if (a.level === 'EXIT') (watchExits[a.mint] ??= []).push(a.ts);
  const s1 = loadStrategyConfig(path.join(process.cwd(), STRATEGY_CONFIG_PATH)).cfg;

  const trackFile = path.join(dir, 'track.json');
  const rugsFile = path.join(dir, 'rugs.json');
  const trackIn = readJson<Record<string, Track>>(trackFile) ?? {};
  const rugs = readJson<Record<string, boolean>>(rugsFile) ?? {};
  const state = replayBookLog(rows, cfg);
  const openMints = ALL_BOOKS.flatMap((b) => state[b].open.map((p) => p.mint));
  const afterMints = Object.keys(trackIn).filter((k) => trackIn[k].closed).map((k) => k.split('|')[1]);
  const quotesRead = await readQuotes([...new Set([...openMints, ...afterMints])]);
  // pg1: a price more than 10x the last accepted one is held one cycle (no buy, no sell, no new high).
  // fl1: a buy is logged only when the pool holds at least 20x the buy (once locked).
  const fill = lockedFillRule((v, h) => lockedAt(lock, v, h));
  // ra1: sell on a rug alarm raised after the buy (once locked).
  const rugAlarms = readAlarms(stateDir, lockedRugAlarm((v, h) => lockedAt(lock, v, h)));
  const pg = guardFile(path.join(dir, 'price-guard.json'), {
    ...Object.fromEntries(radar.map((t) => [t.mint, t.priceUsd])),
    ...Object.fromEntries(Object.entries(quotesRead).map(([m, q]) => [m, q.priceUsd])),
  }, nowMs, lockedPriceGuard((v, h) => lockedAt(lock, v, h)));
  const quotes = Object.fromEntries(Object.entries(quotesRead).filter(([m]) => !pg.heldMints.has(m)));
  if (pg.held.length) console.log(`books: price guard held ${pg.held.length} read(s) this run`);

  const inp: BookInputs = {
    nowMs,
    radar: radar.filter((t) => !pg.heldMints.has(t.mint)),
    quotes,
    watchExits,
    sellTests: xc,
    realVolume: rv,
    prevBuysH1: prevBuysFrom(stateDir, radar, nowMs),
    strategyBuys: strategyBuysFrom(stateDir, nowMs, s1.verdict.buyValidMin),
    fill,
    rugAlarms,
  };
  const plan = planBooks(rows, trackIn, inp, cfg);
  const added = appendBookLog(dir, rows, plan.rows, { version: cfg.version, hash: sha256 });
  const all = [...rows, ...added];
  Object.assign(rugs, plan.closedRugs);
  write(trackFile, plan.track);
  write(rugsFile, rugs);
  // Display only (Agent menu): open strategy positions with this run's price, and this run's answers per token.
  const after = replayBookLog(all, cfg);
  const radarPrice = Object.fromEntries(radar.map((t) => [t.mint, t.priceUsd]));
  write(path.join(dir, 'open.json'), {
    at: new Date(nowMs).toISOString(),
    positions: (['A', 'B', 'C'] as const).flatMap((b) =>
      after[b].open.map((p) => {
        const tr = plan.track[`${b}|${p.mint}|${p.entryAt}`];
        return { book: b, mint: p.mint, symbol: p.symbol, entryAt: p.entryAt, entryPrice: p.entryPrice, stake: p.stake, qty: p.qty, halfDone: p.halfDone, backUsd: p.backUsd, priceUsd: quotes[p.mint]?.priceUsd ?? radarPrice[p.mint] ?? null, peak: tr?.peak ?? null };
      }),
    ),
  });
  write(path.join(dir, 'checks-cycle.json'), { at: new Date(nowMs).toISOString(), checks: plan.checks.map((c) => ({ mint: c.mint, symbol: c.symbol, dangers: c.dangers, A: c.A, B: c.B, C: c.C })) });
  // A token's check row is written only when what decides changed since its
  // last written row, so the data branch stays small: about
  // 200 radar tokens every 15 minutes would otherwise add several MB a day.
  const lastFile = path.join(dir, 'checks-last.json');
  const last = readJson<Record<string, string>>(lastFile) ?? {};
  const changed = plan.checks.filter((c) => {
    // Price, age and buy counts move every run; the key keeps what decides:
    // scores, dangers, the volume label and each book's answer (numbers
    // stripped from the reason text).
    const why = (x: string) => x.replace(/[-+]?\d+(\.\d+)?/g, '#');
    const key = JSON.stringify([c.safety, c.safetyConfidence, c.opportunityConfidence, c.dangers, c.realVolume, why(c.A), why(c.B), why(c.C)]);
    if (last[c.mint] === key) return false;
    last[c.mint] = key;
    return true;
  });
  if (changed.length) {
    const f = path.join(dir, 'checks', `${new Date(nowMs).toISOString().slice(0, 10)}.jsonl`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, changed.map((c) => JSON.stringify(c)).join('\n') + '\n');
  }
  write(lastFile, last);

  // Devnet anchor of the log tip, at most hourly, only when the tip moved.
  const anchorsFile = path.join(dir, 'anchors.jsonl');
  const anchors = readJsonl<AnchorRow>(anchorsFile);
  const tip = bookTip(all);
  const lastSent = anchors.filter((a) => a.status === 'sent').pop();
  const due = all.length > 0 && (!lastSent || (lastSent.tipHash !== tip && nowMs - Date.parse(lastSent.anchoredAt) >= 55 * 60_000));
  const rpc = process.env.SOLANA_RPC_URL;
  if (due && rpc && /devnet/.test(rpc) && process.env.DEVNET_KEYPAIR_PATH) {
    const memo = booksMemoText(cfg.version, sha256, tip, all.length);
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

  const summary = { ...buildSummary(all, cfg, sha256, lockAt, rugs, nowMs, rp, fill), rows: all.length, tip, chainOk: true, lastAnchor: lastAnchor ? { at: lastAnchor.anchoredAt, rows: lastAnchor.rows, tx: lastAnchor.memoTx } : null };
  write(path.join(dir, 'summary.json'), summary);
  write(path.join(dir, 'daily', `${summary.today.day}.json`), { day: summary.today.day, generatedAt: summary.generatedAt, version: cfg.version, books: summary.today.books });
  write(out, {
    ...summary,
    recent: all.slice(-20).reverse().map((r) => ({ ts: r.ts, book: r.book, kind: r.kind, part: r.part, symbol: r.symbol, mint: r.mint, priceUsd: r.priceUsd, usd: r.usd, reason: r.reason, ...(r.returnPct !== undefined ? { returnPct: r.returnPct } : {}) })),
  });
  const buys = added.filter((r) => r.kind === 'buy');
  console.log(`books ${cfg.version}: ${added.length} new rows (${buys.filter((r) => ['A', 'B', 'C'].includes(r.book)).length} strategy buys, ${buys.length} buys in all), ${plan.checks.length} radar tokens checked (${changed.length} changed), ${all.length} rows`);
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(`books failed: ${e instanceof Error ? e.message : 'error'}`);
      process.exit(0);
    },
  );
}
