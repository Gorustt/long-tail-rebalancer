import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRun, CallResult, pickTrending, RadarRow, runHash, runMemo, runRefs, uncitedNumbers, fmtUsd, fmtPct } from '../src/intelligence/guardian-run';
import { loadP4Config } from '../src/intelligence/radar-p4';

const AT = '2026-12-05T16:00:00.000Z';
const MINT = 'Mint1111111111111111111111111111111111pump';
const POOL = 'Pqqq111111111111111111111111111111111111111';
const farmCfg = loadP4Config().cfg.funnel.safety.farm!;

const ok = (p: string, body: unknown, query: Record<string, string> = {}): CallResult => ({ path: p, query, status: 200, ms: 180, at: AT, body, error: null });
const fail = (p: string): CallResult => ({ path: p, query: {}, status: 500, ms: 90, at: AT, body: null, error: 'HTTP 500' });

const trendingBody = {
  data: [
    { attributes: { address: 'Other1111111111111111111111111111111111111', name: 'SOL / USDC' }, relationships: { base_token: { data: { id: 'solana_So11111111111111111111111111111111111111112' } } } },
    { attributes: { address: POOL, name: 'GRD / SOL' }, relationships: { base_token: { data: { id: `solana_${MINT}` } } } },
  ],
};
const poolBody = (fdv = '2400000', reserve = '310000', created = '2026-12-04T10:00:00Z') => ({
  data: {
    attributes: {
      base_token_price_usd: '0.0024',
      price_change_percentage: { h1: '3.2', h24: '-12.5' },
      reserve_in_usd: reserve,
      fdv_usd: fdv,
      volume_usd: { h24: '1520000' },
      transactions: { h24: { buyers: 5400 } },
      pool_created_at: created,
    },
  },
});
const infoBody = { data: { attributes: { mint_authority: 'no', freeze_authority: 'no', holders: { count: 6100, distribution_percentage: { top_10: '22.7' } }, developer_holding_percentage: '0.4' } } };
const B58 = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const holdersBody = (farm: boolean) => ({
  data: {
    attributes: {
      holders: [
        { address: POOL, label: 'LP', percentage: farm ? '0.19' : '14.2' },
        ...Array.from({ length: 39 }, (_, i) => ({ address: 'w'.repeat(41) + B58[i % 24] + 'abc'[Math.floor(i / 24)], percentage: farm ? '0.0499' : String(Math.round(4000 / (i + 2)) / 1000) })),
      ],
    },
  },
});
const tradesBody = { data: Array.from({ length: 10 }, (_, i) => ({ attributes: { kind: i < 6 ? 'buy' : 'sell', tx_from_address: 'trader' + (i % 7) } })) };

const row = (over: Partial<RadarRow> = {}): RadarRow => ({
  mint: MINT,
  symbol: 'GRD',
  name: 'Guard',
  pool: POOL,
  imageUrl: null,
  safety: 81.3,
  safetyConfidence: 78.3,
  opportunity: 45.2,
  opportunityConfidence: 100,
  lowConfidence: false,
  dangers: [],
  presets: { balanced: { verdict: 'fail', reason: 'Opportunity 45.2 (confidence 100) < 60', failedOn: 'opportunity' } },
  ...over,
});

function build(over: Partial<RadarRow> = {}, o: { farm?: boolean; pool?: CallResult; holders?: CallResult; trades?: CallResult; info?: CallResult } = {}) {
  return buildRun({
    recordedAt: AT,
    row: row(over),
    radarAt: '2026-12-05T15:45:00.000Z',
    radarRules: 'p3-v1',
    mins: { safetyMin: 70, opportunityMin: 60 },
    farm: { version: 'p4-v3', cfg: farmCfg },
    trending: ok('/onchain/networks/solana/trending_pools', trendingBody),
    rank: 2,
    pool: o.pool ?? ok(`/onchain/networks/solana/pools/${POOL}`, poolBody()),
    info: o.info ?? ok(`/onchain/networks/solana/tokens/${MINT}/info`, infoBody),
    holders: o.holders ?? ok(`/onchain/networks/solana/tokens/${MINT}/top_holders`, holdersBody(!!o.farm), { holders: '40' }),
    trades: o.trades ?? ok(`/onchain/networks/solana/pools/${POOL}/trades`, tradesBody),
  });
}

test('pickTrending: the first trending pool Guardian scored this cycle, with its 1-based rank', () => {
  assert.deepEqual(pickTrending(trendingBody, [row()]), { rank: 2, mint: MINT, pool: POOL, symbol: 'GRD' });
  assert.equal(pickTrending(trendingBody, []), null);
  assert.equal(pickTrending(null, [row()]), null);
});

