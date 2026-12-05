/**
 * Launch check for radar p4-v1 (test mode): snipers and bundles from a
 * pool's first minute of trades (CoinGecko trades/range).
 *
 * What the endpoint gives (probe, 5 Dec 2026): any past window is still
 * served, with block numbers and wallets, but at most 100 trades, the
 * LATEST ones in the window. So the first minute is "measured" only
 * when it holds under 100 trades, or when its earliest trade is within
 * a few seconds of the pool's creation (the start is covered). A busy
 * launch with 100 trades starting late is "not measured", never
 * guessed.
 *
 * - sniperBuySharePct: buy volume (USD) in the first `earlyBlocks`
 *   blocks over all buy volume in the window.
 * - bundledBlocks: blocks among the first `earlyBlocks` with
 *   `bundleBuyers` or more different buying wallets.
 *
 * One call per token, ever: the result is cached by mint in
 * state/discovery/p4/launch.json (the launch never changes).
 */
import * as fs from 'fs';
import * as path from 'path';
import type { TradeData } from './fetch';

export interface LaunchRules {
  windowSeconds: number;
  earlyBlocks: number;
  bundleBuyers: number;
  startToleranceSeconds: number;
  maxTrades: number;
}

export interface LaunchFeatures {
  /** true when the window's start is covered (see the file comment). */
  measured: boolean;
  why: string;
  trades: number;
  firstTradeDelaySec: number | null;
  sniperBuySharePct: number | null;
  sniperWallets: number | null;
  bundledBlocks: number | null;
  /** Wallets that bought in the first earlyBlocks blocks (absent on entries cached before 6 Dec 2026). */
  sniperAddresses?: string[];
  /** Wallets that bought in a bundled block. */
  bundlerAddresses?: string[];
  pool: string;
  poolCreatedAt: string;
  checkedAt: string;
}

const round1 = (x: number): number => Math.round(x * 10) / 10;

/**
 * Pure: launch features from the raw trades/range page for the
 * minute(s) covering [created, created + windowSeconds]. Trades outside
 * that window are dropped first. A full page (maxTrades) holds only the
 * LATEST trades, so it counts as measured only when its earliest
 * in-window trade is within startToleranceSeconds of creation.
 */
export function launchFeatures(page: TradeData[], poolCreatedAt: string, pool: string, rules: LaunchRules, checkedAt: string): LaunchFeatures {
  const created = Date.parse(poolCreatedAt);
  const pageFull = page.length >= rules.maxTrades;
  const trades = Number.isFinite(created)
    ? page.filter((t) => {
        const ts = t.blockTimestamp ? Date.parse(t.blockTimestamp) : NaN;
        return Number.isFinite(ts) && ts >= created - 1000 && ts <= created + rules.windowSeconds * 1000;
      })
    : [];
  const base = { pool, poolCreatedAt, checkedAt, trades: trades.length };
  const times = trades.map((t) => Date.parse(t.blockTimestamp as string));
  const firstTs = times.length ? Math.min(...times) : null;
  const delay = firstTs !== null ? Math.max(0, Math.round((firstTs - created) / 1000)) : null;
  const empty = { firstTradeDelaySec: delay, sniperBuySharePct: null, sniperWallets: null, bundledBlocks: null };
  if (!Number.isFinite(created)) return { ...base, ...empty, measured: false, why: 'pool creation time unknown' };
  if (trades.length === 0) {
    return { ...base, ...empty, measured: false, why: pageFull ? 'page full of later trades, launch start not covered' : 'no trades in the first minute' };
  }
  const startCovered = delay !== null && delay <= rules.startToleranceSeconds;
  if (pageFull && !startCovered) {
    return { ...base, ...empty, measured: false, why: `page full (${page.length} trades) and the earliest returned is ${delay}s after creation` };
  }
  const blocks = trades.map((t) => t.blockNumber).filter((b): b is number => typeof b === 'number');
  if (blocks.length === 0) return { ...base, ...empty, measured: false, why: 'trades carry no block numbers' };
  const first = Math.min(...blocks);
  const buys = trades.filter((t) => t.kind === 'buy');
  const vol = (xs: TradeData[]): number => xs.reduce((s, t) => s + (t.volumeUsd ?? 0), 0);
  const early = buys.filter((t) => typeof t.blockNumber === 'number' && t.blockNumber < first + rules.earlyBlocks);
  const totalBuy = vol(buys);
  const perBlock = new Map<number, Set<string>>();
  for (const t of early) {
    if (!t.txFromAddress) continue;
    const s = perBlock.get(t.blockNumber as number) ?? new Set<string>();
    s.add(t.txFromAddress);
    perBlock.set(t.blockNumber as number, s);
  }
  return {
    ...base,
    measured: true,
    why: pageFull ? 'start of the first minute covered' : 'first minute complete',
    firstTradeDelaySec: delay,
    sniperBuySharePct: totalBuy > 0 ? round1((vol(early) / totalBuy) * 100) : null,
    sniperWallets: new Set(early.map((t) => t.txFromAddress).filter(Boolean)).size,
    bundledBlocks: [...perBlock.values()].filter((s) => s.size >= rules.bundleBuyers).length,
    sniperAddresses: [...new Set(early.map((t) => t.txFromAddress).filter((a): a is string => !!a))].slice(0, 100),
    bundlerAddresses: [...new Set([...perBlock.values()].filter((s) => s.size >= rules.bundleBuyers).flatMap((s) => [...s]))].slice(0, 100),
  };
}

export function launchCachePath(p4Dir: string): string {
  return path.join(p4Dir, 'launch.json');
}

export function readLaunchCache(p4Dir: string): Record<string, LaunchFeatures> {
  try {
    return JSON.parse(fs.readFileSync(launchCachePath(p4Dir), 'utf8')) as Record<string, LaunchFeatures>;
  } catch {
    return {};
  }
}

export function writeLaunchCache(p4Dir: string, cache: Record<string, LaunchFeatures>): void {
  fs.mkdirSync(p4Dir, { recursive: true });
  const tmp = launchCachePath(p4Dir) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cache) + '\n', 'utf8');
  fs.renameSync(tmp, launchCachePath(p4Dir));
}
