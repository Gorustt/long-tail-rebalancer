/**
 * Guardian Scoreboard (rules sb1, config/scoreboard.json).
 *
 *   COINGECKO_API_KEY=… node dist/scripts/scoreboard.js [--stateDir state] [--out state/scoreboard/scoreboard.json]
 *
 * Reads the radar's own logs (snapshots, flags, universe, real-volume),
 * fetches 15-min OHLCV once per pool (cached in
 * state/scoreboard/candles.json, at most budget.maxCallsPerRun calls),
 * and writes the scoreboard: per preset what $100 in each ALLOWED and
 * each REFUSED token would have become after 6h (and 24h), against
 * BUY ALL, RANDOM and TRENDING, plus the Real Volume rv1 test.
 * Read-only on CoinGecko; changes no score and no decision.
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildClient, resolveClient } from '../src/intelligence/cli';
import { CoinGeckoClient } from '../src/intelligence/coingecko';
import { FLAG_PRESETS, FlagRow } from '../src/intelligence/flags';
import { SnapshotRow } from '../src/intelligence/snapshots';
import { UniverseRow } from '../src/intelligence/universe';
import { firstRealVolumeByMint, loadRealVolumeConfig, readRealVolumeRows } from '../src/intelligence/real-volume';
import {
  Candle,
  computeScoreboard,
  confident,
  Entry,
  loadScoreboardConfig,
  SCOREBOARD_CONFIG_PATH,
  ScoreboardConfig,
  ScoreboardInput,
} from '../src/scoreboard/scoreboard';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';
import { parseMinuteOhlcv } from './watch-replay';

const H = 3_600_000;

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

/** Every row of every day file in <stateDir>/<dir>, oldest file first. */
export function readAllJsonl<T>(stateDir: string, dir: string): T[] {
  const d = path.join(stateDir, dir);
  if (!fs.existsSync(d)) return [];
  const out: T[] = [];
  for (const f of fs.readdirSync(d).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort()) {
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as T);
      } catch {
        // skip a malformed line
      }
    }
  }
  return out;
}

function priced(price: number | null | undefined): price is number {
  return typeof price === 'number' && Number.isFinite(price) && price > 0;
}

export interface Entries {
  universe: Entry[];
  allowedByPreset: Record<string, Entry[]>;
  refusedByPreset: Record<string, Entry[]>;
  /** sb2 only: tokens only ever flagged under the confidence bar, and the sb1 group (any first flag). */
  notEnoughByPreset?: Record<string, Entry[]>;
  anyFlagByPreset?: Record<string, Entry[]>;
  trending: Entry[];
  realVolume: { mostlyFake: Entry[]; mostlyReal: Entry[]; mixed: Entry[]; notEnough: Entry[] };
  lightSkipped: number;
}

