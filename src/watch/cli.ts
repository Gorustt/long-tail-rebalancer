/**
 * Guardian Watch CLI.
 *
 *   node dist/src/watch/cli.js [--stateDir state] [--loop SECONDS] [--dry]
 *
 * Every run (or every loop tick):
 *  1. Demo bag: the newest radar-flagged tokens (state/flags), state in
 *     <stateDir>/watch (public, committed to guardian-data).
 *  2. Bought: tokens handed over after a buy (Telegram /watch, the
 *     Strategy screen's t.me link, or --add locally).
 *     Wallet: when WATCH_WALLET is set, the wallet's tokens. State in
 *     WATCH_PRIVATE_DIR (default <stateDir>/../state-private/watch;
 *     never committed, never exported).
 *  3. Alerts go to Telegram when TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID
 *     are set; otherwise they are only logged.
 *
 * Env: COINGECKO_API_KEY (required, Analyst plan for the holder data),
 * SOLANA_MAINNET_RPC_URL (optional, read-only), WATCH_WALLET,
 * WATCH_PRIVATE_DIR, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
 * GUARDIAN_DASHBOARD_URL, JUPITER_API_KEY (all optional).
 * --dry: decide and log, but send nothing to Telegram.
 */
import * as path from 'path';
import { Connection, PublicKey } from '@solana/web3.js';
import { buildClient, resolveClient } from '../intelligence/cli';
import { CoinGeckoClient } from '../intelligence/coingecko';
import { QuotaStore } from '../analysis/quota-store';
import { QuotaGuard, isOverSlowCeiling } from '../analysis/quota';
import { envString } from '../util/env';
import { getConnection } from '../solana/wallet';
import { loadWatchConfig, LoadedWatchConfig } from './rules';
import { readWatchState, writeWatchState, appendWatchLog } from './store';
import { clientFetcher, runWatch, RunDeps, TargetSpec } from './run';
import { pickDemoBag, readWalletHoldings, fetchTokenPrices, rankHoldings } from './targets';
import { exitQuote, sendTelegramAlert } from './alert';
import { isMint } from './fetch';
import { pollHandoff, readHandoff, writeHandoff, applyHandoffCommand } from './handoff';

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

async function mintDecimals(connection: Connection, mint: string): Promise<number | null> {
  try {
    const info = await connection.getParsedAccountInfo(new PublicKey(mint));
    const d = (info.value?.data as { parsed?: { info?: { decimals?: unknown } } } | undefined)?.parsed?.info?.decimals;
    return typeof d === 'number' && Number.isInteger(d) ? d : null;
  } catch {
    return null;
  }
}

function deps(client: CoinGeckoClient, connection: Connection, dry: boolean): RunDeps {
  return {
    fetchObservation: clientFetcher(client),
    decimalsFor: async (mint, known) => known ?? (await mintDecimals(connection, mint)),
    quote: (mint, amountUsd, priceUsd, decimals) => exitQuote(mint, amountUsd, priceUsd, decimals),
    send: (html) =>
      dry
        ? Promise.resolve(null)
        : sendTelegramAlert(html, { token: envString('TELEGRAM_BOT_TOKEN'), chatId: envString('TELEGRAM_CHAT_ID') }),
  };
}

