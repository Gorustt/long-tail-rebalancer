/**
 * Fill rule fl1 (config/fill-rule-fl1.json).
 *
 * A paper buy is logged only when the pool held at least minPoolVsBuy times
 * the buy size at the buy. Unknown liquidity counts as can't fill. Used by
 * every book's buy step and by the daily report for earlier trades. Pure.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const FILL_RULE_PATH = 'config/fill-rule-fl1.json';

export interface FillRule {
  version: string;
  minPoolVsBuy: number;
}

export function loadFillRule(filePath: string): { cfg: FillRule; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as FillRule, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

const money = (x: number): string => (x < 1 ? x.toPrecision(2) : Math.round(x).toLocaleString('en-US'));

/** Why a buy of buyUsd in a pool of poolUsd can't fill, or null when it can. A null rule passes everything. */
export function cantFillWhy(buyUsd: number, poolUsd: number | null | undefined, rule: FillRule | null | undefined): string | null {
  if (!rule) return null;
  const need = buyUsd * rule.minPoolVsBuy;
  if (typeof poolUsd !== 'number' || !isFinite(poolUsd)) return `can't fill: pool liquidity unknown, a $${money(buyUsd)} buy needs $${money(need)}`;
  if (poolUsd < need) return `can't fill: pool $${money(poolUsd)}, a $${money(buyUsd)} buy needs $${money(need)} (${rule.minPoolVsBuy}x)`;
  return null;
}

/** fl1 when its exact config hash is locked on devnet, else null. */
export function lockedFillRule(lockedAtFn: (version: string, hash: string) => string | null, cwd = process.cwd()): FillRule | null {
  const { cfg, sha256 } = loadFillRule(path.join(cwd, FILL_RULE_PATH));
  return lockedAtFn(cfg.version, sha256) ? cfg : null;
}
