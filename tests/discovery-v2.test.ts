import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  loadDiscoveryConfig,
  parseCandidateList,
  mergeCandidates,
  prerank,
  rankUniverse,
  momentumPart,
  buyPressurePart,
  copycats,
  dueMarks,
  netReturnPct,
  evaluateShadow,
  runDiscoveryShadow,
  readShadowRows,
  readMarks,
  type ShadowRow,
  type Mark,
} from '../src/intelligence/discovery-v2';

const M = (c: string): string => c.repeat(43) + '1';
const NOW = Date.parse('2026-12-05T12:00:00Z');
const { cfg, sha256 } = loadDiscoveryConfig();

interface P {
  pool: string;
  mint: string;
  reserve?: string | null;
  price?: string;
  buyers?: number | null;
  sellers?: number;
  chg1h?: string | null;
  createdH?: number | null;
  network?: string;
}
function item(p: P) {
  return {
    id: `solana_${p.pool}`,
    type: 'pool',
    attributes: {
      address: p.pool,
      name: 'T / SOL',
      pool_created_at: p.createdH === null ? null : new Date(NOW - (p.createdH ?? 5) * 3_600_000).toISOString(),
      base_token_price_usd: p.price ?? '0.01',
      reserve_in_usd: p.reserve === undefined ? '50000' : p.reserve,
      price_change_percentage: { m5: '1', h1: p.chg1h === undefined ? '25' : p.chg1h, h6: '40', h24: '80' },
      transactions: { h1: { buys: 300, sells: 200, buyers: p.buyers === undefined ? 120 : p.buyers, sellers: p.sellers ?? 80 } },
      volume_usd: { h1: '20000', h24: '300000' },
    },
    relationships: { base_token: { data: { id: `${p.network ?? 'solana'}_${p.mint}`, type: 'token' } }, dex: { data: { id: 'raydium', type: 'dex' } } },
  };
}
const body = (ps: P[]) => ({
  data: ps.map(item),
  included: ps.map((p) => ({ id: `solana_${p.mint}`, type: 'token', attributes: { symbol: 'S' + p.mint.slice(0, 2), name: 'N', image_url: 'https://assets.geckoterminal.com/x.png' } })),
});

test('config dsc-v1 loads, weights sum to 1, has a changelog and a sha', () => {
  assert.equal(cfg.version, 'dsc-v1');
  assert.equal(cfg.status, 'shadow');
  assert.match(sha256, /^[0-9a-f]{64}$/);
  assert.ok(cfg.changelog[0].startsWith('dsc-v1'));
});

test('parseCandidateList: Solana only, bad ids dropped, duplicate mint keeps the deeper pool and first rank', () => {
  const l = parseCandidateList(
    body([
      { pool: M('a'), mint: M('A'), reserve: '20000' },
      { pool: M('b'), mint: M('B'), network: 'eth' },
      { pool: 'bad', mint: M('C') },
      { pool: M('d'), mint: M('A'), reserve: '90000' },
      { pool: M('e'), mint: M('E') },
    ]),
    'trend-1h',
    '2026-12-05T12:00:00Z',
  );
  assert.deepEqual(l.map((c) => c.mint), [M('A'), M('E')]);
  assert.equal(l[0].pool.address, M('d'));
  assert.equal(l[0].pool.dexId, 'raydium');
  assert.deepEqual(l[1].sources, [{ tag: 'trend-1h', rank: 2 }]);
  assert.deepEqual(parseCandidateList({ nope: 1 }, 't', 'x'), []);
});

test('mergeCandidates: same-pool rule (largest reserve) and every source kept', () => {
  const a = parseCandidateList(body([{ pool: M('a'), mint: M('A'), reserve: '20000' }]), 'trend-5m', 'x');
  const b = parseCandidateList(body([{ pool: M('z'), mint: M('Z') }, { pool: M('b'), mint: M('A'), reserve: '80000' }]), 'mf-runners-1h', 'x');
  const m = mergeCandidates([a, b]);
  const A = m.find((c) => c.mint === M('A'))!;
  assert.equal(A.pool.address, M('b'));
  assert.deepEqual(A.sources, [{ tag: 'trend-5m', rank: 1 }, { tag: 'mf-runners-1h', rank: 2 }]);
  assert.equal(m.length, 2);
});

