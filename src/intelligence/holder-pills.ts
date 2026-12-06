/**
 * Holder pill row (P1-19): how much of the supply the launch snipers and
 * bundlers still hold. Launch wallets come from the radar's launch check
 * (first minute of trades, CoinGecko trades); holdings from CoinGecko
 * top_holders (40, pool and program accounts left out). A wallet outside
 * the top 40 counts as 0, so the figure is a floor. Display only: no
 * verdict reads it.
 */
export interface Holding {
  address: string;
  pct: number;
}

export interface LaunchWallets {
  measured: boolean;
  sniperAddresses?: string[];
  bundlerAddresses?: string[];
}

export interface Pills {
  /** null = the launch was not measured or its wallets were not kept. */
  snipersPct: number | null;
  bundlersPct: number | null;
  snipersHolding: number | null;
  bundlersHolding: number | null;
  at: string;
  /** Snipers log sn2 reading: snipersPct is a floor (top 40 holders), shown as ">= x%". */
  snipersFloor?: boolean;
  snipersBoughtPct?: number | null;
  snipersMethod?: string;
}

const r1 = (x: number) => Math.round(x * 10) / 10;

const POOL_LABEL = /\b(lp|pool|liquidity|bonding|curve|vault|burn)\b/i;

export function parseHolders40(raw: unknown, exclude: ReadonlySet<string>): Holding[] {
  const d = (raw as { data?: { attributes?: { holders?: unknown[] } } })?.data?.attributes?.holders ?? [];
  const out: Holding[] = [];
  for (const h of d) {
    const r = h as { address?: unknown; percentage?: unknown; label?: unknown };
    const pct = Number(r.percentage);
    if (typeof r.address !== 'string' || !Number.isFinite(pct) || exclude.has(r.address)) continue;
    if (typeof r.label === 'string' && POOL_LABEL.test(r.label)) continue;
    out.push({ address: r.address, pct });
  }
  return out;
}

function held(holders: Holding[], wallets: string[] | undefined): { pct: number; n: number } | null {
  if (!wallets) return null;
  const set = new Set(wallets);
  const hit = holders.filter((h) => set.has(h.address));
  return { pct: r1(hit.reduce((s, h) => s + h.pct, 0)), n: hit.length };
}

export function pillsFor(launch: LaunchWallets | undefined, holders: Holding[], at: string): Pills {
  if (!launch || !launch.measured) return { snipersPct: null, bundlersPct: null, snipersHolding: null, bundlersHolding: null, at };
  const s = held(holders, launch.sniperAddresses);
  const b = held(holders, launch.bundlerAddresses);
  return { snipersPct: s?.pct ?? null, bundlersPct: b?.pct ?? null, snipersHolding: s?.n ?? null, bundlersHolding: b?.n ?? null, at };
}

/** Tokens worth a top-40 read this run: measured launch with wallets kept, trending and passes first. */
export function pillTargets(
  tokens: { mint: string; trendingRank?: number | null; presets?: Record<string, { verdict?: string }> }[],
  launch: Record<string, LaunchWallets>,
  cache: Record<string, { at: string }>,
  nowMs: number,
  ttlMinutes: number,
  max: number,
): string[] {
  const ok = tokens.filter((t) => {
    const l = launch[t.mint];
    if (!l?.measured || !(l.sniperAddresses || l.bundlerAddresses)) return false;
    const c = cache[t.mint];
    return !c || nowMs - Date.parse(c.at) >= ttlMinutes * 60_000;
  });
  const score = (t: (typeof ok)[number]) => (typeof t.trendingRank === 'number' ? 0 : 100) + (Object.values(t.presets ?? {}).some((p) => p?.verdict === 'pass') ? 0 : 50);
  return ok.sort((a, b) => score(a) - score(b)).slice(0, max).map((t) => t.mint);
}