export async function watchOnce(
  client: CoinGeckoClient,
  connection: Connection,
  cfg: LoadedWatchConfig,
  stateDir: string,
  privateDir: string,
  dry: boolean,
): Promise<{ calls: number; lines: string[] }> {
  const c = cfg.config;
  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const lines: string[] = [];
  const d = deps(client, connection, dry);
  const dashboardUrl = envString('GUARDIAN_DASHBOARD_URL') ?? null;
  let calls = 0;

  // 1. Demo bag (public).
  const publicDir = path.join(stateDir, 'watch');
  const demo = pickDemoBag(stateDir, nowMs, c.targets.demoWindowHours, c.targets.maxDemoTokens);
  const demoSpecs: TargetSpec[] = demo.map((t) => ({
    mint: t.mint,
    symbol: t.symbol,
    source: 'demo',
    flag: { flagId: t.flagId, ts: t.ts, preset: t.preset, priceUsd: t.priceUsd },
    holding: null,
    positionUsd: c.targets.demoPositionUsd,
  }));
  const pub = readWatchState(publicDir, c.version);
  const pubRes = await runWatch(pub, demoSpecs, cfg, d, nowIso, { dashboardUrl });
  appendWatchLog(publicDir, pubRes.logRows);
  writeWatchState(publicDir, pub);
  calls += pubRes.calls;
  lines.push(`demo bag: ${demoSpecs.length} tokens, ${pubRes.checked} checked, ${pubRes.alerts} alerts, ${pubRes.calls} calls`);
  for (const e of pubRes.errors) lines.push(`  ${e}`);

  // 2. Tokens handed over after a buy (private): Telegram commands from the user's own chat.
  const tg = { token: envString('TELEGRAM_BOT_TOKEN'), chatId: envString('TELEGRAM_CHAT_ID') };
  const polled = dry ? null : await pollHandoff(privateDir, tg, nowIso);
  if (polled !== null && (polled.read > 0 || polled.error !== null)) {
    lines.push(`handoff: ${polled.applied} commands applied, ${polled.ignored} messages from other chats ignored${polled.error ? `, ${polled.error}` : ''}`);
  }
  const privSpecs: TargetSpec[] = readHandoff(privateDir).tokens.map((t) => ({
    mint: t.mint,
    symbol: null,
    source: 'bought',
    flag: null,
    holding: null,
    positionUsd: t.positionUsd,
  }));

  // 3. Wallet (private).
  const wallet = envString('WATCH_WALLET');
  if (wallet !== undefined) {
    if (!isMint(wallet)) {
      lines.push('wallet: WATCH_WALLET is not a valid Solana address — skipped');
    } else {
      try {
        const holdings = await readWalletHoldings(connection, wallet);
        calls += 1;
        const prices = await fetchTokenPrices(client, holdings.map((h) => h.mint));
        const ranked = rankHoldings(holdings, prices, c.targets.minWalletValueUsd, c.targets.maxWalletTokens);
        let added = 0;
        for (const h of ranked) {
          const known = privSpecs.find((p) => p.mint === h.mint);
          if (known !== undefined) {
            known.holding = { amount: h.amount, decimals: h.decimals };
            continue;
          }
          privSpecs.push({
            mint: h.mint,
            symbol: null,
            source: 'wallet',
            flag: null,
            holding: { amount: h.amount, decimals: h.decimals },
            positionUsd: Math.round(h.valueUsd * 100) / 100,
          });
          added += 1;
        }
        lines.push(`wallet: ${added} tokens`);
      } catch (e) {
        lines.push(`wallet: read failed (${e instanceof Error ? e.message.slice(0, 60) : 'error'})`);
      }
    }
  }
  if (privSpecs.length > 0) {
    const priv = readWatchState(privateDir, c.version);
    const budgetLeft = { ...cfg, config: { ...c, budget: { ...c.budget, maxCallsPerRun: Math.max(0, c.budget.maxCallsPerRun - calls) } } };
    const privRes = await runWatch(priv, privSpecs, budgetLeft, d, nowIso, { dashboardUrl: null });
    appendWatchLog(privateDir, privRes.logRows);
    writeWatchState(privateDir, priv);
    calls += privRes.calls;
    // Counts only: private tokens are never printed (the Actions log is public).
    lines.push(`private: ${privSpecs.length} tokens watched, ${privRes.alerts} alerts, ${privRes.calls} calls`);
  }
  return { calls, lines };
}

async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const stateDir = path.resolve(arg(argv, '--stateDir') ?? 'state');
  const privateDir = path.resolve(envString('WATCH_PRIVATE_DIR') ?? path.join(stateDir, '..', 'state-private', 'watch'));
  const loopSec = Number(arg(argv, '--loop') ?? '0');
  const dry = argv.includes('--dry');
  const add = arg(argv, '--add');
  const remove = arg(argv, '--remove');
  if (add !== undefined || remove !== undefined) {
    // Local hand-over without Telegram: node dist/src/watch/cli.js --add <mint> [--usd 250]
    const list = readHandoff(privateDir);
    const usd = arg(argv, '--usd');
    const reply = applyHandoffCommand(
      list,
      add !== undefined
        ? isMint(add)
          ? { kind: 'watch', mint: add, positionUsd: usd !== undefined && Number(usd) > 0 ? Number(usd) : null }
          : { kind: 'bad', reason: 'Not a Solana token address.' }
        : isMint(remove!)
          ? { kind: 'unwatch', mint: remove! }
          : { kind: 'bad', reason: 'Not a Solana token address.' },
      new Date().toISOString(),
    );
    writeHandoff(privateDir, list);
    console.log(reply.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    return 0;
  }
  const cfg = loadWatchConfig(path.join(process.cwd(), 'config', 'watch.json'));
  let client: CoinGeckoClient;
  try {
    client = await resolveClient(buildClient());
  } catch (e) {
    console.error(`watch: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const connection = getConnection('mainnet-beta', envString('SOLANA_MAINNET_RPC_URL'));
  const store = new QuotaStore(QuotaStore.defaultPath());
  const guard = new QuotaGuard(
    () => client.usage().then((u) => ({ used: u.total_call_used, limit: u.monthly_call_credit })),
    store,
  );
  for (;;) {
    const q = await guard.check();
    if (q.decision !== 'ok' || isOverSlowCeiling(q)) {
      console.log(`watch: skipped — CoinGecko quota guard (${q.decision}, used ${q.used ?? '?'} of ${q.limit ?? '?'})`);
    } else {
      try {
        const { calls, lines } = await watchOnce(client, connection, cfg, stateDir, privateDir, dry);
        for (const l of lines) console.log(`watch: ${l}`);
        try {
          await guard.recordCalls(calls + 1);
        } catch {
          // counter is a fallback only; /key stays the source of truth
        }
      } catch (e) {
        console.error(`watch: run failed — ${e instanceof Error ? e.message : String(e)}`);
        if (loopSec <= 0) return 1;
      }
    }
    if (loopSec <= 0) return 0;
    await new Promise((r) => setTimeout(r, Math.max(30, loopSec) * 1000));
  }
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}