test('prerank gates: thin, quiet, too young, overextended and missing data all fail with a reason', () => {
  const c = (p: Partial<P>) => parseCandidateList(body([{ pool: M('a'), mint: M('A'), ...p }]), 't', 'x')[0];
  assert.equal(prerank(c({}), cfg, NOW).pass, true);
  assert.deepEqual(prerank(c({ reserve: '5000' }), cfg, NOW).gateFails, ['reserve under $10,000']);
  assert.deepEqual(prerank(c({ buyers: 10, sellers: 5 }), cfg, NOW).gateFails, ['fewer than 30 traders in 1h']);
  assert.deepEqual(prerank(c({ createdH: 0.1 }), cfg, NOW).gateFails, ['pool younger than 10 min']);
  assert.deepEqual(prerank(c({ chg1h: '450' }), cfg, NOW).gateFails, ['up 400%+ in 1h']);
  assert.deepEqual(prerank(c({ buyers: 1980, sellers: 20 }), cfg, NOW).gateFails, ['99% of 1h traders only bought (bot pattern)']);
  assert.equal(prerank(c({ buyers: 85, sellers: 5 }), cfg, NOW).pass, true, 'under 100 traders the one-sided gate does not apply');
  const miss = prerank(c({ reserve: null, buyers: null, createdH: null }), cfg, NOW);
  assert.deepEqual(miss.gateFails, ['no reserve reported', 'no 1h trader counts', 'no pool age']);
  // Only momentum (weight 0.2) had data: completeness 20, score from it alone.
  assert.equal(miss.completeness, 20);
  assert.equal(miss.score, 100);
});

test('prerank score: parts are bounded, weights renormalise, momentum peaks between +10% and +60%', () => {
  assert.equal(momentumPart(-30, 400), 0);
  assert.equal(momentumPart(10, 400), 1);
  assert.equal(momentumPart(60, 400), 1);
  assert.equal(momentumPart(400, 400), 0);
  assert.ok(momentumPart(200, 400) > 0 && momentumPart(200, 400) < 1);
  assert.equal(buyPressurePart(0.45, 0.9), 0);
  assert.equal(buyPressurePart(0.7, 0.9), 1);
  assert.equal(buyPressurePart(0.9, 0.9), 0);
  assert.ok(buyPressurePart(0.8, 0.9) > 0.4 && buyPressurePart(0.8, 0.9) < 0.6);
  const c = parseCandidateList(body([{ pool: M('a'), mint: M('A'), reserve: '1000000', buyers: 2100, sellers: 900, chg1h: '30', createdH: 2 }]), 't', 'x')[0];
  const r = prerank(c, cfg, NOW);
  assert.equal(r.completeness, 100);
  // activity 3,000 traders -> 1; buy share 0.7 -> 1; depth 1M -> 1; momentum 1; fresh 1.
  assert.equal(r.score, 100);
  for (const v of Object.values(r.parts)) assert.ok(v !== null && v >= 0 && v <= 1);
});

test('rankUniverse: only passing tokens, best score first, at most cfg.picks', () => {
  const ps: P[] = 'ABCDEFGHJK'.split('').map((ch, i) => ({ pool: M(ch.toLowerCase()), mint: M(ch), buyers: 40 + i * 50, sellers: Math.round((40 + i * 50) * 0.43) }));
  ps.push({ pool: M('x'), mint: M('X'), reserve: '100' });
  const { ranked, picks } = rankUniverse(parseCandidateList(body(ps), 't', 'x'), cfg, NOW);
  assert.equal(ranked.length, 10);
  assert.equal(picks.length, cfg.picks);
  assert.equal(picks[0].candidate.mint, M('K'));
  for (let i = 1; i < ranked.length; i++) assert.ok(ranked[i - 1].rank.score! >= ranked[i].rank.score!);
});

test('netReturnPct pays impact and fees on both legs', () => {
  const e = { mint: 'm', pool: 'p', symbol: null, priceUsd: 1, reserveUsd: 1_000_000, score: null };
  const flat = netReturnPct(e, 1, 1_000_000)!;
  // $100 into $1M: about 0.02% impact each way, 0.35% fee each way.
  assert.ok(flat < -0.7 && flat > -0.8, String(flat));
  const thin = netReturnPct({ ...e, reserveUsd: 10_000 }, 1, 10_000)!;
  assert.ok(thin < -4 && thin > -5, String(thin));
  assert.equal(netReturnPct({ ...e, priceUsd: null }, 1, 1), null);
});

function row(cycleAt: string, entries: { mint: string; pool: string; price: number }[]): ShadowRow {
  const b = entries.map((e) => ({ mint: e.mint, pool: e.pool, symbol: null, priceUsd: e.price, reserveUsd: 100_000, score: 50 }));
  return { v: 1, cycleAt, config: 'dsc-v1', configSha256: sha256, universe: 10, passed: 5, lists: [], baskets: { d2: b, gtH1: [], live: [] } };
}