/** Build every group's entries from the logs (no network). */
export function buildEntries(
  snapshots: SnapshotRow[],
  flags: FlagRow[],
  universeRows: UniverseRow[],
  rv: ReturnType<typeof readRealVolumeRows>,
  cfg: ScoreboardConfig,
  nowMs: number,
): Entries {
  const sorted = [...snapshots].filter((s) => Date.parse(s.ts) <= nowMs).sort((a, b) => a.ts.localeCompare(b.ts));
  const first = new Map<string, SnapshotRow>();
  const lightMints = new Set<string>();
  const byMintTs = new Map<string, SnapshotRow>();
  for (const s of sorted) {
    byMintTs.set(`${s.mint}|${s.ts}`, s);
    if (s.scoring === 'light') {
      lightMints.add(s.mint);
      continue;
    }
    if (!first.has(s.mint) && s.pool && priced(s.priceUsd)) first.set(s.mint, s);
  }
  const toEntry = (s: { mint: string; symbol: string | null; pool: string | null; ts: string; priceUsd: number | null }): Entry => ({
    mint: s.mint,
    symbol: s.symbol,
    pool: s.pool as string,
    ts: s.ts,
    priceUsd: s.priceUsd as number,
  });
  const universe = [...first.values()].map(toEntry);

  const allowedByPreset: Record<string, Entry[]> = {};
  const refusedByPreset: Record<string, Entry[]> = {};
  const minConf = cfg.groups?.minConfidence;
  const split = typeof minConf === 'number';
  const notEnoughByPreset: Record<string, Entry[]> = {};
  const anyFlagByPreset: Record<string, Entry[]> = {};
  const flagEntry = (f: FlagRow): Entry => ({
    ...toEntry(f),
    scores: { safety: f.safety, safetyConfidence: f.safetyConfidence, opportunity: f.opportunity, opportunityConfidence: f.opportunityConfidence },
  });
  const flagRows = flags.filter((f) => f.kind === 'flag' && Date.parse(f.ts) <= nowMs).sort((a, b) => a.ts.localeCompare(b.ts));
  for (const preset of FLAG_PRESETS) {
    const mine = flagRows.filter((f) => f.preset === preset);
    const firstFlag = new Map<string, FlagRow>();
    const firstConfident = new Map<string, FlagRow>();
    for (const f of mine) {
      if ((f.scoring ?? 'full') === 'light') continue;
      if (!f.pool || !priced(f.priceUsd)) continue;
      if (!firstFlag.has(f.mint)) firstFlag.set(f.mint, f);
      if (split && !firstConfident.has(f.mint) && confident(f, minConf)) firstConfident.set(f.mint, f);
    }
    if (split) {
      // sb2: ALLOWED = first confident flag; NOT ENOUGH DATA = never confident; ANY FLAG = the sb1 group.
      allowedByPreset[preset] = [...firstConfident.values()].map(flagEntry);
      notEnoughByPreset[preset] = [...firstFlag.values()].filter((f) => !firstConfident.has(f.mint)).map(flagEntry);
      anyFlagByPreset[preset] = [...firstFlag.values()].map(flagEntry);
    } else {
      allowedByPreset[preset] = [...firstFlag.values()].map(toEntry);
    }
    const flaggedAt = new Map<string, number[]>();
    for (const f of mine) flaggedAt.set(f.mint, [...(flaggedAt.get(f.mint) ?? []), Date.parse(f.ts)]);
    refusedByPreset[preset] = universe.filter((e) => {
      const t0 = Date.parse(e.ts);
      if (t0 + 24 * H > nowMs) return false; // the 24h window to be flagged is not over yet
      return !(flaggedAt.get(e.mint) ?? []).some((t) => t >= t0 - 15 * 60_000 && t <= t0 + 24 * H);
    });
  }

  const firstTrending = new Map<string, UniverseRow>();
  for (const u of [...universeRows].sort((a, b) => a.ts.localeCompare(b.ts))) {
    if (u.source !== 'trending_pools' || Date.parse(u.ts) > nowMs) continue;
    if (!firstTrending.has(u.mint) && u.pool && priced(u.priceUsd)) firstTrending.set(u.mint, u);
  }
  const trending = [...firstTrending.values()]
    .sort((a, b) => b.ts.localeCompare(a.ts))
    .filter((u) => Date.parse(u.ts) + cfg.trade.horizonHours * H <= nowMs)
    .slice(0, cfg.baselines.maxTrending)
    .map(toEntry);

  const realVolume: Entries['realVolume'] = { mostlyFake: [], mostlyReal: [], mixed: [], notEnough: [] };
  for (const row of firstRealVolumeByMint(rv).values()) {
    const s = byMintTs.get(`${row.mint}|${row.ts}`);
    if (!s || !s.pool || !priced(s.priceUsd)) continue;
    const e = toEntry(s);
    const v = row.result.verdict;
    (v === 'high' ? realVolume.mostlyFake : v === 'low' ? realVolume.mostlyReal : v === 'mid' ? realVolume.mixed : realVolume.notEnough).push(e);
  }
  return { universe, allowedByPreset, refusedByPreset, ...(split ? { notEnoughByPreset, anyFlagByPreset } : {}), trending, realVolume, lightSkipped: [...lightMints].filter((m) => !first.has(m)).length };
}

export interface CachedPool {
  fetchedAt: string;
  /** Candles are final up to this time (the fetch's before_timestamp). */
  coveredTo: number;
  candles: Candle[];
}

export type CandleCache = Record<string, CachedPool>;

/** Per pool: the time window the entries need ([first entry - 30 min, last entry + 24h + 15 min]). */
export function poolNeeds(entries: Entry[], cfg: ScoreboardConfig): Map<string, { fromSec: number; toSec: number; firstEntryMs: number }> {
  const out = new Map<string, { fromSec: number; toSec: number; firstEntryMs: number }>();
  const tail = (Math.max(cfg.trade.horizonHours, cfg.trade.secondaryHorizonHours) * 3600) + 900;
  for (const e of entries) {
    const t = Math.floor(Date.parse(e.ts) / 1000);
    const prev = out.get(e.pool);
    out.set(e.pool, {
      fromSec: Math.min(prev?.fromSec ?? Infinity, t - 1800),
      toSec: Math.max(prev?.toSec ?? -Infinity, t + tail),
      firstEntryMs: Math.min(prev?.firstEntryMs ?? Infinity, t * 1000),
    });
  }
  return out;
}

