/**
 * Guardian holdings status h1-v1: "Hold, take profit or get out?" for
 * each token a Solana wallet holds (config/holdings.json, locked on
 * devnet). Every input comes from the CoinGecko API; this file reads
 * the wallet (read-only, public data, nothing signed, nothing stored)
 * and applies the rule. Simulation only, not advice.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import type { CoinGeckoClient } from '../intelligence/coingecko';

export const HOLDINGS_CONFIG_PATH = 'config/holdings.json';
export const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export interface HoldingsConfig {
  version: string;
  read: { maxTokens: number; minValueUsd: number; skipCoinIds: string[]; pnlPerPage: number };
  topTraders: { max: number; botTradeCount: number; soldOutShare: number; minCounted: number };
  rules: {
    exit: { poolUsdBelow: number; fromHighPctAtMost: number; withChange6hBelow: number; topTradersSoldOutShareAtLeast: number };
    takeProfit: { gainPctAtLeast: number; change24hPctAtLeastWithoutBuyPrice: number; tradePaceBelow: number; fromHighPctAtMost: number };
    careful: { change24hPctAtMost: number; change6hPctAtMost: number; topTradersSoldOutShareAtLeast: number; tradePaceBelow: number };
    minCandles: number;
  };
}

export function loadHoldingsConfig(filePath: string): { cfg: HoldingsConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as HoldingsConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

export type HoldingStatus = 'EXIT' | 'TAKE_PROFIT' | 'WARN' | 'HOLD' | 'NO_DATA';

export const CALLS = {
  balances: 'GET /onchain/wallets/{address}/balances',
  pnl: 'GET /onchain/wallets/{address}/pnl',
  tokens: 'GET /onchain/networks/solana/tokens/multi/{mints}?include=top_pools',
  ohlcv: 'GET /onchain/networks/solana/pools/{pool}/ohlcv/hour',
  topTraders: 'GET /onchain/networks/solana/tokens/{mint}/top_traders',
} as const;

export interface Reason {
  text: string;
  call: string;
}

/** What the rule reads for one token. null = CoinGecko had no value. */
export interface HoldingInputs {
  poolUsd: number | null;
  priceUsd: number | null;
  change24h: number | null;
  /** Hourly candles [unixSec, o, h, l, c, v], any order. */
  candles: number[][];
  avgBuyUsd: number | null;
  topTraders: { counted: number; soldOut: number; holding: number; netBuyers: number } | null;
}

export interface Measures {
  change6h: number | null;
  change24h: number | null;
  fromHigh: number | null;
  tradePace: number | null;
  gain: number | null;
  soldOutShare: number | null;
}

const fin = (x: unknown): number | null => {
  const v = typeof x === 'string' && x.trim() !== '' ? Number(x) : x;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};
const pctOf = (now: number, then: number): number | null => (then > 0 ? (now / then - 1) * 100 : null);
const money = (x: number): string =>
  x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : x >= 1e3 ? `$${(x / 1e3).toFixed(1)}k` : `$${x.toFixed(0)}`;

export function measure(inp: HoldingInputs, cfg: HoldingsConfig): Measures {
  const c = inp.candles
    .filter((k) => Array.isArray(k) && k.length >= 6 && k.every((v) => typeof v === 'number' && Number.isFinite(v)))
    .sort((a, b) => a[0] - b[0]);
  const enough = c.length >= cfg.rules.minCandles;
  const last = c.length ? c[c.length - 1][4] : null;
  const change6h = enough && last !== null ? pctOf(last, c[c.length - 7][4]) : null;
  const day = c.slice(-24);
  const high = day.length ? Math.max(...day.map((k) => k[2])) : null;
  const fromHigh = enough && last !== null && high !== null ? pctOf(last, high) : null;
  let tradePace: number | null = null;
  if (c.length >= 24) {
    const recent = c.slice(-6).reduce((s, k) => s + k[5], 0);
    const before = c.slice(-24, -6).reduce((s, k) => s + k[5], 0) / 3;
    tradePace = before > 0 ? recent / before : null;
  }
  const change24h = inp.change24h ?? (c.length >= 25 && last !== null ? pctOf(last, c[c.length - 25][4]) : null);
  const price = inp.priceUsd ?? last;
  const gain = price !== null && inp.avgBuyUsd !== null && inp.avgBuyUsd > 0 ? pctOf(price, inp.avgBuyUsd) : null;
  const tt = inp.topTraders;
  const soldOutShare = tt && tt.counted >= cfg.topTraders.minCounted ? tt.soldOut / tt.counted : null;
  return { change6h, change24h, fromHigh, tradePace, gain, soldOutShare };
}

