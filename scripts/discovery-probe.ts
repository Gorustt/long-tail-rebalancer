/**
 * Live dry run of Radar discovery v2 (dsc-v1) with the real key, in
 * GitHub Actions (.github/workflows/discovery-probe.yml). It runs one
 * shadow cycle into a throwaway folder (nothing is committed), prints
 * the lists, the ranked universe and the baskets, then re-reads the
 * picks' pools once through pools/multi and prints how far the list
 * numbers were from the fresh pool numbers (the live consistency
 * check). About 6 calls. Never prints the key.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CoinGeckoClient, EnvKeyTransport } from '../src/intelligence/coingecko';
import { loadDiscoveryConfig, runDiscoveryShadow, readShadowRows, shadowDir } from '../src/intelligence/discovery-v2';
import { parsePoolStats } from '../src/intelligence/token-page';

const pct = (a: number | null | undefined, b: number | null | undefined): string =>
  a == null || b == null || b === 0 ? 'n/a' : `${(((a - b) / b) * 100).toFixed(2)}%`;

interface LatestToken {
  symbol: string | null;
  pass: boolean;
  score: number | null;
  completeness: number;
  gateFails: string[];
  reserveUsd: number | null;
  pool: string;
  sources: { tag: string; rank: number }[];
  parts: Record<string, number | null>;
  traders1h: number | null;
  buyers1h: number | null;
  chg1h: number | null;
  volume1hUsd: number | null;
}

async function main(): Promise<void> {
  const key = process.env.COINGECKO_API_KEY;
  if (!key) {
    console.log('COINGECKO_API_KEY is not set: nothing probed.');
    return;
  }
  const tier = (process.env.COINGECKO_API_TIER || 'pro').toLowerCase() === 'demo' ? 'demo' : 'pro';
  const client = new CoinGeckoClient(new EnvKeyTransport(key, tier));
  const { cfg, sha256 } = loadDiscoveryConfig(path.join(process.cwd(), 'config', 'discovery.json'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-probe-'));
  const t0 = Date.now();
  const r = await runDiscoveryShadow(client, dir, t0, { cfg, configSha256: sha256, live: [] });
  console.log(`config ${cfg.version} sha ${sha256.slice(0, 12)}  calls ${r.calls}`);
  console.log(`lists: ${r.lists.map((l) => `${l.tag}=${l.n}`).join(', ')}`);
  if (r.skipped.length) console.log(`skipped: ${r.skipped.join(' | ')}`);
  console.log(`universe ${r.universe}, pass ${r.passed}, picks ${r.picks}`);

  const latest = JSON.parse(fs.readFileSync(path.join(shadowDir(dir), 'latest.json'), 'utf8')) as { tokens: LatestToken[] };
  console.log('\n## Ranked (top 25)');
  for (const t of latest.tokens.slice(0, 25)) {
    const parts = Object.entries(t.parts)
      .map(([k, v]) => `${k.slice(0, 3)}=${v === null ? '-' : v.toFixed(2)}`)
      .join(' ');
    const src = t.sources.map((s) => `${s.tag}#${s.rank}`).join(' ');
    const why = t.gateFails.length ? ' | ' + t.gateFails.join('; ') : '';
    console.log(`${(t.symbol ?? '?').padEnd(12)} ${t.pass ? 'PASS' : 'fail'} score=${t.score ?? '-'} res=$${Math.round(t.reserveUsd ?? 0)} tr=${t.traders1h ?? '-'} buy=${t.traders1h ? Math.round(((t.buyers1h ?? 0) / t.traders1h) * 100) + '%' : '-'} chg1h=${t.chg1h ?? '-'} [${src}] ${parts}${why}`);
  }
  // Spread of the raw inputs over the whole universe (for calibrating ranges, never outcomes).
  const q = (xs: number[]): string => {
    const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    if (!s.length) return 'n/a';
    const at = (f: number): number => s[Math.min(s.length - 1, Math.floor(f * s.length))];
    return `n=${s.length} p10=${at(0.1).toFixed(2)} p25=${at(0.25).toFixed(2)} p50=${at(0.5).toFixed(2)} p75=${at(0.75).toFixed(2)} p90=${at(0.9).toFixed(2)}`;
  };
  const T = latest.tokens;
  console.log('\n## input spread');
  console.log(`traders1h ${q(T.map((t) => t.traders1h ?? NaN))}`);
  console.log(`buyShare1h ${q(T.map((t) => (t.traders1h ? (t.buyers1h ?? NaN) / t.traders1h : NaN)))}`);
  console.log(`chg1h ${q(T.map((t) => t.chg1h ?? NaN))}`);
  console.log(`reserveUsd ${q(T.map((t) => t.reserveUsd ?? NaN))}`);
  console.log(`volume1h/reserve ${q(T.map((t) => (t.reserveUsd ? (t.volume1hUsd ?? NaN) / t.reserveUsd : NaN)))}`);
  const sym = new Map<string, number>();
  for (const t of T) if (t.symbol) sym.set(t.symbol.toUpperCase(), (sym.get(t.symbol.toUpperCase()) ?? 0) + 1);
  console.log(`symbols shared by 2+ tokens: ${[...sym.entries()].filter(([, n]) => n > 1).map(([k, n]) => `${k} x${n}`).join(', ') || 'none'}`);
  const fails = new Map<string, number>();
  for (const t of latest.tokens) for (const g of t.gateFails) fails.set(g, (fails.get(g) ?? 0) + 1);
  console.log(`\ngate failures (shown tokens): ${[...fails.entries()].map(([g, n]) => `${g} x${n}`).join('; ') || 'none'}`);

  const row = readShadowRows(dir)[0];
  for (const b of ['d2', 'gtH1'] as const) {
    console.log(`\n## basket ${b}: ${row.baskets[b].map((e) => `${e.symbol ?? '?'}(${e.score ?? '-'})`).join(', ')}`);
  }
  const overlap = row.baskets.d2.filter((e) => row.baskets.gtH1.some((g) => g.mint === e.mint)).length;
  console.log(`overlap d2 with gtH1: ${overlap} of ${row.baskets.d2.length}`);

  // Live consistency: list numbers vs a fresh read of the same pools.
  const picks = row.baskets.d2.slice(0, 8);
  if (picks.length) {
    const body = (await client.get(`/onchain/networks/solana/pools/multi/${picks.map((p) => p.pool).join(',')}`)) as { data?: unknown[] };
    const at = new Date().toISOString();
    const fresh = new Map<string, ReturnType<typeof parsePoolStats>>();
    for (const it of body.data ?? []) {
      const p = parsePoolStats(it, at);
      if (p) fresh.set(p.address, p);
    }
    console.log(`\n## consistency, ${Math.round((Date.now() - t0) / 1000)}s after the list read`);
    for (const p of picks) {
      const f = fresh.get(p.pool);
      console.log(`${(p.symbol ?? '?').padEnd(12)} price ${pct(f?.priceUsd, p.priceUsd)}  reserve ${pct(f?.reserveUsd, p.reserveUsd)}${f ? '' : '  (pool not returned)'}`);
    }
  }
  console.log(`\nTotal CoinGecko calls: ${client.callCount}`);
}

main().catch((err) => {
  console.log(`probe failed: ${err instanceof Error ? err.message : 'unknown error'}`);
  process.exitCode = 1;
});
