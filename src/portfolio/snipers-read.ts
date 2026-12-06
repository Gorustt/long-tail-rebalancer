/**
 * sn2 launch reading (CoinGecko calls). Shared by the Snipers log and the
 * Radar Snipers pill so both show the same numbers.
 *
 * Calls per token, once: token info (1); for a graduated token, its trades
 * before graduation (1) and the bonding-curve pool (1), else the token's
 * pools (1); then the launch window, 1 to maxPages pages.
 */
import {
  bondingPoolFrom,
  boughtInWindow,
  earliestBasePool,
  launchpadFrom,
  parseTokenTradesPage,
  type SnLaunch,
  type SnipersConfig,
  type TokenTrade,
} from './snipers-log';

export interface GetClient {
  get(path: string, params?: Record<string, string>): Promise<unknown>;
}

const sec = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

export async function readLaunch(
  client: GetClient,
  mint: string,
  cfg: Pick<SnipersConfig, 'windowSeconds' | 'perPage' | 'maxPages' | 'graduationLookbackSeconds' | 'boughtNetPerWallet'>,
  nowIso: string,
): Promise<{ launch: SnLaunch; calls: number }> {
  const windowS = cfg.windowSeconds ?? 15;
  const perPage = String(cfg.perPage ?? 100);
  const maxPages = cfg.maxPages ?? 5;
  let calls = 0;
  const base = (why: string, extra: Partial<SnLaunch> = {}): SnLaunch => ({ launchPool: null, launchDex: null, launchAt: null, migratedPool: null, complete: false, pages: 0, trades: 0, bought: {}, why, checkedAt: nowIso, ...extra });

  calls += 1;
  const lp = launchpadFrom(await client.get(`/onchain/networks/solana/tokens/${mint}/info`));
  let pool: { address: string; createdAt: string; dex: string | null } | null = null;
  if (lp?.completed && lp.completedAt) {
    const to = sec(lp.completedAt) - 1;
    calls += 1;
    const before = parseTokenTradesPage(
      await client.get(`/onchain/networks/solana/tokens/${mint}/trades/range`, { from: String(to - (cfg.graduationLookbackSeconds ?? 3600)), to: String(to), per_page: perPage }),
    );
    const addr = bondingPoolFrom(before.trades, lp.migratedPool);
    if (!addr) return { launch: base('bonding curve not found in the trades before graduation', { migratedPool: lp.migratedPool }), calls };
    calls += 1;
    const p = (await client.get(`/onchain/networks/solana/pools/${addr}`)) as { data?: { attributes?: { pool_created_at?: unknown }; relationships?: { dex?: { data?: { id?: unknown } } } } };
    const created = p?.data?.attributes?.pool_created_at;
    if (typeof created !== 'string' || !Number.isFinite(Date.parse(created))) return { launch: base('bonding curve creation time unknown', { launchPool: addr, migratedPool: lp.migratedPool }), calls };
    const dex = p?.data?.relationships?.dex?.data?.id;
    pool = { address: addr, createdAt: created, dex: typeof dex === 'string' ? dex : null };
  } else {
    calls += 1;
    pool = earliestBasePool(await client.get(`/onchain/networks/solana/tokens/${mint}/pools`), mint);
    if (!pool) return { launch: base('launch pool not found'), calls };
  }

  const t0 = sec(pool.createdAt);
  let cursor: string | null = null;
  let pages = 0;
  const trades: TokenTrade[] = [];
  do {
    const params: Record<string, string> = { from: String(t0 - 1), to: String(t0 + windowS), per_page: perPage };
    if (cursor) params.cursor = cursor;
    calls += 1;
    const page = parseTokenTradesPage(await client.get(`/onchain/networks/solana/tokens/${mint}/trades/range`, params));
    trades.push(...page.trades);
    cursor = page.cursor;
    pages += 1;
  } while (cursor && pages < maxPages);
  const complete = cursor === null;
  return {
    launch: {
      launchPool: pool.address,
      launchDex: pool.dex,
      launchAt: pool.createdAt,
      migratedPool: lp?.migratedPool ?? null,
      complete,
      pages,
      trades: trades.length,
      bought: complete ? boughtInWindow(trades, mint, pool.createdAt, windowS, cfg.boughtNetPerWallet === true) : {},
      ...(cfg.boughtNetPerWallet && complete ? { boughtGross: Object.values(boughtInWindow(trades, mint, pool.createdAt, windowS)).reduce((a, b) => a + b, 0) } : {}),
      why: complete ? `first ${windowS}s read in full (${trades.length} trades, ${pages} page${pages > 1 ? 's' : ''})` : `first ${windowS}s has more than ${maxPages} pages of trades`,
      checkedAt: nowIso,
    },
    calls,
  };
}
