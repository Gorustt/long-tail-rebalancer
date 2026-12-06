/**
 * Price jump guard pg1 (config/price-guard-pg1.json).
 *
 * Before a book uses a price read, it is compared with the last price that
 * book accepted for the same token. A read more than maxJump times the last
 * accepted price is held: for that cycle the token gets no price (no buy, no
 * sell, no new high). The next read at least confirmGapMin minutes later that
 * is still more than maxJump times the last accepted price confirms the jump,
 * and it is used from then on. A read back under the bound clears the hold.
 * Falls are not held, so a rug still sells at once. Pure.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const PRICE_GUARD_PATH = 'config/price-guard-pg1.json';

export interface PriceGuardConfig {
  version: string;
  maxJump: number;
  confirmGapMin: number;
}

export function loadPriceGuardConfig(filePath: string): { cfg: PriceGuardConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as PriceGuardConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

export interface GuardEntry {
  priceUsd: number;
  at: string;
  pending?: { priceUsd: number; at: string };
}
export type GuardState = Record<string, GuardEntry>;

export interface Held {
  mint: string;
  priceUsd: number;
  lastUsd: number;
  jump: number;
  at: string;
}

const pos = (x: unknown): x is number => typeof x === 'number' && isFinite(x) && x > 0;

/** One cycle of reads. Returns the new state and the reads held this cycle. */
export function guardPrices(state: GuardState, reads: Record<string, number | null | undefined>, nowMs: number, cfg: PriceGuardConfig): { state: GuardState; held: Held[] } {
  const next: GuardState = { ...state };
  const held: Held[] = [];
  const at = new Date(nowMs).toISOString();
  for (const [mint, p] of Object.entries(reads)) {
    if (!pos(p)) continue;
    const e = state[mint];
    if (!e || !pos(e.priceUsd) || p <= e.priceUsd * cfg.maxJump) {
      next[mint] = { priceUsd: p, at };
      continue;
    }
    const confirmed = e.pending && nowMs - Date.parse(e.pending.at) >= cfg.confirmGapMin * 60_000;
    if (confirmed) {
      next[mint] = { priceUsd: p, at };
      continue;
    }
    next[mint] = { ...e, pending: e.pending ?? { priceUsd: p, at } };
    held.push({ mint, priceUsd: p, lastUsd: e.priceUsd, jump: Math.round((p / e.priceUsd) * 10) / 10, at });
  }
  return { state: next, held };
}

/** Keeps entries read in the last keepDays only, so the state file stays small. */
export function pruneGuard(state: GuardState, nowMs: number, keepDays = 3): GuardState {
  const out: GuardState = {};
  for (const [m, e] of Object.entries(state)) if (nowMs - Date.parse(e.pending?.at ?? e.at) <= keepDays * 864e5) out[m] = e;
  return out;
}

/**
 * Reads a book's guard state from file, runs one cycle and writes it back.
 * cfg null (pg1 not locked yet) holds nothing and writes nothing.
 */
export function guardFile(file: string, reads: Record<string, number | null | undefined>, nowMs: number, cfg: PriceGuardConfig | null): { held: Held[]; heldMints: Set<string> } {
  if (!cfg) return { held: [], heldMints: new Set() };
  let state: GuardState = {};
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8')) as GuardState;
  } catch {
    state = {};
  }
  const r = guardPrices(state, reads, nowMs, cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(pruneGuard(r.state, nowMs)) + '\n');
  if (r.held.length) {
    const f = path.join(path.dirname(file), 'held', `${new Date(nowMs).toISOString().slice(0, 10)}.jsonl`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, r.held.map((h) => JSON.stringify({ ...h, rules: cfg.version })).join('\n') + '\n');
  }
  return { held: r.held, heldMints: new Set(r.held.map((h) => h.mint)) };
}

/** pg1 when its exact config hash is locked on devnet, else null. */
export function lockedPriceGuard(lockedAtFn: (version: string, hash: string) => string | null, cwd = process.cwd()): PriceGuardConfig | null {
  const { cfg, sha256 } = loadPriceGuardConfig(path.join(cwd, PRICE_GUARD_PATH));
  return lockedAtFn(cfg.version, sha256) ? cfg : null;
}
