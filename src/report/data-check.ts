/**
 * Report data checks rp1 (config/report-rules-rp1.json).
 *
 * Leaves a closed paper trade out of a book's averages when a price read is
 * broken: a buy or sell price missing or not above 0, a pool that held less
 * than the stake at the buy (the paper buy could not have filled), or a sell
 * price more than maxSellBuyMultiple times the buy price. Pure; nothing in
 * the logs is changed, and every trade left out is listed with its reason.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import { cantFillWhy, type FillRule } from '../portfolio/fill-rule';

export const REPORT_RULES_PATH = 'config/report-rules-rp1.json';

export interface ReportRules {
  version: string;
  exclude: { minPoolVsStake: number; maxSellBuyMultiple: number };
}

export function loadReportRules(filePath: string): { cfg: ReportRules; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as ReportRules, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

/** The fields a check needs from a buy row and its closing sell row. */
export interface TradeLeg {
  priceUsd: number | null | undefined;
  usd?: number | null;
  poolUsd?: number | null;
}

const pos = (x: unknown): x is number => typeof x === 'number' && isFinite(x) && x > 0;
const money = (x: number): string => (x < 1 ? x.toPrecision(2) : x.toFixed(0));

/** Why a closed trade is left out, or null when its prices pass. */
export function badPriceWhy(buy: TradeLeg | undefined, sell: TradeLeg, rules: ReportRules): string | null {
  if (!buy) return 'no buy row for this sell';
  if (!pos(buy.priceUsd)) return 'buy price missing or not above 0';
  if (!pos(sell.priceUsd)) return 'sell price missing or not above 0';
  if (pos(buy.usd) && typeof buy.poolUsd === 'number' && isFinite(buy.poolUsd) && buy.poolUsd < buy.usd * rules.exclude.minPoolVsStake) {
    return 'pool held $' + money(buy.poolUsd) + ' at the buy, under the $' + money(buy.usd) + ' stake';
  }
  const mult = sell.priceUsd / buy.priceUsd;
  if (mult > rules.exclude.maxSellBuyMultiple) return 'sell price ' + Math.round(mult).toLocaleString('en-US') + 'x the buy price';
  return null;
}

export interface Excluded {
  symbol: string | null;
  mint: string;
  entryAt: string | null;
  returnPct: number | null;
  why: string;
}

/** Splits closing sells into the ones kept and the ones left out. buyOf finds a sell's buy row. */
export function splitBadPrices<T extends TradeLeg & { symbol: string | null; mint: string; entryAt?: string; returnPct?: number }>(
  closes: T[],
  buyOf: (sell: T) => TradeLeg | undefined,
  rules: ReportRules | null,
  fill: FillRule | null = null,
): { kept: T[]; excluded: Excluded[] } {
  if (!rules && !fill) return { kept: closes, excluded: [] };
  const kept: T[] = [];
  const excluded: Excluded[] = [];
  for (const c of closes) {
    const buy = buyOf(c);
    const why = (rules ? badPriceWhy(buy, c, rules) : null) ?? (fill && buy && typeof buy.usd === 'number' ? cantFillWhy(buy.usd, buy.poolUsd, fill) : null);
    if (why) excluded.push({ symbol: c.symbol, mint: c.mint, entryAt: c.entryAt ?? null, returnPct: c.returnPct ?? null, why });
    else kept.push(c);
  }
  return { kept, excluded };
}
