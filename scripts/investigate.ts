/**
 * AI investigator inv1 (P1-13): one collector step.
 *
 *   node dist/scripts/investigate.js [--stateDir state] [--snapshot snapshot] [--out snapshot/agent.json]
 *
 * Picks up to 3 tokens that were just flagged or got a Watch EXIT alert,
 * asks the chat model which extra checks to run (from a fixed menu), runs
 * them with Guardian's own code, asks the model for a short report, and
 * copies the verdict from the locked rules unchanged. Every step goes into
 * a hash-chained log (state/agent/log), anchored on devnet about once an
 * hour. Nothing runs until the exact inv1 config hash is in the devnet
 * rules lock. Without a chat key the same checks run in the menu order and
 * the report is a template; the log says so.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Connection, PublicKey } from '@solana/web3.js';
import { CoinGeckoClient } from '../src/coingecko/client';
import { applyBundles, funderFromTx, mergeByFunder, parseTopHolders, bundleSummary, type BundleConfig, type BundleResult, type Funding } from '../src/agent/bundles';
import { POOL_PROGRAM_HOLDER_EXCLUSIONS } from '../src/intelligence/safety';
import { getConnection } from '../src/solana/wallet';
import { getChatProvider, type ChatProvider } from '../src/chat/provider';
import { loadDevnetKeypair, sendMemo } from '../src/decision/memo';
import { latestRealVolumeByMint, readRealVolumeRows, type RealVolumeRow } from '../src/intelligence/real-volume';
import { lockedAt, readRulesLock } from '../src/scoreboard/rules-lock';
import {
  INVESTIGATOR_CONFIG_PATH,
  TOOL_TEXT,
  agentMemoText,
  appendSteps,
  cleanReport,
  fallbackPlan,
  loadInvestigatorConfig,
  parsePlan,
  pickTargets,
  planMessages,
  readSteps,
  reportMessages,
  stepTip,
  summarizeTraders,
  templateReport,
  verifySteps,
  type InvestigatorConfig,
  type NewStep,
  type RadarTokenLike,
  type Target,
  type ToolName,
  type ToolResult,
} from '../src/agent/investigator';

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

interface RadarToken extends RadarTokenLike {
  pool?: string | null;
  devLaunchesSeen?: number | null;
  info?: { devHoldingPct?: number | null; devAddress?: string | null } | null;
}
interface AnchorRow {
  anchoredAt: string;
  tipHash: string;
  rows: number;
  memo: string;
  memoTx: string | null;
  status: 'sent' | 'failed';
}

const usd = (x: number) => (x >= 1000 ? `$${(x / 1000).toFixed(x >= 10_000 ? 0 : 1)}k` : `$${Math.round(x)}`);

export interface ToolContext {
  exitByMint: Record<string, { status?: string; text?: string }>;
  realVolume: Map<string, RealVolumeRow>;
  radarBy: Map<string, RadarToken>;
  traders: (mint: string) => Promise<unknown>;
  /** inv2 bundle_check: merged top 10 for a mint, null when it could not be read. */
  bundles?: (mint: string, pool?: string | null) => Promise<BundleResult | null>;
  cfg: InvestigatorConfig;
}

const BUNDLE_SOURCE = 'CoinGecko top_holders + Solana RPC (first SOL funder of each wallet)';