test('dueMarks: only past the horizon and inside its grace, never twice', () => {
  const r = row('2026-12-05T10:00:00Z', [{ mint: 'A', pool: 'pa', price: 1 }]);
  assert.deepEqual(dueMarks([r], [], Date.parse('2026-12-05T10:59:00Z')), []);
  assert.deepEqual(dueMarks([r], [], Date.parse('2026-12-05T11:10:00Z')), [{ cycleAt: r.cycleAt, pool: 'pa', horizonH: 1 }]);
  assert.deepEqual(dueMarks([r], [], Date.parse('2026-12-05T11:40:00Z')), []); // grace 30 min passed
  const m: Mark = { cycleAt: r.cycleAt, pool: 'pa', horizonH: 1, at: 'x', priceUsd: 1, reserveUsd: 1 };
  assert.deepEqual(dueMarks([r], [m], Date.parse('2026-12-05T11:10:00Z')), []);
});

test('evaluateShadow: rug exits at the rug mark, run counted, 24h cooldown, time split, too early under 30', () => {
  const rows: ShadowRow[] = [];
  const marks: Mark[] = [];
  const mk = (cycleAt: string, pool: string, h: 1 | 6 | 24, price: number, reserve = 100_000): Mark => ({ cycleAt, pool, horizonH: h, at: 'x', priceUsd: price, reserveUsd: reserve });
  // Cycle 1: A rugs at 1h (price 0.1), B runs to 2.5x at 6h.
  const c1 = '2026-12-01T00:00:00Z';
  rows.push(row(c1, [{ mint: 'A', pool: 'pa', price: 1 }, { mint: 'B', pool: 'pb', price: 1 }]));
  marks.push(mk(c1, 'pa', 1, 0.1, 5_000), mk(c1, 'pa', 6, 0.5), mk(c1, 'pa', 24, 0.5));
  marks.push(mk(c1, 'pb', 1, 1.2), mk(c1, 'pb', 6, 2.5), mk(c1, 'pb', 24, 1.5));
  // Cycle 2, 1h later: A again (cooldown, not counted).
  const c2 = '2026-12-01T01:00:00Z';
  rows.push(row(c2, [{ mint: 'A', pool: 'pa', price: 1 }]));
  // Cycles 3 and 4: test half, C flat.
  const c3 = '2026-12-02T00:00:00Z';
  const c4 = '2026-12-02T01:00:00Z';
  rows.push(row(c3, [{ mint: 'C', pool: 'pc', price: 1 }]));
  rows.push(row(c4, [{ mint: 'D', pool: 'pd', price: 1 }]));
  marks.push(mk(c3, 'pc', 1, 1), mk(c3, 'pc', 6, 1), mk(c3, 'pc', 24, 1));
  const rep = evaluateShadow(rows, marks, Date.parse('2026-12-04T00:00:00Z'));
  assert.equal(rep.cycles, 4);
  assert.equal(rep.splitAt, c3);
  const t = rep.tuning.d2;
  assert.equal(t.entries, 2);
  assert.equal(t.horizons['24h'].n, 2);
  assert.equal(t.horizons['24h'].rug.k, 1);
  assert.equal(t.horizons['6h'].run.k, 1);
  assert.equal(t.horizons['24h'].run.k, 1);
  // A exits at the rug mark (0.1 of entry), not at the later 0.5.
  assert.ok(t.horizons['24h'].medianNetPct! < 0);
  assert.equal(t.horizons['24h'].tooEarly, true);
  assert.equal(t.horizons['24h'].rug.lo !== null, true);
  // Test half: C resolved, D has no marks -> missing.
  assert.equal(rep.test.d2.horizons['24h'].n, 1);
  assert.equal(rep.test.d2.horizons['24h'].missing, 1);
});

