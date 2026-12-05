/**
 * Live check, in GitHub Actions, of what CoinGecko's trades/range
 * returns for a pool's first 5 minutes (the launch window), for pools
 * of different ages: is the window still served, do trades carry block
 * numbers and wallets, and how close is the first trade to the pool's
 * creation time. Run 2: one-minute window (run 1 showed the endpoint
 * returns at most 100 trades, the latest in the window). Decides whether radar p4-v1 can measure snipers and
 * bundles from launch trades. About 5 calls. Writes nothing and never
 * prints the key.
 */
import { CoinGeckoClient, EnvKeyTransport } from '../src/intelligence/coingecko';
import { fetchTrendingPools, fetchNewPools, fetchPoolTradesRange, toRangeMinute, TrendingCandidate } from '../src/intelligence/fetch';

const buys0 = (r: { kind: string | null; blockNumber: number | null; txFromAddress: string | null }[]) => r.filter((t) => t.kind === 'buy');

async function main(): Promise<void> {
  const key = process.env.COINGECKO_API_KEY;
  if (!key) {
    console.log('COINGECKO_API_KEY is not set: nothing probed.');
    return;
  }
  const tier = (process.env.COINGECKO_API_TIER || 'pro').toLowerCase() === 'demo' ? 'demo' : 'pro';
  const client = new CoinGeckoClient(new EnvKeyTransport(key, tier));
  const trending = (await fetchTrendingPools(client)).data;
  const fresh = (await fetchNewPools(client, { page: '1' })).data;
  const all: TrendingCandidate[] = [...trending, ...fresh].filter((c) => c.discoveryPool.createdAt && c.discoveryPool.address);
  const ageH = (c: TrendingCandidate): number => (Date.now() - Date.parse(c.discoveryPool.createdAt as string)) / 3_600_000;
  const pick = (lo: number, hi: number): TrendingCandidate | undefined =>
    all.find((c) => ageH(c) >= lo && ageH(c) < hi && (c.discoveryPool.reserveUsd ?? 0) > 5000) ?? all.find((c) => ageH(c) >= lo && ageH(c) < hi);
  const targets = [pick(0.05, 1), pick(1, 12), pick(12, 72), pick(72, 24 * 400)].filter((c): c is TrendingCandidate => !!c);
  for (const c of targets) {
    const created = Date.parse(c.discoveryPool.createdAt as string);
    const from = toRangeMinute(new Date(created).toISOString());
    const to = toRangeMinute(new Date(Math.min(created + 60_000, Date.now())).toISOString());
    let line = `${(c.symbol ?? '?').padEnd(10)} age ${ageH(c).toFixed(1)}h dex ${c.discoveryPool.dexId ?? '?'} reserve $${Math.round(c.discoveryPool.reserveUsd ?? 0)}`;
    try {
      const r = (await fetchPoolTradesRange(client, c.discoveryPool.address as string, from, to)).data;
      const blocks = r.map((t) => t.blockNumber).filter((b): b is number => typeof b === 'number');
      const wallets = new Set(r.map((t) => t.txFromAddress).filter(Boolean));
      const first = blocks.length ? Math.min(...blocks) : null;
      const firstBlockBuyers = first === null ? 0 : new Set(buys0(r).filter((t) => t.blockNumber === first).map((t) => t.txFromAddress)).size;
      const firstTs = r.map((t) => t.blockTimestamp).filter(Boolean).sort()[0] ?? null;
      const buys = r.filter((t) => t.kind === 'buy');
      const early = first === null ? [] : buys.filter((t) => typeof t.blockNumber === 'number' && t.blockNumber <= first + 3);
      const perBlock = new Map<number, Set<string>>();
      for (const t of buys) {
        if (typeof t.blockNumber !== 'number' || !t.txFromAddress) continue;
        const s = perBlock.get(t.blockNumber) ?? new Set<string>();
        s.add(t.txFromAddress);
        perBlock.set(t.blockNumber, s);
      }
      const crowded = [...perBlock.values()].filter((s) => s.size >= 3).length;
      line += ` | trades ${r.length} (buys ${buys.length}), blocks ${new Set(blocks).size}, wallets ${wallets.size}, first trade ${firstTs ? Math.round((Date.parse(firstTs) - created) / 1000) + 's after creation' : 'n/a'}, buys in first 4 blocks ${early.length} by ${new Set(early.map((t) => t.txFromAddress)).size} wallets, blocks with 3+ buyers ${crowded}, buyers in first block ${firstBlockBuyers}, window ${from}..${to}`;
    } catch (err) {
      line += ` | trades/range failed: ${(err as Error).message.slice(0, 120)}`;
    }
    console.log(line);
  }
  console.log(`Total CoinGecko calls: ${client.callCount}`);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
