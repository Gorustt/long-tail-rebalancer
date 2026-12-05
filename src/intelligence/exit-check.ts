/**
 * Exit check xc1: "can you get out?" (P0-4, 2026-12-05).
 *
 * For the tokens Guardian shows first, ask Jupiter for a quote-only
 * SELL of the token into SOL at $100, $1,000 and $10,000. No route for
 * $100 is the honeypot-style danger; a big loss at $1,000 is a thin
 * exit. Quote only: GET /order without a taker returns no transaction
 * at all, so nothing can be signed or sent.
 *
 * Test mode: the result is shown beside the verdict; it does not change
 * any preset verdict until a later radar version adopts it.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import { getOrder, type OrderResponse } from '../solana/jupiter';

export const EXIT_CHECK_CONFIG_PATH = 'config/exit-check.json';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

export interface ExitCheckConfig {
  version: string;
  read: {
    sizesUsd: number[];
    outputMint: string;
    slippageBps: number;
    maxTokens: number;
    maxNewPerRun: number;
    reuseMinutes: number;
    spacingMs: number;
  };
  rules: { noRouteAtUsd: number; thinExitAtUsd: number; thinExitLossPct: number };
}

export function loadExitCheckConfig(filePath: string): { cfg: ExitCheckConfig; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as ExitCheckConfig, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

/** One size's quote. receiveUsd/lossPct only on a route; error = not checked (network/server). */
export interface SizeQuote {
  usd: number;
  route: boolean | null;
  receiveSol?: number;
  receiveUsd?: number;
  lossPct?: number;
  router?: string;
  error?: string;
}

export type ExitStatus = 'NO_ROUTE' | 'THIN' | 'OK' | 'NOT_CHECKED';

export interface ExitResult {
  mint: string;
  symbol: string | null;
  at: string;
  version: string;
  status: ExitStatus;
  text: string;
  sizes: SizeQuote[];
  priceUsd: number | null;
  solUsd: number | null;
  source: string;
}

export const EXIT_SOURCE =
  'Jupiter GET /swap/v2/order (quote only, no taker, token → SOL); price and decimals from GET /onchain/networks/solana/tokens/multi/{mints}, CoinGecko API';

const money = (v: number): string =>
  v >= 1000 ? `$${(v / 1000).toFixed(v >= 10000 ? 0 : 1).replace(/\.0$/, '')}k` : `$${v < 10 ? v.toFixed(2) : Math.round(v)}`;

/** Applies the locked rules to the size quotes. First match wins. */
export function classifyExit(sizes: SizeQuote[], rules: ExitCheckConfig['rules']): { status: ExitStatus; text: string } {
  const at = (usd: number) => sizes.find((s) => s.usd === usd);
  const small = at(rules.noRouteAtUsd);
  if (small && small.route === false) {
    return { status: 'NO_ROUTE', text: `No way to sell even ${money(rules.noRouteAtUsd)} back into SOL: a honeypot-style danger.` };
  }
  const mid = at(rules.thinExitAtUsd);
  if (mid && mid.route === false) {
    return { status: 'THIN', text: `${money(rules.noRouteAtUsd)} can be sold, but there is no route for ${money(rules.thinExitAtUsd)}: a thin exit.` };
  }
  if (mid && mid.route && typeof mid.lossPct === 'number' && mid.lossPct > rules.thinExitLossPct) {
    return {
      status: 'THIN',
      text: `Selling ${money(rules.thinExitAtUsd)} gets back about ${money(mid.receiveUsd ?? 0)} (−${Math.round(mid.lossPct)}%): a thin exit.`,
    };
  }
  if (!small || small.route === null) return { status: 'NOT_CHECKED', text: 'The honeypot check could not run this time.' };
  const best = [...sizes].reverse().find((s) => s.route && typeof s.lossPct === 'number' && s.lossPct <= rules.thinExitLossPct);
  if (best) {
    return { status: 'OK', text: `Honeypot check passed: ${money(best.usd)} sells back for about ${money(best.receiveUsd ?? 0)} in SOL.` };
  }
  return { status: 'OK', text: `Honeypot check passed for ${money(rules.noRouteAtUsd)}.` };
}

/** Raw token units for `usd` at `priceUsd`, as an integer string (null when not computable). */
export function rawAmount(usd: number, priceUsd: number, decimals: number): string | null {
  if (!(priceUsd > 0) || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
  const tokens = usd / priceUsd;
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  // Split into whole and fraction so large decimals keep integer precision.
  const [whole, frac = ''] = tokens.toFixed(Math.min(decimals, 12)).split('.');
  const raw = BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
  return raw > 0n ? raw.toString() : null;
}

type FetchFn = typeof fetch;

/** One quote-only sell. route=false on a 4xx or a no-route answer; route=null on network/server errors. */
export async function sellQuote(
  mint: string,
  usd: number,
  priceUsd: number,
  decimals: number,
  solUsd: number,
  cfg: ExitCheckConfig,
  opts: { fetchFn?: FetchFn; apiKey?: string } = {},
): Promise<SizeQuote> {
  const amount = rawAmount(usd, priceUsd, decimals);
  if (!amount) return { usd, route: null, error: 'no amount' };
  let resp: OrderResponse;
  try {
    resp = await getOrder(
      { inputMint: mint, outputMint: cfg.read.outputMint, amount, slippageBps: cfg.read.slippageBps },
      { ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}), ...(opts.apiKey ? { apiKey: opts.apiKey } : {}) },
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // A 4xx from /order means the request was valid but there is nothing to sell into.
    if (/Jupiter \/order 4\d\d/.test(msg) && !/ 429/.test(msg)) return { usd, route: false, error: 'no route' };
    return { usd, route: null, error: 'quote failed' };
  }
  const out = Number(resp.outAmount);
  if (resp.errorCode !== undefined && resp.errorCode !== null && resp.errorCode !== 0 && !(out > 0)) {
    return { usd, route: false, error: 'no route' };
  }
  if (!(out > 0)) return { usd, route: false, error: 'no route' };
  const receiveSol = out / 1e9;
  const receiveUsd = receiveSol * solUsd;
  return {
    usd,
    route: true,
    receiveSol,
    receiveUsd,
    lossPct: Math.max(0, (1 - receiveUsd / usd) * 100),
    router: resp.router,
  };
}

