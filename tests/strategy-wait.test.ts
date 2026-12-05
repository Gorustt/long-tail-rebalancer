import test from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { FlagCandle } from '../src/intelligence/flag-candles';
import {
  FlagRowLite,
  GENESIS,
  bootstrapMedianCi,
  buildEpisodes,
  chainHash,
  decide,
  loadStrategyConfig,
  pairTrade,
  parsePoolRead,
  parseTopTraders,
  phaseAt,
  simulate,
  summarizePaired,
  summarizeTopTraders,
  verifyChain,
} from '../src/strategy/wait-rule';
import { replayVerdict } from '../scripts/strategy';

const { cfg } = loadStrategyConfig(path.join(process.cwd(), 'config', 'strategy.json'));
const T0 = Date.parse('2026-12-06T10:00:00Z') / 1000;
const iso = (sec: number) => new Date(sec * 1000).toISOString();

function row(over: Partial<FlagRowLite>): FlagRowLite {
  return { kind: 'flag', ts: iso(T0), pool: 'P1', mint: 'M1', symbol: 'AAA', preset: 'balanced', priceUsd: 1, liquidityUsd: 10000, flagId: 'f', reason: '', safetyConfidence: 80, opportunityConfidence: 70, ...over };
}

test('config s1-v2: 30-min wait, E2 checks as written in s1-v1, no tunable parameter', () => {
  assert.equal(cfg.version, 's1-v2');
  assert.equal(cfg.verdict.waitMin, 30);
  assert.deepEqual(cfg.verdict.checks, { priceAtLeastFlagPct: 0, liquidityDropMaxPct: 10, buysAtLeastSells: true, buysSellsWindow: 'm30' });
  assert.equal(cfg.backtest.minResolved, 30);
});

test('buildEpisodes: one episode per pool per 24 h; presets merge; a block during the wait is kept', () => {
  const eps = buildEpisodes([
    row({ preset: 'safe' }),
    row({ ts: iso(T0 + 600), preset: 'degen' }),
    row({ kind: 'block', ts: iso(T0 + 900), reason: 'liquidity pulled' }),
    row({ ts: iso(T0 + 25 * 3600) }),
    row({ pool: 'P2', mint: 'M2', ts: iso(T0 + 60), liquidityUsd: null }),
    row({ pool: null, ts: iso(T0) }),
    row({ pool: 'P3', mint: 'M3', opportunityConfidence: 40 }),
    row({ pool: 'P4', mint: 'M4', safetyConfidence: null }),
  ], cfg);
  assert.equal(eps.length, 3, 'flags under 50% confidence (or missing) never start a wait');
  assert.deepEqual(eps[0].presets, ['safe', 'degen']);
  assert.equal(eps[0].blockedSec, T0 + 900);
  assert.equal(eps[0].blockReason, 'liquidity pulled');
  assert.equal(eps[2].flagSec, T0 + 25 * 3600, 'a flag after 24 h starts a new episode');
  assert.equal(eps[1].flagLiquidity, null);
});

test('phaseAt: wait for 30 min, then due for the grace window, then missed', () => {
  const ep = buildEpisodes([row({})], cfg)[0];
  assert.equal(phaseAt(ep, T0 + 29 * 60, cfg), 'wait');
  assert.equal(phaseAt(ep, T0 + 30 * 60, cfg), 'due');
  assert.equal(phaseAt(ep, T0 + 90 * 60, cfg), 'due');
  assert.equal(phaseAt(ep, T0 + 91 * 60, cfg), 'missed');
});

test('decide: BUY NOW only when price, liquidity and buys all pass; any fail is SKIP; missing data is never a pass', () => {
  const ep = buildEpisodes([row({})], cfg)[0];
  const read = (o: Partial<{ priceUsd: number | null; liquidityUsd: number | null; buys: number | null; sells: number | null }>) => ({ at: iso(T0 + 1800), priceUsd: 1.1, liquidityUsd: 9500, buys: 20, sells: 12, ...o });
  assert.equal(decide(ep, 10000, read({}), cfg).verdict, 'BUY NOW');
  const low = decide(ep, 10000, read({ priceUsd: 0.99 }), cfg);
  assert.equal(low.verdict, 'SKIP');
  assert.match(low.checks[0].text, /-1% since the flag/);
  assert.equal(decide(ep, 10000, read({ liquidityUsd: 8900 }), cfg).verdict, 'SKIP');
  assert.equal(decide(ep, 10000, read({ buys: 5, sells: 6 }), cfg).verdict, 'SKIP');
  assert.equal(decide(ep, 10000, read({ buys: 0, sells: 0 }), cfg).verdict, 'SKIP');
  assert.equal(decide(ep, null, read({}), cfg).verdict, 'NOT ENOUGH DATA');
  assert.equal(decide(ep, 10000, null, cfg).verdict, 'NOT ENOUGH DATA');
  // A failed check outranks a missing one.
  assert.equal(decide(ep, null, read({ priceUsd: 0.5 }), cfg).verdict, 'SKIP');
  const blocked = buildEpisodes([row({}), row({ kind: 'block', ts: iso(T0 + 300), reason: 'mint authority on' })], cfg)[0];
  const b = decide(blocked, 10000, read({}), cfg);
  assert.equal(b.verdict, 'SKIP');
  assert.match(b.checks[0].text, /mint authority on/);
});

