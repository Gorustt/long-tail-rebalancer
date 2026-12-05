/**
 * Deployer book dv1 (P1-16).
 *
 * CoinGecko's token info gives the creator wallet (developer_address). The
 * info cache keeps it for 48 hours; this book keeps every creator wallet
 * with each token it launched and that token's outcome from the flag log,
 * for good. A creator whose earlier token rugged is a danger signal, applied
 * only after the dv1 config hash is locked on devnet.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const DEPLOYER_CONFIG_PATH = 'config/deployer.json';
export const DEPLOYER_SOURCE = 'Creator wallet from CoinGecko token info + Guardian flag outcomes';

export interface DeployerConfig {
  version: string;
  danger: { minEarlierRugs: number };
  maxLaunchesForOnePerson: number;
}

export function loadDeployerConfig(file: string): { cfg: DeployerConfig; sha256: string } {
  const raw = fs.readFileSync(file, 'utf8');
  return { cfg: JSON.parse(raw) as DeployerConfig, sha256: crypto.createHash('sha256').update(raw, 'utf8').digest('hex') };
}

export type MintOutcome = 'RUG' | 'RUN' | 'OPEN' | 'NONE';

export interface BookEntry {
  firstSeen: string;
  symbol: string | null;
  /** null = never flagged, so Guardian has no outcome for it. */
  outcome: MintOutcome | null;
  outcomeAt: string | null;
}

export interface DeployerBook {
  devs: Record<string, { mints: Record<string, BookEntry> }>;
}

export interface FlagLite {
  flagId: string;
  mint: string;
  ts: string;
}
export interface OutcomeLite {
  flagId: string;
  ts: string;
  status: 'RUN' | 'RUG' | 'PENDING' | 'EXPIRED';
}

const RANK: Record<MintOutcome, number> = { RUG: 3, RUN: 2, OPEN: 1, NONE: 0 };
const OF: Record<OutcomeLite['status'], MintOutcome> = { RUG: 'RUG', RUN: 'RUN', PENDING: 'OPEN', EXPIRED: 'NONE' };

/** Each mint's outcome: latest row per flag, then the worst over its flags (RUG > RUN > OPEN > NONE). */
export function mintOutcomes(flags: FlagLite[], outcomes: OutcomeLite[]): Record<string, { outcome: MintOutcome; at: string }> {
  const mintOf = new Map(flags.map((f) => [f.flagId, f.mint]));
  const latest = new Map<string, OutcomeLite>();
  for (const o of outcomes) {
    const prev = latest.get(o.flagId);
    if (!prev || o.ts >= prev.ts) latest.set(o.flagId, o);
  }
  const out: Record<string, { outcome: MintOutcome; at: string }> = {};
  for (const [flagId, o] of latest) {
    const mint = mintOf.get(flagId);
    if (!mint) continue;
    const v = OF[o.status];
    const prev = out[mint];
    if (!prev || RANK[v] > RANK[prev.outcome]) out[mint] = { outcome: v, at: o.ts };
  }
  return out;
}

/** Add new creator/mint pairs and refresh outcomes. Nothing is ever dropped. */
export function updateBook(
  book: DeployerBook,
  devByMint: Record<string, string | null | undefined>,
  symbols: Record<string, string | null | undefined>,
  outcomes: Record<string, { outcome: MintOutcome; at: string }>,
  nowIso: string,
): DeployerBook {
  const devs = book.devs ?? {};
  for (const [mint, dev] of Object.entries(devByMint)) {
    if (!dev) continue;
    const d = (devs[dev] ??= { mints: {} });
    d.mints[mint] ??= { firstSeen: nowIso, symbol: symbols[mint] ?? null, outcome: null, outcomeAt: null };
    if (!d.mints[mint].symbol && symbols[mint]) d.mints[mint].symbol = symbols[mint] ?? null;
  }
  for (const d of Object.values(devs)) {
    for (const [mint, e] of Object.entries(d.mints)) {
      const o = outcomes[mint];
      if (o && (e.outcome !== o.outcome || e.outcomeAt !== o.at)) {
        e.outcome = o.outcome;
        e.outcomeAt = o.at;
      }
    }
  }
  return { devs };
}

export interface DevRecord {
  launches: number;
  /** Other tokens of the same wallet. */
  others: number;
  rugs: number;
  runs: number;
  rugSymbols: string[];
  /** A launchpad or shared address rather than one person. */
  shared: boolean;
}

