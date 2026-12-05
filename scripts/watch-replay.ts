/**
 * Guardian Watch replay on the radar's own flag log.
 *
 *   COINGECKO_API_KEY=… node dist/scripts/watch-replay.js [--stateDir state] [--out state/watch/replay.json] [--max 80]
 *
 * One CoinGecko call per flagged token (minute OHLCV of the pool the
 * outcome checker judged), then the pure replay in src/watch/replay.ts
 * at two cadences: every 15 min (the GitHub Actions collector) and
 * every 1 min (the local loop). Read-only: it writes one JSON file.
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildClient, resolveClient } from '../src/intelligence/cli';
import { CoinGeckoClient } from '../src/intelligence/coingecko';
import { readFlagRows } from '../src/intelligence/flags';
import { OutcomeRow } from '../src/intelligence/outcomes';
import { num } from '../src/intelligence/fetch';
import { loadWatchConfig } from '../src/watch/rules';
import { MinuteCandle, ReplayInput, replayOne, summarize } from '../src/watch/replay';

const WINDOW_MIN = 1440; // follow each position 24 h (rugs count in the first 6 h)
const RUG_WINDOW_MIN = 360;

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

export function parseMinuteOhlcv(body: unknown): MinuteCandle[] {
  const list = (body as { data?: { attributes?: { ohlcv_list?: unknown } } })?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list)) return [];
  const out: MinuteCandle[] = [];
  for (const c of list) {
    if (!Array.isArray(c) || c.length < 5) continue;
    const [ts, open, high, low, close] = [num(c[0]), num(c[1]), num(c[2]), num(c[3]), num(c[4])];
    if (ts === null || open === null || high === null || low === null || close === null) continue;
    out.push({ ts, open, high, low, close });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/** Collect one replay input per token: its earliest flag in the log whose 6h window is over. */
export function replayTargets(stateDir: string, nowMs: number): Omit<ReplayInput, 'candles'>[] {
  // readFlagRows reads only its first and last day, so walk every day of the log.
  const dir = path.join(stateDir, 'flags');
  const days = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().map((f) => f.slice(0, 10))
    : [];
  const flags = days
    .flatMap((d) => readFlagRows(stateDir, Date.parse(`${d}T00:00:00Z`), Date.parse(`${d}T23:59:59.999Z`)))
    .filter((f) => f.kind === 'flag' && Date.parse(f.ts) <= nowMs);
  // readOutcomesForFlagIds reads only yesterday and today, so walk every day here too.
  const ids = new Set(flags.map((f) => f.flagId));
  const odir = path.join(stateDir, 'outcomes');
  const outcomes: OutcomeRow[] = [];
  for (const file of fs.existsSync(odir) ? fs.readdirSync(odir).filter((f) => f.endsWith('.jsonl')).sort() : []) {
    for (const line of fs.readFileSync(path.join(odir, file), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as OutcomeRow;
        if (ids.has(row.flagId)) outcomes.push(row);
      } catch {
        // skip a malformed line
      }
    }
  }
  const latest = new Map<string, { status: string; pool: string | null; ts: string }>();
  for (const o of outcomes) {
    const prev = latest.get(o.flagId);
    if (prev === undefined || o.ts > prev.ts) latest.set(o.flagId, { status: o.status, pool: o.pool ?? null, ts: o.ts });
  }
  const byMint = new Map<string, Omit<ReplayInput, 'candles'>>();
  for (const f of flags) {
    if (Date.parse(f.ts) + (RUG_WINDOW_MIN + 5) * 60_000 > nowMs) continue; // 6 h rug window not over yet
    const prev = byMint.get(f.mint);
    if (prev !== undefined && prev.flagTs <= f.ts) continue;
    const o = latest.get(f.flagId);
    const pool = o?.pool ?? f.pool;
    if (!pool) continue;
    byMint.set(f.mint, {
      mint: f.mint,
      symbol: f.symbol ?? null,
      flagTs: f.ts,
      pool,
      outcome: o?.status ?? null,
      liquidityUsd: f.liquidityUsd ?? null,
    });
  }
  return [...byMint.values()].sort((a, b) => a.flagTs.localeCompare(b.flagTs));
}

async function fetchCandles(client: CoinGeckoClient, pool: string, flagTs: string): Promise<MinuteCandle[]> {
  // 24 h of minute candles = 1,440 + 90 before the flag: two pages of up to 1,000.
  const flagSec = Math.floor(Date.parse(flagTs) / 1000);
  const fromSec = flagSec - 90 * 60;
  const out = new Map<number, MinuteCandle>();
  let before = Math.min(flagSec + WINDOW_MIN * 60 + 60, Math.floor(Date.now() / 1000));
  for (let page = 0; page < 2 && before > fromSec; page += 1) {
    const body = await client.get(`/onchain/networks/solana/pools/${pool}/ohlcv/minute`, {
      aggregate: '1',
      limit: '1000',
      before_timestamp: String(before),
      currency: 'usd',
    });
    const got = parseMinuteOhlcv(body);
    if (got.length === 0) break;
    for (const c of got) out.set(c.ts, c);
    before = got[0].ts;
    if (got.length < 1000) break; // no older trades
  }
  return [...out.values()].filter((c) => c.ts >= fromSec).sort((a, b) => a.ts - b.ts);
}