test('runDiscoveryShadow: logs three baskets, reuses trending bodies, skips megafilter on Demo, takes due marks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-'));
  const calls: string[] = [];
  const lists: Record<string, P[]> = {
    '5m': [{ pool: M('a'), mint: M('A') }],
    '1h': [{ pool: M('b'), mint: M('B'), buyers: 400 }, { pool: M('c'), mint: M('C'), reserve: '3000' }],
    '6h': [{ pool: M('d'), mint: M('D') }],
    '24h': [{ pool: M('e'), mint: M('E') }],
  };
  const client = {
    tier: 'pro' as const,
    get: async (p: string, q?: Record<string, string>): Promise<unknown> => {
      calls.push(p + (q?.duration ? `?${q.duration}` : ''));
      if (p.includes('/pools/multi/')) return { data: p.split('/multi/')[1].split(',').map((pool) => item({ pool, mint: M('Q'), price: '0.02' })) };
      if (p.endsWith('/megafilter')) return body([{ pool: M('f'), mint: M('F'), buyers: 900 }]);
      return body(lists[q!.duration]);
    },
  };
  const bodies = new Map<string, unknown>([['5m', body(lists['5m'])]]);
  const live = [{ mint: M('G'), pool: M('g'), symbol: 'G', opportunity: 70, confidence: 80 }, { mint: M('H'), pool: M('h'), symbol: 'H', opportunity: 90, confidence: 40 }];
  const r = await runDiscoveryShadow(client, dir, NOW, { cfg, configSha256: sha256, live, bodies });
  assert.ok(!calls.includes('/onchain/networks/solana/trending_pools?5m'));
  assert.equal(calls.filter((c) => c.endsWith('/megafilter')).length, 2);
  assert.equal(r.universe, 6);
  const rows = readShadowRows(dir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].config, 'dsc-v1');
  assert.deepEqual(rows[0].baskets.gtH1.map((e) => e.mint), [M('B'), M('C')]); // GeckoTerminal order, gates not applied
  assert.equal(rows[0].baskets.d2.some((e) => e.mint === M('C')), false); // thin pool fails the gate
  assert.deepEqual(rows[0].baskets.live.map((e) => e.mint), [M('G')]); // confidence 40 left out
  assert.equal(rows[0].baskets.live[0].priceUsd, 0.02);
  const latest = JSON.parse(fs.readFileSync(path.join(dir, 'discovery', 'shadow', 'latest.json'), 'utf8'));
  assert.equal(latest.config, 'dsc-v1');
  assert.ok(latest.tokens.every((t: { completeness: number }) => t.completeness >= 0));

  // One hour later: marks taken for every basket pool; Demo skips megafilter.
  calls.length = 0;
  const demo = { ...client, tier: 'demo' as const };
  const r2 = await runDiscoveryShadow(demo, dir, NOW + 3_600_000 + 60_000, { cfg, configSha256: sha256, live: [] });
  assert.equal(calls.filter((c) => c.endsWith('/megafilter')).length, 0);
  assert.ok(r2.skipped.some((s) => s.startsWith('megafilter')));
  const nPools = new Set(Object.values(rows[0].baskets).flat().map((e) => e.pool)).size;
  assert.equal(r2.marks, nPools);
  assert.ok(readMarks(dir).every((m) => m.horizonH === 1 && m.priceUsd === 0.02));
});

test('copycats: a symbol shared in the universe stays only with the deepest token; the rest fail a gate', () => {
  const l = parseCandidateList(
    body([
      { pool: M('a'), mint: M('A'), reserve: '30000' },
      { pool: M('b'), mint: M('B'), reserve: '90000' },
      { pool: M('c'), mint: M('C'), reserve: '50000' },
    ]),
    't',
    'x',
  );
  l[0].symbol = 'qc';
  l[1].symbol = 'QC ';
  l[2].symbol = 'OTHER';
  const c = copycats(l);
  assert.deepEqual([...c.entries()], [[M('A'), 'QC']]);
  const { ranked, all } = rankUniverse(l, cfg, NOW);
  assert.deepEqual(ranked.map((r) => r.candidate.mint).sort(), [M('B'), M('C')].sort());
  assert.deepEqual(all.find((r) => r.candidate.mint === M('A'))!.rank.gateFails, ['a deeper token also uses the symbol QC']);
});

test('runDiscoveryShadow: radar p4-v1 flags form their own basket, priced in the same pools/multi call as live', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-p4-'));
  const multi: string[] = [];
  const client = {
    tier: 'demo' as const,
    get: async (p: string, q?: Record<string, string>): Promise<unknown> => {
      if (p.includes('/pools/multi/')) {
        multi.push(p);
        return { data: p.split('/multi/')[1].split(',').map((pool) => item({ pool, mint: M('Q'), price: '0.03' })) };
      }
      return body(q?.duration === '1h' ? [{ pool: M('b'), mint: M('B') }] : []);
    },
  };
  const live = [{ mint: M('G'), pool: M('g'), symbol: 'G', opportunity: 70, confidence: 80 }];
  const p4 = [{ mint: M('K'), pool: M('k'), symbol: 'K', opportunity: 66 }, { mint: M('G'), pool: M('g'), symbol: 'G', opportunity: 70 }];
  await runDiscoveryShadow(client, dir, NOW, { cfg, configSha256: sha256, live, p4 });
  assert.equal(multi.length, 1);
  const row = readShadowRows(dir)[0];
  assert.deepEqual(row.baskets.p4?.map((e) => e.mint), [M('K'), M('G')]);
  assert.equal(row.baskets.p4?.[0].priceUsd, 0.03);
  // A report over rows without a p4 basket still works (0 entries).
  const rep = evaluateShadow([{ ...row, baskets: { d2: row.baskets.d2, gtH1: row.baskets.gtH1, live: row.baskets.live } }], [], NOW);
  assert.equal(rep.test.p4.entries + rep.tuning.p4.entries, 0);
});
