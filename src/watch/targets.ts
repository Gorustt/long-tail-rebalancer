/**
 * Guardian Watch — which tokens to watch.
 *
 * Demo bag: the newest tokens Guardian's radar flagged in the last
 * `demoWindowHours` (one entry per token; the earliest flag of that
 * token wins). It is what a trader following Guardian's flags would
 * be holding, so judges can see the watch work without a wallet.
 *
 * Wallet: the SPL tokens (classic + Token-2022) held by WATCH_WALLET,
 * read from Solana mainnet RPC (read-only; no key, no signing),
 * valued with one CoinGecko onchain price call, biggest first.
 */
import { Connection, PublicKey } from '@solana/web3.js';
import { readFlagRows } from '../intelligence/flags';
import { CoinGeckoClient } from '../intelligence/coingecko';
import { num } from '../intelligence/fetch';
import { isMint } from './fetch';

export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PeBW4oYZWAgZ1H';

/** Mints never watched: stablecoins and wrapped SOL (no rug risk to watch for). */
export const SKIP_MINTS = new Set<string>([
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  'So11111111111111111111111111111111111111112', // wSOL
]);

export interface DemoTarget {
  mint: string;
  symbol: string | null;
  flagId: string;
  ts: string;
  preset: string;
  priceUsd: number | null;
}

export function pickDemoBag(stateDir: string, nowMs: number, windowHours: number, max: number): DemoTarget[] {
  const rows = readFlagRows(stateDir, nowMs - windowHours * 3_600_000, nowMs);
  const first = new Map<string, DemoTarget>();
  for (const r of rows) {
    if (r.kind !== 'flag' || !isMint(r.mint) || SKIP_MINTS.has(r.mint)) continue;
    const prev = first.get(r.mint);
    if (prev === undefined || r.ts < prev.ts) {
      first.set(r.mint, { mint: r.mint, symbol: r.symbol ?? null, flagId: r.flagId, ts: r.ts, preset: r.preset, priceUsd: r.priceUsd ?? null });
    }
  }
  return [...first.values()].sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, max);
}

export interface Holding {
  mint: string;
  amount: number;
  decimals: number;
}

/** Read the wallet's token balances (both token programs). Throws on RPC failure. */
export async function readWalletHoldings(connection: Connection, owner: string): Promise<Holding[]> {
  const ownerKey = new PublicKey(owner);
  const byMint = new Map<string, Holding>();
  for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
    const resp = await connection.getParsedTokenAccountsByOwner(ownerKey, { programId: new PublicKey(program) });
    for (const { account } of resp.value) {
      const info = (account.data as { parsed?: { info?: { mint?: unknown; tokenAmount?: { uiAmount?: unknown; decimals?: unknown } } } }).parsed?.info;
      const mint = info?.mint;
      const amount = num(info?.tokenAmount?.uiAmount);
      const decimals = num(info?.tokenAmount?.decimals);
      if (!isMint(mint) || amount === null || amount <= 0 || decimals === null || SKIP_MINTS.has(mint)) continue;
      const prev = byMint.get(mint);
      byMint.set(mint, { mint, amount: (prev?.amount ?? 0) + amount, decimals });
    }
  }
  return [...byMint.values()];
}

/** One call: USD prices for up to 100 mints (GET /onchain/simple/networks/solana/token_price/{addresses}). */
export async function fetchTokenPrices(client: CoinGeckoClient, mints: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (mints.length === 0) return out;
  const body = await client.get(`/onchain/simple/networks/solana/token_price/${mints.slice(0, 100).join(',')}`);
  const prices = (body as { data?: { attributes?: { token_prices?: Record<string, unknown> } } })?.data?.attributes?.token_prices ?? {};
  for (const [mint, v] of Object.entries(prices)) {
    const p = num(v);
    if (p !== null && p > 0) out.set(mint, p);
  }
  return out;
}

export function rankHoldings(
  holdings: Holding[],
  prices: Map<string, number>,
  minValueUsd: number,
  max: number,
): (Holding & { valueUsd: number })[] {
  return holdings
    .map((h) => ({ ...h, valueUsd: (prices.get(h.mint) ?? 0) * h.amount }))
    .filter((h) => h.valueUsd >= minValueUsd)
    .sort((a, b) => b.valueUsd - a.valueUsd)
    .slice(0, max);
}
