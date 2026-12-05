import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  evaluateWatch,
  loadWatchConfig,
  priceAdjustedLiquidityRatio,
  shouldAlert,
  WatchMemory,
  WatchObservation,
} from '../src/watch/rules';
import { appendWatchLog, readWatchLog, readWatchState, verifyWatchLog, WatchLogRow } from '../src/watch/store';
import { exitCostPct, exitLink, formatAlert, safeText, sendTelegramAlert } from '../src/watch/alert';
import { applyHandoffCommand, parseHandoffCommand, pollHandoff, readHandoff, MAX_HANDOFF_TOKENS } from '../src/watch/handoff';
import { MinuteCandle, netUsd, replayOne, sideCost, summarize, wilson } from '../src/watch/replay';
import { runWatch, RunDeps } from '../src/watch/run';
import { anchorDue, watchMemoText } from '../src/watch/anchor';
import { buildWatchSnapshot } from '../src/watch/export';
import { parseMinuteOhlcv } from '../scripts/watch-replay';

const CONFIG = path.join(__dirname, '..', '..', 'config', 'watch.json');
const cfg = loadWatchConfig(CONFIG);
const MINT = 'So11111111111111111111111111111111111111113';
const MINT2 = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const DEV = 'DevWa11et111111111111111111111111111111111';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'watch-'));
}

function obs(over: Partial<WatchObservation> = {}): WatchObservation {
  return {
    ts: '2026-12-05T12:00:00.000Z',
    mint: MINT,
    symbol: 'TKN',
    pool: 'Pool1',
    priceUsd: 1,
    liquidityUsd: 100_000,
    priceChange5mPct: 0,
    priceChange15mPct: 0,
    priceChange1hPct: 0,
    trades: [],
    devAddress: null,
    devHoldingPct: null,
    topHolders: null,
    top10Pct: null,
    holders: null,
    isHoneypot: null,
    freezeAuthoritySet: null,
    mintAuthoritySet: null,
    ...over,
  };
}

function mem(over: Partial<WatchMemory> = {}): WatchMemory {
  return { series: [], entry: null, lastDevHoldingPct: null, lastTop10Pct: null, lastTradeTs: null, ...over };
}

// ---------- rules ----------

test('config: w1 loads with a stable sha256 and a changelog', () => {
  assert.equal(cfg.config.version, 'w1');
  assert.match(cfg.hash, /^[0-9a-f]{64}$/);
  assert.equal(loadWatchConfig(CONFIG).hash, cfg.hash);
  assert.ok((cfg.config.changelog ?? []).length >= 1);
  assert.ok(typeof cfg.config.methodology === 'string');
});

test('rules: quiet token is HOLD', () => {
  const v = evaluateWatch(obs(), mem(), cfg.config);
  assert.equal(v.level, 'HOLD');
  assert.deepEqual(v.signals, []);
});

test('rules: no price and no liquidity is NO_DATA, never HOLD', () => {
  const v = evaluateWatch(
    obs({ priceUsd: null, liquidityUsd: null, priceChange5mPct: null, priceChange15mPct: null, priceChange1hPct: null, trades: null }),
    mem(),
    cfg.config,
  );
  assert.equal(v.level, 'NO_DATA');
  assert.ok(v.notChecked.includes('price'));
});

test('rules: price -30% in 5 min is EXIT, -20% in 15 min is WARN', () => {
  assert.equal(evaluateWatch(obs({ priceChange5mPct: -30 }), mem(), cfg.config).level, 'EXIT');
  const w = evaluateWatch(obs({ priceChange15mPct: -20 }), mem(), cfg.config);
  assert.equal(w.level, 'WARN');
  assert.equal(w.signals[0].code, 'PRICE_CRASH');
});

test('rules: liquidity pulled is judged against the price move', () => {
  assert.ok(Math.abs((priceAdjustedLiquidityRatio(50, 0.25, 100, 1) ?? 0) - 1) < 1e-9);
  const series = [{ ts: '2026-12-05T11:00:00.000Z', liquidityUsd: 100_000, priceUsd: 1, holders: null }];
  // Price unchanged, liquidity -50% → pulled.
  const pulled = evaluateWatch(obs({ liquidityUsd: 50_000 }), mem({ series }), cfg.config);
  assert.equal(pulled.level, 'EXIT');
  assert.equal(pulled.signals[0].code, 'LIQUIDITY_PULLED');
  // Price -75% and liquidity -50%: the price move explains it (constant product) → no liquidity signal.
  const sold = evaluateWatch(obs({ liquidityUsd: 50_000, priceUsd: 0.25 }), mem({ series }), cfg.config);
  assert.ok(!sold.signals.some((s) => s.code === 'LIQUIDITY_PULLED'));
});

