/**
 * Guardian Watch — rules w1 (pure, no I/O).
 *
 * One observation of a held token goes in, together with what the
 * watch remembered from earlier checks; a verdict (HOLD / WARN / EXIT
 * / NO_DATA) with named signals comes out. Every signal says where its
 * number came from, so an alert can always show its sources.
 *
 * Unavailable data never becomes a signal: a missing input lowers the
 * verdict's coverage, it never produces a WARN or an EXIT, and it never
 * hides one either.
 */
import * as fs from 'fs';
import * as crypto from 'crypto';

export interface WatchConfig {
  version: string;
  changelog?: string[];
  methodology?: string;
  cadence: { actionsMinutes: number };
  targets: {
    demoWindowHours: number;
    maxDemoTokens: number;
    maxWalletTokens: number;
    minWalletValueUsd: number;
    demoPositionUsd: number;
  };
  budget: { maxCallsPerRun: number; slowRefreshMinutes: number };
  rules: {
    liquidityPulled: { lookbackHours: number; warnRatio: number; exitRatio: number };
    devSelling: { warnUsd: number; exitUsd: number; exitHoldingDropPts: number };
    whaleExit: { warnUsd: number; exitDistinctWallets: number; warnTop10DropPts: number };
    sellPressure: { windowMinutes: number; warnRatio: number; minSellUsd: number };
    priceCrash: { warn15mPct: number; exit5mPct: number; exit1hPct: number };
    safetyFlip: { enabled: boolean };
    holdersLeaving: { warnDropPct: number };
  };
  verdict: { warnsForExit: number };
}

export interface LoadedWatchConfig {
  config: WatchConfig;
  /** sha256 of the config file's exact bytes (written on every log row). */
  hash: string;
}

export function loadWatchConfig(filePath: string): LoadedWatchConfig {
  const text = fs.readFileSync(filePath, 'utf8');
  const config = JSON.parse(text) as WatchConfig;
  if (typeof config.version !== 'string' || config.rules === undefined) {
    throw new Error(`${filePath} is not a Guardian Watch config`);
  }
  return { config, hash: crypto.createHash('sha256').update(text, 'utf8').digest('hex') };
}

/** One recent pool trade, reduced to what the rules use. */
export interface WatchTrade {
  ts: string;
  kind: 'buy' | 'sell';
  wallet: string | null;
  volumeUsd: number;
}

/** What one check saw. Every field is null when the source did not give it. */
export interface WatchObservation {
  ts: string;
  mint: string;
  symbol: string | null;
  pool: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  priceChange5mPct: number | null;
  priceChange15mPct: number | null;
  priceChange1hPct: number | null;
  /** Recent trades of the primary pool (newest first or any order). null = trades not fetched. */
  trades: WatchTrade[] | null;
  devAddress: string | null;
  devHoldingPct: number | null;
  /** Addresses of the top-10 holders (CoinGecko top_holders). null = not fetched. */
  topHolders: string[] | null;
  top10Pct: number | null;
  holders: number | null;
  isHoneypot: boolean | null;
  freezeAuthoritySet: boolean | null;
  mintAuthoritySet: boolean | null;
}

/** What the watch remembers about one token between checks. */
export interface WatchMemory {
  /** Liquidity + price at each check (the lookback window is trimmed by the caller). */
  series: { ts: string; liquidityUsd: number | null; priceUsd: number | null; holders: number | null }[];
  /** Values when the watch started (for "flipped since entry"). */
  entry: {
    ts: string;
    priceUsd: number | null;
    freezeAuthoritySet: boolean | null;
    mintAuthoritySet: boolean | null;
    devHoldingPct: number | null;
    top10Pct: number | null;
  } | null;
  /** Last known slow values (token info / top holders), for comparisons. */
  lastDevHoldingPct: number | null;
  lastTop10Pct: number | null;
  /** Trades already counted (tx-level dedupe across overlapping pages), by "ts|wallet|usd". */
  lastTradeTs: string | null;
}

export type SignalCode =
  | 'LIQUIDITY_PULLED'
  | 'DEV_SELLING'
  | 'WHALE_EXIT'
  | 'SELL_PRESSURE'
  | 'PRICE_CRASH'
  | 'SAFETY_FLIP'
  | 'HOLDERS_LEAVING';

export interface WatchSignal {
  code: SignalCode;
  level: 'warn' | 'exit';
  /** Plain-English reason, with the number. */
  detail: string;
  /** Where the number came from. */
  source: string;
}

