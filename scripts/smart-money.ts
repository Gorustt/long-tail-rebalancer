/**
 * Guardian Smart Money sm1: one collector step. A signal only, no book buys.
 *
 *   node dist/scripts/smart-money.js [--stateDir state] [--snapshot snapshot] [--out snapshot/smart-money.json]
 *
 * Once every refreshHours: candidate tokens (/coins/markets, /coins/list),
 * their top_traders, then wallets/{address}/pnl for traders that pass the
 * buy/sell and label rules; up to maxWallets proven wallets go to
 * state/smart-money/wallets.json and, with every wallet's reasons, to the log.
 * Every run: wallets/{address}/trades for each proven wallet; a signal when
 * 2+ proven wallets bought the same token within 2 hours and the token passes
 * the Shield (Token-2022 scan, mint/freeze authority, top 10 as Scout sc2);
 * an exit signal when half or more of them sold it; a grade 6 hours later.
 * Rows go to the hash-chained log state/smart-money/log, its tip stamped on
 * devnet in every run that added a row. Nothing runs until the exact sm1
 * config hash is in the devnet rules lock.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Connection, PublicKey } from '@solana/web3.js';
import { getConnection } from '../src/solana/wallet';
import { CoinGeckoClient } from '../src/coingecko/client';
import { loadDevnetKeypair, sendMemo } from '../src/decision/memo';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';
import { TOKEN2022_CONFIG_PATH, classifyMint, loadToken2022Config } from '../src/intelligence/token2022';
import { SCOUT_CONFIG_PATH, authoritiesFromInfo, holderAddresses, loadScoutConfig, top10FromHolders } from '../src/scout/scout';
import {
  SM_CONFIG_PATH,
  appendSmLog,
  brakeOn,
  exitDue,
  findClusters,
  gradeTrack,
  gradeWallet,
  lastLoggedByMint,
  loadSmConfig,
  mergeTrades,
  newTrack,
  nextTrack,
  openSignals,
  parseKeyUsage,
  parseTraders,
  parseWalletTrades,
  pickCandidates,
  pickWallets,
  readSmLog,
  shield,
  smMemoText,
  smTip,
  solanaMints,
  soldAfter,
  summarizeSm,
  traderPasses,
  verifySmLog,
  watchDue,
  watchEveryMinutes,
  type Candidate,
  type KeyUsage,
  type NewSmRow,
  type ShieldInputs,
  type Track,
  type Trade,
  type WalletEval,
} from '../src/smartmoney/sm1';

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function readJsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  const out: T[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      /* torn line */
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const H = 3_600_000;

interface WalletsFile {
  version: string;
  at: string;
  candidates: Candidate[];
  read: { traders: number; passedTraderRules: number; pnlReads: number; passed: number; botCapped: number };
  wallets: WalletEval[];
}