test('rules: developer wallet selling over the exit line is EXIT; old trades are not counted twice', () => {
  const trades = [
    { ts: '2026-12-05T11:58:00.000Z', kind: 'sell' as const, wallet: DEV, volumeUsd: 1500 },
    { ts: '2026-12-05T11:30:00.000Z', kind: 'sell' as const, wallet: DEV, volumeUsd: 5000 },
  ];
  const v = evaluateWatch(obs({ trades, devAddress: DEV }), mem({ lastTradeTs: '2026-12-05T11:45:00.000Z' }), cfg.config);
  assert.equal(v.level, 'EXIT');
  const dev = v.signals.find((s) => s.code === 'DEV_SELLING');
  assert.equal(dev?.detail, "Developer wallet sold $1.5k");
});

test('rules: two top-10 holders selling is EXIT, one is WARN', () => {
  const holders = ['W1111111111111111111111111111111111111111111', 'W2222222222222222222222222222222222222222222'];
  const sell = (w: string) => ({ ts: '2026-12-05T11:59:00.000Z', kind: 'sell' as const, wallet: w, volumeUsd: 1200 });
  assert.equal(evaluateWatch(obs({ trades: [sell(holders[0]), sell(holders[1])], topHolders: holders }), mem(), cfg.config).level, 'EXIT');
  assert.equal(evaluateWatch(obs({ trades: [sell(holders[0])], topHolders: holders }), mem(), cfg.config).level, 'WARN');
});

test('rules: two different warnings together make EXIT', () => {
  const trades = [{ ts: '2026-12-05T11:55:00.000Z', kind: 'sell' as const, wallet: null, volumeUsd: 9000 }];
  const v = evaluateWatch(obs({ priceChange15mPct: -18, trades }), mem(), cfg.config);
  assert.equal(v.level, 'EXIT');
  assert.deepEqual(new Set(v.signals.map((s) => s.code)), new Set(['PRICE_CRASH', 'SELL_PRESSURE']));
});

test('rules: a freeze authority set after the watch started is EXIT; honeypot is EXIT', () => {
  const entry = { ts: 'x', priceUsd: 1, freezeAuthoritySet: false, mintAuthoritySet: false, devHoldingPct: null, top10Pct: null };
  assert.equal(evaluateWatch(obs({ freezeAuthoritySet: true, mintAuthoritySet: false }), mem({ entry }), cfg.config).level, 'EXIT');
  assert.equal(evaluateWatch(obs({ isHoneypot: true }), mem(), cfg.config).level, 'EXIT');
  // Already set at entry: not a flip.
  const set = { ...entry, freezeAuthoritySet: true };
  assert.equal(evaluateWatch(obs({ freezeAuthoritySet: true }), mem({ entry: set }), cfg.config).level, 'HOLD');
});

test('shouldAlert: only on the way up, or a new reason at EXIT', () => {
  const warn = evaluateWatch(obs({ priceChange15mPct: -20 }), mem(), cfg.config);
  const exit = evaluateWatch(obs({ priceChange5mPct: -30 }), mem(), cfg.config);
  assert.equal(shouldAlert(null, [], warn), true);
  assert.equal(shouldAlert('WARN', ['PRICE_CRASH'], warn), false);
  assert.equal(shouldAlert('WARN', ['PRICE_CRASH'], exit), true);
  assert.equal(shouldAlert('EXIT', ['PRICE_CRASH'], exit), false);
  assert.equal(shouldAlert('EXIT', ['PRICE_CRASH'], evaluateWatch(obs(), mem(), cfg.config)), false);
});

// ---------- log ----------

function row(ts: string): Omit<WatchLogRow, 'prevHash' | 'hash'> {
  return {
    ts,
    kind: 'level',
    mint: MINT,
    symbol: 'TKN',
    source: 'demo',
    level: 'WARN',
    signals: [],
    priceUsd: 1,
    liquidityUsd: 1,
    exitQuote: null,
    delivered: null,
    rulesVersion: 'w1',
    rulesHash: cfg.hash,
  } as unknown as Omit<WatchLogRow, 'prevHash' | 'hash'>;
}