test('verdict chain: hashes link, a rewritten record breaks verification', () => {
  const r1 = { a: 1 };
  const h1 = chainHash(GENESIS, r1);
  const r2 = { a: 2 };
  const rows = [{ n: 1, prevHash: GENESIS, hash: h1, record: r1 }, { n: 2, prevHash: h1, hash: chainHash(h1, r2), record: r2 }];
  assert.equal(verifyChain(rows), true);
  assert.equal(verifyChain([rows[0], { ...rows[1], record: { a: 3 } }]), false);
  assert.equal(verifyChain([rows[1]]), false);
});

const c = (sec: number, o: number, h: number, l: number, cl: number): FlagCandle => [sec, o, h, l, cl, 100];

test('simulate: sells at the rug line within 6 h, otherwise at the 24 h close; costs come off; open until 24 h', () => {
  const end = T0 + 24 * 3600;
  const rug = [c(T0, 1, 1, 1, 1), c(T0 + 600, 1, 1.1, 0.15, 0.1), c(T0 + 3600, 0.1, 0.1, 0.1, 0.1)];
  const r = simulate(1, T0, T0, rug, end + 1, cfg);
  assert.equal(r.exit, 'rug');
  assert.equal(Math.round(r.ret as number), -93);
  const hold = [c(T0, 1, 1, 1, 1), c(T0 + 3 * 3600, 1, 2.5, 1, 2), c(end - 300, 1.5, 1.5, 1.5, 1.5)];
  const h = simulate(1, T0, T0, hold, end + 1, cfg);
  assert.equal(h.exit, 'hold');
  assert.equal(h.ret, 47);
  assert.equal(h.ran, true);
  assert.equal(simulate(1, T0, T0, hold, end - 1, cfg).exit, 'open');
  assert.equal(simulate(1, T0, T0, [], end + 1, cfg).exit, 'no-candles');
  // A candle after the 24 h line is never read.
  const late = simulate(1, T0, T0, [...hold, c(end + 300, 9, 9, 9, 9)], end + 900, cfg);
  assert.equal(late.ret, 47);
});

test('pairTrade + summarizePaired: a skipped rug counts as dodged, a skipped run as missed, skip scores 0%', () => {
  const now = T0 + 25 * 3600;
  const end = T0 + 24 * 3600;
  const epRug = buildEpisodes([row({ pool: 'R' })], cfg)[0];
  const rugC = [c(T0, 1, 1, 1, 1), c(T0 + 300, 1, 1, 0.1, 0.1)];
  const epRun = buildEpisodes([row({ pool: 'U' })], cfg)[0];
  const runC = [c(T0, 1, 1, 1, 1), c(T0 + 1800, 1.05, 1.05, 1.05, 1.05), c(T0 + 4 * 3600, 2, 2.2, 2, 2.1), c(end - 300, 2, 2, 2, 2)];
  const a = pairTrade(epRug, 'SKIP', null, null, rugC, now, cfg);
  const b = pairTrade(epRun, 'BUY NOW', 1.05, T0 + 1800, runC, now, cfg);
  const d = pairTrade(epRun, 'SKIP', null, null, runC, now, cfg);
  assert.equal(a.e0.exit, 'rug');
  assert.equal(a.e2, null);
  assert.equal(Math.round(a.diff as number), 93);
  assert.ok((b.diff as number) < 0 && (b.diff as number) > -10, 'buying 5% later costs a little of the run');
  const s = summarizePaired([a, b], cfg);
  assert.equal(s.rugsE0, 1);
  assert.equal(s.rugsDodged, 1);
  assert.equal(s.runsE0, 1);
  assert.equal(s.runsMissed, 0);
  assert.equal(s.tooEarly, true);
  assert.equal(summarizePaired([d], cfg).runsMissed, 1);
  // Continuity guard: a flag price far from the pool's candles is never scored.
  const mm = pairTrade(buildEpisodes([row({ pool: 'X', priceUsd: 50 })], cfg)[0], 'SKIP', null, null, runC, now, cfg);
  assert.equal(mm.e0.exit, 'mismatch');
  assert.equal(summarizePaired([mm], cfg).unscored, 1);
});

test('replayVerdict uses only candles up to the re-check time', () => {
  const ep = buildEpisodes([row({})], cfg)[0];
  const up = [c(T0, 1, 1, 1, 1), c(T0 + 1500, 1.2, 1.2, 1.2, 1.2), c(T0 + 1800, 0.1, 0.1, 0.1, 0.1)];
  const r = replayVerdict(ep, up, cfg);
  assert.equal(r.verdict, 'BUY NOW');
  assert.equal(r.price, 1.2);
  assert.equal(replayVerdict(ep, [c(T0, 1, 1, 1, 1), c(T0 + 1500, 0.9, 0.9, 0.9, 0.9)], cfg).verdict, 'SKIP');
  assert.equal(replayVerdict(ep, [], cfg).verdict, 'NOT ENOUGH DATA');
});

