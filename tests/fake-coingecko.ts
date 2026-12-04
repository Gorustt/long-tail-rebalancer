/**
 * Shared fake CoinGecko transport + dataset builders for the
 * Stage B tests. NOT a test file (the runner only executes
 * *.test.js, so this helper is never run as a test).
 *
 * All CoinGecko access goes through a fake transport — no network
 * is touched. Response shapes match the verified Pro API shapes
 * the fetchers parse (see src/intelligence/fetch.ts).
 */
import { Keypair, PublicKey, type AccountInfo } from '@solana/web3.js';
import {
  CoinGeckoClient,
  CoinGeckoError,
  type CoinGeckoTransport,
  type TransportResult,
} from '../src/intelligence/coingecko';
import { TOKEN_PROGRAM_ID } from '../src/analysis/allowlist';
import type { AccountInfoReader } from '../src/analysis/validate';
import type { AnalysisDatasets } from '../src/analysis/fetch';
import type { HoldersChartData, OhlcvData, PoolData, TokenData, TopHoldersData } from '../src/intelligence/fetch';

/** One fixed mint used by every Stage B test (valid base58). */
export const TEST_MINT = 'DEW9dSN6QpWyNthphCpMmAbZP1Q4cEKR9xQXAri98WDP';

/** Build a valid 82-byte SPL Token mint account body. */
export function validMintData(): Buffer {
  const data = Buffer.alloc(82);
  data.writeUInt32LE(1, 0); // mintAuthority = Some
  data.writeBigUInt64LE(1_000_000n, 36); // supply
  data[44] = 6; // decimals
  data[45] = 1; // isInitialized
  data.writeUInt32LE(0, 46); // freezeAuthority = None
  return data;
}

function mintAccount(): AccountInfo<Buffer> {
  return {
    executable: false,
    lamports: 1,
    owner: new PublicKey(TOKEN_PROGRAM_ID),
    data: validMintData(),
    rentEpoch: 0,
  };
}

/** Fake RPC reader: TEST_MINT is a valid mint; anything else does not exist. */
export function fakeMintReader(): { reader: AccountInfoReader; calls: string[] } {
  const calls: string[] = [];
  const reader: AccountInfoReader = {
    getAccountInfo: async (pubkey: PublicKey) => {
      calls.push(pubkey.toBase58());
      return pubkey.toBase58() === TEST_MINT ? mintAccount() : null;
    },
  };
  return { reader, calls };
}

/** A random address that does not exist (for the invalid-mint path). */
export function randomAddress(): string {
  return Keypair.generate().publicKey.toBase58();
}

// --- Fake CoinGecko response bodies (verified shapes) ---

export function tokenBody(over: Partial<{
  address: string | null; name: string | null; symbol: string | null;
  priceUsd: number | null; marketCapUsd: number | null; fdvUsd: number | null;
  totalReserveUsd: number | null; volumeH24: number | null;
}> = {}): unknown {
  return {
    data: {
      attributes: {
        address: over.address !== undefined ? over.address : TEST_MINT,
        name: over.name !== undefined ? over.name : 'Test Token',
        symbol: over.symbol !== undefined ? over.symbol : 'TEST',
        price_usd: over.priceUsd !== undefined ? over.priceUsd : 0.5,
        market_cap_usd: over.marketCapUsd !== undefined ? over.marketCapUsd : 16_368_676,
        fdv_usd: over.fdvUsd !== undefined ? over.fdvUsd : 20_000_000,
        total_reserve_in_usd: over.totalReserveUsd !== undefined ? over.totalReserveUsd : 363_309,
        volume_usd: { h24: over.volumeH24 !== undefined ? over.volumeH24 : 500_000 },
      },
    },
  };
}

export interface FakePool {
  address: string;
  reserveUsd: number | null;
  marketCapUsd?: number | null;
  h1?: number | null;
  h24?: number | null;
  volumeH24?: number | null;
  uniqueTradersH24?: number | null;
  createdAt?: string | null;
}