test('log: hash chain verifies, a tampered row breaks it, and appends are refused after that', () => {
  const dir = tmp();
  appendWatchLog(dir, [row('2026-12-05T10:00:00.000Z'), row('2026-12-05T10:15:00.000Z')]);
  appendWatchLog(dir, [row('2026-12-06T00:00:00.000Z')]);
  const log = readWatchLog(dir);
  assert.equal(log.length, 3);
  assert.equal(verifyWatchLog(log), true);
  const day = path.join(dir, 'log', fs.readdirSync(path.join(dir, 'log')).sort()[0]);
  fs.writeFileSync(day, fs.readFileSync(day, 'utf8').replace('"WARN"', '"HOLD"'));
  assert.equal(verifyWatchLog(readWatchLog(dir)), false);
  assert.throws(() => appendWatchLog(dir, [row('2026-12-06T01:00:00.000Z')]));
});

// ---------- alert ----------

test('alert: text is sanitized and states that nothing was traded', () => {
  assert.equal(safeText('A‮B<b>'), 'AB&lt;b&gt;');
  const q = { amountUsd: 100, receiveUsd: 92, priceImpactPct: 0, router: 'jupiter', quotedAt: 'x' };
  assert.ok(Math.abs((exitCostPct(q) ?? 0) - 8) < 1e-9);
  const html = formatAlert({
    level: 'EXIT',
    symbol: '<script>',
    mint: MINT,
    source: 'bought',
    signals: [{ code: 'PRICE_CRASH', level: 'exit', detail: 'Price -30% in 5 min', source: 's' }],
    exitQuote: q,
    liquidityUsd: 1000,
    rulesVersion: 'w1',
    dashboardUrl: null,
  } as Parameters<typeof formatAlert>[0]);
  assert.ok(!html.includes('<script>'));
  assert.match(html, /get out of/);
  assert.match(html, /A token you bought/);
  assert.match(html, /nothing was traded/);
  assert.match(html, /Data by CoinGecko API/);
  assert.ok(html.includes(`<a href="https://gorustt.github.io/long-tail-rebalancer/exit.html?mint=${MINT}">Sell it on Jupiter</a>`));
  assert.match(html, /you connect your wallet and sign/);
});

test('alert: the exit link is Guardian\'s own page with only the token address; WARN has none', () => {
  assert.equal(exitLink(MINT, 'https://x.github.io/g'), `https://x.github.io/g/exit.html?mint=${MINT}`);
  assert.equal(exitLink(MINT, 'javascript:alert(1)'), `https://gorustt.github.io/long-tail-rebalancer/exit.html?mint=${MINT}`);
  assert.equal(exitLink('not a mint"><b>'), null);
  const warn = formatAlert({ level: 'WARN', symbol: 'A', mint: MINT, source: 'bought', signals: [], exitQuote: null, liquidityUsd: null, rulesVersion: 'w1', dashboardUrl: null } as unknown as Parameters<typeof formatAlert>[0]);
  assert.ok(!warn.includes('exit.html'));
});

test('alert: Telegram is skipped (null) when not configured, and never throws', async () => {
  assert.equal(await sendTelegramAlert('x', { token: undefined, chatId: undefined }), null);
  const boom = (() => Promise.reject(new Error('net'))) as unknown as typeof fetch;
  assert.equal(await sendTelegramAlert('x', { token: 't', chatId: '1' }, boom), false);
});

// ---------- hand-over ----------

test('handoff: Strategy deep link and /watch commands parse; junk does not', () => {
  assert.deepEqual(parseHandoffCommand(`/start watch_${MINT}`), { kind: 'watch', mint: MINT, positionUsd: null });
  assert.deepEqual(parseHandoffCommand(`/start watch_${MINT}_250`), { kind: 'watch', mint: MINT, positionUsd: 250 });
  assert.deepEqual(parseHandoffCommand(`/watch ${MINT} 40.5`), { kind: 'watch', mint: MINT, positionUsd: 40.5 });
  assert.equal(parseHandoffCommand('/watch nope')?.kind, 'bad');
  assert.equal(parseHandoffCommand(`/watch ${MINT} -5`)?.kind, 'bad');
  assert.equal(parseHandoffCommand('hello'), null);
  assert.deepEqual(parseHandoffCommand(`/unwatch@GuardianBot ${MINT}`), { kind: 'unwatch', mint: MINT });
});