export type WatchLevel = 'HOLD' | 'WARN' | 'EXIT' | 'NO_DATA';

export interface WatchVerdict {
  level: WatchLevel;
  signals: WatchSignal[];
  /** Which input families had data this check (price, liquidity, trades, dev, holders, safety). */
  checked: string[];
  /** Which families were missing. */
  notChecked: string[];
}

const SRC_POOL = 'CoinGecko onchain /tokens/{mint}/pools';
const SRC_TRADES = 'CoinGecko onchain /pools/{pool}/trades';
const SRC_INFO = 'CoinGecko onchain /tokens/{mint}/info';
const SRC_HOLDERS = 'CoinGecko onchain /tokens/{mint}/top_holders';

function fmtUsd(x: number): string {
  if (x >= 1_000_000) return `$${(x / 1_000_000).toFixed(1)}M`;
  if (x >= 1_000) return `$${(x / 1_000).toFixed(1)}k`;
  return `$${Math.round(x)}`;
}

function pct(x: number): string {
  return `${x > 0 ? '+' : ''}${x.toFixed(0)}%`;
}

/**
 * Liquidity ratio corrected for the price move. In a constant-product
 * pool the USD value of the reserves scales with sqrt(price) when no
 * one adds or removes liquidity, so a pure price fall alone shrinks the
 * reserve value. ratio = (L / Lpeak) / sqrt(P / Ppeak): 1.0 means the
 * price explains the whole change, below 1 means liquidity LEFT.
 */
export function priceAdjustedLiquidityRatio(
  liquidity: number,
  price: number,
  peakLiquidity: number,
  priceAtPeak: number,
): number | null {
  if (!(liquidity >= 0) || !(price > 0) || !(peakLiquidity > 0) || !(priceAtPeak > 0)) return null;
  return liquidity / peakLiquidity / Math.sqrt(price / priceAtPeak);
}