async function runTool(tool: ToolName, t: Target, ctx: ToolContext): Promise<ToolResult> {
  if (tool === 'sell_quote') {
    const x = ctx.exitByMint[t.mint];
    return x?.text
      ? { tool, ok: true, summary: x.text, source: 'Jupiter sell quotes (quote only) from this run' }
      : { tool, ok: false, summary: 'No honeypot check for this token in this run', source: 'Jupiter sell quotes (quote only)' };
  }
  if (tool === 'real_volume') {
    const r = ctx.realVolume.get(t.mint)?.result;
    if (!r || !r.tradeCount) return { tool, ok: false, summary: 'Wash trading not measured for this token yet', source: 'GET /onchain/networks/solana/pools/{pool}/trades, CoinGecko API' };
    const real = r.washSharePct === null ? null : Math.round(100 - r.washSharePct);
    return {
      tool,
      ok: true,
      summary: `${real === null ? 'No volume to judge' : `About ${real}% of ${usd(r.totalVolumeUsd)} traded looks real (not wash trading)`} across ${r.tradeCount} trades from ${r.wallets} wallets`,
      source: 'GET /onchain/networks/solana/pools/{pool}/trades, CoinGecko API',
    };
  }
  if (tool === 'dev_history') {
    const tok = ctx.radarBy.get(t.mint);
    const hold = tok?.info?.devHoldingPct;
    const seen = tok?.devLaunchesSeen;
    if (typeof hold !== 'number' && typeof seen !== 'number') return { tool, ok: false, summary: "The dev wallet is not known for this token", source: 'GET /onchain/networks/solana/tokens/{mint}/info, CoinGecko API' };
    const parts: string[] = [];
    if (typeof hold === 'number') parts.push(`Dev holds ${hold.toFixed(1)}%`);
    if (typeof seen === 'number') parts.push(seen > 1 ? `the same wallet launched ${seen} tokens Guardian read in 48h` : 'Guardian saw no other launch from that wallet in 48h');
    return { tool, ok: true, summary: parts.join('; '), source: 'Token info (developer) from CoinGecko API and the Guardian launch log' };
  }
  if (tool === 'bundle_check') {
    try {
      const r = ctx.bundles && ctx.cfg.bundle ? await ctx.bundles(t.mint, ctx.radarBy.get(t.mint)?.pool ?? null) : null;
      return r ? { tool, ok: true, summary: bundleSummary(r, ctx.cfg.bundle!), source: BUNDLE_SOURCE } : { tool, ok: false, summary: 'Holder funding could not be read this run', source: BUNDLE_SOURCE };
    } catch {
      return { tool, ok: false, summary: 'Holder funding could not be read this run', source: BUNDLE_SOURCE };
    }
  }
  // top_traders
  try {
    const s = summarizeTraders(await ctx.traders(t.mint), ctx.cfg.topTraders);
    return s
      ? { tool, ok: true, summary: s, source: 'GET /onchain/networks/solana/tokens/{mint}/top_traders, CoinGecko API' }
      : { tool, ok: false, summary: 'Top traders could not be read', source: 'GET /onchain/networks/solana/tokens/{mint}/top_traders, CoinGecko API' };
  } catch {
    return { tool, ok: false, summary: 'Top traders could not be read this run', source: 'GET /onchain/networks/solana/tokens/{mint}/top_traders, CoinGecko API' };
  }
}

