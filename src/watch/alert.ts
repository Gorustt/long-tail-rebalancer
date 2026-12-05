/**
 * Guardian Watch — the alert a trader gets, and the exit quote in it.
 *
 * The exit quote is QUOTE-ONLY (Jupiter, no taker, no transaction is
 * built for signing and nothing is sent): "if you sold your position
 * now you would receive about $X". Guardian never holds a key to the
 * watched wallet and never trades it.
 */
import { quoteOnly, FetchFn } from '../analysis/quote';
import { USDC_MINT_MAINNET } from '../solana/wallet';
import { WatchLevel, WatchSignal } from './rules';
import { ExitQuote, WatchSource } from './store';

/** Strip control, zero-width and bidi characters, then escape for Telegram HTML. */
export function safeText(s: string | null, max = 24): string {
  const cleaned = (s ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '')
    .trim()
    .slice(0, max);
  return (cleaned === '' ? 'token' : cleaned).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The public Guardian site; the exit page carries only the token address. */
export const DEFAULT_SITE_URL = 'https://gorustt.github.io/long-tail-rebalancer/';

/**
 * Link to Guardian's exit page: Jupiter's own swap box with the token
 * preset to sell for SOL. The user connects their wallet and signs there;
 * Guardian never builds, signs or sends the swap. null for a bad address.
 */
export function exitLink(mint: string, siteUrl: string | null = null): string | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return null;
  const base = siteUrl && /^https:\/\//.test(siteUrl) ? siteUrl : DEFAULT_SITE_URL;
  return `${base.endsWith('/') ? base : base + '/'}exit.html?mint=${mint}`;
}

function fmtUsd(x: number): string {
  if (x >= 1000) return `$${x.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  return `$${x.toFixed(2)}`;
}

/**
 * What a sell would lose vs the reference price: 1 - received / quoted
 * nominal, in percent (price impact + route fees together). Computed
 * from the quote's own amounts so no unit guess about Jupiter's
 * priceImpactPct field is needed. null when it can't be computed.
 */
export function exitCostPct(q: ExitQuote): number | null {
  if (!(q.amountUsd > 0) || !(q.receiveUsd >= 0)) return null;
  return Math.max(0, (1 - q.receiveUsd / q.amountUsd) * 100);
}

export interface AlertInput {
  level: WatchLevel;
  symbol: string | null;
  mint: string;
  source: WatchSource;
  signals: WatchSignal[];
  priceUsd: number | null;
  liquidityUsd: number | null;
  exitQuote: ExitQuote | null;
  ts: string;
  rulesVersion: string;
  dashboardUrl: string | null;
}

/** Telegram HTML message. Plain words first, numbers second, sources last. */
export function formatAlert(a: AlertInput): string {
  const head =
    a.level === 'EXIT'
      ? `<b>Guardian Watch: get out of ${safeText(a.symbol)}</b>`
      : `<b>Guardian Watch: ${safeText(a.symbol)} looks risky</b>`;
  const who =
    a.source === 'wallet' ? 'In your wallet' : a.source === 'bought' ? 'A token you bought' : 'In the demo bag (tokens Guardian flagged)';
  const lines = [head, who, ''];
  const exits = a.signals.filter((s) => s.level === 'exit');
  const warns = a.signals.filter((s) => s.level === 'warn');
  for (const s of [...exits, ...warns]) lines.push(`• ${safeText(s.detail, 160)}`);
  lines.push('');
  if (a.exitQuote !== null) {
    const q = a.exitQuote;
    const cost = exitCostPct(q);
    const costText = cost === null ? '' : ` (${cost.toFixed(1)}% lost to price impact and fees)`;
    lines.push(`Exit now: selling ${fmtUsd(q.amountUsd)} gets about ${fmtUsd(q.receiveUsd)} USDC${costText}. Jupiter quote, nothing was traded.`);
  } else {
    lines.push('Exit quote: not available right now (no route or Jupiter unreachable).');
  }
  if (a.liquidityUsd !== null) lines.push(`Pool liquidity now: ${fmtUsd(a.liquidityUsd)}.`);
  const exit = a.level === 'EXIT' ? exitLink(a.mint, a.dashboardUrl) : null;
  if (exit) lines.push(`<a href="${exit}">Sell it on Jupiter</a>: you connect your wallet and sign, Guardian never trades for you.`);
  lines.push('');
  lines.push(`Token: <code>${a.mint}</code>`);
  if (a.dashboardUrl) lines.push(`Details: ${a.dashboardUrl}`);
  lines.push(`Rules ${safeText(a.rulesVersion, 8)} · a screening signal, not a guarantee · Data by CoinGecko API`);
  return lines.join('\n');
}

/** Send to Telegram. Returns null when not configured, true/false for delivered. Never throws. */
export async function sendTelegramAlert(
  html: string,
  env: { token?: string; chatId?: string },
  fetchFn: FetchFn = fetch,
): Promise<boolean | null> {
  if (!env.token || !env.chatId) return null;
  try {
    const res = await fetchFn(`https://api.telegram.org/bot${env.token}/sendMessage`, {
      body: JSON.stringify({ chat_id: env.chatId, parse_mode: 'HTML', text: html, disable_web_page_preview: true }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Jupiter quote-only sell of `amountUsd` worth of the token into USDC. Never throws. */
export async function exitQuote(
  mint: string,
  amountUsd: number,
  priceUsd: number | null,
  decimals: number | null,
  fetchFn?: FetchFn,
): Promise<ExitQuote | null> {
  if (priceUsd === null || !(priceUsd > 0) || decimals === null || !(amountUsd > 0)) return null;
  try {
    const q = await quoteOnly({
      inputMint: mint,
      outputMint: USDC_MINT_MAINNET,
      amountUsdc: amountUsd.toFixed(2),
      cluster: 'mainnet-beta',
      direction: 'sell',
      tokenDecimals: decimals,
      referencePriceUsd: priceUsd,
      apiKey: process.env.JUPITER_API_KEY || undefined,
      ...(fetchFn ? { fetchFn } : {}),
    });
    return {
      amountUsd,
      receiveUsd: Number(q.outAmountRaw) / 1e6,
      priceImpactPct: q.priceImpactPct ?? null,
      router: q.router,
      quotedAt: q.quotedAt,
    };
  } catch {
    return null;
  }
}
