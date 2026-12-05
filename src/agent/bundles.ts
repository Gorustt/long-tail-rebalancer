/**
 * Bundle-aware concentration (P1-15), an investigator check (inv2).
 *
 * The top 20 holders (CoinGecko top_holders, pool and program accounts left
 * out) are grouped by the wallet that first sent each of them SOL (Solana
 * RPC: the oldest transaction of the holder). Wallets with the same first
 * funder, funded within a short window of each other, count as one holder.
 * The merged top 10 is the share the 10 biggest groups hold. A funder found
 * only once, or an unknown funder, leaves the wallet on its own, so the
 * merged figure is never larger than the truth for lack of data.
 */

const POOL_LABEL = /\b(lp|pool|liquidity|bonding|curve|vault|burn)\b/i;

export interface BundleConfig {
  holders: number;
  greyZone: { minTop10Pct: number; maxTop10Pct: number };
  mergedTop10DangerPct: number;
  fundingWindowMinutes: number;
  maxSigPages: number;
  rpcSpacingMs: number;
}

export interface Holder {
  address: string;
  pct: number;
}

/** First SOL funder of a wallet; funder null = not found (too much history, or no SOL transfer in). */
export interface Funding {
  funder: string | null;
  /** Unix seconds of the funding transaction, when known. */
  at: number | null;
}

export interface BundleResult {
  rawTop10Pct: number;
  mergedTop10Pct: number;
  /** Share held by wallets that share a funder with another top-20 wallet. */
  insidersPct: number;
  /** Groups of two or more wallets: funder (short), wallets, share. */
  groups: { funder: string; wallets: number; pct: number }[];
  holdersRead: number;
  fundersFound: number;
}

export function inGreyZone(top10Pct: number | null | undefined, cfg: BundleConfig): boolean {
  return typeof top10Pct === 'number' && top10Pct >= cfg.greyZone.minTop10Pct && top10Pct <= cfg.greyZone.maxTop10Pct;
}

/** CoinGecko top_holders -> holders, leaving out the pool ("LP" label, pool address) and program accounts. */
export function parseTopHolders(raw: unknown, exclude: ReadonlySet<string>, max: number): Holder[] {
  const d = (raw as { data?: { attributes?: { holders?: unknown[] } } })?.data?.attributes?.holders ?? [];
  const out: Holder[] = [];
  for (const h of d) {
    const r = h as { address?: unknown; percentage?: unknown; label?: unknown };
    const address = typeof r.address === 'string' ? r.address : null;
    const pct = Number(r.percentage);
    if (!address || !Number.isFinite(pct) || exclude.has(address)) continue;
    if (typeof r.label === 'string' && POOL_LABEL.test(r.label)) continue;
    out.push({ address, pct });
  }
  return out.slice(0, max);
}

/**
 * The SOL sender in a wallet's oldest transaction (jsonParsed): a system
 * transfer or createAccount whose destination is the wallet, in the outer or
 * inner instructions.
 */
export function funderFromTx(tx: unknown, wallet: string): Funding {
  const t = tx as {
    blockTime?: number | null;
    transaction?: { message?: { instructions?: unknown[] } };
    meta?: { innerInstructions?: { instructions?: unknown[] }[] } | null;
  } | null;
  if (!t) return { funder: null, at: null };
  const all: unknown[] = [...(t.transaction?.message?.instructions ?? [])];
  for (const inner of t.meta?.innerInstructions ?? []) all.push(...(inner.instructions ?? []));
  for (const ix of all) {
    const p = (ix as { program?: string; parsed?: { type?: string; info?: Record<string, unknown> } }).parsed;
    if ((ix as { program?: string }).program !== 'system' || !p?.info) continue;
    const info = p.info;
    if ((p.type === 'transfer' || p.type === 'transferWithSeed') && info.destination === wallet && typeof info.source === 'string' && info.source !== wallet) {
      return { funder: info.source, at: t.blockTime ?? null };
    }
    if ((p.type === 'createAccount' || p.type === 'createAccountWithSeed') && info.newAccount === wallet && typeof info.source === 'string') {
      return { funder: info.source, at: t.blockTime ?? null };
    }
  }
  return { funder: null, at: t.blockTime ?? null };
}

const r1 = (x: number) => Math.round(x * 10) / 10;

