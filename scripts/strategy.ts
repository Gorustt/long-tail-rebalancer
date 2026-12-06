/**
 * Strategy s1-v2, "Buy now, wait, or skip?": one collector step.
 *
 *   COINGECKO_API_KEY=… [SOLANA_RPC_URL=<devnet> DEVNET_KEYPAIR_PATH=<file>] \
 *     node dist/scripts/strategy.js [--stateDir state] [--out snapshot/strategy.json]
 *
 * Nothing is recorded and no result is computed until config/strategy.json's
 * exact sha256 is in the devnet rules lock (state/scoreboard/rules-lock.json).
 * After that, for every pool first flagged after the lock:
 *   - while it waits: one pool read in the first cycle (flag-time liquidity
 *     when the flag row has none) and the top traders (context);
 *   - at the first cycle 30+ min after the flag: one pool read, the verdict,
 *     appended to state/strategy/verdicts.jsonl (hash-chained, never rewritten);
 * the chain head is anchored on devnet at most hourly. The backtest box is
 * computed from the stored 5-min candles (state/flag-candles).
 */
import * as fs from 'fs';
import * as path from 'path';
import { Connection } from '@solana/web3.js';
import { buildClient, resolveClient } from '../src/intelligence/cli';
import { CoinGeckoClient } from '../src/intelligence/coingecko';
import { FlagCandle } from '../src/intelligence/flag-candles';
import { loadDevnetKeypair, sendMemo } from '../src/decision/memo';
import { readRulesLock } from '../src/scoreboard/rules-lock';
import {
  ChainedRecord,
  Episode,
  FlagRowLite,
  GENESIS,
  PairedRow,
  PoolRead,
  STRATEGY_CONFIG_PATH,
  StrategyConfig,
  TopTradersSummary,
  VerdictRecord,
  buildEpisodes,
  chainHash,
  decide,
  loadStrategyConfig,
  pairTrade,
  parsePoolRead,
  parseTopTraders,
  phaseAt,
  summarizePaired,
  summarizeTopTraders,
  verifyChain,
} from '../src/strategy/wait-rule';
import { readAllFlagRows, readCandleFiles } from './flag-candles';

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export function readChain(file: string): ChainedRecord<VerdictRecord>[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as ChainedRecord<VerdictRecord>);
}

interface Check30 {
  episode: string;
}

export function readChain30(file: string): ChainedRecord<Check30>[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as ChainedRecord<Check30>);
}

/** Price-only replay of a pool flagged before the lock: the close of the last candle at or before flag + wait. */
export function replayVerdict(ep: Episode, candles: FlagCandle[], cfg: StrategyConfig): { verdict: 'BUY NOW' | 'SKIP' | 'NOT ENOUGH DATA'; price: number | null; sec: number } {
  const sec = ep.flagSec + cfg.verdict.waitMin * 60;
  if (ep.blockedSec !== null) return { verdict: 'SKIP', price: null, sec };
  const before = candles.filter((c) => c[0] <= sec - 300 && c[0] >= ep.flagSec - 300);
  const last = before[before.length - 1];
  if (!last || ep.flagPrice === null) return { verdict: 'NOT ENOUGH DATA', price: null, sec };
  const ok = last[4] >= ep.flagPrice * (1 - cfg.verdict.checks.priceAtLeastFlagPct / 100);
  return { verdict: ok ? 'BUY NOW' : 'SKIP', price: last[4], sec };
}

const short = (r: PairedRow) => ({
  mint: r.mint,
  symbol: r.symbol,
  verdict: r.verdict,
  e0: r.e0.ret === null ? null : Math.round(r.e0.ret * 10) / 10,
  e0Exit: r.e0.exit,
  e2: r.e2 === null ? 0 : r.e2.ret === null ? null : Math.round(r.e2.ret * 10) / 10,
  diff: r.diff === null ? null : Math.round(r.diff * 10) / 10,
});