async function fetchCandles(client: CoinGeckoClient, pool: string, fromSec: number, beforeSec: number): Promise<Candle[]> {
  const limit = Math.min(1000, Math.ceil((beforeSec - fromSec) / 900) + 2);
  const body = await client.get(`/onchain/networks/solana/pools/${pool}/ohlcv/minute`, {
    aggregate: '15',
    limit: String(limit),
    before_timestamp: String(beforeSec),
    currency: 'usd',
  });
  return parseMinuteOhlcv(body)
    .filter((c) => c.ts >= fromSec - 900)
    .map((c) => [c.ts, c.high, c.low, c.close] as Candle);
}

async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const stateDir = path.resolve(arg(argv, '--stateDir') ?? 'state');
  const out = path.resolve(arg(argv, '--out') ?? path.join(stateDir, 'scoreboard', 'scoreboard.json'));
  const cachePath = path.join(stateDir, 'scoreboard', 'candles.json');
  // --config: score the same logs under another rules file (e.g. config/scoreboard-sb1.json) for a side-by-side.
  // --cacheOnly: no CoinGecko calls, only candles already in the cache (offline reproduction; open pools stay open).
  const sb = loadScoreboardConfig(path.resolve(arg(argv, '--config') ?? path.join(process.cwd(), SCOREBOARD_CONFIG_PATH)));
  const cacheOnly = argv.includes('--cacheOnly');
  const rv = loadRealVolumeConfig(path.join(process.cwd(), 'config', 'real-volume.json'));
  const cfg = sb.config;
  const nowMs = Date.now();
  const entries = buildEntries(
    readAllJsonl<SnapshotRow>(stateDir, 'snapshots'),
    readAllJsonl<FlagRow>(stateDir, 'flags'),
    readAllJsonl<UniverseRow>(stateDir, 'universe'),
    readRealVolumeRows(stateDir),
    cfg,
    nowMs,
  );
  const all: Entry[] = [
    ...Object.values(entries.allowedByPreset).flat(),
    ...Object.values(entries.notEnoughByPreset ?? {}).flat(),
    ...Object.values(entries.refusedByPreset).flat(),
    ...entries.trending,
    ...Object.values(entries.realVolume).flat(),
    ...entries.universe,
  ];
  const needs = poolNeeds(all, cfg);
  let cache: CandleCache = {};
  try {
    cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as CandleCache;
  } catch {
    cache = {};
  }
  // Priority: ALLOWED pools, then REFUSED, TRENDING, Real Volume, the rest; oldest first within each.
  const rank = new Map<string, number>();
  const groups: Entry[][] = [
    [...Object.values(entries.allowedByPreset).flat(), ...Object.values(entries.notEnoughByPreset ?? {}).flat()],
    Object.values(entries.refusedByPreset).flat(),
    entries.trending,
    Object.values(entries.realVolume).flat(),
    entries.universe,
  ];
  groups.forEach((g, i) => g.forEach((e) => rank.set(e.pool, Math.min(rank.get(e.pool) ?? 9, i))));
  const nowSec = Math.floor(nowMs / 1000);
  const todo = [...needs.entries()]
    .filter(([pool, n]) => {
      if (n.firstEntryMs + cfg.trade.horizonHours * H + 15 * 60_000 > nowMs) return false; // nothing to judge yet
      const c = cache[pool];
      if (c && c.coveredTo >= n.toSec && c.candles.length > 0 && c.candles[0][0] <= n.fromSec + 900) return false; // complete
      if (c && nowMs - Date.parse(c.fetchedAt) < 50 * 60_000) return false; // fetched within the hour
      return true;
    })
    .sort((a, b) => (rank.get(a[0]) ?? 9) - (rank.get(b[0]) ?? 9) || a[1].firstEntryMs - b[1].firstEntryMs)
    .slice(0, cacheOnly ? 0 : cfg.budget.maxCallsPerRun);
  const client = todo.length > 0 ? await resolveClient(buildClient()) : null;
  let failed = 0;
  for (const [pool, n] of todo) {
    const before = Math.min(n.toSec, nowSec);
    try {
      const got = await fetchCandles(client as CoinGeckoClient, pool, n.fromSec, before);
      cache[pool] = { fetchedAt: new Date().toISOString(), coveredTo: before, candles: got };
    } catch {
      failed += 1;
    }
  }
  // Keep only pools still needed.
  for (const pool of Object.keys(cache)) if (!needs.has(pool)) delete cache[pool];
  const candlesByKey = new Map<string, Candle[]>(Object.entries(cache).map(([p, c]) => [p, c.candles]));
  const lock = readRulesLock(stateDir);
  const lockAt = lockedAt(lock, cfg.version, sb.hash);
  const input: ScoreboardInput = {
    nowMs,
    lockedAt: lockAt,
    universe: entries.universe,
    allowedByPreset: entries.allowedByPreset,
    refusedByPreset: entries.refusedByPreset,
    notEnoughByPreset: entries.notEnoughByPreset,
    anyFlagByPreset: entries.anyFlagByPreset,
    trending: entries.trending,
    realVolume: entries.realVolume,
    candlesByKey,
  };
  const result = {
    generatedAt: new Date(nowMs).toISOString(),
    rulesVersion: cfg.version,
    rulesHash: sb.hash,
    lockedAt: lockAt,
    lockTx: lockAt ? lock[cfg.version].tx : null,
    realVolumeRules: { version: rv.config.version, hash: rv.hash, lockedAt: lockedAt(lock, rv.config.version, rv.hash), lockTx: lockedAt(lock, rv.config.version, rv.hash) ? lock[rv.config.version].tx : null },
    method:
      `$${cfg.trade.positionUsd} per token at the price Guardian saw, sold at the last 15-min close at or before +${cfg.trade.horizonHours}h on the same pool, ${cfg.trade.costPct}% round-trip cost taken off. ` +
      `RUG = the pool's low reached ${100 - cfg.rug.priceDropPct}% of the entry within ${cfg.rug.windowHours}h. ` +
      (typeof cfg.groups?.minConfidence === 'number'
        ? `ALLOWED = first radar flag per preset with Safety and Opportunity confidence both ${cfg.groups.minConfidence}+; NOT ENOUGH DATA = only ever flagged under ${cfg.groups.minConfidence} (Guardian answered Not enough data); ANY FLAG = both together (the sb1 group). `
        : 'ALLOWED = first radar flag per preset. ') +
      `REFUSED = scored, never flagged within 24h. ` +
      `Fewer than ${cfg.report.minResolved} finished trades = too early to call. A claim only when 95% intervals do not overlap.`,
    source: 'CoinGecko onchain /pools/{pool}/ohlcv/minute?aggregate=15 and the radar logs',
    counts: {
      universe: entries.universe.length,
      trending: entries.trending.length,
      lightOnlySkipped: entries.lightSkipped,
      poolsCached: Object.keys(cache).length,
    },
    calls: client?.callCount ?? 0,
    fetchFailures: failed,
    horizons: {
      [String(cfg.trade.horizonHours)]: computeScoreboard(input, cfg, cfg.trade.horizonHours),
      [String(cfg.trade.secondaryHorizonHours)]: computeScoreboard(input, cfg, cfg.trade.secondaryHorizonHours),
    },
  };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(result) + '\n', 'utf8');
  fs.writeFileSync(cachePath, JSON.stringify(cache) + '\n', 'utf8');
  const main6 = result.horizons[String(cfg.trade.horizonHours)];
  const line = (n: string, g: { done: number; netUsd: number; meanReturnPct: number | null; meanCi: { lo: number | null; hi: number | null }; rugs: { pct: number | null } }): string =>
    `${n}: ${g.done} done, net $${g.netUsd}, mean ${g.meanReturnPct ?? '-'}% (95% ${g.meanCi.lo ?? '-'}..${g.meanCi.hi ?? '-'}), rugs ${g.rugs.pct ?? '-'}%`;
  console.log(`scoreboard ${cfg.version} @${cfg.trade.horizonHours}h — ${line('BUY ALL', main6.buyAll)}; ${line('TRENDING', main6.trending)}`);
  for (const p of main6.presets) {
    console.log(
      `scoreboard ${p.preset}: ${line('ALLOWED', p.allowed)} [vs buy-all ${p.vsBuyAll}, vs trending ${p.vsTrending}]; ` +
        `${line('REFUSED', p.refused)}; random median $${p.random.medianNetUsd ?? '-'} (${p.random.lowNetUsd ?? '-'}..${p.random.highNetUsd ?? '-'})`,
    );
    if (p.notEnough && p.anyFlag) {
      console.log(`scoreboard ${p.preset}: ${line('NOT ENOUGH DATA', p.notEnough)}; ${line('ANY FLAG (sb1 group)', p.anyFlag)}; ${p.cards?.length ?? 0} cards`);
    }
  }
  if (main6.realVolumeTest) {
    const t = main6.realVolumeTest;
    console.log(`real volume ${rv.config.version}: ${line('Mostly fake', t.mostlyFake)}; ${line('Mostly real', t.mostlyReal)}; rug ${t.rugVerdict}, return ${t.returnVerdict}`);
  }
  console.log(`scoreboard: ${result.calls} CoinGecko calls, ${failed} failures, ${todo.length} pools refreshed → ${path.relative(process.cwd(), out)}`);
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => (process.exitCode = c),
    (e) => {
      console.error(`scoreboard failed: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    },
  );
}