export interface ExitCandidate {
  mint: string;
  symbol: string | null;
  trendingRank: number | null;
  opportunity: number | null;
  lowConfidence?: boolean;
  presets?: Record<string, { verdict?: string }> | null;
}

/** Trending first (by rank), then tokens that pass a preset, then the rest with enough data. */
export function pickExitTokens(tokens: ExitCandidate[], max: number): ExitCandidate[] {
  const seen = new Set<string>();
  const out: ExitCandidate[] = [];
  const add = (t: ExitCandidate) => {
    if (out.length >= max || seen.has(t.mint)) return;
    seen.add(t.mint);
    out.push(t);
  };
  const passes = (t: ExitCandidate) => Object.values(t.presets ?? {}).some((p) => p && p.verdict === 'pass');
  tokens.filter((t) => typeof t.trendingRank === 'number').sort((a, b) => (a.trendingRank as number) - (b.trendingRank as number)).forEach(add);
  tokens.filter(passes).sort((a, b) => (b.opportunity ?? -1) - (a.opportunity ?? -1)).forEach(add);
  tokens.filter((t) => !t.lowConfidence).sort((a, b) => (b.opportunity ?? -1) - (a.opportunity ?? -1)).forEach(add);
  return out;
}

export interface ExitFile {
  version: string;
  configHash: string;
  lockedAt: string | null;
  generatedAt: string;
  source: string;
  tokens: Record<string, ExitResult>;
  note?: string;
}

export interface MarketInfo {
  priceUsd: number | null;
  decimals: number | null;
}

/**
 * Refreshes the exit check for the picked tokens: keeps a result under
 * reuseMinutes old, quotes up to maxNewPerRun new tokens (three sizes
 * each, spaced out), and drops tokens that left the pick list.
 */
export async function refreshExitChecks(
  picks: ExitCandidate[],
  market: Record<string, MarketInfo>,
  solUsd: number | null,
  prev: ExitFile | null,
  cfg: ExitCheckConfig,
  hash: string,
  lockAt: string | null,
  opts: { nowMs: number; fetchFn?: FetchFn; apiKey?: string; sleep?: (ms: number) => Promise<void> },
): Promise<{ file: ExitFile; fresh: ExitResult[] }> {
  const nowIso = new Date(opts.nowMs).toISOString();
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const tokens: Record<string, ExitResult> = {};
  const fresh: ExitResult[] = [];
  let made = 0;
  let calls = 0;
  for (const t of picks) {
    const old = prev?.version === cfg.version ? prev.tokens?.[t.mint] : undefined;
    const age = old ? opts.nowMs - Date.parse(old.at) : Infinity;
    if (old && age < cfg.read.reuseMinutes * 60_000) {
      tokens[t.mint] = old;
      continue;
    }
    const m = market[t.mint];
    if (made >= cfg.read.maxNewPerRun || !m || m.priceUsd === null || m.decimals === null || solUsd === null) {
      if (old && age < 3 * cfg.read.reuseMinutes * 60_000) tokens[t.mint] = old;
      continue;
    }
    made += 1;
    const sizes: SizeQuote[] = [];
    for (const usd of cfg.read.sizesUsd) {
      if (calls > 0 && cfg.read.spacingMs) await sleep(cfg.read.spacingMs);
      calls += 1;
      const q = await sellQuote(t.mint, usd, m.priceUsd, m.decimals, solUsd, cfg, { fetchFn: opts.fetchFn, apiKey: opts.apiKey });
      sizes.push(q);
      // A smaller size with no route means the bigger ones have none either.
      if (q.route === false) {
        for (const big of cfg.read.sizesUsd.filter((s) => s > usd)) sizes.push({ usd: big, route: false, error: 'no route' });
        break;
      }
    }
    const c = classifyExit(sizes, cfg.rules);
    const r: ExitResult = { mint: t.mint, symbol: t.symbol, at: nowIso, version: cfg.version, status: c.status, text: c.text, sizes, priceUsd: m.priceUsd, solUsd, source: EXIT_SOURCE };
    tokens[t.mint] = r;
    fresh.push(r);
  }
  return {
    file: { version: cfg.version, configHash: hash, lockedAt: lockAt, generatedAt: nowIso, source: EXIT_SOURCE, tokens },
    fresh,
  };
}