test('handoff: list keeps one row per token and stops at the cap', () => {
  const list = { offset: 0, tokens: [] as { mint: string; positionUsd: number; addedAt: string }[] };
  applyHandoffCommand(list, { kind: 'watch', mint: MINT, positionUsd: null }, 't');
  applyHandoffCommand(list, { kind: 'watch', mint: MINT, positionUsd: 300 }, 't');
  assert.equal(list.tokens.length, 1);
  assert.equal(list.tokens[0].positionUsd, 300);
  for (let i = 0; i < MAX_HANDOFF_TOKENS + 2; i += 1) {
    applyHandoffCommand(list, { kind: 'watch', mint: `${MINT2.slice(0, 40)}${String(i).padStart(3, '1')}`, positionUsd: null }, 't');
  }
  assert.equal(list.tokens.length, MAX_HANDOFF_TOKENS);
  applyHandoffCommand(list, { kind: 'unwatch', mint: MINT }, 't');
  assert.ok(!list.tokens.some((t) => t.mint === MINT));
});

test('handoff: only the owner chat is obeyed; strangers get no reply', async () => {
  const dir = tmp();
  const sent: string[] = [];
  const fake = (async (url: string, init?: { body?: string }) => {
    if (url.includes('/getUpdates')) {
      return new Response(
        JSON.stringify({
          ok: true,
          result: [
            { update_id: 7, message: { chat: { id: 999 }, text: `/watch ${MINT2}` } },
            { update_id: 8, message: { chat: { id: 42 }, text: `/start watch_${MINT}_120` } },
          ],
        }),
        { status: 200 },
      );
    }
    sent.push(String(init?.body));
    return new Response('{"ok":true}', { status: 200 });
  }) as unknown as typeof fetch;
  const r = await pollHandoff(dir, { token: 'T', chatId: '42' }, '2026-12-05T12:00:00.000Z', fake);
  assert.deepEqual({ applied: r.applied, ignored: r.ignored }, { applied: 1, ignored: 1 });
  const list = readHandoff(dir);
  assert.equal(list.offset, 9);
  assert.deepEqual(list.tokens.map((t) => [t.mint, t.positionUsd]), [[MINT, 120]]);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /"chat_id":"42"/);
  // Not configured → no network.
  const none = await pollHandoff(dir, { token: undefined, chatId: '42' }, 'x', (() => assert.fail('no fetch')) as unknown as typeof fetch);
  assert.equal(none.read, 0);
});

// ---------- run (fake deps) ----------

test('run: alert goes out once with an exit quote, and the log chain holds', async () => {
  const sends: string[] = [];
  let price = 1;
  let c5 = 0;
  const deps: RunDeps = {
    fetchObservation: async (mint, nowIso) => ({
      obs: obs({ mint, ts: nowIso, priceUsd: price, priceChange5mPct: c5 }),
      slow: null,
      calls: 2,
      errors: [],
    }),
    decimalsFor: async () => 6,
    quote: async (_m, amountUsd) => ({ amountUsd, receiveUsd: amountUsd * 0.9, priceImpactPct: 0, router: 'jupiter', quotedAt: 'x' }),
    send: async (html) => {
      sends.push(html);
      return true;
    },
  };
  const state = readWatchState(tmp(), 'w1');
  const spec = { mint: MINT, symbol: 'TKN', source: 'bought' as const, flag: null, holding: null, positionUsd: 100 };
  const dir = tmp();
  const r1 = await runWatch(state, [spec], cfg, deps, '2026-12-05T12:00:00.000Z');
  appendWatchLog(dir, r1.logRows);
  assert.equal(r1.alerts, 0);
  price = 0.6;
  c5 = -40;
  const r2 = await runWatch(state, [spec], cfg, deps, '2026-12-05T12:15:00.000Z');
  appendWatchLog(dir, r2.logRows);
  assert.equal(r2.alerts, 1);
  assert.match(sends[0], /get out of/);
  assert.match(sends[0], /gets about \$90/);
  const r3 = await runWatch(state, [spec], cfg, deps, '2026-12-05T12:30:00.000Z');
  appendWatchLog(dir, r3.logRows);
  assert.equal(r3.alerts, 0, 'same EXIT reason is not sent twice');
  assert.equal(verifyWatchLog(readWatchLog(dir)), true);
  // Dropping the token logs a stop.
  const r4 = await runWatch(state, [], cfg, deps, '2026-12-05T12:45:00.000Z');
  assert.ok(r4.logRows.some((x) => x.kind === 'stop'));
});