export function evaluateWatch(
  obs: WatchObservation,
  memory: WatchMemory,
  cfg: WatchConfig,
): WatchVerdict {
  const signals: WatchSignal[] = [];
  const checked: string[] = [];
  const notChecked: string[] = [];
  const r = cfg.rules;
  const nowMs = Date.parse(obs.ts);

  // --- Price crash (pool price change) ---
  const hasPrice = obs.priceChange5mPct !== null || obs.priceChange15mPct !== null || obs.priceChange1hPct !== null;
  if (hasPrice) {
    checked.push('price');
    const c5 = obs.priceChange5mPct;
    const c15 = obs.priceChange15mPct;
    const c1h = obs.priceChange1hPct;
    if (c5 !== null && c5 <= r.priceCrash.exit5mPct) {
      signals.push({ code: 'PRICE_CRASH', level: 'exit', detail: `Price ${pct(c5)} in 5 min`, source: SRC_POOL });
    } else if (c1h !== null && c1h <= r.priceCrash.exit1hPct) {
      signals.push({ code: 'PRICE_CRASH', level: 'exit', detail: `Price ${pct(c1h)} in 1 hour`, source: SRC_POOL });
    } else if (c15 !== null && c15 <= r.priceCrash.warn15mPct) {
      signals.push({ code: 'PRICE_CRASH', level: 'warn', detail: `Price ${pct(c15)} in 15 min`, source: SRC_POOL });
    }
  } else {
    notChecked.push('price');
  }

  // --- Liquidity pulled (vs the peak in the lookback, price-adjusted) ---
  if (obs.liquidityUsd !== null && obs.priceUsd !== null) {
    checked.push('liquidity');
    const fromMs = nowMs - r.liquidityPulled.lookbackHours * 3_600_000;
    let peak: { liquidityUsd: number; priceUsd: number } | null = null;
    for (const p of memory.series) {
      const t = Date.parse(p.ts);
      if (!(t >= fromMs) || t >= nowMs) continue;
      if (p.liquidityUsd === null || p.priceUsd === null) continue;
      if (peak === null || p.liquidityUsd > peak.liquidityUsd) peak = { liquidityUsd: p.liquidityUsd, priceUsd: p.priceUsd };
    }
    if (peak !== null) {
      const ratio = priceAdjustedLiquidityRatio(obs.liquidityUsd, obs.priceUsd, peak.liquidityUsd, peak.priceUsd);
      if (ratio !== null) {
        const raw = 1 - obs.liquidityUsd / peak.liquidityUsd;
        const detail = `Money in the pool fell ${(raw * 100).toFixed(0)}%, from ${fmtUsd(peak.liquidityUsd)} to ${fmtUsd(obs.liquidityUsd)}. That is more than the price drop explains, so sellers may be pulling out`;
        if (ratio < r.liquidityPulled.exitRatio) {
          signals.push({ code: 'LIQUIDITY_PULLED', level: 'exit', detail, source: SRC_POOL });
        } else if (ratio < r.liquidityPulled.warnRatio) {
          signals.push({ code: 'LIQUIDITY_PULLED', level: 'warn', detail, source: SRC_POOL });
        }
      }
    }
  } else {
    notChecked.push('liquidity');
  }

  // --- Trades: dev selling, whales selling, sell pressure ---
  if (obs.trades !== null) {
    checked.push('trades');
    const since = memory.lastTradeTs;
    const fresh = obs.trades.filter((t) => since === null || t.ts > since);
    // Dev selling.
    if (obs.devAddress !== null) {
      const devSold = fresh
        .filter((t) => t.kind === 'sell' && t.wallet === obs.devAddress)
        .reduce((s, t) => s + t.volumeUsd, 0);
      if (devSold >= r.devSelling.exitUsd) {
        signals.push({ code: 'DEV_SELLING', level: 'exit', detail: `Developer wallet sold ${fmtUsd(devSold)}`, source: SRC_TRADES });
      } else if (devSold >= r.devSelling.warnUsd) {
        signals.push({ code: 'DEV_SELLING', level: 'warn', detail: `Developer wallet sold ${fmtUsd(devSold)}`, source: SRC_TRADES });
      }
    }
    // Whales (top-10 holders) selling.
    if (obs.topHolders !== null && obs.topHolders.length > 0) {
      const top = new Set(obs.topHolders);
      if (obs.devAddress !== null) top.delete(obs.devAddress);
      const byWallet = new Map<string, number>();
      for (const t of fresh) {
        if (t.kind !== 'sell' || t.wallet === null || !top.has(t.wallet)) continue;
        byWallet.set(t.wallet, (byWallet.get(t.wallet) ?? 0) + t.volumeUsd);
      }
      const big = [...byWallet.values()].filter((v) => v >= r.whaleExit.warnUsd);
      const total = [...byWallet.values()].reduce((s, v) => s + v, 0);
      if (big.length >= r.whaleExit.exitDistinctWallets) {
        signals.push({ code: 'WHALE_EXIT', level: 'exit', detail: `${big.length} of the 10 biggest holders sold ${fmtUsd(total)}`, source: `${SRC_TRADES} + top_holders` });
      } else if (big.length === 1) {
        signals.push({ code: 'WHALE_EXIT', level: 'warn', detail: `One of the 10 biggest holders sold ${fmtUsd(big[0])}`, source: `${SRC_TRADES} + top_holders` });
      }
    }
    // Sell pressure over the window.
    const winFrom = nowMs - r.sellPressure.windowMinutes * 60_000;
    let buyUsd = 0;
    let sellUsd = 0;
    for (const t of obs.trades) {
      const ts = Date.parse(t.ts);
      if (!(ts >= winFrom)) continue;
      if (t.kind === 'buy') buyUsd += t.volumeUsd;
      else sellUsd += t.volumeUsd;
    }
    if (sellUsd >= r.sellPressure.minSellUsd && sellUsd >= r.sellPressure.warnRatio * Math.max(buyUsd, 1)) {
      const ratio = buyUsd > 0 ? `${(sellUsd / buyUsd).toFixed(1)}x` : 'with no buys';
      signals.push({
        code: 'SELL_PRESSURE',
        level: 'warn',
        detail: `People sold ${fmtUsd(sellUsd)} and bought ${fmtUsd(buyUsd)} in the last ${r.sellPressure.windowMinutes} min (${ratio})`,
        source: SRC_TRADES,
      });
    }
  } else {
    notChecked.push('trades');
  }

  // --- Dev holding fell (token info) ---
  if (obs.devHoldingPct !== null) {
    checked.push('dev');
    const before = memory.lastDevHoldingPct;
    if (before !== null && before - obs.devHoldingPct >= r.devSelling.exitHoldingDropPts) {
      const already = signals.some((s) => s.code === 'DEV_SELLING' && s.level === 'exit');
      if (!already) {
        signals.push({
          code: 'DEV_SELLING',
          level: 'exit',
          detail: `Developer holding fell from ${before.toFixed(1)}% to ${obs.devHoldingPct.toFixed(1)}% of supply`,
          source: SRC_INFO,
        });
      }
    }
  } else {
    notChecked.push('dev');
  }

  // --- Top-10 share falling while price falls ---
  if (obs.top10Pct !== null) {
    checked.push('holders');
    const before = memory.lastTop10Pct;
    const falling = (obs.priceChange1hPct ?? 0) < 0;
    if (before !== null && falling && before - obs.top10Pct >= r.whaleExit.warnTop10DropPts) {
      if (!signals.some((s) => s.code === 'WHALE_EXIT')) {
        signals.push({
          code: 'WHALE_EXIT',
          level: 'warn',
          detail: `The 10 biggest holders went from ${before.toFixed(1)}% to ${obs.top10Pct.toFixed(1)}% of the coins while the price fell`,
          source: SRC_HOLDERS,
        });
      }
    }
  }

  // --- Holders leaving (count vs ~1h earlier) ---
  if (obs.holders !== null) {
    if (!checked.includes('holders')) checked.push('holders');
    const target = nowMs - 3_600_000;
    let ref: number | null = null;
    let best = Infinity;
    for (const p of memory.series) {
      if (p.holders === null) continue;
      const d = Math.abs(Date.parse(p.ts) - target);
      if (d < best && d <= 30 * 60_000) {
        best = d;
        ref = p.holders;
      }
    }
    if (ref !== null && ref > 0) {
      const drop = ((ref - obs.holders) / ref) * 100;
      if (drop >= r.holdersLeaving.warnDropPct) {
        signals.push({
          code: 'HOLDERS_LEAVING',
          level: 'warn',
          detail: `Holders down ${drop.toFixed(0)}% in about an hour (${ref} to ${obs.holders})`,
          source: SRC_INFO,
        });
      }
    }
  } else if (!checked.includes('holders')) {
    notChecked.push('holders');
  }

  // --- Safety flip (honeypot, authorities set since entry) ---
  if (r.safetyFlip.enabled) {
    const any = obs.isHoneypot !== null || obs.freezeAuthoritySet !== null || obs.mintAuthoritySet !== null;
    if (any) {
      checked.push('safety');
      if (obs.isHoneypot === true) {
        signals.push({ code: 'SAFETY_FLIP', level: 'exit', detail: 'CoinGecko marks this token as a honeypot (you may not be able to sell)', source: SRC_INFO });
      }
      const e = memory.entry;
      if (obs.freezeAuthoritySet === true && e !== null && e.freezeAuthoritySet === false) {
        signals.push({ code: 'SAFETY_FLIP', level: 'exit', detail: 'A freeze authority was set after the watch started (your tokens can be frozen)', source: SRC_INFO });
      }
      if (obs.mintAuthoritySet === true && e !== null && e.mintAuthoritySet === false) {
        signals.push({ code: 'SAFETY_FLIP', level: 'exit', detail: 'A mint authority was set after the watch started (new supply can be printed)', source: SRC_INFO });
      }
    } else {
      notChecked.push('safety');
    }
  }

  let level: WatchLevel;
  if (obs.priceUsd === null && obs.liquidityUsd === null) {
    level = 'NO_DATA';
  } else if (signals.some((s) => s.level === 'exit')) {
    level = 'EXIT';
  } else {
    const warnCodes = new Set(signals.filter((s) => s.level === 'warn').map((s) => s.code));
    level = warnCodes.size >= cfg.verdict.warnsForExit ? 'EXIT' : warnCodes.size >= 1 ? 'WARN' : 'HOLD';
  }
  return { level, signals, checked, notChecked };
}

const RANK: Record<WatchLevel, number> = { NO_DATA: 0, HOLD: 1, WARN: 2, EXIT: 3 };

/**
 * Should this verdict be sent as an alert? Only when the level goes up
 * (HOLD→WARN, WARN→EXIT, HOLD→EXIT), or at EXIT when a signal code that
 * was not in the last alert appears. A level going down is recorded but
 * not pushed (no "all clear" spam).
 */
export function shouldAlert(
  prevLevel: WatchLevel | null,
  prevCodes: string[],
  verdict: WatchVerdict,
): boolean {
  if (verdict.level === 'NO_DATA' || verdict.level === 'HOLD') return false;
  const prevRank = prevLevel === null ? RANK.HOLD : RANK[prevLevel];
  if (RANK[verdict.level] > prevRank) return true;
  if (verdict.level === 'EXIT') {
    const prev = new Set(prevCodes);
    return verdict.signals.some((s) => !prev.has(s.code));
  }
  return false;
}
