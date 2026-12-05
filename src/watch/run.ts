/**
 * Guardian Watch — one check of every watched token.
 *
 * For each target: read (CoinGecko onchain), decide (rules w1),
 * remember, and — when the level goes up — get a Jupiter exit quote,
 * push a Telegram alert, and append it to the hash-chained watch log.
 * Everything with I/O is injected so the whole run is testable offline.
 */
import { CoinGeckoClient } from '../intelligence/coingecko';
import { evaluateWatch, shouldAlert, WatchConfig, WatchMemory, WatchObservation } from './rules';
import { fetchWatchObservation, FetchResult, SlowInfo } from './fetch';
import { ExitQuote, TargetState, WatchLogRow, WatchSource, WatchState } from './store';
import { formatAlert } from './alert';

export interface TargetSpec {
  mint: string;
  symbol: string | null;
  source: WatchSource;
  flag: TargetState['flag'];
  holding: TargetState['holding'];
  /** Position value in USD for the exit quote (wallet: amount x price; demo: the demo position). */
  positionUsd: number;
}

export interface RunDeps {
  fetchObservation: (
    mint: string,
    nowIso: string,
    opts: { cachedSlow: SlowInfo | null; slowRefreshMs: number; allowSlow: boolean },
  ) => Promise<FetchResult>;
  decimalsFor: (mint: string, known: number | null) => Promise<number | null>;
  quote: (mint: string, amountUsd: number, priceUsd: number | null, decimals: number | null) => Promise<ExitQuote | null>;
  send: (html: string) => Promise<boolean | null>;
}

export interface RunResult {
  checked: number;
  calls: number;
  alerts: number;
  logRows: Omit<WatchLogRow, 'prevHash' | 'hash'>[];
  errors: string[];
}

function emptyMemory(): WatchMemory {
  return { series: [], entry: null, lastDevHoldingPct: null, lastTop10Pct: null, lastTradeTs: null };
}

/** Keep the series inside the longest lookback the rules use (+1h slack). */
function trimSeries(series: WatchMemory['series'], nowMs: number, keepHours: number): WatchMemory['series'] {
  const from = nowMs - keepHours * 3_600_000;
  return series.filter((p) => Date.parse(p.ts) >= from);
}

export function clientFetcher(client: CoinGeckoClient): RunDeps['fetchObservation'] {
  return (mint, nowIso, opts) => fetchWatchObservation(client, mint, nowIso, opts);
}

