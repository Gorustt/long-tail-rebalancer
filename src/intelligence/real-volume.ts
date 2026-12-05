/**
 * Real Volume (rules rv1, config/real-volume.json) — how much of a
 * token's recent trading looks like wash trading, computed from the
 * CoinGecko pool trades page the radar ALREADY fetches every cycle
 * (GET /onchain/networks/solana/pools/{pool}/trades), so the default
 * check costs no extra call.
 *
 * Three patterns, fixed before any Guardian data was read (sources in
 * the config's changelog — Bitquery's 2026 wash-trading studies):
 *  - sameTxRoundTrip: a transaction that holds both a buy and a sell
 *    of the token. Every trade in it is matched.
 *  - walletRoundTrip: a wallet that bought AND sold in the window with
 *    min(buyUsd, sellUsd) / max(...) >= minRatio and >= minTrades
 *    trades. All its trades are matched.
 *  - dustPadding: trades under maxTradeUsd from a wallet with at least
 *    minWalletTrades trades in the window.
 * A trade matched by several patterns counts once.
 *
 * Display and research only: nothing here feeds Safety, Opportunity,
 * flags or decisions (p2-v2 / d1-v2 stay as they are). Pure — no I/O
 * except the config loader and the append helper at the bottom.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { TradeData } from './fetch';

export interface RealVolumeConfig {
  version: string;
  source: { rawCompare: { enabled: boolean; maxPerCycle: number } };
  patterns: {
    sameTxRoundTrip: { enabled: boolean };
    walletRoundTrip: { minRatio: number; minTrades: number };
    dustPadding: { maxTradeUsd: number; minWalletTrades: number };
  };
  verdict: {
    minTrades: number;
    minVolumeUsd: number;
    mostlyRealBelowPct: number;
    mostlyFakeFromPct: number;
    labels: { low: string; mid: string; high: string; none: string };
  };
  test: { minPerGroup: number };
}

export interface LoadedRealVolumeConfig {
  config: RealVolumeConfig;
  /** sha256 of the config file bytes — what the devnet memo anchors. */
  hash: string;
}

export const REAL_VOLUME_CONFIG_PATH = path.join('config', 'real-volume.json');

export function loadRealVolumeConfig(filePath: string = path.join(process.cwd(), REAL_VOLUME_CONFIG_PATH)): LoadedRealVolumeConfig {
  const raw = fs.readFileSync(filePath);
  const config = JSON.parse(raw.toString('utf8')) as RealVolumeConfig;
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  return { config, hash };
}

export type RealVolumeVerdict = 'low' | 'mid' | 'high' | 'none';