/** Group holders by first funder (within the funding window) and compute the merged top 10. */
export function mergeByFunder(holders: Holder[], funding: Record<string, Funding | undefined>, cfg: BundleConfig): BundleResult {
  const rawTop10Pct = r1([...holders].sort((a, b) => b.pct - a.pct).slice(0, 10).reduce((s, h) => s + h.pct, 0));
  const byFunder = new Map<string, { h: Holder; at: number | null }[]>();
  const singles: number[] = [];
  let fundersFound = 0;
  for (const h of holders) {
    const f = funding[h.address];
    if (!f || !f.funder) {
      singles.push(h.pct);
      continue;
    }
    fundersFound += 1;
    const list = byFunder.get(f.funder) ?? [];
    list.push({ h, at: f.at });
    byFunder.set(f.funder, list);
  }
  const win = cfg.fundingWindowMinutes * 60;
  const groupSums: number[] = [...singles];
  const groups: BundleResult['groups'] = [];
  let insiders = 0;
  for (const [funder, list] of byFunder) {
    // Single-linkage clusters in time: a wallet joins the cluster when it was
    // funded within the window of the previous one. Unknown times stay alone.
    const timed = list.filter((x) => typeof x.at === 'number').sort((a, b) => (a.at as number) - (b.at as number));
    for (const x of list.filter((y) => typeof y.at !== 'number')) groupSums.push(x.h.pct);
    let cur: { h: Holder; at: number | null }[] = [];
    const flush = () => {
      if (!cur.length) return;
      const sum = cur.reduce((s, x) => s + x.h.pct, 0);
      groupSums.push(sum);
      if (cur.length >= 2) {
        insiders += sum;
        groups.push({ funder: `${funder.slice(0, 4)}…${funder.slice(-4)}`, wallets: cur.length, pct: r1(sum) });
      }
      cur = [];
    };
    for (const x of timed) {
      if (cur.length && (x.at as number) - (cur[cur.length - 1].at as number) > win) flush();
      cur.push(x);
    }
    flush();
  }
  groupSums.sort((a, b) => b - a);
  groups.sort((a, b) => b.pct - a.pct);
  return {
    rawTop10Pct,
    mergedTop10Pct: r1(groupSums.slice(0, 10).reduce((s, x) => s + x, 0)),
    insidersPct: r1(insiders),
    groups: groups.slice(0, 5),
    holdersRead: holders.length,
    fundersFound,
  };
}

export function bundleSummary(r: BundleResult, cfg: BundleConfig): string {
  const g = r.groups[0];
  if (!r.groups.length) {
    return `No shared funders among the top ${r.holdersRead} wallets (funder found for ${r.fundersFound}); the top 10 hold ${r.rawTop10Pct}%`;
  }
  const head = r.mergedTop10Pct > cfg.mergedTop10DangerPct ? 'Not spread out' : 'Some wallets share a funder';
  return `${head}: grouped by who first sent them SOL, the top 10 hold ${r.mergedTop10Pct}% (${r.rawTop10Pct}% before grouping). Biggest group: ${g.wallets} wallets funded by ${g.funder} hold ${g.pct}%`;
}

interface BriefItem {
  text: string;
  source?: string;
  [k: string]: unknown;
}
interface RadarBundleToken {
  mint: string;
  brief?: { reds?: BriefItem[]; greens?: BriefItem[]; [k: string]: unknown };
  bundle?: unknown;
  insidersPct?: number | null;
  [k: string]: unknown;
}

/**
 * Apply stored bundle results to radar snapshot tokens: attach the result,
 * and when the merged top 10 crosses the threshold replace the "Spread out"
 * green with a red that says why.
 */
export function applyBundles(tokens: RadarBundleToken[], results: Record<string, { at: string; result: BundleResult }>, cfg: BundleConfig): number {
  let changed = 0;
  for (const t of tokens) {
    const b = results[t.mint];
    if (!b) continue;
    t.bundle = { ...b.result, at: b.at };
    t.insidersPct = b.result.insidersPct;
    if (b.result.mergedTop10Pct <= cfg.mergedTop10DangerPct || !b.result.groups.length) continue;
    const brief = t.brief ?? {};
    brief.greens = (brief.greens ?? []).filter((g) => !/^Spread out/.test(g.text));
    const text = `Not spread out: wallets funded by the same source make the top 10 hold ${b.result.mergedTop10Pct}%`;
    brief.reds = [...(brief.reds ?? []).filter((r) => !/^Not spread out/.test(r.text)), { text, source: 'Solana RPC (first SOL funder) + CoinGecko top holders' }];
    t.brief = brief;
    changed += 1;
  }
  return changed;
}