/** One investigation: trigger, plan, checks, report, verdict. Never throws on an AI failure. */
export async function investigate(t: Target, ctx: ToolContext, provider: ChatProvider | null, runId: string, now: () => string): Promise<NewStep[]> {
  const base = { runId, mint: t.mint, symbol: t.symbol };
  const model = provider?.model ?? null;
  const steps: NewStep[] = [{ ...base, ts: now(), step: 'trigger', actor: 'guardian', text: t.why }];
  let plan: { checks: ToolName[]; why: string } | null = null;
  if (provider) {
    try {
      plan = parsePlan(await provider.complete(planMessages(t, ctx.cfg)), ctx.cfg, t);
    } catch {
      plan = null;
    }
  }
  const checks = plan?.checks ?? fallbackPlan(t, ctx.cfg);
  const names = checks.map((c) => TOOL_TEXT[c].split('?')[0] + '?').join(' ');
  steps.push(
    plan
      ? { ...base, ts: now(), step: 'plan', actor: 'ai', text: `Chose ${checks.length} checks: ${names}${plan.why ? ` Why: ${plan.why}` : ''}`, ...(model ? { model } : {}) }
      : { ...base, ts: now(), step: 'plan', actor: 'guardian', text: `AI unavailable, so Guardian ran the standard checks: ${names}` },
  );
  const results: ToolResult[] = [];
  for (const c of checks) {
    const r = await runTool(c, t, ctx);
    results.push(r);
    steps.push({ ...base, ts: now(), step: 'check', actor: 'guardian', tool: c, text: r.summary, source: r.source });
  }
  let report: string | null = null;
  if (provider && plan) {
    try {
      report = cleanReport(await provider.complete(reportMessages(t, results)), ctx.cfg.reportMaxChars);
    } catch {
      report = null;
    }
  }
  steps.push(
    report
      ? { ...base, ts: now(), step: 'report', actor: 'ai', text: report, ...(model ? { model } : {}) }
      : { ...base, ts: now(), step: 'report', actor: 'guardian', text: templateReport(results) },
  );
  steps.push({ ...base, ts: now(), step: 'verdict', actor: 'rules', text: `The locked rules decide, not the AI: ${t.verdict}.` });
  return steps;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** First SOL funder of each wallet, cached for good in state/agent/funders.json. */
export function makeBundleRunner(
  conn: Pick<Connection, 'getSignaturesForAddress' | 'getParsedTransaction'>,
  holdersOf: (mint: string) => Promise<unknown>,
  cache: Record<string, Funding & { checkedAt?: string }>,
  cfg: BundleConfig,
): (mint: string, pool?: string | null) => Promise<BundleResult | null> {
  const funder = async (wallet: string): Promise<Funding> => {
    if (cache[wallet]) return cache[wallet];
    let before: string | undefined;
    let oldest: string | null = null;
    let complete = false;
    for (let page = 0; page < cfg.maxSigPages; page++) {
      const sigs = await conn.getSignaturesForAddress(new PublicKey(wallet), { limit: 1000, before });
      await sleep(cfg.rpcSpacingMs);
      if (!sigs.length) {
        complete = true;
        break;
      }
      oldest = sigs[sigs.length - 1].signature;
      before = oldest;
      if (sigs.length < 1000) {
        complete = true;
        break;
      }
    }
    // Too much history to reach the first transaction: leave the wallet on its own.
    let f: Funding = { funder: null, at: null };
    if (complete && oldest) {
      f = funderFromTx(await conn.getParsedTransaction(oldest, { maxSupportedTransactionVersion: 0 }), wallet);
      await sleep(cfg.rpcSpacingMs);
    }
    cache[wallet] = { ...f, checkedAt: new Date().toISOString() };
    return f;
  };
  return async (mint, pool) => {
    const exclude = new Set<string>([...POOL_PROGRAM_HOLDER_EXCLUSIONS, ...(pool ? [pool] : [])]);
    const holders = parseTopHolders(await holdersOf(mint), exclude, cfg.holders);
    if (holders.length < 2) return null;
    const funding: Record<string, Funding> = {};
    for (const h of holders) {
      try {
        funding[h.address] = await funder(h.address);
      } catch {
        // RPC hiccup: this wallet counts on its own this time and is asked again next time.
      }
    }
    return mergeByFunder(holders, funding, cfg);
  };
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const snapDir = path.resolve(arg('--snapshot', 'snapshot'));
  const out = path.resolve(arg('--out', path.join(snapDir, 'agent.json')));
  const dir = path.join(stateDir, 'agent');
  const { cfg, sha256 } = loadInvestigatorConfig(path.join(process.cwd(), INVESTIGATOR_CONFIG_PATH));
  const lockAt = lockedAt(readRulesLock(stateDir), cfg.version, sha256);
  const nowMs = Date.now();
  const write = (body: unknown) => {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(body) + '\n');
  };
  const base = { version: cfg.version, configHash: sha256, lockedAt: lockAt, generatedAt: new Date(nowMs).toISOString() };
  if (!lockAt) {
    console.log(`investigator ${cfg.version}: rules not locked on devnet yet — nothing runs`);
    write({ ...base, note: 'rules not locked on devnet yet', reports: {}, steps: [] });
    return 0;
  }
  const rows = readSteps(dir);
  if (!verifySteps(rows)) {
    console.log('investigator: log chain is broken — nothing runs, nothing exported');
    return 0;
  }
  const radar = readJson<{ tokens?: RadarToken[] }>(path.join(snapDir, 'radar.json'))?.tokens ?? [];
  const watch = readJson<{ alerts?: { ts: string; mint: string; symbol?: string | null; level: string; signals?: { detail?: string }[] }[] }>(path.join(snapDir, 'watch.json'));
  const exitck = readJson<{ tokens?: Record<string, { status?: string; text?: string }> }>(path.join(snapDir, 'exitcheck.json'));
  const exitAlerts = (watch?.alerts ?? []).filter((a) => a.level === 'EXIT').map((a) => ({ mint: a.mint, symbol: a.symbol ?? null, ts: a.ts, detail: a.signals?.[0]?.detail }));
  const lastByMint: Record<string, string> = {};
  for (const r of rows) if (r.step === 'trigger') lastByMint[r.mint] = r.ts;
  const targets = pickTargets(radar, exitAlerts, lastByMint, cfg, nowMs);

  const client = new CoinGeckoClient();
  const ctx: ToolContext = {
    exitByMint: exitck?.tokens ?? {},
    realVolume: latestRealVolumeByMint(readRealVolumeRows(stateDir)),
    radarBy: new Map(radar.map((t) => [t.mint, t])),
    traders: (mint) => client.get(`/onchain/networks/solana/tokens/${mint}/top_traders`, { include_address_label: 'false' }),
    cfg,
  };
  const fundersFile = path.join(dir, 'funders.json');
  const bundlesFile = path.join(dir, 'bundles.json');
  const funders = readJson<Record<string, Funding & { checkedAt?: string }>>(fundersFile) ?? {};
  const bundles = readJson<Record<string, { at: string; result: BundleResult }>>(bundlesFile) ?? {};
  if (cfg.bundle) {
    const run = makeBundleRunner(
      getConnection('mainnet-beta', process.env.SOLANA_MAINNET_RPC_URL || undefined),
      (mint) => client.get(`/onchain/networks/solana/tokens/${mint}/top_holders`, { holders: String(cfg.bundle!.holders) }),
      funders,
      cfg.bundle,
    );
    ctx.bundles = async (mint, pool) => {
      const r = await run(mint, pool);
      if (r) bundles[mint] = { at: new Date().toISOString(), result: r };
      return r;
    };
  }
  const provider = getChatProvider();
  const runId = `inv-${base.generatedAt}`;
  const now = () => new Date().toISOString();
  const fresh: NewStep[] = [];
  for (const t of targets) fresh.push(...(await investigate(t, ctx, provider, runId, now)));
  const added = appendSteps(dir, rows, fresh, { version: cfg.version, hash: sha256 });
  if (cfg.bundle) {
    fs.writeFileSync(fundersFile, JSON.stringify(funders) + '\n');
    fs.writeFileSync(bundlesFile, JSON.stringify(bundles) + '\n');
    // Every run: tokens still on the radar get their stored bundle result.
    const radarFile = path.join(snapDir, 'radar.json');
    const radarDoc = readJson<{ tokens?: RadarToken[] }>(radarFile);
    if (radarDoc?.tokens) {
      const n = applyBundles(radarDoc.tokens as Parameters<typeof applyBundles>[0], bundles, cfg.bundle);
      fs.writeFileSync(radarFile, JSON.stringify(radarDoc) + '\n');
      console.log(`investigator: bundle results on ${Object.keys(bundles).length} mints, ${n} radar tokens no longer read as spread out`);
    }
  }
  const all = [...rows, ...added];

  // Devnet anchor of the log tip, at most hourly, only when the tip moved.
  const anchorsFile = path.join(dir, 'anchors.jsonl');
  const anchors = (fs.existsSync(anchorsFile) ? fs.readFileSync(anchorsFile, 'utf8').split('\n').filter(Boolean) : []).map((l) => JSON.parse(l) as AnchorRow);
  const tip = stepTip(all);
  const lastSent = anchors.filter((a) => a.status === 'sent').pop();
  const due = all.length > 0 && (!lastSent || (lastSent.tipHash !== tip && nowMs - Date.parse(lastSent.anchoredAt) >= 55 * 60_000));
  const rpc = process.env.SOLANA_RPC_URL;
  if (due && rpc && /devnet/.test(rpc) && process.env.DEVNET_KEYPAIR_PATH) {
    const memo = agentMemoText(cfg.version, sha256, tip, all.length);
    let memoTx: string | null = null;
    try {
      memoTx = await sendMemo(new Connection(rpc, 'confirmed'), loadDevnetKeypair(process.env.DEVNET_KEYPAIR_PATH, process.cwd()), memo);
    } catch {
      memoTx = null;
    }
    const row: AnchorRow = { anchoredAt: base.generatedAt, tipHash: tip, rows: all.length, memo, memoTx, status: memoTx ? 'sent' : 'failed' };
    fs.appendFileSync(anchorsFile, JSON.stringify(row) + '\n');
    anchors.push(row);
  }
  const lastAnchor = anchors.filter((a) => a.status === 'sent').pop() ?? null;

  // Newest report per mint, and the last 24h of steps for the Agent log.
  const reports: Record<string, { mint: string; at: string; symbol: string | null; trigger: string; checks: { tool: string; text: string; source?: string }[]; report: string; reportBy: string; verdict: string }> = {};
  const byRun = new Map<string, typeof all>();
  for (const r of all) {
    const k = `${r.runId}|${r.mint}`;
    (byRun.get(k) ?? byRun.set(k, []).get(k)!).push(r);
  }
  for (const steps of byRun.values()) {
    const rep = steps.find((s) => s.step === 'report');
    const ver = steps.find((s) => s.step === 'verdict');
    const trig = steps.find((s) => s.step === 'trigger');
    if (!rep || !ver || !trig) continue;
    const prev = reports[trig.mint];
    if (prev && prev.at >= trig.ts) continue;
    reports[trig.mint] = {
      mint: trig.mint,
      at: trig.ts,
      symbol: trig.symbol,
      trigger: trig.text,
      checks: steps.filter((s) => s.step === 'check').map((s) => ({ tool: s.tool ?? '', text: s.text, source: s.source })),
      report: rep.text,
      reportBy: rep.actor === 'ai' ? 'ai' : 'template',
      verdict: ver.text,
    };
  }
  const since = new Date(nowMs - 24 * 3_600_000).toISOString();
  write({
    ...base,
    rows: all.length,
    tip,
    chainOk: true,
    lastAnchor: lastAnchor ? { at: lastAnchor.anchoredAt, rows: lastAnchor.rows, tx: lastAnchor.memoTx } : null,
    reports,
    steps: all.filter((r) => r.ts >= since).slice(-300).map((r) => ({ ts: r.ts, mint: r.mint, symbol: r.symbol, step: r.step, actor: r.actor, text: r.text, ...(r.tool ? { tool: r.tool } : {}), ...(r.model ? { model: r.model } : {}), hash: r.hash })),
    source: 'Checks: Jupiter sell quotes (quote only); CoinGecko API top traders, trades and token info. Data by CoinGecko API',
  });
  console.log(`investigator ${cfg.version}: ${targets.length} targets, ${added.length} steps (${added.filter((s) => s.actor === 'ai').length} by AI), ${all.length} rows`);
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(`investigator failed: ${e instanceof Error ? e.name : 'error'}`);
      process.exit(0);
    },
  );
}