export interface RealVolumeResult {
  /** Trades in the window (after CoinGecko's own filter, unless this is the raw compare). */
  tradeCount: number;
  /** Trades with a USD volume (the ones that can be summed). */
  pricedTrades: number;
  /** Distinct wallets (tx_from_address). */
  wallets: number;
  /** First and last trade time in the window (ISO); span in minutes. */
  windowFrom: string | null;
  windowTo: string | null;
  windowMinutes: number | null;
  totalVolumeUsd: number;
  /** Total minus the volume any pattern matched. */
  realVolumeUsd: number;
  /** Matched / total, 0-100 (one decimal). null when there is no volume. */
  washSharePct: number | null;
  /** USD matched per pattern (a trade can appear in several; the total counts it once). */
  byPattern: { sameTxRoundTrip: number; walletRoundTrip: number; dustPadding: number };
  /** Share of wallets that traded on both sides, 0-100. null when no wallets. */
  bothSidesWalletPct: number | null;
  /** Trades per wallet. null when no wallets. */
  tradesPerWallet: number | null;
  verdict: RealVolumeVerdict;
  label: string;
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

export function computeRealVolume(trades: TradeData[], cfg: RealVolumeConfig): RealVolumeResult {
  const p = cfg.patterns;
  const priced = trades.filter((t) => t.volumeUsd !== null && Number.isFinite(t.volumeUsd) && (t.volumeUsd as number) >= 0);
  const matched = new Set<number>();
  const byPattern = { sameTxRoundTrip: 0, walletRoundTrip: 0, dustPadding: 0 };
  const vol = (i: number): number => (trades[i].volumeUsd ?? 0) as number;

  // sameTxRoundTrip: group by tx hash.
  if (p.sameTxRoundTrip.enabled) {
    const byTx = new Map<string, number[]>();
    trades.forEach((t, i) => {
      if (!t.txHash) return;
      const list = byTx.get(t.txHash) ?? [];
      list.push(i);
      byTx.set(t.txHash, list);
    });
    for (const idx of byTx.values()) {
      const kinds = new Set(idx.map((i) => trades[i].kind));
      if (kinds.has('buy') && kinds.has('sell')) {
        for (const i of idx) {
          byPattern.sameTxRoundTrip += vol(i);
          matched.add(i);
        }
      }
    }
  }

  // Per-wallet tallies.
  const byWallet = new Map<string, { idx: number[]; buyUsd: number; sellUsd: number; buys: number; sells: number }>();
  trades.forEach((t, i) => {
    if (!t.txFromAddress) return;
    const w = byWallet.get(t.txFromAddress) ?? { idx: [], buyUsd: 0, sellUsd: 0, buys: 0, sells: 0 };
    w.idx.push(i);
    if (t.kind === 'buy') {
      w.buys += 1;
      w.buyUsd += t.volumeUsd ?? 0;
    } else if (t.kind === 'sell') {
      w.sells += 1;
      w.sellUsd += t.volumeUsd ?? 0;
    }
    byWallet.set(t.txFromAddress, w);
  });

  let bothSides = 0;
  for (const w of byWallet.values()) {
    if (w.buys > 0 && w.sells > 0) bothSides += 1;
    // walletRoundTrip
    const hi = Math.max(w.buyUsd, w.sellUsd);
    const lo = Math.min(w.buyUsd, w.sellUsd);
    if (w.buys > 0 && w.sells > 0 && w.idx.length >= p.walletRoundTrip.minTrades && hi > 0 && lo / hi >= p.walletRoundTrip.minRatio) {
      for (const i of w.idx) {
        byPattern.walletRoundTrip += vol(i);
        matched.add(i);
      }
    }
    // dustPadding
    if (w.idx.length >= p.dustPadding.minWalletTrades) {
      for (const i of w.idx) {
        const v = trades[i].volumeUsd;
        if (v !== null && v < p.dustPadding.maxTradeUsd) {
          byPattern.dustPadding += v;
          matched.add(i);
        }
      }
    }
  }

  const total = priced.reduce((s, t) => s + (t.volumeUsd as number), 0);
  let matchedUsd = 0;
  for (const i of matched) matchedUsd += vol(i);
  const times = trades
    .map((t) => (t.blockTimestamp ? Date.parse(t.blockTimestamp) : NaN))
    .filter((x) => Number.isFinite(x))
    .sort((a, b) => a - b);
  const windowFrom = times.length > 0 ? new Date(times[0]).toISOString() : null;
  const windowTo = times.length > 0 ? new Date(times[times.length - 1]).toISOString() : null;
  const washSharePct = total > 0 ? round1((matchedUsd / total) * 100) : null;
  const v = cfg.verdict;
  let verdict: RealVolumeVerdict;
  if (trades.length < v.minTrades || total < v.minVolumeUsd || washSharePct === null) verdict = 'none';
  else if (washSharePct < v.mostlyRealBelowPct) verdict = 'low';
  else if (washSharePct >= v.mostlyFakeFromPct) verdict = 'high';
  else verdict = 'mid';
  return {
    tradeCount: trades.length,
    pricedTrades: priced.length,
    wallets: byWallet.size,
    windowFrom,
    windowTo,
    windowMinutes: times.length > 1 ? round1((times[times.length - 1] - times[0]) / 60_000) : null,
    totalVolumeUsd: round1(total),
    realVolumeUsd: round1(Math.max(0, total - matchedUsd)),
    washSharePct,
    byPattern: {
      sameTxRoundTrip: round1(byPattern.sameTxRoundTrip),
      walletRoundTrip: round1(byPattern.walletRoundTrip),
      dustPadding: round1(byPattern.dustPadding),
    },
    bothSidesWalletPct: byWallet.size > 0 ? round1((bothSides / byWallet.size) * 100) : null,
    tradesPerWallet: byWallet.size > 0 ? round1(trades.length / byWallet.size) : null,
    verdict,
    label: v.labels[verdict],
  };
}

/**
 * What CoinGecko's own filter removed: the same trades page fetched
 * with include_anomalous=true. Anomalous trades are the ones flagged
 * is_anomalous; the rest is what the default page shows.
 */
export interface RawCompare {
  fetchedAt: string;
  rawTradeCount: number;
  anomalousTradeCount: number;
  /** Anomalous USD / raw USD, 0-100. null when the raw page has no volume or the field is missing. */
  anomalousSharePct: number | null;
  /** rv1 on the raw page (anomalous trades included). */
  raw: RealVolumeResult;
}

export function computeRawCompare(
  rawTrades: (TradeData & { isAnomalous?: boolean | null })[],
  cfg: RealVolumeConfig,
  fetchedAt: string,
): RawCompare {
  const known = rawTrades.filter((t) => t.isAnomalous === true || t.isAnomalous === false);
  const anomalous = rawTrades.filter((t) => t.isAnomalous === true);
  const rawUsd = rawTrades.reduce((s, t) => s + (t.volumeUsd ?? 0), 0);
  const anomUsd = anomalous.reduce((s, t) => s + (t.volumeUsd ?? 0), 0);
  return {
    fetchedAt,
    rawTradeCount: rawTrades.length,
    anomalousTradeCount: anomalous.length,
    anomalousSharePct: known.length > 0 && rawUsd > 0 ? round1((anomUsd / rawUsd) * 100) : null,
    raw: computeRealVolume(rawTrades, cfg),
  };
}

/** One row per scored token per cycle: state/real-volume/YYYY-MM-DD.jsonl (append-only). */
export interface RealVolumeRow {
  ts: string;
  runId: string;
  mint: string;
  symbol: string | null;
  pool: string;
  /** When the trades page was received. */
  fetchedAt: string;
  source: string;
  rulesVersion: string;
  rulesHash: string;
  scoring: 'full' | 'light';
  result: RealVolumeResult;
  rawCompare?: RawCompare;
}

export function realVolumeRowsPath(stateDir: string, ts: string): string {
  const day = new Date(ts).toISOString().slice(0, 10);
  return path.join(stateDir, 'real-volume', `${day}.jsonl`);
}

export function appendRealVolumeRows(stateDir: string, rows: RealVolumeRow[]): string | null {
  if (rows.length === 0) return null;
  const filePath = realVolumeRowsPath(stateDir, rows[0].ts);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return filePath;
}

/** All rows from every day file, oldest first. Malformed lines are skipped. */
export function readRealVolumeRows(stateDir: string): RealVolumeRow[] {
  const dir = path.join(stateDir, 'real-volume');
  if (!fs.existsSync(dir)) return [];
  const out: RealVolumeRow[] = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as RealVolumeRow);
      } catch {
        // skip
      }
    }
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts));
}

/** Newest row per mint (for the token page and chat). */
export function latestRealVolumeByMint(rows: RealVolumeRow[]): Map<string, RealVolumeRow> {
  const m = new Map<string, RealVolumeRow>();
  for (const r of rows) {
    const prev = m.get(r.mint);
    if (!prev || r.ts >= prev.ts) m.set(r.mint, r);
  }
  return m;
}

/** First row per mint (the test's entry point: no lookahead). */
export function firstRealVolumeByMint(rows: RealVolumeRow[]): Map<string, RealVolumeRow> {
  const m = new Map<string, RealVolumeRow>();
  for (const r of rows) {
    const prev = m.get(r.mint);
    if (!prev || r.ts < prev.ts) m.set(r.mint, r);
  }
  return m;
}