test('run: the call budget is respected', async () => {
  let calls = 0;
  const deps: RunDeps = {
    fetchObservation: async (mint, nowIso) => {
      calls += 2;
      return { obs: obs({ mint, ts: nowIso }), slow: null, calls: 2, errors: [] };
    },
    decimalsFor: async () => 6,
    quote: async () => null,
    send: async () => null,
  };
  const tight = { ...cfg, config: { ...cfg.config, budget: { ...cfg.config.budget, maxCallsPerRun: 5 } } };
  const specs = [0, 1, 2, 3, 4].map((i) => ({
    mint: `${MINT2.slice(0, 40)}${String(i).padStart(3, '1')}`,
    symbol: null,
    source: 'demo' as const,
    flag: null,
    holding: null,
    positionUsd: 100,
  }));
  const r = await runWatch(readWatchState(tmp(), 'w1'), specs, tight, deps, '2026-12-05T12:00:00.000Z');
  assert.ok(r.calls <= 5 && calls <= 5);
});

// ---------- replay ----------

function candles(startSec: number, closes: number[]): MinuteCandle[] {
  return closes.map((c, i) => ({ ts: startSec + i * 60, open: c, high: c, low: c, close: c }));
}

test('wilson: known values', () => {
  const w = wilson(8, 10);
  assert.equal(w.pct, 80);
  assert.ok(w.lo !== null && w.hi !== null && w.lo > 44 && w.lo < 50 && w.hi > 94 && w.hi < 97);
  assert.equal(wilson(0, 0).pct, null);
});

test('replay: a slow rug is exited before -80%, with no lookahead', () => {
  const flagTs = '2026-12-05T00:00:00.000Z';
  const start = Date.parse(flagTs) / 1000;
  // Flat for 60 min, then -2% per minute down to ~5%.
  const closes = [...Array(60).fill(1)];
  let p = 1;
  for (let i = 0; i < 150; i += 1) closes.push((p *= 0.98));
  const row = replayOne({ mint: MINT, symbol: 'R', flagTs, pool: 'P', outcome: 'RUG', candles: candles(start, closes) }, cfg.config, 15);
  assert.equal(row.priceRug, true);
  assert.equal(row.exitBeforeRug, true);
  assert.ok((row.keptPct ?? 0) > 20);
  assert.ok((row.exitAtMin ?? 0) > 60, 'no exit before the drop starts');
});

test('replay: a rug inside the first minutes is counted as before the first check, not hidden', () => {
  const flagTs = '2026-12-05T00:00:00.000Z';
  const start = Date.parse(flagTs) / 1000;
  const row = replayOne({ mint: MINT, symbol: 'I', flagTs, pool: 'P', outcome: 'RUG', candles: candles(start, [1, 1, 0.05, 0.05, ...Array(30).fill(0.05)]) }, cfg.config, 15);
  assert.equal(row.rugBeforeFirstCheck, true);
  const s = summarize([row], 15);
  assert.equal(s.caught.n, 0, 'instant rugs are left out of the caught rate');
  assert.equal(s.rugsBeforeFirstCheck, 1);
});

test('replay: a steady runner gets no EXIT and counts as a non-rug', () => {
  const flagTs = '2026-12-05T00:00:00.000Z';
  const start = Date.parse(flagTs) / 1000;
  const closes = Array.from({ length: 360 }, (_, i) => 1 + i / 100);
  const row = replayOne({ mint: MINT, symbol: 'G', flagTs, pool: 'P', outcome: 'RUN', liquidityUsd: 50_000, candles: candles(start, closes) }, cfg.config, 15);
  assert.equal(row.exitAtMin, null);
  const s = summarize([row], 15);
  assert.deepEqual([s.falseAlarm.k, s.falseAlarm.n], [0, 1]);
  assert.equal(s.earlierHalf.falseAlarm.n + s.laterHalf.falseAlarm.n, 1);
});

test('replay: parse minute OHLCV and skip broken rows', () => {
  const got = parseMinuteOhlcv({ data: { attributes: { ohlcv_list: [[120, 1, 2, 0.5, 1.5, 10], [60, '1', '1', '1', '1'], ['x'], null] } } });
  assert.deepEqual(got.map((c) => c.ts), [60, 120]);
});

// ---------- anchor + export ----------