interface AnchorRow {
  anchoredAt: string;
  tipHash: string;
  rows: number;
  memo: string;
  memoTx: string | null;
  status: 'sent' | 'failed';
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const snapDir = path.resolve(arg('--snapshot', 'snapshot'));
  const out = path.resolve(arg('--out', path.join(snapDir, 'smart-money.json')));
  const dir = path.join(stateDir, 'smart-money');
  const { cfg, sha256 } = loadSmConfig(path.join(process.cwd(), SM_CONFIG_PATH));
  const lock = readRulesLock(stateDir);
  const lockAt = lockedAt(lock, cfg.version, sha256);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const write = (file: string, body: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body) + '\n');
  };
  if (!lockAt) {
    console.log(`smart money ${cfg.version}: rules not locked on devnet yet — no signals`);
    write(out, { version: cfg.version, configHash: sha256, lockedAt: null, generatedAt: now, note: 'rules not locked on devnet yet' });
    return 0;
  }
  const rows = readSmLog(dir);
  if (!verifySmLog(rows)) {
    console.log('smart money: log chain is broken — no signals, nothing exported');
    return 0;
  }
  const client = new CoinGeckoClient();
  let calls = 0;
  const get = async <T>(p: string, q?: Record<string, string>): Promise<T> => {
    if (calls > 0) await sleep(cfg.signal.spacingMs);
    calls += 1;
    return client.get<T>(p, q);
  };
  const added: NewSmRow[] = [];

  // 0. Watch cadence and the quota brake: every watchMinutes, slowing to every
  // slowWatchMinutes once this key has used maxSharePct% of its monthly calls.
  const watchFile = path.join(dir, 'watch.json');
  const savedSnap = path.join(dir, 'snapshot.json');
  const watch = readJson<{ lastWatchAt: string | null; braked: boolean; usage?: KeyUsage | null; usageAt?: string | null }>(watchFile) ?? { lastWatchAt: null, braked: false };
  const skip = (why: string) => {
    const last = readJson<Record<string, unknown>>(savedSnap);
    write(out, last ? { ...last, skippedThisRun: why } : { version: cfg.version, configHash: sha256, lockedAt: lockAt, generatedAt: now, note: why });
    console.log(`smart money ${cfg.version}: ${why}`);
    return 0;
  };
  if (!watchDue(watch.lastWatchAt, watch.braked, nowMs, cfg)) return skip(`next watch due ${watchEveryMinutes(watch.braked, cfg)} min after ${watch.lastWatchAt}`);
  let usage: KeyUsage | null = null;
  try {
    usage = parseKeyUsage(await get<unknown>('/key'));
  } catch (e) {
    console.log(`smart money: key usage read failed (${e instanceof Error ? e.name : 'error'}); brake stays ${watch.braked ? 'on' : 'off'}`);
  }
  const braked = brakeOn(usage, watch.braked, cfg);
  const usedPct = usage ? Math.round((usage.used / usage.credit) * 1000) / 10 : null;
  if (braked !== watch.braked) {
    added.push({
      ts: now, kind: 'brake', mint: null, symbol: null, priceUsd: null, liquidityUsd: null,
      reason: braked
        ? `Quota brake on: ${usedPct}% of this month's calls used (${usage!.used.toLocaleString('en-US')} of ${usage!.credit.toLocaleString('en-US')}); watch every ${cfg.quotaBrake.slowWatchMinutes} min, main collector unchanged`
        : `Quota brake off: ${usedPct}% of this month's calls used; watch every ${cfg.signal.watchMinutes} min again`,
      facts: { usedCalls: usage?.used ?? null, monthlyCredit: usage?.credit ?? null, usedPct },
    });
  }
  const watchNow = watchDue(watch.lastWatchAt, braked, nowMs, cfg);
  write(watchFile, { lastWatchAt: watchNow ? now : watch.lastWatchAt, braked, usage, usageAt: usage ? now : watch.usageAt ?? null });
  if (!watchNow) {
    const logged = appendSmLog(dir, rows, added, { version: cfg.version, hash: sha256 });
    void logged;
    return skip(`quota brake on (${usedPct}% used): next watch due ${cfg.quotaBrake.slowWatchMinutes} min after ${watch.lastWatchAt}`);
  }

  // 1. Daily wallet list.
  const walletsFile = path.join(dir, 'wallets.json');
  let list = readJson<WalletsFile>(walletsFile);
  if (list && list.version !== cfg.version) list = null;
  let refreshed = false;
  if (!list || nowMs - Date.parse(list.at) >= cfg.wallet.refreshHours * H) {
    try {
      const mintById = solanaMints(await get<unknown>('/coins/list', { include_platform: 'true' }));
      const markets: unknown[] = [];
      for (let page = 1; page <= cfg.candidates.marketsPages; page++) {
        const rowsPage = await get<unknown[]>('/coins/markets', {
          vs_currency: 'usd', category: cfg.candidates.categoryId, order: 'market_cap_desc', per_page: '250', page: String(page), price_change_percentage: '7d',
        });
        if (!Array.isArray(rowsPage) || !rowsPage.length) break;
        markets.push(...rowsPage);
      }
      const candidates = pickCandidates(markets, mintById, cfg);
      const order: string[] = [];
      const seen = new Map<string, { label: string | null; foundOn: string[] }>();
      let traders = 0;
      let passedTraderRules = 0;
      for (const c of candidates) {
        try {
          const ts = parseTraders(await get(`/onchain/networks/solana/tokens/${c.mint}/top_traders`, { traders: String(cfg.traders.tradersPerToken), include_address_label: 'true' }));
          traders += ts.length;
          for (const t of ts) {
            if (!traderPasses(t, cfg)) continue;
            passedTraderRules += 1;
            const had = seen.get(t.address);
            if (had) had.foundOn.push(c.symbol ?? c.id);
            else {
              seen.set(t.address, { label: t.label, foundOn: [c.symbol ?? c.id] });
              order.push(t.address);
            }
          }
        } catch (e) {
          console.log(`smart money: top traders failed for one token (${e instanceof Error ? e.name : 'error'})`);
        }
      }
      const evals: WalletEval[] = [];
      for (const a of order.slice(0, cfg.traders.maxPnlReads)) {
        try {
          const body = await get(`/onchain/wallets/${a}/pnl`, { networks: 'solana', per_page: String(cfg.wallet.winSample), sort: 'total_buy_usd_desc' });
          const s = seen.get(a)!;
          evals.push(gradeWallet(a, body, s.label, s.foundOn, cfg));
        } catch (e) {
          console.log(`smart money: wallet PnL failed for one wallet (${e instanceof Error ? e.name : 'error'})`);
        }
      }
      const picked = pickWallets(evals, cfg);
      list = {
        version: cfg.version,
        at: now,
        candidates,
        read: {
          traders,
          passedTraderRules: order.length,
          pnlReads: evals.length,
          passed: evals.filter((e) => e.pass).length,
          botCapped: evals.filter((e) => (e.totalTokens !== null && e.totalTokens > cfg.wallet.maxTokens) || (e.measured > 0 && (e.buys + e.sells) / e.measured > cfg.wallet.maxTradesPerToken)).length,
        },
        wallets: picked,
      };
      void passedTraderRules;
      write(walletsFile, list);
      refreshed = true;
      added.push({
        ts: now,
        kind: 'wallets',
        mint: null,
        symbol: null,
        priceUsd: null,
        liquidityUsd: null,
        reason: `${picked.length} proven wallets from ${candidates.length} tokens (${evals.length} wallets read, ${list.read.botCapped} over the bot cap)`,
        wallets: picked.map((w) => w.address),
        walletList: picked.map((w) => ({ address: w.address, realizedUsd: w.realizedUsd, winPct: w.winPct, totalTokens: w.totalTokens, reasons: w.reasons, foundOn: w.foundOn })),
        facts: { candidates: candidates.map((c) => `${c.symbol ?? c.id} ${c.change7dPct}%`).join(', ') || null, tradersRead: traders, walletsRead: evals.length },
      });
    } catch (e) {
      console.log(`smart money: wallet list refresh failed (${e instanceof Error ? e.name : 'error'}); keeping the last list`);
    }
  }
  const proven = new Set((list?.wallets ?? []).map((w) => w.address));

  // 2. Trades of every proven wallet since the last read.
  const tradesFile = path.join(dir, 'trades.json');
  const tState = readJson<{ lastRead: Record<string, string>; trades: Trade[] }>(tradesFile) ?? { lastRead: {}, trades: [] };
  const fresh: Trade[] = [];
  let truncated = 0;
  for (const w of proven) {
    const fromMs = Math.max(nowMs - cfg.signal.firstReadHours * H, tState.lastRead[w] ? Date.parse(tState.lastRead[w]) - 60_000 : 0);
    try {
      const body = await get<{ data?: unknown[]; meta?: { next_cursor?: string | null } }>(`/onchain/networks/solana/wallets/${w}/trades`, {
        per_page: String(cfg.signal.tradesPerRead), from: String(Math.floor(fromMs / 1000)), to: String(Math.floor(nowMs / 1000)),
      });
      if (body.meta?.next_cursor) truncated += 1;
      fresh.push(...parseWalletTrades(body, w, cfg));
      tState.lastRead[w] = now;
    } catch (e) {
      console.log(`smart money: trades failed for one wallet (${e instanceof Error ? e.name : 'error'})`);
    }
  }
  for (const w of Object.keys(tState.lastRead)) if (!proven.has(w)) delete tState.lastRead[w];
  const trades = mergeTrades(tState.trades, fresh, nowMs, Math.max(cfg.signal.exitWatchHours, cfg.signal.windowHours));
  write(tradesFile, { lastRead: tState.lastRead, trades });

  // 3. Clusters -> Shield -> signal or held.
  const clusters = findClusters(trades, proven, lastLoggedByMint(rows), nowMs, cfg).slice(0, cfg.shield.maxShieldReads);
  const radar = readJson<{ tokens?: { mint: string; pool?: string | null; dangers?: string[] | null }[] }>(path.join(snapDir, 'radar.json'))?.tokens ?? [];
  const onRadar = new Map(radar.map((t) => [t.mint, t]));
  const trackFile = path.join(dir, 'track.json');
  const trackIn = readJson<Record<string, Track>>(trackFile) ?? {};
  const quoteMints = [...new Set([...clusters.map((c) => c.mint), ...Object.values(trackIn).map((t) => t.mint), ...openSignals(rows, nowMs, cfg).map((r) => r.mint as string)])];
  const quotes: Record<string, { priceUsd: number | null; poolUsd: number | null; symbol: string | null }> = {};
  for (let i = 0; i < quoteMints.length; i += 30) {
    const chunk = quoteMints.slice(i, i + 30);
    try {
      const res = await get<{ data?: { attributes?: { address?: string; symbol?: string; price_usd?: string | null; total_reserve_in_usd?: string | null } }[] }>(`/onchain/networks/solana/tokens/multi/${chunk.join(',')}`);
      for (const d of res.data ?? []) {
        const a = d.attributes ?? {};
        if (!a.address) continue;
        const p = Number(a.price_usd);
        const pool = Number(a.total_reserve_in_usd);
        quotes[a.address] = { priceUsd: p > 0 ? p : null, poolUsd: pool > 0 ? pool : null, symbol: a.symbol ?? null };
      }
    } catch (e) {
      console.log(`smart money: price read failed for ${chunk.length} tokens (${e instanceof Error ? e.name : 'error'})`);
    }
  }
  if (clusters.length) {
    const sc2 = loadScoutConfig(path.join(process.cwd(), SCOUT_CONFIG_PATH)).cfg;
    const t22 = loadToken2022Config(path.join(process.cwd(), TOKEN2022_CONFIG_PATH)).cfg;
    const mainnet = getConnection('mainnet-beta', process.env.SOLANA_MAINNET_RPC_URL || undefined);
    const programs = new Set<string>();
    const ids = Object.keys(sc2.top10?.excludeOwnerPrograms ?? {});
    try {
      const infos = await mainnet.getMultipleAccountsInfo(ids.map((a) => new PublicKey(a)));
      infos.forEach((a, i) => {
        if (a?.executable) programs.add(ids[i]);
      });
    } catch (e) {
      console.log(`smart money: program read failed (${e instanceof Error ? e.name : 'error'}), program-owned holders kept in`);
    }
    let scans: Record<string, string[] | null> = {};
    try {
      const res = await mainnet.getMultipleParsedAccounts(clusters.map((c) => new PublicKey(c.mint)));
      scans = Object.fromEntries(
        clusters.map((c, i) => {
          const v = res.value[i];
          const s = classifyMint(v ? { owner: v.owner.toBase58(), data: v.data } : null, t22);
          return [c.mint, s.program === null || s.unchecked ? null : s.traps.map((t) => t.text)];
        }),
      );
    } catch (e) {
      console.log(`smart money: Token-2022 read failed (${e instanceof Error ? e.name : 'error'})`);
    }
    for (const c of clusters) {
      const inp: ShieldInputs = { t22Traps: scans[c.mint] ?? null, mintAuthority: null, freezeAuthority: null, top10Pct: null, radarDangers: onRadar.get(c.mint)?.dangers ?? null };
      try {
        const auth = authoritiesFromInfo(await get(`/onchain/networks/solana/tokens/${c.mint}/info`));
        inp.mintAuthority = auth.mintAuthority;
        inp.freezeAuthority = auth.freezeAuthority;
      } catch (e) {
        console.log(`smart money: token info failed for one token (${e instanceof Error ? e.name : 'error'})`);
      }
      try {
        const body = await get(`/onchain/networks/solana/tokens/${c.mint}/top_holders`, { holders: '20' });
        let ownerOf: Record<string, string | null> | null = null;
        const addrs = holderAddresses(body);
        if (programs.size && addrs.length) {
          try {
            const infos = await mainnet.getMultipleAccountsInfo(addrs.map((a) => new PublicKey(a)));
            ownerOf = Object.fromEntries(addrs.map((a, i) => [a, infos[i] ? infos[i]!.owner.toBase58() : null]));
          } catch {
            ownerOf = null;
          }
        }
        inp.top10Pct = top10FromHolders(body, onRadar.get(c.mint)?.pool ?? null, now, { addresses: new Set(Object.keys(sc2.top10?.excludeAddresses ?? {})), programs, ownerOf }).top10Pct;
      } catch (e) {
        console.log(`smart money: top holders failed for one token (${e instanceof Error ? e.name : 'error'})`);
      }
      const v = shield(inp, cfg);
      const q = quotes[c.mint];
      const pass = v.pass && !!q?.priceUsd;
      added.push({
        ts: now,
        kind: pass ? 'signal' : 'held',
        mint: c.mint,
        symbol: q?.symbol ?? null,
        priceUsd: q?.priceUsd ?? null,
        liquidityUsd: q?.poolUsd ?? null,
        reason: `${c.wallets.length} proven wallets bought within ${cfg.signal.windowHours}h ($${c.buyUsd.toLocaleString('en-US')} in all)${pass ? ', passed the Shield' : `, held: ${v.pass ? 'no price read' : v.checks[0]}`}`,
        wallets: c.wallets,
        checks: v.checks,
        facts: { firstBuyAt: c.firstBuyAt, lastBuyAt: c.lastBuyAt, buyUsd: c.buyUsd, byWallet: c.byWallet },
      });
    }
  }

  // 4. Exit signals and grades.
  for (const s of openSignals(rows, nowMs, cfg)) {
    const sold = soldAfter(trades, s.mint as string, s.wallets ?? [], s.ts, cfg);
    if (!exitDue(sold, s.wallets ?? [], cfg)) continue;
    const q = quotes[s.mint as string];
    const chg = q?.priceUsd && s.priceUsd ? Math.round((q.priceUsd / s.priceUsd - 1) * 10000) / 100 : null;
    added.push({
      ts: now, kind: 'exit', mint: s.mint, symbol: s.symbol, priceUsd: q?.priceUsd ?? null, liquidityUsd: q?.poolUsd ?? null,
      reason: `${sold.length} of ${(s.wallets ?? []).length} wallets behind the signal sold${chg === null ? '' : ` (${chg >= 0 ? '+' : ''}${chg}% since the signal)`}`,
      wallets: sold, signalHash: s.hash, signalAt: s.ts, changePct: chg,
    });
  }
  const track: Record<string, Track> = {};
  for (const [h, tr] of Object.entries(trackIn)) {
    const q = quotes[tr.mint];
    const next = nextTrack(tr, q?.priceUsd ?? null, q?.poolUsd ?? null, nowMs, cfg);
    const g = gradeTrack(h, next, q?.priceUsd ?? null, nowMs, cfg);
    if (g) added.push(g);
    else track[h] = next;
  }

  const rules = { version: cfg.version, hash: sha256 };
  const logged = appendSmLog(dir, rows, added, rules);
  const all = [...rows, ...logged];
  for (const r of logged) if (r.kind === 'signal' && typeof r.priceUsd === 'number') track[r.hash] = newTrack(r);
  write(trackFile, track);

  // 5. Devnet stamp of the log tip in every run that added a row.
  const anchorsFile = path.join(dir, 'anchors.jsonl');
  const anchors = readJsonl<AnchorRow>(anchorsFile);
  const tip = smTip(all);
  const rpc = process.env.SOLANA_RPC_URL;
  if (logged.length && rpc && /devnet/.test(rpc) && process.env.DEVNET_KEYPAIR_PATH) {
    const memo = smMemoText(cfg.version, sha256, tip, all.length);
    let memoTx: string | null = null;
    try {
      memoTx = await sendMemo(new Connection(rpc, 'confirmed'), loadDevnetKeypair(process.env.DEVNET_KEYPAIR_PATH, process.cwd()), memo);
    } catch {
      memoTx = null;
    }
    const row: AnchorRow = { anchoredAt: now, tipHash: tip, rows: all.length, memo, memoTx, status: memoTx ? 'sent' : 'failed' };
    fs.appendFileSync(anchorsFile, JSON.stringify(row) + '\n');
    anchors.push(row);
  }
  const lastAnchor = anchors.filter((a) => a.status === 'sent').pop() ?? null;

  // 6. Daily summary (UTC day so far) and the snapshot.
  const dayStart = Date.parse(now.slice(0, 10) + 'T00:00:00Z');
  const today = summarizeSm(all, dayStart, nowMs + 1, cfg);
  const sinceStart = summarizeSm(all, 0, nowMs + 1, cfg);
  write(path.join(dir, 'summary.json'), { version: cfg.version, configHash: sha256, generatedAt: now, today, sinceStart });
  const snap = {
    version: cfg.version,
    configHash: sha256,
    lockedAt: lockAt,
    generatedAt: now,
    signalOnly: true,
    rows: all.length,
    tip,
    chainOk: true,
    lastAnchor: lastAnchor ? { at: lastAnchor.anchoredAt, rows: lastAnchor.rows, tx: lastAnchor.memoTx } : null,
    walletList: list ? { at: list.at, refreshedThisRun: refreshed, candidates: list.candidates, read: list.read, wallets: list.wallets.map((w) => ({ address: w.address, realizedUsd: w.realizedUsd, winPct: w.winPct, heldAtLoss: w.heldAtLoss, measured: w.measured, totalTokens: w.totalTokens, foundOn: w.foundOn })) } : null,
    watch: { everyMinutes: watchEveryMinutes(braked, cfg), quotaBrake: braked, monthUsedPct: usedPct, brakeAtPct: cfg.quotaBrake.maxSharePct },
    walletsWatched: proven.size,
    tradesReadThisRun: fresh.length,
    walletsWithMoreTrades: truncated,
    today,
    sinceStart,
    calls,
    recent: all.slice(-20).reverse().map((r) => ({ ts: r.ts, kind: r.kind, symbol: r.symbol, mint: r.mint, priceUsd: r.priceUsd, reason: r.reason, wallets: r.kind === 'wallets' ? (r.wallets ?? []).length : r.wallets ?? null, ...(r.grade ? { grade: r.grade, changePct: r.changePct, rug: r.rug } : {}), ...(r.kind === 'signal' || r.kind === 'held' ? { buyUsd: (r.facts as any)?.buyUsd ?? null, byWallet: (r.facts as any)?.byWallet ?? null } : {}) })),
    source: 'Data by CoinGecko API: /coins/markets and /coins/list (candidates), onchain top_traders, wallets/{address}/pnl, wallets/{address}/trades, tokens/{mint}/info, tokens/{mint}/top_holders, tokens/multi; Solana RPC (mainnet, read-only) for the Token-2022 scan and holder owners',
  };
  write(out, snap);
  write(savedSnap, snap);
  const k = (kind: string) => logged.filter((r) => r.kind === kind).length;
  console.log(`smart money ${cfg.version}: ${proven.size} wallets${refreshed ? ' (list refreshed)' : ''}, ${fresh.length} trades read, ${k('signal')} signal(s), ${k('held')} held, ${k('exit')} exit(s), ${k('grade')} graded, ${calls} CoinGecko calls, ${all.length} rows`);
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(`smart money failed: ${e instanceof Error ? e.message : 'error'}`);
      process.exit(0);
    },
  );
}
