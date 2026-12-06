/**
 * Practice portfolio (pf1, pf2, pf3 since 6 Dec: half sale and trailing stop): one collector step.
 *
 *   node dist/scripts/portfolio.js [--stateDir state] [--snapshot snapshot] [--out snapshot/portfolio.json]
 *
 * Reads the radar, Watch and exit-check snapshots this run wrote, reads
 * fresh CoinGecko prices for open positions, writes paper buys and sells
 * to the hash-chained log (state/portfolio/log), anchors the log tip on
 * devnet about once an hour (DEVNET_KEYPAIR_PATH + a devnet
 * SOLANA_RPC_URL), and exports the public view. Nothing trades until the
 * exact pf1 config hash is in the devnet rules lock. Paper only: no swap
 * is ever built, signed or sent.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Connection } from '@solana/web3.js';
import { CoinGeckoClient } from '../src/coingecko/client';
import { loadDevnetKeypair, sendMemo } from '../src/decision/memo';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';
import { guardFile, lockedPriceGuard } from '../src/portfolio/price-guard';
import { lockedFillRule } from '../src/portfolio/fill-rule';
import { lockedRugAlarm, readAlarms } from '../src/portfolio/rug-alarm';
import {
  PORTFOLIO_CONFIG_PATH,
  PORTFOLIO_PREV_CONFIG_PATH,
  planSkips,
  appendTradeLog,
  loadPortfolioConfig,
  planRun,
  portfolioMemoText,
  readTradeLog,
  replayBooks,
  tipHash,
  verifyTradeLog,
  viewBooks,
  BOOKS,
  afterExitMints,
  afterExitSummary,
  exitAlertText,
  updateAfterExit,
  peakKey,
  type AfterExit,
  type Quote,
  type RadarLike,
} from '../src/portfolio/paper';
import { safeText, sendTelegramAlert } from '../src/watch/alert';

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

/**
 * pf3: the highest price the radar read for `mint` after `sinceIso`, from
 * the stored snapshots (state/snapshots/YYYY-MM-DD.jsonl). Seeds the high
 * of a position that was opened before the trailing stop existed.
 */
function snapshotHigh(stateDir: string, mint: string, sinceIso: string, nowMs: number): number | null {
  const dir = path.join(stateDir, 'snapshots');
  let high: number | null = null;
  for (let d = Date.parse(sinceIso.slice(0, 10)); d <= nowMs; d += 864e5) {
    const f = path.join(dir, `${new Date(d).toISOString().slice(0, 10)}.jsonl`);
    if (!fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.includes(mint)) continue;
      try {
        const r = JSON.parse(line) as { mint?: string; ts?: string; priceUsd?: number | null };
        if (r.mint === mint && typeof r.ts === 'string' && r.ts > sinceIso && typeof r.priceUsd === 'number' && r.priceUsd > 0) high = Math.max(high ?? 0, r.priceUsd);
      } catch {
        /* a torn line is skipped */
      }
    }
  }
  return high;
}

interface AnchorRow {
  anchoredAt: string;
  tipHash: string;
  rows: number;
  memo: string;
  memoTx: string | null;
  status: 'sent' | 'failed';
}

