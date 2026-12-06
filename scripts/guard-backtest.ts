/**
 * Backtest for the entry guard g1 (overextension and falling knife) on what
 * Guardian already recorded:
 *   - the hash-chained flag log (state/flags) with its outcomes
 *     (state/outcomes: RUN = 2x in 24h, RUG = -80% price or -70% liquidity
 *     in 6h, EXPIRED = neither), and
 *   - the practice portfolio's Guardian book (state/portfolio/log).
 * The 24h price change at each flag or buy is read from the radar
 * snapshots (state/snapshots), the newest row of that mint at or before the
 * time, within 30 minutes. A flag or buy with no such row is "not measured".
 *
 *   node dist/scripts/guard-backtest.js [--stateDir state]
 *
 * Read-only. The exchange-wallet rule is not backtested here: past rows do
 * not keep the top holder's address.
 */
import * as fs from 'fs';
import * as path from 'path';
import { loadGuardConfig, GUARD_CONFIG_PATH, timingCheck, type GuardConfig } from '../src/intelligence/entry-guard';

type Row = Record<string, unknown>;

function readJsonl(dir: string): Row[] {
  if (!fs.existsSync(dir)) return [];
  const out: Row[] = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort()) {
    for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try {
        out.push(JSON.parse(l) as Row);
      } catch {
        // skip a broken line
      }
    }
  }
  return out;
}

export interface Snap {
  ms: number;
  chg24h: number;
}

/** chg24h of the newest snapshot of a mint at or before ms, within maxLagMs. */
export function chgAt(snaps: Map<string, Snap[]>, mint: string, ms: number, maxLagMs = 30 * 60_000): number | null {
  const list = snaps.get(mint);
  if (!list) return null;
  let best: Snap | null = null;
  for (const s of list) if (s.ms <= ms && ms - s.ms <= maxLagMs && (!best || s.ms > best.ms)) best = s;
  return best ? best.chg24h : null;
}

export type Lane = 'overextended' | 'fallingKnife' | 'kept' | 'notMeasured';

export function laneOf(chg: number | null, cfg: GuardConfig): Lane {
  if (chg === null) return 'notMeasured';
  return timingCheck({ mint: '', market: { chg24h: chg } }, cfg)?.code ?? 'kept';
}

export function finalStatus(rows: Row[]): Map<string, string> {
  const by = new Map<string, string>();
  for (const o of rows) {
    const id = String(o.flagId ?? '');
    const st = String(o.status ?? '');
    if (!id) continue;
    const prev = by.get(id);
    if (prev === 'RUN' || prev === 'RUG') continue;
    if (st === 'RUN' || st === 'RUG' || st === 'EXPIRED' || !prev) by.set(id, st);
  }
  return by;
}

function main(argv = process.argv.slice(2)): number {
  const i = argv.indexOf('--stateDir');
  const stateDir = path.resolve(i >= 0 ? argv[i + 1] : 'state');
  const { cfg } = loadGuardConfig(path.join(process.cwd(), GUARD_CONFIG_PATH));
  const snaps = new Map<string, Snap[]>();
  for (const r of readJsonl(path.join(stateDir, 'snapshots'))) {
    const m = r.market as { chg24h?: unknown } | undefined;
    const ms = Date.parse(String(r.ts ?? ''));
    if (typeof r.mint !== 'string' || typeof m?.chg24h !== 'number' || !Number.isFinite(ms)) continue;
    const l = snaps.get(r.mint) ?? [];
    l.push({ ms, chg24h: m.chg24h });
    snaps.set(r.mint, l);
  }
  const status = finalStatus(readJsonl(path.join(stateDir, 'outcomes')));

  // Flags: first flag per mint (any preset), as the Scoreboard counts unique pools.
  const first = new Map<string, Row>();
  for (const f of readJsonl(path.join(stateDir, 'flags'))) {
    if (f.kind !== 'flag' || typeof f.mint !== 'string') continue;
    if (!first.has(f.mint)) first.set(f.mint, f);
  }
  const flagTable: Record<Lane, Record<string, number>> = { overextended: {}, fallingKnife: {}, kept: {}, notMeasured: {} };
  const flagNames: Record<Lane, string[]> = { overextended: [], fallingKnife: [], kept: [], notMeasured: [] };
  for (const [mint, f] of first) {
    const lane = laneOf(chgAt(snaps, mint, Date.parse(String(f.ts))), cfg);
    const st = status.get(String(f.flagId)) ?? 'PENDING';
    flagTable[lane][st] = (flagTable[lane][st] ?? 0) + 1;
    if (lane === 'overextended' || lane === 'fallingKnife') flagNames[lane].push(`${String(f.symbol ?? mint.slice(0, 4))} ${st}`);
  }

  // Practice trades, Guardian book: buy -> its sell.
  const log = readJsonl(path.join(stateDir, 'portfolio', 'log')).filter((r) => r.book === 'guardian');
  const open = new Map<string, Row>();
  const trades: { symbol: string; lane: Lane; pnlUsd: number | null }[] = [];
  for (const r of log) {
    const mint = String(r.mint);
    if (r.kind === 'buy') open.set(mint, r);
    if (r.kind === 'sell' && open.has(mint)) {
      const b = open.get(mint)!;
      open.delete(mint);
      trades.push({ symbol: String(b.symbol), lane: laneOf(chgAt(snaps, mint, Date.parse(String(b.ts))), cfg), pnlUsd: typeof r.pnlUsd === 'number' ? r.pnlUsd : null });
    }
  }
  for (const [mint, b] of open) trades.push({ symbol: String(b.symbol), lane: laneOf(chgAt(snaps, mint, Date.parse(String(b.ts))), cfg), pnlUsd: null });

  const sum = (lane: Lane) => trades.filter((t) => t.lane === lane && t.pnlUsd !== null).reduce((s, t) => s + (t.pnlUsd as number), 0);
  console.log(`g1 backtest (${cfg.version}): +${cfg.overextension.chg24hMinPct}% / ${cfg.fallingKnife.chg24hMaxPct}% in 24h`);
  console.log(`Flags, first per token (${first.size}), outcome by lane:`);
  for (const lane of Object.keys(flagTable) as Lane[]) console.log(`  ${lane}: ${JSON.stringify(flagTable[lane])}${flagNames[lane].length ? ' ' + flagNames[lane].join(', ') : ''}`);
  console.log(`Guardian practice trades (${trades.length}):`);
  for (const lane of ['overextended', 'fallingKnife', 'kept', 'notMeasured'] as Lane[]) {
    const ts = trades.filter((t) => t.lane === lane);
    if (ts.length) console.log(`  ${lane}: ${ts.length} trades, closed P/L ${sum(lane) >= 0 ? '+' : '-'}$${Math.abs(sum(lane)).toFixed(2)} (${ts.map((t) => `${t.symbol} ${t.pnlUsd === null ? 'open' : (t.pnlUsd >= 0 ? '+' : '') + t.pnlUsd.toFixed(2)}`).join(', ')})`);
  }
  const n = Object.values(flagTable.overextended).concat(Object.values(flagTable.fallingKnife)).reduce((s, x) => s + x, 0);
  if (n < 30) console.log(`Guarded flags: ${n}, under 30, too early to call.`);
  return 0;
}

if (require.main === module) process.exitCode = main();