test('anchor: memo text and due logic', () => {
  assert.equal(watchMemoText('w1', 'h', 't', 3), 'guardian-watch|rules=w1:h|tip=t|rows=3');
  const a = [{ anchoredAt: '2026-12-05T10:00:00.000Z', tipHash: 'A', rows: 1, rulesVersion: 'w1', rulesHash: 'h', memo: '', memoTx: 'x', status: 'sent' as const }];
  assert.equal(anchorDue([], 'A', 0, 1), true);
  assert.equal(anchorDue(a, 'A', Date.parse('2026-12-05T12:00:00.000Z'), 3_600_000), false);
  assert.equal(anchorDue(a, 'B', Date.parse('2026-12-05T10:30:00.000Z'), 3_600_000), false);
  assert.equal(anchorDue(a, 'B', Date.parse('2026-12-05T11:30:00.000Z'), 3_600_000), true);
});

test('export: snapshot shows the demo bag only, never private tokens', () => {
  const stateDir = tmp();
  const dir = path.join(stateDir, 'watch');
  fs.mkdirSync(dir, { recursive: true });
  const base = { symbol: 'X', addedAt: 't', flag: null, holding: null, memory: mem(), slow: null, lastLevel: 'EXIT', lastCodes: [], lastAlertAt: null, last: null };
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({ rulesVersion: 'w1', updatedAt: 't', targets: { [MINT]: { ...base, mint: MINT, source: 'demo' }, [MINT2]: { ...base, mint: MINT2, source: 'wallet' } } }),
  );
  const snap = buildWatchSnapshot(stateDir, CONFIG, 0) as { targets: { mint: string }[]; chainOk: boolean; rulesHash: string };
  assert.deepEqual(snap.targets.map((t) => t.mint), [MINT]);
  assert.equal(snap.chainOk, true);
  assert.equal(snap.rulesHash, cfg.hash);
});

test('replay: targets come from every day of the flag log, one per token, earliest flag', async () => {
  const { replayTargets } = await import('../scripts/watch-replay');
  const stateDir = tmp();
  fs.mkdirSync(path.join(stateDir, 'flags'), { recursive: true });
  const f = (ts: string, mint: string) => JSON.stringify({ kind: 'flag', flagId: `${mint}-${ts}`, ts, mint, symbol: 'X', pool: 'P', preset: 'Balanced' });
  fs.writeFileSync(path.join(stateDir, 'flags', '2026-12-03.jsonl'), f('2026-12-03T10:00:00.000Z', MINT) + '\n');
  fs.writeFileSync(path.join(stateDir, 'flags', '2026-12-04.jsonl'), [f('2026-12-04T10:00:00.000Z', MINT), f('2026-12-04T21:00:00.000Z', MINT2)].join('\n') + '\n');
  fs.writeFileSync(path.join(stateDir, 'flags', '2026-12-05.jsonl'), f('2026-12-05T11:00:00.000Z', 'Fresh1111111111111111111111111111111111111111') + '\n');
  const got = replayTargets(stateDir, Date.parse('2026-12-05T12:00:00.000Z'));
  assert.deepEqual(got.map((t) => [t.mint, t.flagTs]), [
    [MINT, '2026-12-03T10:00:00.000Z'],
    [MINT2, '2026-12-04T21:00:00.000Z'],
  ]);
});

test('replay: costs come off every trade, and the stop-loss baseline uses the same cadence', () => {
  // $100 into a $50k pool and straight back out at the same price loses impact + fees both ways.
  assert.ok(Math.abs(sideCost(100, 50_000, 0.0035) - (100 / 25_100 + 0.0035)) < 1e-12);
  const back = netUsd(100, 1, 1, 50_000, 0.0035);
  assert.ok(back < 100 && back > 98.5);
  assert.equal(sideCost(100, null, 0.0035), 0.0035);
  const flagTs = '2026-12-05T00:00:00.000Z';
  const start = Date.parse(flagTs) / 1000;
  // Down 40% over an hour, then a full recovery: the stop sells low, holding gets it back.
  const closes = [...Array.from({ length: 60 }, (_, i) => 1 - (0.4 * i) / 60), ...Array.from({ length: 120 }, (_, i) => 0.6 + (0.6 * i) / 120)];
  const row = replayOne({ mint: MINT, symbol: 'S', flagTs, pool: 'P', outcome: 'RUN', liquidityUsd: 50_000, candles: candles(start, closes) }, cfg.config, 15, { windowMin: 180 });
  assert.ok(row.stopAtMin !== null && (row.netStopUsd ?? 0) < (row.netHoldUsd ?? 0));
  const s = summarize([row], 15);
  assert.equal(s.status, 'too early to call');
  assert.equal(s.returns.hold.n, 1);
});