async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const stateDir = path.resolve(arg(argv, '--stateDir') ?? 'state');
  const out = path.resolve(arg(argv, '--out') ?? path.join(stateDir, 'watch', 'replay.json'));
  const max = Number(arg(argv, '--max') ?? '80');
  const cfg = loadWatchConfig(path.join(process.cwd(), 'config', 'watch.json'));
  const client = await resolveClient(buildClient());
  const nowMs = Date.now();
  const targets = replayTargets(stateDir, nowMs).slice(-max);
  const inputs: ReplayInput[] = [];
  let failed = 0;
  for (const t of targets) {
    try {
      inputs.push({ ...t, candles: await fetchCandles(client, t.pool, t.flagTs) });
    } catch {
      failed += 1;
      inputs.push({ ...t, candles: [] });
    }
  }
  const s15 = summarize(inputs.map((i) => replayOne(i, cfg.config, 15, { windowMin: WINDOW_MIN, rugWindowMin: RUG_WINDOW_MIN })), 15);
  const s1 = summarize(inputs.map((i) => replayOne(i, cfg.config, 1, { windowMin: WINDOW_MIN, rugWindowMin: RUG_WINDOW_MIN })), 1);
  const result = {
    generatedAt: new Date(nowMs).toISOString(),
    rulesVersion: cfg.config.version,
    rulesHash: cfg.hash,
    windowMinutes: WINDOW_MIN,
    rugWindowMinutes: RUG_WINDOW_MIN,
    costs: 'Each way: price impact size/(liquidity/2 + size) on the flag liquidity (constant-product estimate at later prices), 0.25% pool fee, 0.1% network allowance. $100 per token.',
    baselines: 'Hold 24 h; plain stop-loss at -30% from the buy, checked at the same cadence.',
    method:
      'Buy $100 at the first minute close after each radar flag; sell at the close of the first check where the w1 price rules say EXIT (only closed candles are used), else at 24 h. Price rules only: liquidity, holder and developer history does not exist for the past, so the live watch has six more signals than this test. No parameter was tuned on either half.',
    methodology: cfg.config.methodology ?? null,
    source: 'CoinGecko onchain /pools/{pool}/ohlcv/minute',
    fetchFailures: failed,
    calls: client.callCount,
    cadences: { '15': s15, '1': s1 },
  };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(result, null, 1) + '\n', 'utf8');
  const r = (x: { k: number; n: number; pct: number | null; lo: number | null; hi: number | null }): string =>
    x.pct === null ? `0/0` : `${x.k}/${x.n} = ${x.pct}% (95% CI ${x.lo}-${x.hi}%)`;
  for (const s of [s15, s1]) {
    console.log(
      `replay every ${s.cadenceMin} min: caught ${r(s.caught)}; false alarms ${r(s.falseAlarm)}; ` +
        `earlier half caught ${r(s.earlierHalf.caught)} / false ${r(s.earlierHalf.falseAlarm)}; ` +
        `later half caught ${r(s.laterHalf.caught)} / false ${r(s.laterHalf.falseAlarm)}; checker RUGs ${s.checkerRugs} (price rug seen in ${s.checkerRugsWithPriceRug})`,
    );
    console.log(
      `replay every ${s.cadenceMin} min: ${s.judged}/${s.tokens} tokens judged; price rugs ${s.priceRugs}: exited before -80% ${s.rugsExitedBefore}, ` +
        `over before the first check ${s.rugsBeforeFirstCheck}, missed ${s.rugsMissed}; median kept on rugs ${fmt(s.medianKeptOnRugsPct)} vs held ${fmt(s.medianHeldOnRugsPct)}; ` +
        `median lead ${s.medianLeadMin ?? '-'} min; non-rug exits ${s.nonRugExits}/${s.nonRugs}; exits that cost a 2x ${s.exitsThatCostARun}`,
    );
  }
  const money = (x: { meanUsd: number | null; medianUsd: number | null; totalUsd: number; n: number }): string =>
    `total $${x.totalUsd} on $${x.n * 100} (mean $${x.meanUsd}, median $${x.medianUsd})`;
  for (const s of [s15, s1]) {
    console.log(
      `replay every ${s.cadenceMin} min [${s.status}]: sell on EXIT ${money(s.returns.watch)}; hold 24h ${money(s.returns.hold)}; stop-loss -30% ${money(s.returns.stopLoss)}; ` +
        `rug timing after flag: <=5 min ${s.rugTiming.within5}, 6-15 min ${s.rugTiming.within15}, 16-60 min ${s.rugTiming.within60}, later ${s.rugTiming.later}`,
    );
  }
  // One line per token (public radar flags only), for the record.
  for (const row of s15.rows) {
    const r1 = s1.rows.find((x) => x.mint === row.mint);
    const sym = (row.symbol ?? '?').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 12);
    console.log(
      `row ${row.flagTs.slice(5, 16)} ${sym} checker=${row.outcome ?? '-'} ` +
        `rug@${row.rugAtMin ?? '-'} exit15@${row.exitAtMin ?? '-'} exit1@${r1?.exitAtMin ?? '-'} bottom=${row.bottomPct?.toFixed(0) ?? '-'}% ` +
        `held=${row.heldPct?.toFixed(0) ?? '-'}% net15 watch/hold/stop=${row.netWatchUsd}/${row.netHoldUsd}/${row.netStopUsd}${row.note ? ` (${row.note})` : ''}`,
    );
  }
  console.log(`replay: ${client.callCount} CoinGecko calls, ${failed} fetch failures → ${path.relative(process.cwd(), out)}`);
  return 0;
}

function fmt(x: number | null): string {
  return x === null ? '-' : `${x.toFixed(0)}%`;
}

if (require.main === module) {
  main().then(
    (c) => (process.exitCode = c),
    (e) => {
      console.error(`replay failed: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    },
  );
}