test('bootstrap interval is reproducible and contains the median', () => {
  const xs = [-5, 0, 2, 3, 8, 12, 40, -60, 1, 4];
  const a = bootstrapMedianCi(xs, 500, 7);
  assert.deepEqual(a, bootstrapMedianCi(xs, 500, 7));
  assert.ok(a && a[0] <= 2.5 && a[1] >= 2.5);
  assert.equal(bootstrapMedianCi([1], 500, 7), null);
});

test('top traders: bots left out, holders who bought lower and what they hold at a profit', () => {
  const body = { data: { attributes: { traders: [
    { address: 'A1', token_balance: '1000', average_buy_price_usd: '0.5', total_buy_count: 3, total_sell_count: 1, realized_pnl_usd: '10', explorer_url: 'https://solscan.io/account/FHpcNSe6tb2n15bAdq4BkeYWGyZKFD7yLYrH92ng7wCT' },
    { address: 'A2', token_balance: '0.0', average_buy_price_usd: '0.1', total_buy_count: 1, total_sell_count: 1, explorer_url: 'javascript:alert(1)' },
    { address: 'A3', token_balance: '500', average_buy_price_usd: '2', total_buy_count: 1, total_sell_count: 0 },
    { address: 'BOT', token_balance: '9', average_buy_price_usd: '0.1', total_buy_count: 1200, total_sell_count: 900 },
  ] } } };
  const list = parseTopTraders(body);
  assert.equal(list[1].explorerUrl, null, 'only solscan account links pass');
  const s = summarizeTopTraders(list, 1, '2026-12-06T10:00:00Z', cfg);
  assert.equal(s.botsLeftOut, 1);
  assert.equal(s.counted, 3);
  assert.equal(s.stillHolding, 2);
  assert.equal(s.holdingBelowNow, 1);
  assert.equal(s.medianMultiple, 2);
  assert.equal(s.heldAtProfitUsd, 1000);
});

test('parsePoolRead reads price, reserve and the m30 buys and sells', () => {
  const r = parsePoolRead({ data: { attributes: { base_token_price_usd: '0.002', reserve_in_usd: '1500.5', transactions: { m30: { buys: 4, sells: 7 } } } } }, 'm30', 'x');
  assert.deepEqual(r, { at: 'x', priceUsd: 0.002, liquidityUsd: 1500.5, buys: 4, sells: 7 });
  assert.deepEqual(parsePoolRead({}, 'm30', 'x'), { at: 'x', priceUsd: null, liquidityUsd: null, buys: null, sells: null });
});

test('strategy snapshot: flags from before the lock show as a labelled price-only replay, thin-data flags last', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const { sha256 } = loadStrategyConfig(path.join(process.cwd(), 'config', 'strategy.json'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strat-'));
  const now = Math.floor(Date.now() / 1000);
  const flagSec = now - 3 * 3600;
  const lockSec = now - 3600;
  fs.mkdirSync(path.join(dir, 'scoreboard'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scoreboard', 'rules-lock.json'), JSON.stringify({ 's1-v2': { version: 's1-v2', hash: sha256, memo: 'm', tx: 't', at: iso(lockSec) } }));
  fs.mkdirSync(path.join(dir, 'flags'), { recursive: true });
  const day = iso(flagSec).slice(0, 10);
  const pool = 'Pool111111111111111111111111111111111111111';
  const rows = [
    row({ ts: iso(flagSec), pool, mint: 'MintA', priceUsd: 1 }),
    row({ ts: iso(flagSec + 60), pool: 'PoolB', mint: 'MintB', safetyConfidence: 40 }),
  ];
  fs.writeFileSync(path.join(dir, 'flags', `${day}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.mkdirSync(path.join(dir, 'flag-candles'), { recursive: true });
  const candles: FlagCandle[] = [];
  for (let t = flagSec - 300; t <= flagSec + 3600; t += 300) candles.push([t, 1, 1.3, 0.95, 1.2, 10]);
  fs.writeFileSync(path.join(dir, 'flag-candles', `${pool}.json`), JSON.stringify({ pool, candles, fetchedAt: iso(now) }));
  const out = path.join(dir, 'out.json');
  execFileSync(process.execPath, [path.join(process.cwd(), 'dist', 'scripts', 'strategy.js'), '--stateDir', dir, '--out', out, '--maxCalls', '0'], { env: { ...process.env, COINGECKO_API_KEY: '', SOLANA_RPC_URL: '' }, stdio: 'pipe' });
  const snap = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(snap.locked, true);
  assert.equal(snap.tokens.length, 2);
  assert.equal(snap.tokens[0].mint, 'MintA');
  assert.equal(snap.tokens[0].replay, true);
  assert.equal(snap.tokens[0].state, 'BUY NOW');
  assert.match(snap.tokens[0].checks[0].text, /replay, not a live verdict/);
  assert.equal(snap.tokens[1].lowConfidence, true);
  assert.equal(snap.chain.n, 0, 'a replay never writes to the verdict log');
  fs.rmSync(dir, { recursive: true, force: true });
});