export function poolsBody(pools: FakePool[]): unknown {
  return {
    data: pools.map((p) => ({
      attributes: {
        address: p.address,
        name: 'TEST / SOL',
        pool_created_at: p.createdAt !== undefined ? p.createdAt : '2026-11-20T00:00:00.000Z',
        reserve_in_usd: p.reserveUsd,
        market_cap_usd: p.marketCapUsd !== undefined ? p.marketCapUsd : 16_368_676,
        fdv_usd: 20_000_000,
        price_change_percentage: {
          h1: p.h1 !== undefined ? p.h1 : 6.72,
          h24: p.h24 !== undefined ? p.h24 : 50.87,
        },
        volume_usd: { h24: p.volumeH24 !== undefined ? p.volumeH24 : 100_000 },
        transactions: {
          h24: {
            unique_traders: p.uniqueTradersH24 !== undefined ? p.uniqueTradersH24 : 150,
            buys: 200,
            sells: 150,
          },
        },
      },
    })),
  };
}

export function topHoldersBody(holders: { address: string; percentage: number }[]): unknown {
  return {
    data: {
      attributes: {
        last_updated_at: '2026-12-03T12:00:00.000Z',
        holders: holders.map((h) => ({
          address: h.address,
          percentage: String(h.percentage),
        })),
      },
    },
  };
}

export function holdersChartBody(points: [string, number][]): unknown {
  return {
    data: {
      attributes: {
        token_holders_list: points,
      },
    },
  };
}

export function ohlcvBody(candles: [number, number, number, number, number, number][]): unknown {
  return {
    data: {
      attributes: {
        ohlcv_list: candles,
      },
    },
  };
}

/** Default 5-pool set (reserves 200k/100k/50k/10k/3k; combined 363k). */
export function defaultPools(): FakePool[] {
  const reserves = [200_000, 100_000, 50_000, 10_000, 3_000];
  const h24s = [50.87, 40.1, 30.2, 20.5, 10.3];
  return reserves.map((r, i) => ({
    address: `Pool${i + 1}111111111111111111111111111111111111111`,
    reserveUsd: r,
    h1: 6.72 - i,
    h24: h24s[i],
    volumeH24: 100_000 - i * 10_000,
    uniqueTradersH24: 150 - i * 10,
    createdAt: '2026-11-20T00:00:00.000Z',
  }));
}

/** Default holders: top-10 sum 18.8055%, top-1 2.959%. */
export function defaultHolders(): { address: string; percentage: number }[] {
  const pcts = [2.959, 2.5, 2.2, 2.0, 1.9, 1.8, 1.7, 1.6, 1.5, 0.6465];
  return pcts.map((p, i) => ({
    address: `Holder${i + 1}1111111111111111111111111111111111111`,
    percentage: p,
  }));
}

// --- Fake transport + client ---

export interface FakeClient {
  client: CoinGeckoClient;
  /** Endpoint paths requested, in order. */
  calls: string[];
}

/**
 * Build a CoinGeckoClient whose transport answers from a handler.
 * The handler returns the body for a path, or throws CoinGeckoError
 * (or returns null to simulate a 404). `failPaths` forces those
 * paths to throw with the given status.
 */
export function fakeClient(
  handler: (path: string, params: Record<string, string>) => unknown,
  opts: { failPaths?: Map<string, number> } = {},
): FakeClient {
  const calls: string[] = [];
  const transport: CoinGeckoTransport = {
    get: async (path: string, params: Record<string, string> = {}): Promise<TransportResult> => {
      calls.push(path);
      const failStatus = opts.failPaths?.get(path);
      if (failStatus !== undefined) {
        throw new CoinGeckoError(`CoinGecko request rejected for ${path}`, failStatus);
      }
      const body = handler(path, params);
      if (body === null) {
        throw new CoinGeckoError(`CoinGecko request rejected for ${path}`, 404);
      }
      return { status: 200, body };
    },
  };
  return { client: new CoinGeckoClient(transport), calls };
}