async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const stateDir = path.resolve(arg(argv, '--stateDir') ?? 'state');
  const out = path.resolve(arg(argv, '--out') ?? path.join('snapshot', 'strategy.json'));
  const dir = path.join(stateDir, 'strategy');
  const { cfg, sha256 } = loadStrategyConfig(path.join(process.cwd(), STRATEGY_CONFIG_PATH));
  const lockEntry = readRulesLock(stateDir)[cfg.version];
  const lock = lockEntry && lockEntry.hash === sha256 ? lockEntry : null;
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date(nowSec * 1000).toISOString();
  const rules = { version: cfg.version, sha256, lockedAt: lock?.at ?? null, lockTx: lock?.tx ?? null, memo: lock?.memo ?? null };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (!lock) {
    fs.writeFileSync(out, JSON.stringify({ generatedAt: nowIso, rules, locked: false, tokens: [], backtest: null }, null, 1) + '\n');
    console.log(`strategy ${cfg.version}: rules not locked on devnet yet — nothing recorded, nothing computed`);
    return 0;
  }
  const lockSec = Math.floor(Date.parse(lock.at) / 1000);
  fs.mkdirSync(dir, { recursive: true });
  const chainFile = path.join(dir, 'verdicts.jsonl');
  const readsFile = path.join(dir, 'flag-reads.json');
  const ttFile = path.join(dir, 'top-traders.json');
  const anchorFile = path.join(dir, 'anchors.json');
  const chain = readChain(chainFile);
  const chainOk = verifyChain(chain);
  const reads = readJson<Record<string, PoolRead>>(readsFile, {});
  const tt = readJson<Record<string, TopTradersSummary>>(ttFile, {});
  const anchors = readJson<{ n: number; hash: string; tx: string; at: string }[]>(anchorFile, []);

  const rows = readAllFlagRows(stateDir) as unknown as FlagRowLite[];
  const episodes = buildEpisodes(rows, cfg);
  const live = episodes.filter((e) => e.flagSec >= lockSec);
  const byEpisode = new Map(chain.map((c) => [c.record.episode, c.record]));
  let calls = 0;
  const maxCalls = Number(arg(argv, '--maxCalls') ?? 24);
  let client: CoinGeckoClient | null = null;
  const getClient = async (): Promise<CoinGeckoClient> => {
    if (!client) client = await resolveClient(buildClient());
    return client;
  };
  const poolRead = async (pool: string): Promise<PoolRead | null> => {
    if (calls >= maxCalls) return null;
    calls += 1;
    try {
      const body = await (await getClient()).get(`/onchain/networks/solana/pools/${pool}`, {});
      return parsePoolRead(body, cfg.verdict.checks.buysSellsWindow, new Date().toISOString());
    } catch (e) {
      console.log(`strategy: pool read ${pool.slice(0, 6)}… failed (${e instanceof Error ? e.message.slice(0, 60) : 'error'})`);
      return null;
    }
  };

  if (chainOk) {
    for (const ep of live) {
      if (byEpisode.has(ep.id)) continue;
      const phase = phaseAt(ep, nowSec, cfg);
      if (phase === 'wait') {
        if (ep.flagLiquidity === null && !reads[ep.id] && nowSec - ep.flagSec <= 20 * 60) {
          const r = await poolRead(ep.pool);
          if (r) reads[ep.id] = r;
        }
        continue;
      }
      let record: VerdictRecord;
      const flagRead = reads[ep.id] ?? null;
      const flagLiq = ep.flagLiquidity ?? (flagRead && Date.parse(flagRead.at) / 1000 - ep.flagSec <= 20 * 60 ? flagRead.liquidityUsd : null);
      const base = {
        episode: ep.id, pool: ep.pool, mint: ep.mint, symbol: ep.symbol, presets: ep.presets,
        flagAt: new Date(ep.flagSec * 1000).toISOString(), flagPrice: ep.flagPrice, flagLiquidity: flagLiq, flagRead,
        rules: { version: cfg.version, sha256 },
        source: 'GET /onchain/networks/solana/pools/{pool} (CoinGecko API): base_token_price_usd, reserve_in_usd, transactions.m30',
      };
      if (phase === 'missed') {
        record = { ...base, checkAt: nowIso, read: null, verdict: 'MISSED', checks: [] };
      } else {
        const read = ep.blockedSec !== null ? null : await poolRead(ep.pool);
        if (ep.blockedSec === null && !read) continue; // retried next cycle while still inside the grace window
        const d = decide(ep, flagLiq, read, cfg);
        record = { ...base, checkAt: read?.at ?? nowIso, read, verdict: d.verdict, checks: d.checks };
      }
      const prev = chain.length ? chain[chain.length - 1].hash : GENESIS;
      const row: ChainedRecord<VerdictRecord> = { n: chain.length + 1, prevHash: prev, hash: chainHash(prev, record), record };
      fs.appendFileSync(chainFile, JSON.stringify(row) + '\n');
      chain.push(row);
      byEpisode.set(ep.id, record);
      console.log(`strategy: ${ep.symbol ?? ep.mint.slice(0, 6)} → ${record.verdict}`);
    }
  } else {
    console.log('strategy: verdict chain did not verify — nothing appended');
  }

  // B's 30-minute check recorded for EVERY flag (owner 2026-12-06: "catat
  // cek 30 menit B untuk setiap flag"). Data only: the s1-v2 verdict above
  // stays the only verdict and nothing here changes it. Flags Guardian
  // answered with Not enough data (a confidence under 50) get their own
  // pool read at the same time; the others reuse the s1-v2 read.
  const c30File = path.join(dir, 'checks30.jsonl');
  const c30 = readChain30(c30File);
  const c30ok = verifyChain(c30);
  const c30Reads = readJson<Record<string, PoolRead>>(path.join(dir, 'checks30-flag-reads.json'), {});
  const have30 = new Set(c30.map((c) => c.record.episode));
  let c30calls = 0;
  const c30Max = Number(arg(argv, '--maxCalls30') ?? 16);
  const read30 = async (pool: string): Promise<PoolRead | null> => {
    if (c30calls >= c30Max) return null;
    c30calls += 1;
    try {
      const body = await (await getClient()).get(`/onchain/networks/solana/pools/${pool}`, {});
      return parsePoolRead(body, cfg.verdict.checks.buysSellsWindow, new Date().toISOString());
    } catch {
      return null;
    }
  };
  const lowLive = buildEpisodes(rows, cfg, 'low').filter((e) => e.flagSec >= lockSec);
  const all30 = [...live.map((e) => ({ e, conf: 'gated' as const })), ...lowLive.map((e) => ({ e, conf: 'low' as const }))].sort((a, b) => a.e.flagSec - b.e.flagSec);
  if (c30ok) {
    for (const { e, conf } of all30) {
      const key = `${conf}:${e.id}`;
      if (have30.has(key)) continue;
      const phase = phaseAt(e, nowSec, cfg);
      const s1v = conf === 'gated' ? byEpisode.get(e.id) : undefined;
      if (conf === 'gated' && !s1v) continue; // waits for the s1-v2 record, then reuses its read
      if (conf === 'low') {
        if (phase === 'wait') {
          if (e.flagLiquidity === null && !c30Reads[key] && nowSec - e.flagSec <= 20 * 60) {
            const r = await read30(e.pool);
            if (r) c30Reads[key] = r;
          }
          continue;
        }
        if (phase === 'missed' && !c30Reads[key]) continue; // flagged before this record started
      }
      const flagRead = conf === 'low' ? (c30Reads[key] ?? null) : (s1v?.flagRead ?? null);
      const flagLiq = conf === 'low' ? (e.flagLiquidity ?? (flagRead && Date.parse(flagRead.at) / 1000 - e.flagSec <= 20 * 60 ? flagRead.liquidityUsd : null)) : (s1v?.flagLiquidity ?? null);
      let read: PoolRead | null = null;
      let result: string;
      let checks: unknown[] = [];
      if (conf === 'gated') {
        read = s1v?.read ?? null;
        result = s1v?.verdict ?? 'MISSED';
        checks = s1v?.checks ?? [];
      } else if (phase === 'missed') {
        result = 'MISSED';
      } else {
        read = e.blockedSec !== null ? null : await read30(e.pool);
        if (e.blockedSec === null && !read) continue; // retried next cycle inside the grace window
        const d = decide(e, flagLiq, read, cfg);
        result = d.verdict;
        checks = d.checks;
      }
      const record = {
        episode: key, confidence: conf, pool: e.pool, mint: e.mint, symbol: e.symbol, presets: e.presets,
        flagAt: new Date(e.flagSec * 1000).toISOString(), flagPrice: e.flagPrice, flagLiquidity: flagLiq,
        checkAt: read?.at ?? nowIso, read, result, checks, s1Verdict: s1v?.verdict ?? null,
        note: conf === 'low' ? 'Record only: Guardian answered Not enough data for this flag, so s1-v2 gives no verdict; the same checks are run on the same read for the record.' : 'Copy of the s1-v2 verdict and its read.',
        rules: { version: cfg.version, sha256 },
        source: 'GET /onchain/networks/solana/pools/{pool} (CoinGecko API): base_token_price_usd, reserve_in_usd, transactions.m30',
      };
      const prev = c30.length ? c30[c30.length - 1].hash : GENESIS;
      const row = { n: c30.length + 1, prevHash: prev, hash: chainHash(prev, record), record };
      fs.appendFileSync(c30File, JSON.stringify(row) + '\n');
      c30.push(row as ChainedRecord<Check30>);
      have30.add(key);
    }
  } else {
    console.log('strategy: 30-minute check record did not verify — nothing appended');
  }
  for (const k of Object.keys(c30Reads)) if (nowSec - Date.parse(c30Reads[k].at) / 1000 > 2 * 86400) delete c30Reads[k];
  fs.writeFileSync(path.join(dir, 'checks30-flag-reads.json'), JSON.stringify(c30Reads) + '\n');
  console.log(`strategy: 30-minute check record ${c30.length} rows (${c30calls} extra CoinGecko calls)`);

  // Top traders: context for tokens still waiting or bought, hourly at most.
  const dayAgo = nowSec - cfg.verdict.episodeHours * 3600;
  const showing = live.filter((e) => e.flagSec >= dayAgo);
  let ttCalls = 0;
  // Flags from the last day that came before the rules lock: shown apart as a price-only replay.
  const replayShowing = episodes.filter((e) => e.flagSec < lockSec && e.flagSec >= dayAgo);
  const replayNow = new Map<string, ReturnType<typeof replayVerdict>>();
  const candleFilesEarly = readCandleFiles(path.join(stateDir, 'flag-candles'));
  for (const ep of replayShowing) replayNow.set(ep.id, replayVerdict(ep, candleFilesEarly.get(ep.pool)?.candles ?? [], cfg));
  const ttOrder = [...[...showing].reverse(), ...[...replayShowing].reverse().filter((e) => replayNow.get(e.id)?.verdict !== 'SKIP')];
  for (const ep of ttOrder) {
    const v = byEpisode.get(ep.id);
    if (v && (v.verdict === 'SKIP' || v.verdict === 'MISSED')) continue;
    const have = tt[ep.mint];
    if (have && nowSec - Date.parse(have.at) / 1000 < cfg.topTraders.refreshMin * 60) continue;
    if (ttCalls >= cfg.topTraders.maxCallsPerRun || calls >= maxCalls) break;
    ttCalls += 1;
    calls += 1;
    try {
      const body = await (await getClient()).get(`/onchain/networks/solana/tokens/${ep.mint}/top_traders`, { include_address_label: 'false' });
      const price = v?.read?.priceUsd ?? reads[ep.id]?.priceUsd ?? ep.flagPrice;
      tt[ep.mint] = summarizeTopTraders(parseTopTraders(body), price, nowIso, cfg);
    } catch {
      /* context only; tried again next cycle */
    }
  }
  for (const m of Object.keys(tt)) if (nowSec - Date.parse(tt[m].at) / 1000 > 2 * 86400) delete tt[m];
  for (const k of Object.keys(reads)) if (nowSec - Date.parse(reads[k].at) / 1000 > 2 * 86400) delete reads[k];
  fs.writeFileSync(readsFile, JSON.stringify(reads) + '\n');
  fs.writeFileSync(ttFile, JSON.stringify(tt) + '\n');

  // Anchor the chain head on devnet, at most hourly, only when it moved.
  const head = chain.length ? chain[chain.length - 1] : null;
  const lastAnchor = anchors[anchors.length - 1];
  const rpc = process.env.SOLANA_RPC_URL;
  if (chainOk && head && (!lastAnchor || lastAnchor.n !== head.n) && (!lastAnchor || nowSec - Date.parse(lastAnchor.at) / 1000 >= 55 * 60) && rpc && /devnet/.test(rpc)) {
    try {
      const kp = loadDevnetKeypair(process.env.DEVNET_KEYPAIR_PATH, process.cwd());
      const memo = `guardian-strategy-verdicts|${cfg.version}:${head.n}:${head.hash}`;
      const tx = await sendMemo(new Connection(rpc, 'confirmed'), kp, memo);
      anchors.push({ n: head.n, hash: head.hash, tx, at: new Date().toISOString() });
      fs.writeFileSync(anchorFile, JSON.stringify(anchors, null, 1) + '\n');
      console.log(`strategy: anchored ${head.n} verdicts, tx ${tx}`);
    } catch (e) {
      console.log(`strategy: anchor not sent (${e instanceof Error ? e.message.slice(0, 60) : 'error'})`);
    }
  }

  // Backtest box: live verdicts, and the labelled price-only replay of earlier flags.
  const candleFiles = readCandleFiles(path.join(stateDir, 'flag-candles'));
  const candlesOf = (pool: string) => candleFiles.get(pool)?.candles ?? [];
  const liveRows: PairedRow[] = [];
  for (const ep of live) {
    const v = byEpisode.get(ep.id);
    if (!v || v.verdict === 'MISSED') continue;
    const buySec = v.read ? Math.floor(Date.parse(v.read.at) / 1000) : null;
    liveRows.push(pairTrade(ep, v.verdict, v.read?.priceUsd ?? null, buySec, candlesOf(ep.pool), nowSec, cfg));
  }
  const replayRows: PairedRow[] = [];
  for (const ep of episodes.filter((e) => e.flagSec < lockSec)) {
    const c = candlesOf(ep.pool);
    const r = replayVerdict(ep, c, cfg);
    replayRows.push(pairTrade(ep, r.verdict, r.price, r.sec, c, nowSec, cfg));
  }

  const gatedPools = new Set([...showing, ...replayShowing].map((e) => e.pool));
  const lowConf = buildEpisodes(rows, cfg, 'low').filter((e) => e.flagSec >= dayAgo && !gatedPools.has(e.pool));
  const lowTokens = lowConf.map((ep) => ({
    episode: ep.id, pool: ep.pool, mint: ep.mint, symbol: ep.symbol, presets: ep.presets,
    flagAt: new Date(ep.flagSec * 1000).toISOString(), flagPrice: ep.flagPrice,
    waitEndsAt: new Date((ep.flagSec + cfg.verdict.waitMin * 60) * 1000).toISOString(),
    state: 'NOT ENOUGH DATA', lowConfidence: true, checkAt: null, buyValidUntil: null,
    checks: [{ key: 'guardian', ok: null, text: `Guardian flagged it with Safety or Opportunity confidence under ${cfg.verdict.minConfidence}%, so its answer is Not enough data (rule d1-v2). No re-check, not counted in the test.` }],
    read: null, flagLiquidity: ep.flagLiquidity,
    candles: candlesOf(ep.pool).filter((k) => k[0] >= ep.flagSec - 3600).slice(-300),
    candlesFetchedAt: candleFiles.get(ep.pool)?.fetchedAt ?? null, topTraders: null, verdictN: null,
  }));
  const gatedTokens = showing
    .map((ep) => {
      const v = byEpisode.get(ep.id) ?? null;
      const waitEnds = ep.flagSec + cfg.verdict.waitMin * 60;
      const state = v ? v.verdict : phaseAt(ep, nowSec, cfg) === 'wait' ? 'WAIT' : 'CHECKING';
      const c = candlesOf(ep.pool).filter((k) => k[0] >= ep.flagSec - 3600);
      const cf = candleFiles.get(ep.pool);
      const t = tt[ep.mint];
      return {
        episode: ep.id, pool: ep.pool, mint: ep.mint, symbol: ep.symbol, presets: ep.presets,
        flagAt: new Date(ep.flagSec * 1000).toISOString(), flagPrice: ep.flagPrice,
        waitEndsAt: new Date(waitEnds * 1000).toISOString(),
        state,
        checkAt: v?.checkAt ?? null,
        buyValidUntil: v && v.verdict === 'BUY NOW' ? new Date(Date.parse(v.checkAt) + cfg.verdict.buyValidMin * 60000).toISOString() : null,
        checks: v?.checks ?? [],
        read: v?.read ?? null,
        flagLiquidity: v?.flagLiquidity ?? ep.flagLiquidity ?? reads[ep.id]?.liquidityUsd ?? null,
        candles: c.slice(-300),
        candlesFetchedAt: cf?.fetchedAt ?? null,
        topTraders: t ? { ...t, traders: t.traders.slice(0, 10) } : null,
        verdictN: chain.find((x) => x.record.episode === ep.id)?.n ?? null,
        lowConfidence: false,
      };
    });
  const replayTokens = replayShowing.map((ep) => {
    const r = replayNow.get(ep.id) ?? replayVerdict(ep, candlesOf(ep.pool), cfg);
    const t = tt[ep.mint];
    const blocked = ep.blockedSec !== null;
    const priceText = r.price === null
      ? 'No stored 5-min candle before the re-check time, so the replay has no price.'
      : `Price at the 30-minute mark ${r.verdict === 'BUY NOW' ? 'was at or above' : 'was below'} the flag price (stored 5-min CoinGecko candles).`;
    return {
      episode: ep.id, pool: ep.pool, mint: ep.mint, symbol: ep.symbol, presets: ep.presets,
      flagAt: new Date(ep.flagSec * 1000).toISOString(), flagPrice: ep.flagPrice,
      waitEndsAt: new Date((ep.flagSec + cfg.verdict.waitMin * 60) * 1000).toISOString(),
      state: r.verdict, replay: true, lowConfidence: false,
      checkAt: new Date(r.sec * 1000).toISOString(), buyValidUntil: null,
      checks: [
        { key: 'replay', ok: null, text: `Flagged before the ${cfg.version} rules were locked on devnet, so this is a replay, not a live verdict. Only the price check can be replayed: liquidity and buys vs sells were not recorded then.` },
        blocked
          ? { key: 'blocked', ok: false, text: `Guardian blocked it during the wait${ep.blockReason ? ` (${ep.blockReason})` : ''}.` }
          : { key: 'price', ok: r.verdict === 'BUY NOW' ? true : r.verdict === 'SKIP' ? false : null, text: priceText },
      ],
      read: r.price === null ? null : { at: new Date(r.sec * 1000).toISOString(), priceUsd: r.price, liquidityUsd: null, buys: null, sells: null },
      flagLiquidity: ep.flagLiquidity,
      candles: candlesOf(ep.pool).filter((k) => k[0] >= ep.flagSec - 3600).slice(-300),
      candlesFetchedAt: candleFiles.get(ep.pool)?.fetchedAt ?? null,
      topTraders: t ? { ...t, traders: t.traders.slice(0, 10) } : null,
      verdictN: null,
    };
  });
  // Live verdicts first, then the labelled replay, then thin-data flags; newest first within each.
  const newest = (a: { flagAt: string }, b: { flagAt: string }) => Date.parse(b.flagAt) - Date.parse(a.flagAt);
  const tokens = [...gatedTokens.sort(newest), ...replayTokens.sort(newest), ...lowTokens.sort(newest)];

  const snapshot = {
    generatedAt: nowIso,
    rules,
    locked: true,
    chain: { n: chain.length, ok: chainOk, head: head?.hash ?? null, anchor: anchors[anchors.length - 1] ?? null },
    tokens,
    backtest: {
      live: { ...summarizePaired(liveRows, cfg), rows: liveRows.filter((r) => r.diff !== null).slice(-40).map(short) },
      replay: { ...summarizePaired(replayRows, cfg), rows: replayRows.filter((r) => r.diff !== null).slice(-40).map(short), label: 'Pools flagged before the rules were locked, replayed on stored candles with the price check only' },
      costPct: cfg.backtest.costPct,
      positionUsd: cfg.backtest.positionUsd,
      minResolved: cfg.backtest.minResolved,
    },
    sources: {
      verdict: 'GET /onchain/networks/solana/pools/{pool} (CoinGecko API)',
      candles: 'GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5 (CoinGecko API)',
      topTraders: 'GET /onchain/networks/solana/tokens/{mint}/top_traders (CoinGecko API)',
    },
  };
  fs.writeFileSync(out, JSON.stringify(snapshot) + '\n');
  const ls = snapshot.backtest.live;
  console.log(`strategy ${cfg.version}: ${tokens.length} tokens shown, ${chain.length} verdicts (chain ${chainOk ? 'ok' : 'BROKEN'}), ${calls} CoinGecko calls; live ${ls.resolved} resolved, replay ${snapshot.backtest.replay.resolved} resolved`);
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => (process.exitCode = c),
    (e) => {
      console.error(`strategy failed: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    },
  );
}