export async function runWatch(
  state: WatchState,
  specs: TargetSpec[],
  cfg: { config: WatchConfig; hash: string },
  deps: RunDeps,
  nowIso: string,
  opts: { dashboardUrl: string | null } = { dashboardUrl: null },
): Promise<RunResult> {
  const c = cfg.config;
  const nowMs = Date.parse(nowIso);
  const result: RunResult = { checked: 0, calls: 0, alerts: 0, logRows: [], errors: [] };
  const wanted = new Set(specs.map((s) => s.mint));

  // Targets that left the bag (window passed / sold): log a stop, drop them.
  for (const [mint, t] of Object.entries(state.targets)) {
    if (wanted.has(mint)) continue;
    result.logRows.push(baseRow(t, nowIso, 'stop', t.lastLevel ?? 'HOLD', [], null, null, null, null, cfg));
    delete state.targets[mint];
  }

  for (const spec of specs) {
    let t = state.targets[spec.mint];
    if (t === undefined) {
      t = {
        mint: spec.mint,
        symbol: spec.symbol,
        source: spec.source,
        addedAt: nowIso,
        flag: spec.flag,
        holding: spec.holding,
        memory: emptyMemory(),
        slow: null,
        lastLevel: null,
        lastCodes: [],
        lastAlertAt: null,
        last: null,
      };
      state.targets[spec.mint] = t;
      result.logRows.push(baseRow(t, nowIso, 'start', 'HOLD', [], null, null, null, null, cfg));
    }
    t.holding = spec.holding ?? t.holding;
    // Budget: a token costs 2 calls, +2 when its slow data refreshes.
    const remaining = c.budget.maxCallsPerRun - result.calls;
    if (remaining < 2) {
      result.errors.push(`${spec.mint.slice(0, 8)}: skipped (call budget for this run used)`);
      continue;
    }
    let fetched: FetchResult;
    try {
      fetched = await deps.fetchObservation(spec.mint, nowIso, {
        cachedSlow: t.slow,
        slowRefreshMs: c.budget.slowRefreshMinutes * 60_000,
        allowSlow: remaining >= 4,
      });
    } catch (e) {
      result.errors.push(`${spec.mint.slice(0, 8)}: ${e instanceof Error ? e.message.slice(0, 80) : 'fetch failed'}`);
      continue;
    }
    result.calls += fetched.calls;
    result.checked += 1;
    for (const err of fetched.errors) result.errors.push(`${spec.mint.slice(0, 8)} ${err}`);
    const obs: WatchObservation = fetched.obs;
    if (obs.symbol !== null && t.symbol === null) t.symbol = obs.symbol;

    // Entry values (first check that has them) for "flipped since entry".
    if (t.memory.entry === null && (obs.priceUsd !== null || obs.freezeAuthoritySet !== null)) {
      t.memory.entry = {
        ts: nowIso,
        priceUsd: obs.priceUsd,
        freezeAuthoritySet: obs.freezeAuthoritySet,
        mintAuthoritySet: obs.mintAuthoritySet,
        devHoldingPct: obs.devHoldingPct,
        top10Pct: obs.top10Pct,
      };
    } else if (t.memory.entry !== null) {
      // An authority that was unknown at entry is learned once, never overwritten later.
      if (t.memory.entry.freezeAuthoritySet === null) t.memory.entry.freezeAuthoritySet = obs.freezeAuthoritySet;
      if (t.memory.entry.mintAuthoritySet === null) t.memory.entry.mintAuthoritySet = obs.mintAuthoritySet;
    }

    const verdict = evaluateWatch(obs, t.memory, c);

    // Remember (after deciding — the rules only ever see the past).
    t.slow = fetched.slow;
    t.memory.series = trimSeries(
      [...t.memory.series, { ts: nowIso, liquidityUsd: obs.liquidityUsd, priceUsd: obs.priceUsd, holders: obs.holders }],
      nowMs,
      Math.max(c.rules.liquidityPulled.lookbackHours, 1) + 1,
    );
    if (obs.devHoldingPct !== null) t.memory.lastDevHoldingPct = obs.devHoldingPct;
    if (obs.top10Pct !== null) t.memory.lastTop10Pct = obs.top10Pct;
    if (obs.trades !== null && obs.trades.length > 0) {
      const newest = obs.trades.reduce((m, x) => (x.ts > m ? x.ts : m), obs.trades[0].ts);
      if (t.memory.lastTradeTs === null || newest > t.memory.lastTradeTs) t.memory.lastTradeTs = newest;
    }

    const alert = shouldAlert(t.lastLevel, t.lastCodes, verdict);
    let quote: ExitQuote | null = null;
    let delivered: boolean | null = null;
    if (alert) {
      const decimals = await deps.decimalsFor(spec.mint, t.holding?.decimals ?? t.decimals ?? null);
      if (decimals !== null) t.decimals = decimals;
      quote = await deps.quote(spec.mint, spec.positionUsd, obs.priceUsd, decimals);
      const html = formatAlert({
        level: verdict.level,
        symbol: t.symbol,
        mint: spec.mint,
        source: spec.source,
        signals: verdict.signals,
        priceUsd: obs.priceUsd,
        liquidityUsd: obs.liquidityUsd,
        exitQuote: quote,
        ts: nowIso,
        rulesVersion: c.version,
        dashboardUrl: spec.source === 'demo' ? opts.dashboardUrl : null,
      });
      delivered = await deps.send(html);
      result.alerts += 1;
      t.lastAlertAt = nowIso;
      t.lastCodes = verdict.signals.map((s) => s.code);
    }
    const levelChanged = verdict.level !== 'NO_DATA' && verdict.level !== (t.lastLevel ?? 'HOLD');
    if (alert || levelChanged) {
      result.logRows.push(
        baseRow(t, nowIso, alert ? 'alert' : 'level', verdict.level, verdict.signals, obs.priceUsd, obs.liquidityUsd, quote, delivered, cfg),
      );
    }
    if (verdict.level !== 'NO_DATA') {
      if (verdict.level === 'HOLD') t.lastCodes = [];
      t.lastLevel = verdict.level;
    }
    t.last = {
      ts: nowIso,
      level: verdict.level,
      signals: verdict.signals,
      checked: verdict.checked,
      notChecked: verdict.notChecked,
      priceUsd: obs.priceUsd,
      liquidityUsd: obs.liquidityUsd,
      pool: obs.pool,
      exitQuote: quote ?? (verdict.level === 'EXIT' ? t.last?.exitQuote ?? null : null),
    };
  }
  state.updatedAt = nowIso;
  return result;
}

function baseRow(
  t: TargetState,
  ts: string,
  kind: WatchLogRow['kind'],
  level: WatchLogRow['level'],
  signals: { code: string; level: 'warn' | 'exit'; detail: string }[],
  priceUsd: number | null,
  liquidityUsd: number | null,
  exitQuote: ExitQuote | null,
  delivered: boolean | null,
  cfg: { config: WatchConfig; hash: string },
): Omit<WatchLogRow, 'prevHash' | 'hash'> {
  return {
    ts,
    kind,
    mint: t.mint,
    symbol: t.symbol,
    source: t.source,
    level,
    signals: signals.map((s) => ({ code: s.code, level: s.level, detail: s.detail })),
    priceUsd,
    liquidityUsd,
    exitQuote,
    delivered,
    rulesVersion: cfg.config.version,
    rulesHash: cfg.hash,
  };
}
