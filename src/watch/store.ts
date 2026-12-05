/**
 * Guardian Watch — state file + append-only, hash-chained watch log.
 *
 * Two places, never mixed:
 *  - public:  state/watch/          (the demo bag; committed to the
 *             guardian-data branch, shown to judges)
 *  - private: WATCH_PRIVATE_DIR      (the owner's own wallet; kept in
 *             the Actions cache only, never committed, never exported)
 *
 * The log only ever grows. Each row carries prevHash + hash (sha256 of
 * the row without `hash`), the rules version and the rules file hash,
 * so an alert can't be edited or back-dated after the fact. The tip is
 * anchored on Solana devnet (see anchor-cli.ts).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { WatchLevel, WatchMemory, WatchSignal } from './rules';
import { SlowInfo } from './fetch';

/** demo = public demo bag; wallet = read-only wallet; bought = handed over after a buy (Strategy / Telegram). */
export type WatchSource = 'demo' | 'wallet' | 'bought';

export interface ExitQuote {
  /** USD nominal that was quoted (position value, or the demo $100). */
  amountUsd: number;
  /** USDC out per the Jupiter quote. */
  receiveUsd: number;
  priceImpactPct: number | null;
  router: string;
  quotedAt: string;
}

export interface TargetState {
  mint: string;
  symbol: string | null;
  source: WatchSource;
  addedAt: string;
  /** Demo bag: the radar flag that put this token in the bag. */
  flag: { flagId: string; ts: string; preset: string; priceUsd: number | null } | null;
  /** Wallet: amount held (UI units) and decimals. */
  holding: { amount: number; decimals: number } | null;
  /** Token decimals, learned once from the mint account (needed for the exit quote). */
  decimals?: number | null;
  memory: WatchMemory;
  slow: SlowInfo | null;
  lastLevel: WatchLevel | null;
  lastCodes: string[];
  lastAlertAt: string | null;
  last: {
    ts: string;
    level: WatchLevel;
    signals: WatchSignal[];
    checked: string[];
    notChecked: string[];
    priceUsd: number | null;
    liquidityUsd: number | null;
    pool: string | null;
    exitQuote: ExitQuote | null;
  } | null;
}

export interface WatchState {
  rulesVersion: string;
  updatedAt: string | null;
  targets: Record<string, TargetState>;
}

export function statePath(dir: string): string {
  return path.join(dir, 'state.json');
}

export function readWatchState(dir: string, rulesVersion: string): WatchState {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(dir), 'utf8')) as WatchState;
    if (raw && typeof raw === 'object' && raw.targets && typeof raw.targets === 'object') {
      return { rulesVersion, updatedAt: raw.updatedAt ?? null, targets: raw.targets };
    }
  } catch {
    // missing or unreadable → fresh state
  }
  return { rulesVersion, updatedAt: null, targets: {} };
}

export function writeWatchState(dir: string, state: WatchState): void {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${statePath(dir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state) + '\n', 'utf8');
  fs.renameSync(tmp, statePath(dir));
}

export interface WatchLogRow {
  ts: string;
  kind: 'start' | 'level' | 'alert' | 'stop';
  mint: string;
  symbol: string | null;
  source: WatchSource;
  level: WatchLevel;
  signals: { code: string; level: 'warn' | 'exit'; detail: string }[];
  priceUsd: number | null;
  liquidityUsd: number | null;
  exitQuote: ExitQuote | null;
  /** Telegram delivery: true sent, false failed, null not configured / not an alert. */
  delivered: boolean | null;
  rulesVersion: string;
  rulesHash: string;
  prevHash: string;
  hash: string;
}

export const GENESIS = '0'.repeat(64);

export function rowHash(row: Omit<WatchLogRow, 'hash'>): string {
  return crypto.createHash('sha256').update(JSON.stringify(row), 'utf8').digest('hex');
}

function logDir(dir: string): string {
  return path.join(dir, 'log');
}

export function readWatchLog(dir: string): WatchLogRow[] {
  const d = logDir(dir);
  if (!fs.existsSync(d)) return [];
  const rows: WatchLogRow[] = [];
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      try {
        rows.push(JSON.parse(line) as WatchLogRow);
      } catch {
        // a torn last line is ignored; verifyWatchLog reports the chain
      }
    }
  }
  return rows;
}

export function verifyWatchLog(rows: WatchLogRow[]): boolean {
  let prev = GENESIS;
  for (const r of rows) {
    const { hash, ...rest } = r;
    if (r.prevHash !== prev || rowHash(rest) !== hash) return false;
    prev = hash;
  }
  return true;
}

export function tipHash(rows: WatchLogRow[]): string {
  return rows.length === 0 ? GENESIS : rows[rows.length - 1].hash;
}

/** Append rows (without prevHash/hash) to the chain; returns the stored rows. */
export function appendWatchLog(
  dir: string,
  rows: Omit<WatchLogRow, 'prevHash' | 'hash'>[],
): WatchLogRow[] {
  if (rows.length === 0) return [];
  const existing = readWatchLog(dir);
  if (!verifyWatchLog(existing)) {
    throw new Error('watch log chain is broken — refusing to append (nothing written)');
  }
  let prev = tipHash(existing);
  const out: WatchLogRow[] = [];
  for (const r of rows) {
    const withPrev = { ...r, prevHash: prev };
    const hash = rowHash(withPrev);
    out.push({ ...withPrev, hash });
    prev = hash;
  }
  const byDay = new Map<string, WatchLogRow[]>();
  for (const r of out) {
    const day = r.ts.slice(0, 10);
    byDay.set(day, [...(byDay.get(day) ?? []), r]);
  }
  fs.mkdirSync(logDir(dir), { recursive: true });
  for (const [day, list] of byDay) {
    fs.appendFileSync(path.join(logDir(dir), `${day}.jsonl`), list.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  }
  return out;
}