/** The creator's record without `mint` itself; only outcomes recorded before `beforeIso` count. */
export function devRecord(book: DeployerBook, dev: string, mint: string, beforeIso: string, cfg: DeployerConfig): DevRecord {
  const mints = book.devs?.[dev]?.mints ?? {};
  const others = Object.entries(mints).filter(([m]) => m !== mint);
  const done = (e: BookEntry) => e.outcomeAt !== null && e.outcomeAt < beforeIso;
  const rugs = others.filter(([, e]) => e.outcome === 'RUG' && done(e));
  return {
    launches: Object.keys(mints).length,
    others: others.length,
    rugs: rugs.length,
    runs: others.filter(([, e]) => e.outcome === 'RUN' && done(e)).length,
    rugSymbols: rugs.map(([m, e]) => e.symbol ?? `${m.slice(0, 4)}…`).slice(0, 3),
    shared: Object.keys(mints).length > cfg.maxLaunchesForOnePerson,
  };
}

export function isDanger(r: DevRecord, cfg: DeployerConfig): boolean {
  return !r.shared && r.rugs >= cfg.danger.minEarlierRugs;
}

export function devText(r: DevRecord): string {
  if (r.shared) return `This creator address is behind ${r.launches} launches Guardian read, so it is likely a launchpad, not one person`;
  if (!r.others) return 'First launch Guardian has seen from this creator wallet';
  const head = `${r.others} other launch${r.others === 1 ? '' : 'es'} Guardian saw from this creator wallet`;
  const tail: string[] = [];
  if (r.rugs) tail.push(`${r.rugs} rugged${r.rugSymbols.length ? ` (${r.rugSymbols.join(', ')})` : ''}`);
  if (r.runs) tail.push(`${r.runs} ran 2x`);
  return tail.length ? `${head}: ${tail.join(', ')}` : head;
}

interface BriefItem {
  text: string;
  source?: string;
}
export interface RadarDevToken {
  mint: string;
  info?: { devAddress?: string | null } | null;
  dangers?: string[];
  presets?: Record<string, { verdict?: string; reason?: string; [k: string]: unknown }>;
  brief?: { reds?: BriefItem[]; [k: string]: unknown };
  devBook?: (DevRecord & { text: string }) | null;
  [k: string]: unknown;
}

/** Attach each creator's record; when locked, a rug history marks the token as a danger. */
export function applyDeployers(tokens: RadarDevToken[], book: DeployerBook, cfg: DeployerConfig, locked: boolean, nowIso: string): number {
  let n = 0;
  for (const t of tokens) {
    const dev = t.info?.devAddress;
    if (!dev) continue;
    const r = devRecord(book, dev, t.mint, nowIso, cfg);
    t.devBook = { ...r, text: devText(r) };
    if (!locked || !isDanger(r, cfg)) continue;
    n += 1;
    t.dangers = [...(t.dangers ?? []).filter((d) => d !== 'dev:rug-history'), 'dev:rug-history'];
    const reason = "Danger: this creator's earlier token rugged";
    const presets = t.presets ?? {};
    for (const k of Object.keys(presets)) presets[k] = { ...presets[k], verdict: 'fail', reason };
    t.presets = presets;
    const reds = (t.brief?.reds ?? []).filter((x) => x.source !== DEPLOYER_SOURCE);
    t.brief = { ...(t.brief ?? {}), reds: [{ text: `Creator wallet has a rug before: ${devText(r)}`, source: DEPLOYER_SOURCE }, ...reds] };
  }
  return n;
}

/**
 * Backtest comparison over the flag log: flags whose creator already had a
 * RUG recorded before the flag, and how those flags ended vs the rest.
 */
export function deployerBacktest(flags: FlagLite[], outcomes: Record<string, { outcome: MintOutcome; at: string }>, book: DeployerBook, cfg: DeployerConfig) {
  const devOf = new Map<string, string>();
  for (const [dev, d] of Object.entries(book.devs ?? {})) for (const m of Object.keys(d.mints)) devOf.set(m, dev);
  const seen = new Set<string>();
  let known = 0;
  const marked = { flags: 0, rugs: 0, resolved: 0 };
  const rest = { flags: 0, rugs: 0, resolved: 0 };
  for (const f of [...flags].sort((a, b) => a.ts.localeCompare(b.ts))) {
    if (seen.has(f.mint)) continue;
    seen.add(f.mint);
    const dev = devOf.get(f.mint);
    if (!dev) continue;
    known += 1;
    const g = isDanger(devRecord(book, dev, f.mint, f.ts, cfg), cfg) ? marked : rest;
    g.flags += 1;
    const o = outcomes[f.mint]?.outcome;
    if (o === 'RUG' || o === 'RUN' || o === 'NONE') g.resolved += 1;
    if (o === 'RUG') g.rugs += 1;
  }
  return { flaggedMints: seen.size, creatorKnown: known, marked, rest };
}

export function readBook(stateDir: string): DeployerBook {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(stateDir, 'deployers', 'book.json'), 'utf8')) as DeployerBook;
    return j && typeof j.devs === 'object' ? j : { devs: {} };
  } catch {
    return { devs: {} };
  }
}

export function writeBook(stateDir: string, book: DeployerBook): void {
  fs.mkdirSync(path.join(stateDir, 'deployers'), { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'deployers', 'book.json'), JSON.stringify(book) + '\n');
}