async function readQuotes(mints: string[]): Promise<Record<string, Quote>> {
  const out: Record<string, Quote> = {};
  if (!mints.length) return out;
  const client = new CoinGeckoClient();
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    const res = await client.get<{ data?: { attributes?: { address?: string; symbol?: string; price_usd?: string | null; total_reserve_in_usd?: string | null } }[] }>(
      `/onchain/networks/solana/tokens/multi/${chunk.join(',')}`,
    );
    for (const d of res.data ?? []) {
      const a = d.attributes ?? {};
      if (!a.address) continue;
      const p = Number(a.price_usd);
      const pool = Number(a.total_reserve_in_usd);
      out[a.address] = { mint: a.address, symbol: a.symbol ?? null, priceUsd: p > 0 ? p : null, poolUsd: pool > 0 ? pool : null };
    }
  }
  return out;
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const snapDir = path.resolve(arg('--snapshot', 'snapshot'));
  const out = path.resolve(arg('--out', path.join(snapDir, 'portfolio.json')));
  const dir = path.join(stateDir, 'portfolio');
  // pf2 runs once its own hash is locked on devnet; until then the locked pf1 keeps running.
  const lockFile = readRulesLock(stateDir);
  const next = loadPortfolioConfig(path.join(process.cwd(), PORTFOLIO_CONFIG_PATH));
  const prev = loadPortfolioConfig(path.join(process.cwd(), PORTFOLIO_PREV_CONFIG_PATH));
  const nextAt = lockedAt(lockFile, next.cfg.version, next.sha256);
  const { cfg, sha256 } = nextAt || !lockedAt(lockFile, prev.cfg.version, prev.sha256) ? next : prev;
  const lockAt = lockedAt(lockFile, cfg.version, sha256);
  if (!nextAt && cfg !== next.cfg) console.log(`portfolio: ${next.cfg.version} waits for its devnet lock; ${cfg.version} rules run`);
  const nowMs = Date.now();
  const write = (body: unknown) => {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(body) + '\n');
  };
  const base = { version: cfg.version, configHash: sha256, lockedAt: lockAt, startUsd: cfg.startUsd, stakeUsd: cfg.stakeUsd, generatedAt: new Date(nowMs).toISOString() };
  if (!lockAt) {
    console.log(`portfolio ${cfg.version}: rules not locked on devnet yet — no trades`);
    write({ ...base, note: 'rules not locked on devnet yet', books: null });
    return 0;
  }
  const rows = readTradeLog(dir);
  if (!verifyTradeLog(rows)) {
    console.log('portfolio: log chain is broken — no trades, nothing exported');
    return 0;
  }
  let radar = readJson<{ tokens?: RadarLike[] }>(path.join(snapDir, 'radar.json'))?.tokens ?? [];
  const watch = readJson<{ alerts?: { ts: string; mint: string; level: string }[] }>(path.join(snapDir, 'watch.json'));
  const exitck = readJson<{ tokens?: Record<string, { status: string }> }>(path.join(snapDir, 'exitcheck.json'));
  const pricesFile = path.join(dir, 'last-price.json');
  const lastPriceAt = readJson<Record<string, string>>(pricesFile) ?? {};
  const watchExits: Record<string, string[]> = {};
  for (const a of watch?.alerts ?? []) if (a.level === 'EXIT') (watchExits[a.mint] ??= []).push(a.ts);
  const exitStatus: Record<string, string> = {};
  for (const [m, r] of Object.entries(exitck?.tokens ?? {})) exitStatus[m] = r.status;

  const openMints = [...new Set(BOOKS.flatMap((b) => replayBooks(rows, cfg)[b].open.map((p) => p.mint)))];
  let quotes: Record<string, Quote> = {};
  try {
    quotes = await readQuotes([...new Set([...openMints, ...afterExitMints(rows, nowMs)])]);
  } catch (e) {
    console.log(`portfolio: price read failed (${e instanceof Error ? e.name : 'error'}); open positions use the radar price`);
  }
  // pf3: highest price read since each open position's buy (trailing stop).
  // A position without a stored high (opened before pf3) gets one from the
  // stored radar reads since its buy.
  const peaksFile = path.join(dir, 'peaks.json');
  const peaks = readJson<Record<string, number>>(peaksFile) ?? {};
  const openNow = replayBooks(rows, cfg);
  for (const b of BOOKS) {
    for (const p of openNow[b].open) {
      const k = peakKey(b, p);
      if (typeof peaks[k] !== 'number') peaks[k] = Math.max(p.entryPrice, snapshotHigh(stateDir, p.mint, p.entryAt, nowMs) ?? 0);
    }
  }
  // pg1: a price more than 10x the last accepted one is held one cycle (no buy, no sell, no new high).
  const pg = guardFile(path.join(dir, 'price-guard.json'), {
    ...Object.fromEntries(radar.map((t) => [t.mint, t.priceUsd])),
    ...Object.fromEntries(Object.entries(quotes).map(([m, q]) => [m, q.priceUsd])),
  }, nowMs, lockedPriceGuard((v, h) => lockedAt(lockFile, v, h)));
  if (pg.held.length) {
    console.log(`portfolio: price guard held ${pg.held.length} read(s) this run`);
    quotes = Object.fromEntries(Object.entries(quotes).filter(([m]) => !pg.heldMints.has(m)));
    radar = radar.filter((t) => !pg.heldMints.has(t.mint));
  }
  // fl1: a buy is logged only when the pool holds at least 20x the buy (once locked).
  const fill = lockedFillRule((v, h) => lockedAt(lockFile, v, h));
  // ra1: sell on a rug alarm raised after the buy (once locked).
  const rugAlarms = readAlarms(stateDir, lockedRugAlarm((v, h) => lockedAt(lockFile, v, h)));
  const inp = { nowMs, radar, quotes, watchExits, exitStatus, lastPriceAt, peaks, fill, rugAlarms };
  const planned = planRun(rows, inp, cfg);
  // pf2 skips (report only, not trades): first time each token is blocked, kept 48 h.
  const skipsFile = path.join(dir, 'skips.json');
  const skips = (readJson<SkipRow[]>(skipsFile) ?? []).filter((x) => nowMs - Date.parse(x.ts) <= 48 * 3_600_000);
  for (const k of planSkips(rows, inp, cfg)) {
    if (!skips.some((x) => x.mint === k.mint && x.reason === k.reason)) skips.push({ ts: new Date(nowMs).toISOString(), ...k });
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(skipsFile, JSON.stringify(skips) + '\n');
  const added = appendTradeLog(dir, rows, planned, { version: cfg.version, hash: sha256 });
  const all = [...rows, ...added];

  // Telegram (optional): one message for this run's Guardian exits, Watch exits included.
  const alert = exitAlertText(added, (x) => safeText(x, 80));
  if (alert) {
    const sent = await sendTelegramAlert(alert, { token: process.env.TELEGRAM_BOT_TOKEN, chatId: process.env.TELEGRAM_CHAT_ID });
    if (sent !== null) console.log(`portfolio: exit alert ${sent ? 'sent' : 'not delivered'}`);
  }

  // After each Guardian exit: did the token rug within 6 hours? (report only)
  const afterFile = path.join(dir, 'after-exit.json');
  const after = updateAfterExit(readJson<Record<string, AfterExit>>(afterFile) ?? {}, all, quotes, nowMs);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(afterFile, JSON.stringify(after) + '\n');

  // Last price time for each open position (stale rule).
  const radarBy = new Map(radar.map((t) => [t.mint, t]));
  const priceOf = (mint: string): number | null => quotes[mint]?.priceUsd ?? (radarBy.get(mint)?.priceUsd || null);
  const stillOpen = new Set(BOOKS.flatMap((b) => replayBooks(all, cfg)[b].open.map((p) => p.mint)));
  const nextPrices: Record<string, string> = {};
  for (const m of stillOpen) nextPrices[m] = priceOf(m) !== null ? base.generatedAt : (lastPriceAt[m] ?? base.generatedAt);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(pricesFile, JSON.stringify(nextPrices) + '\n');
  const booksAfter = replayBooks(all, cfg);
  const nextPeaks: Record<string, number> = {};
  for (const b of BOOKS) {
    for (const p of booksAfter[b].open) {
      const k = peakKey(b, p);
      nextPeaks[k] = Math.max(peaks[k] ?? p.entryPrice, priceOf(p.mint) ?? 0);
    }
  }
  fs.writeFileSync(peaksFile, JSON.stringify(nextPeaks) + '\n');

  // Devnet anchor of the log tip, at most hourly, only when the tip moved.
  const anchorsFile = path.join(dir, 'anchors.jsonl');
  const anchors = (fs.existsSync(anchorsFile) ? fs.readFileSync(anchorsFile, 'utf8').split('\n').filter(Boolean) : []).map((l) => JSON.parse(l) as AnchorRow);
  const tip = tipHash(all);
  const lastSent = anchors.filter((a) => a.status === 'sent').pop();
  const due = all.length > 0 && (!lastSent || (lastSent.tipHash !== tip && nowMs - Date.parse(lastSent.anchoredAt) >= 55 * 60_000));
  const rpc = process.env.SOLANA_RPC_URL;
  if (due && rpc && /devnet/.test(rpc) && process.env.DEVNET_KEYPAIR_PATH) {
    const memo = portfolioMemoText(cfg.version, sha256, tip, all.length);
    let memoTx: string | null = null;
    try {
      memoTx = await sendMemo(new Connection(rpc, 'confirmed'), loadDevnetKeypair(process.env.DEVNET_KEYPAIR_PATH, process.cwd()), memo);
    } catch {
      memoTx = null;
    }
    const row: AnchorRow = { anchoredAt: base.generatedAt, tipHash: tip, rows: all.length, memo, memoTx, status: memoTx ? 'sent' : 'failed' };
    fs.appendFileSync(anchorsFile, JSON.stringify(row) + '\n');
    anchors.push(row);
  }
  const sent = anchors.filter((a) => a.status === 'sent');
  const lastAnchor = sent[sent.length - 1] ?? null;
  write({
    ...base,
    books: viewBooks(all, cfg, priceOf),
    rows: all.length,
    afterExit: afterExitSummary(after),
    tip,
    chainOk: true,
    lastAnchor: lastAnchor ? { at: lastAnchor.anchoredAt, rows: lastAnchor.rows, tx: lastAnchor.memoTx } : null,
    day: all.filter((r) => r.ts >= new Date(nowMs - 864e5).toISOString()).slice(-200).reverse().map((r) => ({ ts: r.ts, book: r.book, kind: r.kind, symbol: r.symbol, mint: r.mint, reason: r.reason, ...(r.pnlUsd !== undefined ? { pnlUsd: r.pnlUsd } : {}) })),
    skips: skips.filter((x) => nowMs - Date.parse(x.ts) <= 864e5).reverse(),
    recent: all.slice(-12).reverse().map((r) => ({ ts: r.ts, book: r.book, kind: r.kind, symbol: r.symbol, mint: r.mint, priceUsd: r.priceUsd, usd: r.usd, reason: r.reason, ...(r.pnlUsd !== undefined ? { pnlUsd: r.pnlUsd } : {}), hash: r.hash })),
    source: 'Prices and pool money: GET /onchain/networks/solana/tokens/multi/{mints} and the radar snapshot, CoinGecko API',
  });
  console.log(`portfolio ${cfg.version}: ${added.length} new trades (${added.filter((r) => r.kind === 'buy').length} buys), ${all.length} rows`);
  return 0;
}

interface SkipRow {
  ts: string;
  mint: string;
  symbol: string | null;
  reason: string;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(`portfolio failed: ${e instanceof Error ? e.name : 'error'}`);
    process.exit(0);
  },
);
