/**
 * Danger-signal report card sc1 (P1-17).
 *
 * Each collector run records which danger signals each radar token shows,
 * with the time Guardian first saw each one (state/signals/seen.json). The
 * card joins that with the Scoreboard's per-token 6-hour results for every
 * token Guardian checked: rug rate with the signal vs without it, each with
 * a Wilson 95% interval. Below minN per side it says "Collecting data".
 * The card never changes a verdict.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import { wilson, type Rate } from '../watch/replay';

export const SIGNAL_CARD_CONFIG_PATH = 'config/signal-card.json';

export interface SignalCardConfig {
  version: string;
  minN: number;
  toleranceMinutes: number;
  horizonHours: number;
}

export function loadSignalCardConfig(file: string): { cfg: SignalCardConfig; sha256: string } {
  const raw = fs.readFileSync(file, 'utf8');
  return { cfg: JSON.parse(raw) as SignalCardConfig, sha256: crypto.createHash('sha256').update(raw, 'utf8').digest('hex') };
}

export interface SignalToken {
  mint: string;
  top10Pct?: number | null;
  dangers?: string[];
  info?: { devHoldingPct?: number | null; mintAuthority?: boolean | null; freezeAuthority?: boolean | null; hasSocials?: boolean | null } | null;
  devBook?: { rugs?: number; shared?: boolean } | null;
  bundle?: { mergedTop10Pct?: number } | null;
  token2022?: { traps?: string[] } | null;
}

const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** The signals on the card: id, plain label, and the test on a radar token (null = not measured). */
export const SIGNALS: { id: string; label: string; test: (t: SignalToken) => boolean | null }[] = [
  { id: 'any_danger', label: 'Any danger rule fired', test: (t) => (Array.isArray(t.dangers) ? t.dangers.length > 0 : null) },
  { id: 'top10_over_30', label: 'Top 10 hold over 30% (pool left out)', test: (t) => (num(t.top10Pct) ? t.top10Pct > 30 : null) },
  { id: 'dev_over_5', label: 'Dev holds over 5%', test: (t) => (num(t.info?.devHoldingPct) ? (t.info!.devHoldingPct as number) > 5 : null) },
  { id: 'mint_not_revoked', label: 'Mint authority not revoked', test: (t) => (typeof t.info?.mintAuthority === 'boolean' ? t.info.mintAuthority : null) },
  { id: 'freeze_not_revoked', label: 'Freeze authority not revoked', test: (t) => (typeof t.info?.freezeAuthority === 'boolean' ? t.info.freezeAuthority : null) },
  { id: 'no_socials', label: 'No website or socials', test: (t) => (typeof t.info?.hasSocials === 'boolean' ? !t.info.hasSocials : null) },
  { id: 'dev_rugged_before', label: 'Creator rugged before', test: (t) => (t.devBook ? !t.devBook.shared && (t.devBook.rugs ?? 0) > 0 : null) },
  { id: 'bundled_top10', label: 'Shared-funder wallets push top 10 over 30%', test: (t) => (t.bundle && num(t.bundle.mergedTop10Pct) ? t.bundle.mergedTop10Pct > 30 : null) },
  { id: 'token2022_trap', label: 'Token-2022 trap', test: (t) => (t.token2022 ? (t.token2022.traps ?? []).length > 0 : null) },
];

/** mint -> signal id -> first time measured, with its value then. */
export type SeenLog = Record<string, Record<string, { at: string; on: boolean }>>;

/** Record each signal's first measurement per token. Later runs never overwrite it. */
export function recordSignals(seen: SeenLog, tokens: SignalToken[], nowIso: string): number {
  let added = 0;
  for (const t of tokens) {
    if (!t?.mint) continue;
    const row = (seen[t.mint] ??= {});
    for (const s of SIGNALS) {
      if (row[s.id]) continue;
      const v = s.test(t);
      if (v === null) continue;
      row[s.id] = { at: nowIso, on: v };
      added += 1;
    }
  }
  return added;
}

export interface TokenResult {
  mint: string;
  /** First sight (Scoreboard entry time). */
  ts: string;
  rug: boolean | null;
}

export interface CardRow {
  id: string;
  label: string;
  with: Rate;
  without: Rate;
  status: 'collecting' | 'riskier' | 'safer' | 'no-clear-difference';
  /** Only when status is riskier: what a next rules version could add. Never applied by the card. */
  proposal: string | null;
}

export function buildCard(seen: SeenLog, results: TokenResult[], cfg: SignalCardConfig): CardRow[] {
  const tol = cfg.toleranceMinutes * 60_000;
  return SIGNALS.map((s) => {
    let wk = 0, wn = 0, ok = 0, on = 0;
    for (const r of results) {
      if (r.rug === null) continue;
      const m = seen[r.mint]?.[s.id];
      if (!m || Date.parse(m.at) > Date.parse(r.ts) + tol) continue;
      if (m.on) {
        wn += 1;
        if (r.rug) wk += 1;
      } else {
        on += 1;
        if (r.rug) ok += 1;
      }
    }
    const w = wilson(wk, wn);
    const wo = wilson(ok, on);
    let status: CardRow['status'] = 'collecting';
    if (wn >= cfg.minN && on >= cfg.minN) {
      status = (w.lo as number) > (wo.hi as number) ? 'riskier' : (w.hi as number) < (wo.lo as number) ? 'safer' : 'no-clear-difference';
    }
    return {
      id: s.id,
      label: s.label,
      with: w,
      without: wo,
      status,
      proposal: status === 'riskier' ? `Candidate rule: treat "${s.label}" as a danger in the next radar version (needs a changelog, a backtest comparison and a devnet lock first)` : null,
    };
  });
}