/** Handler for the default success-path dataset (TEST_MINT). */
export function defaultHandler(path: string): unknown {
  if (path === `/onchain/networks/solana/tokens/${TEST_MINT}`) return tokenBody();
  if (path === `/onchain/networks/solana/tokens/${TEST_MINT}/pools`) return poolsBody(defaultPools());
  if (path === `/onchain/networks/solana/tokens/${TEST_MINT}/top_holders`) {
    return topHoldersBody(defaultHolders());
  }
  if (path === `/onchain/networks/solana/tokens/${TEST_MINT}/holders_chart`) {
    return holdersChartBody([
      ['2026-11-26T00:00:00.000Z', 1000],
      ['2026-12-03T00:00:00.000Z', 1030],
    ]);
  }
  if (path.startsWith('/onchain/networks/solana/pools/') && path.endsWith('/ohlcv/day')) {
    // One daily candle, close > open (candleUp = true).
    return ohlcvBody([[1_765_000_000, 0.4, 0.55, 0.38, 0.5, 120_000]]);
  }
  return null;
}

// --- Direct dataset builder (no transport; for adapter tests) ---

export function makeDatasets(over: Partial<AnalysisDatasets> = {}): AnalysisDatasets {
  const now = '2026-12-03T13:00:00.000Z';
  const token: TokenData = {
    address: TEST_MINT,
    name: 'Test Token',
    symbol: 'TEST',
    priceUsd: 0.5,
    marketCapUsd: 16_368_676,
    fdvUsd: 20_000_000,
    totalReserveUsd: 363_309,
    volumeH24: 500_000,
  };
  const pools: PoolData[] = defaultPools().map((p) => ({
    address: p.address,
    name: 'TEST / SOL',
    createdAt: p.createdAt ?? '2026-11-20T00:00:00.000Z',
    reserveUsd: p.reserveUsd,
    marketCapUsd: p.marketCapUsd ?? 16_368_676,
    fdvUsd: 20_000_000,
    priceChangeH1: p.h1 ?? 6.72,
    priceChangeH24: p.h24 ?? 50.87,
    volumeH24: p.volumeH24 ?? 100_000,
    uniqueTradersH24: p.uniqueTradersH24 ?? 150,
    buysH24: 200,
    sellsH24: 150,
  }));
  const holders: TopHoldersData = {
    holders: defaultHolders(),
    lastUpdatedAt: '2026-12-03T12:00:00.000Z',
  };
  const chart: HoldersChartData = {
    points: [
      { timestamp: '2026-11-26T00:00:00.000Z', count: 1000 },
      { timestamp: '2026-12-03T00:00:00.000Z', count: 1030 },
    ],
  };
  const ohlcv: OhlcvData = {
    candles: [{ ts: 1_765_000_000, open: 0.4, high: 0.55, low: 0.38, close: 0.5, volume: 120_000 }],
  };
  const base: AnalysisDatasets = {
    mint: TEST_MINT,
    token: { data: token, fetchedAt: now, source: `/onchain/networks/solana/tokens/${TEST_MINT}` },
    pools: { data: pools, fetchedAt: now, source: `/onchain/networks/solana/tokens/${TEST_MINT}/pools` },
    holders: { data: holders, fetchedAt: now, source: `/onchain/networks/solana/tokens/${TEST_MINT}/top_holders` },
    chart: { data: chart, fetchedAt: now, source: `/onchain/networks/solana/tokens/${TEST_MINT}/holders_chart` },
    ohlcv: { data: ohlcv, fetchedAt: now, source: `/onchain/networks/solana/pools/${pools[0].address}/ohlcv/day` },
    ohlcvPoolAddress: pools[0].address,
    errors: [],
    apiCalls: 5,
    fromCache: [],
    freshness: { token: 'fresh', pools: 'fresh', holders: 'fresh', chart: 'fresh', ohlcv: 'fresh' },
    quotaDecision: 'ok',
  };
  return { ...base, ...over };
}