test('a run cites every number: no digit in plain text, every reference resolves to a call field', () => {
  for (const r of [build(), build({}, { farm: true }), build({ lowConfidence: true }), build({ dangers: [{ kind: 'mint', text: 'Mint authority still active' }] })]) {
    assert.deepEqual(uncitedNumbers(r), [], JSON.stringify(uncitedNumbers(r)));
    const refs = runRefs(r);
    assert.ok(refs.length >= 10);
    assert.deepEqual(refs.filter((x) => !x.ok), []);
    // Each CoinGecko field shows the value its raw response gave.
    for (const c of r.calls.filter((c) => c.source === 'coingecko')) {
      assert.match(c.path, /^\/onchain\//);
      assert.equal(c.status, 200);
      for (const f of c.fields) assert.ok(f.raw !== null && f.path.length > 0, f.key);
    }
  }
});

test('fields keep the raw response value and format it for display', () => {
  const r = build();
  const f = (id: string, key: string) => r.calls.find((c) => c.id === id)!.fields.find((x) => x.key === key)!;
  assert.deepEqual([f('pool', 'reserve').raw, f('pool', 'reserve').display], ['310000', '$310.0K']);
  assert.deepEqual([f('pool', 'chg24h').raw, f('pool', 'chg24h').display], ['-12.5', '−12.5%']);
  assert.deepEqual([f('info', 'mintAuth').raw, f('info', 'mintAuth').display], ['no', 'revoked']);
  assert.equal(f('info', 'top10').display, '22.7%');
  assert.equal(f('pool', 'age').display, '30h');
  assert.deepEqual([f('trades', 'buys').raw, f('trades', 'sells').raw, f('trades', 'wallets').raw], [6, 4, 7]);
  assert.equal(f('trending', 'rank').display, '#2');
  assert.equal(f('trending', 'symbol').display, 'GRD');
  const g = r.calls.find((c) => c.id === 'guardian')!;
  assert.equal(g.source, 'guardian');
  assert.match(g.summary, /not CoinGecko fields/);
  assert.equal(fmtUsd(1_520_000), '$1.52M');
  assert.equal(fmtPct(3.2, true), '+3.2%');
});

test('verdict word maps Guardian outputs: skip, worth watching, risky, not enough data, avoid', () => {
  assert.equal(build().verdict.word, 'Skip for now');
  assert.equal(build({ presets: { balanced: { verdict: 'pass', reason: 'passes' } } }).verdict.word, 'Worth watching');
  assert.equal(build({ presets: { balanced: { verdict: 'fail', reason: 'Safety 60 < 70', failedOn: 'safety' } } }).verdict.word, 'Risky');
  assert.equal(build({ lowConfidence: true }).verdict.word, 'Not enough data');
  const d = build({ dangers: [{ kind: 'freeze', text: 'Freeze authority still active' }] });
  assert.equal(d.verdict.word, 'Avoid');
  assert.deepEqual(d.verdict.reason[1], { ref: 'guardian.danger' });
});

test('farm checks (p4-v3, in test): 39 equal balances and a thin pool give Avoid even when the preset passes', () => {
  const r = build({ presets: { balanced: { verdict: 'pass', reason: 'passes' } } }, { farm: true, pool: ok(`/onchain/networks/solana/pools/${POOL}`, poolBody('280000000', '1040000', '2026-12-05T04:00:00Z')) });
  assert.equal(r.verdict.word, 'Avoid');
  assert.match(r.steps.find((s) => s.call === 'holders')!.brief.join('|'), /too little to sell into/);
  // The thin-pool check is for pools under a day old (old tokens spread liquidity over many pools).
  const old = build({ presets: { balanced: { verdict: 'pass', reason: 'passes' } } }, { pool: ok(`/onchain/networks/solana/pools/${POOL}`, poolBody('280000000', '1040000')), holders: ok('/h', { data: { attributes: { holders: [{ address: POOL, label: 'LP', percentage: '0.5' }, ...holdersBody(false).data.attributes.holders.slice(1)] } } }) });
  assert.equal(old.verdict.word, 'Worth watching');
  const h = r.calls.find((c) => c.id === 'holders')!;
  assert.equal(h.fields.find((f) => f.key === 'equal')!.raw, 39);
  assert.equal(h.fields.find((f) => f.key === 'poolShare')!.raw, 0.19);
  assert.match(r.steps.find((s) => s.call === 'holders')!.brief.join('|'), /bot farm/);
  assert.equal(r.rules.farm, 'p4-v3 (in test)');
  // An ordinary tail is not a farm.
  assert.match(build().steps.find((s) => s.call === 'holders')!.brief.join('|'), /different, real people/);
});

test('a failed call is shown as failed, with no invented values', () => {
  const r = build({}, { holders: fail(`/onchain/networks/solana/tokens/${MINT}/top_holders`), trades: fail(`/onchain/networks/solana/pools/${POOL}/trades`) });
  const h = r.calls.find((c) => c.id === 'holders')!;
  assert.deepEqual([h.status, h.error, h.fields.length], [500, 'HTTP 500', 0]);
  assert.match(r.steps.find((s) => s.call === 'holders')!.brief.join(''), /could not run/);
  assert.match(r.steps.find((s) => s.call === 'trades')!.brief.join(''), /could not run/);
  assert.deepEqual(uncitedNumbers(r), []);
  assert.deepEqual(runRefs(r).filter((x) => !x.ok), []);
});

test('the run hash covers the run and leaves out the hash and the memo', () => {
  const r = build();
  assert.match(r.sha256, /^[0-9a-f]{64}$/);
  assert.equal(runHash({ ...r, memo: { tx: 'x', at: AT } }), r.sha256);
  assert.notEqual(runHash({ ...r, verdict: { ...r.verdict, word: 'Avoid' } }), r.sha256);
  assert.equal(runMemo(r), `guardian-run|v1:${r.sha256}`);
});

test('Not enough data names the weaker score and how much of it could run, as a cited number', () => {
  const r = build({ lowConfidence: true, safetyConfidence: 38, opportunityConfidence: 90 });
  assert.equal(r.verdict.word, 'Not enough data');
  assert.deepEqual(r.verdict.reason[1], { ref: 'guardian.safetyConf' });
  assert.match(r.verdict.reason.filter((p) => typeof p === 'string').join(''), /safety checks could run, so Guardian won't guess/);
  assert.equal(r.calls.find((c) => c.id === 'guardian')!.fields.find((f) => f.key === 'safetyConf')!.display, '38%');
  assert.deepEqual(uncitedNumbers(r), []);
  const o = build({ lowConfidence: true, safetyConfidence: 90, opportunityConfidence: 20 });
  assert.deepEqual(o.verdict.reason[1], { ref: 'guardian.oppConf' });
});