export interface StatusResult {
  status: HoldingStatus;
  /** One plain sentence, the verdict first. */
  verdict: string;
  /** At most 3, each tied to a number and its CoinGecko call. */
  reasons: Reason[];
  notChecked: string[];
  measures: Measures;
}

/** Apply h1-v1 (first match wins: Get out, Take profit, Careful, OK to hold). */
export function holdingStatus(inp: HoldingInputs, cfg: HoldingsConfig): StatusResult {
  const m = measure(inp, cfg);
  const R = cfg.rules;
  const notChecked: string[] = [];
  if (inp.poolUsd === null) notChecked.push('Money in the pool');
  if (m.change6h === null) notChecked.push('Price trend (needs 7 hourly candles)');
  if (m.tradePace === null) notChecked.push('Trade pace (needs 24 hourly candles)');
  if (m.gain === null) notChecked.push('Your profit (no average buy price on CoinGecko)');
  if (m.soldOutShare === null) notChecked.push('Top traders');

  const R6 = (x: number): Reason => ({ text: `Price ${x >= 0 ? 'is up' : 'fell'} ${Math.abs(Math.round(x))}% in the last 6 hours`, call: CALLS.ohlcv });
  const R24 = (x: number): Reason => ({ text: `Price ${x >= 0 ? 'is up' : 'fell'} ${Math.abs(Math.round(x))}% in 24 hours`, call: CALLS.balances });
  const RH = (x: number): Reason => ({ text: `It trades ${Math.abs(Math.round(x))}% below today's high`, call: CALLS.ohlcv });
  const RP = (x: number): Reason => ({
    text: x >= 1 ? `Trading in the last 6 hours is ${x.toFixed(1)}x the pace before` : `Trading slowed: the last 6 hours ran at ${Math.round(x * 100)}% of the pace before`,
    call: CALLS.ohlcv,
  });
  const RG = (x: number): Reason => ({ text: `You are ${x >= 0 ? 'up' : 'down'} ${Math.abs(Math.round(x))}% on your average buy price`, call: CALLS.pnl });
  const tt = inp.topTraders;
  const RT = (): Reason => ({
    text: `${tt!.soldOut} of ${tt!.counted} top traders by profit sold out; ${tt!.holding} still ${tt!.holding === 1 ? 'holds' : 'hold'} it`,
    call: CALLS.topTraders,
  });
  const RTh = (): Reason => ({
    text: `${tt!.holding} of ${tt!.counted} top traders by profit still hold it${tt!.netBuyers > 0 ? `, ${tt!.netBuyers} bought more than they sold` : ''}`,
    call: CALLS.topTraders,
  });
  const done = (status: HoldingStatus, verdict: string, first: Reason[], extra: Reason[]): StatusResult => {
    const seen = new Set<string>();
    const reasons = [...first, ...extra].filter((r) => (seen.has(r.text) ? false : (seen.add(r.text), true))).slice(0, 3);
    return { status, verdict, reasons, notChecked, measures: m };
  };
  const context: Reason[] = [];
  if (m.gain !== null) context.push(RG(m.gain));
  if (m.change6h !== null) context.push(R6(m.change6h));
  if (tt && m.soldOutShare !== null) context.push(m.soldOutShare >= 0.5 ? RT() : RTh());
  if (m.tradePace !== null) context.push(RP(m.tradePace));
  if (m.change24h !== null) context.push(R24(m.change24h));

  if (m.change6h === null && inp.poolUsd === null) {
    return done('NO_DATA', 'Not enough data: CoinGecko has no price candles or pool money for this token yet.', [], []);
  }

  // Get out
  if (inp.poolUsd !== null && inp.poolUsd < R.exit.poolUsdBelow) {
    return done('EXIT', 'Get out: the pool is too thin to sell into safely.', [{ text: `Only ${money(inp.poolUsd)} of money is in its pools`, call: CALLS.balances }], context);
  }
  if (m.fromHigh !== null && m.change6h !== null && m.fromHigh <= R.exit.fromHighPctAtMost && m.change6h < R.exit.withChange6hBelow) {
    return done('EXIT', 'Get out: the price broke down and is still falling.', [RH(m.fromHigh), R6(m.change6h)], context);
  }
  if (m.soldOutShare !== null && m.change6h !== null && m.soldOutShare >= R.exit.topTradersSoldOutShareAtLeast && m.change6h < 0) {
    return done('EXIT', 'Get out: most top traders already sold and the price is falling.', [RT(), R6(m.change6h)], context);
  }

  // Take profit
  const fading: Reason[] = [];
  if (m.tradePace !== null && m.tradePace < R.takeProfit.tradePaceBelow) fading.push(RP(m.tradePace));
  if (m.fromHigh !== null && m.fromHigh <= R.takeProfit.fromHighPctAtMost) fading.push(RH(m.fromHigh));
  if (fading.length > 0) {
    if (m.gain !== null && m.gain >= R.takeProfit.gainPctAtLeast) {
      return done('TAKE_PROFIT', 'Take profit: you are well up and the run is losing steam.', [RG(m.gain), ...fading], context);
    }
    if (m.gain === null && m.change24h !== null && m.change24h >= R.takeProfit.change24hPctAtLeastWithoutBuyPrice) {
      return done('TAKE_PROFIT', 'Take profit: it ran hard today and the run is losing steam.', [R24(m.change24h), ...fading], context);
    }
  }

  // Careful
  const careful: Reason[] = [];
  const C = R.careful;
  if (m.change24h !== null && m.change24h <= C.change24hPctAtMost) careful.push(R24(m.change24h));
  if (m.change6h !== null && m.change6h <= C.change6hPctAtMost) careful.push(R6(m.change6h));
  if (m.soldOutShare !== null && m.soldOutShare >= C.topTradersSoldOutShareAtLeast) careful.push(RT());
  if (m.tradePace !== null && m.tradePace < C.tradePaceBelow) careful.push(RP(m.tradePace));
  if (careful.length > 0) return done('WARN', 'Careful: warning signs, watch it closely.', careful, context);

  return done('HOLD', 'OK to hold: no warning sign in the latest data.', [], context);
}

/* ---------------- reading a wallet (CoinGecko API only) ---------------- */

export interface TopTraderRow {
  balance: number;
  buys: number;
  sells: number;
  buyAmount: number;
  sellAmount: number;
}

export function summarizeTopTraders(body: unknown, cfg: HoldingsConfig): HoldingInputs['topTraders'] {
  const list = (body as { data?: { attributes?: { traders?: unknown } } })?.data?.attributes?.traders;
  if (!Array.isArray(list)) return null;
  const rows: TopTraderRow[] = (list as Record<string, unknown>[])
    .filter((t) => t && typeof t === 'object')
    .map((t) => ({
      balance: fin(t.token_balance) ?? 0,
      buys: fin(t.total_buy_count) ?? 0,
      sells: fin(t.total_sell_count) ?? 0,
      buyAmount: fin(t.total_buy_token_amount) ?? 0,
      sellAmount: fin(t.total_sell_token_amount) ?? 0,
    }))
    .filter((t) => t.buys + t.sells <= cfg.topTraders.botTradeCount && t.buyAmount > 0)
    .slice(0, cfg.topTraders.max);
  const soldOut = rows.filter((t) => t.sellAmount >= cfg.topTraders.soldOutShare * t.buyAmount).length;
  return {
    counted: rows.length,
    soldOut,
    // "Still holds" = kept more than a sold-out trader would (dust left after selling out is not holding).
    holding: rows.filter((t) => t.balance > 0 && t.sellAmount < cfg.topTraders.soldOutShare * t.buyAmount).length,
    netBuyers: rows.filter((t) => t.buyAmount > t.sellAmount && t.balance > 0).length,
  };
}

export interface HoldingRow {
  mint: string;
  symbol: string | null;
  name: string | null;
  imageUrl: string | null;
  pool: string | null;
  valueUsd: number | null;
  priceUsd: number | null;
  result: StatusResult;
}

export interface WalletRead {
  version: string;
  at: string;
  address: string;
  totalTokens: number;
  leftOut: { dust: number; stable: number; beyondMax: number };
  holdings: HoldingRow[];
  calls: string[];
  callCount: number;
  note: string;
}

type Get = (path: string, params?: Record<string, string>) => Promise<unknown>;

const safeImg = (u: unknown): string | null =>
  typeof u === 'string' && /^https:\/\/([a-z0-9-]+\.)*(coingecko|geckoterminal)\.com\//i.test(u) ? u : null;

/** Read a wallet and give each token its h1-v1 status. Throws only on a bad address or a failed balances call. */
export async function readWallet(client: Pick<CoinGeckoClient, 'get'> | { get: Get }, address: string, cfg: HoldingsConfig, nowIso = new Date().toISOString()): Promise<WalletRead> {
  if (!SOLANA_ADDRESS_RE.test(address)) throw new Error('not a Solana address');
  let calls = 0;
  const get: Get = async (p, q = {}) => {
    calls += 1;
    return client.get(p, q);
  };
  const balBody = (await get(`/onchain/wallets/${address}/balances`, {
    networks: 'solana',
    token_type: 'non_native',
    sort: 'value_usd_desc',
    per_page: '50',
  })) as { data?: { attributes?: { balances?: Record<string, unknown>[]; total_holdings?: unknown } } };
  const all = Array.isArray(balBody?.data?.attributes?.balances) ? balBody.data!.attributes!.balances! : [];
  const skip = new Set(cfg.read.skipCoinIds);
  const leftOut = { dust: 0, stable: 0, beyondMax: 0 };
  const kept: Record<string, unknown>[] = [];
  for (const b of all) {
    const mint = typeof b.address === 'string' ? b.address : '';
    if (!SOLANA_ADDRESS_RE.test(mint)) continue;
    if (typeof b.coingecko_coin_id === 'string' && skip.has(b.coingecko_coin_id)) {
      leftOut.stable += 1;
      continue;
    }
    const v = fin(b.value_usd);
    if (v !== null && v < cfg.read.minValueUsd) {
      leftOut.dust += 1;
      continue;
    }
    if (kept.length >= cfg.read.maxTokens) {
      leftOut.beyondMax += 1;
      continue;
    }
    kept.push(b);
  }
  const mints = kept.map((b) => b.address as string);

  const avgBuy = new Map<string, number>();
  if (mints.length) {
    try {
      const pnl = (await get(`/onchain/wallets/${address}/pnl`, { networks: 'solana', per_page: String(cfg.read.pnlPerPage) })) as {
        data?: { attributes?: { token_stats?: Record<string, unknown>[] } };
      };
      for (const s of pnl?.data?.attributes?.token_stats ?? []) {
        const a = fin(s.average_buy_price_usd);
        if (typeof s.address === 'string' && a !== null && a > 0) avgBuy.set(s.address, a);
      }
    } catch {
      /* no buy prices: profit is named as not checked */
    }
  }

  const poolOf = new Map<string, string>();
  const meta = new Map<string, { name: string | null; image: string | null }>();
  if (mints.length) {
    try {
      const multi = (await get(`/onchain/networks/solana/tokens/multi/${mints.join(',')}`, { include: 'top_pools' })) as {
        data?: { attributes?: Record<string, unknown>; relationships?: { top_pools?: { data?: { id?: string }[] } } }[];
      };
      for (const t of multi?.data ?? []) {
        const a = t.attributes ?? {};
        const mint = typeof a.address === 'string' ? a.address : null;
        if (!mint) continue;
        const pid = t.relationships?.top_pools?.data?.[0]?.id;
        if (typeof pid === 'string' && pid.startsWith('solana_')) poolOf.set(mint, pid.slice(7));
        meta.set(mint, { name: typeof a.name === 'string' ? a.name : null, image: safeImg(a.image_url) });
      }
    } catch {
      /* no pools: candles are named as not checked */
    }
  }

  const holdings: HoldingRow[] = [];
  for (const b of kept) {
    const mint = b.address as string;
    const pool = poolOf.get(mint) ?? null;
    let candles: number[][] = [];
    if (pool && SOLANA_ADDRESS_RE.test(pool)) {
      try {
        const o = (await get(`/onchain/networks/solana/pools/${pool}/ohlcv/hour`, { aggregate: '1', limit: '48', currency: 'usd', token: 'base' })) as {
          data?: { attributes?: { ohlcv_list?: unknown } };
        };
        const l = o?.data?.attributes?.ohlcv_list;
        if (Array.isArray(l)) candles = l.filter((k): k is number[] => Array.isArray(k)).map((k) => k.map((x) => Number(x)));
      } catch {
        /* named as not checked */
      }
    }
    let topTraders: HoldingInputs['topTraders'] = null;
    try {
      topTraders = summarizeTopTraders(await get(`/onchain/networks/solana/tokens/${mint}/top_traders`, { include_address_label: 'false' }), cfg);
    } catch {
      /* named as not checked */
    }
    const priceUsd = fin(b.price_usd);
    const inputs: HoldingInputs = {
      poolUsd: fin(b.total_reserve_in_usd),
      priceUsd,
      change24h: fin(b.h24_price_change_percentage),
      candles,
      avgBuyUsd: avgBuy.get(mint) ?? null,
      topTraders,
    };
    const m = meta.get(mint);
    holdings.push({
      mint,
      symbol: typeof b.symbol === 'string' ? b.symbol : null,
      name: m?.name ?? (typeof b.name === 'string' ? b.name : null),
      imageUrl: m?.image ?? null,
      pool,
      valueUsd: fin(b.value_usd),
      priceUsd,
      result: holdingStatus(inputs, cfg),
    });
  }
  return {
    version: cfg.version,
    at: nowIso,
    address,
    totalTokens: all.length,
    leftOut,
    holdings,
    calls: [CALLS.balances, CALLS.pnl, CALLS.tokens, CALLS.ohlcv, CALLS.topTraders],
    callCount: calls,
    note: 'Read-only public data from the CoinGecko API. Nothing is signed or stored. A screening signal, not advice.',
  };
}

