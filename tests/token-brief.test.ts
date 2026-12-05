import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTokenBrief, type BriefToken } from '../src/server/token-brief';
import { DEFAULT_RADAR_CONFIG } from '../src/intelligence/radar-scores';

const base = (over: Partial<BriefToken> = {}): BriefToken => ({
  mint: 'QiMint',
  symbol: 'QI',
  phase: 'migrated',
  graduationPct: null,
  priceUsd: 0.00329,
  volumeH24Usd: 1_210_000,
  liquidityUsd: 123_200,
  holders: 8_798,
  safety: 78,
  safetyConfidence: 70,
  opportunity: 67.8,
  opportunityConfidence: 90,
  trendingRank: 10,
  market: null,
  info: null,
  ageHours: 31,
  dangers: [],
  safetyReasons: ['Mint authority revoked', 'Freeze authority revoked', 'LP burned/locked (98%)'],
  notChecked: ['honeypot flag'],
  top10Pct: 24.2,
  top1Pct: 2.4,
  presets: {
    safe: { verdict: 'fail', failedOn: 'opportunity', reason: '' },
    balanced: { verdict: 'pass', reason: '' },
    degen: { verdict: 'pass', reason: '' },
  },
  safetyCaps: ['Capped at 78: only 70% of the checks ran'],
  ...over,
});

const peers = (n: number): BriefToken[] =>
  Array.from({ length: n }, (_, i) => base({ mint: `p${i}`, trendingRank: i + 1, liquidityUsd: 50_000 + i * 10_000, holders: 1_000 * (i + 1), safety: 60 + i }));

test('brief: every red, green and detail line names a source; numbers come from the token', () => {
  const b = buildTokenBrief(base(), peers(5), DEFAULT_RADAR_CONFIG);
  for (const l of [...b.reds, ...b.greens, ...b.details]) assert.ok(l.source.length > 0);
  assert.ok(b.greens.some((g) => g.text.includes('24.2%') && g.source === 'GeckoTerminal'));
  assert.ok(b.greens.some((g) => g.text.startsWith('Mint authority revoked') && g.source === 'Solana RPC'));
  assert.ok(b.details.some((d) => d.label === 'Liquidity' && d.value === '$123.2K'));
  assert.ok(b.greens.length <= 4 && b.reds.length <= 4);
});

test('brief: what would change it names the failed preset gap and the cap that would lift', () => {
  const b = buildTokenBrief(base(), [], DEFAULT_RADAR_CONFIG);
  assert.ok(b.changes.some((c) => c.startsWith('Safe wants an upside score of 70; it has 67.8')));
  assert.ok(b.changes.some((c) => c.includes('checks that could not run')));
});

test('brief: dangers come first among reds; honeypot and creator-held LP are red', () => {
  const b = buildTokenBrief(
    base({ dangers: ['mintAuthorityActive', 'lpCreatorHeldUnlocked'], safetyReasons: [], liquidityUsd: 8_000, top1Pct: 40 }),
    [],
    DEFAULT_RADAR_CONFIG,
  );
  assert.equal(b.reds[0].text.startsWith('Mint authority is active'), true);
  assert.ok(b.reds.some((r) => r.text.includes('not locked')));
  assert.ok(!b.greens.some((g) => g.text.startsWith('Mint authority revoked')));
});

test('brief: peers compare with the median of trending tokens and need at least 3', () => {
  assert.deepEqual(buildTokenBrief(base(), peers(2), DEFAULT_RADAR_CONFIG).peers, []);
  const b = buildTokenBrief(base(), peers(5), DEFAULT_RADAR_CONFIG);
  assert.ok(b.peers.some((p) => p === 'Money in the pool: $123.2K; a typical trending token has $70.0K'));
});

test('brief: watch levels come from the fade config and the token itself', () => {
  const b = buildTokenBrief(base(), [], DEFAULT_RADAR_CONFIG);
  assert.ok(b.watch.some((w) => w === 'Money in the pool drops 30%, under $86.2K'));
  assert.ok(b.watch.some((w) => w.includes('15%') && w.includes('2.4%')));
});

test('brief: missing data is listed under not checked, never filled in', () => {
  const b = buildTokenBrief(base({ top10Pct: null, holders: null, liquidityUsd: null }), [], DEFAULT_RADAR_CONFIG);
  assert.ok(b.notChecked.includes('top-10 holder share'));
  assert.ok(b.notChecked.some((n) => n.startsWith('CoinGecko token info')));
  assert.ok(!b.details.some((d) => d.label === 'Liquidity' || d.label === 'Holders'));
});

test('brief: GeckoTerminal pool lock answers the LP question, never "locked" and "not checked" together', () => {
  const t = base({ safetyReasons: ['Mint authority revoked'], notChecked: ['LP lock/burn state', 'honeypot flag'] });
  const page = { pool: { address: 'pool1', lockedLiquidityPct: 100, windows: null } } as unknown as Parameters<typeof buildTokenBrief>[3];
  const b = buildTokenBrief(t, [], DEFAULT_RADAR_CONFIG, page);
  assert.ok(b.greens.some((g) => /liquidity is locked/.test(g.text)));
  assert.ok(!b.notChecked.includes('LP lock/burn state'));
  assert.ok(b.notChecked.includes('honeypot flag'));
  const lock = b.details.find((d) => d.label === 'Liquidity lock');
  assert.ok(lock && lock.source === 'GeckoTerminal');
  // Without the GeckoTerminal figure the on-chain gap stays listed.
  const b2 = buildTokenBrief(t, [], DEFAULT_RADAR_CONFIG, null);
  assert.ok(b2.notChecked.includes('LP lock/burn state'));
});

test('brief: dev line and net buys come from CoinGecko fields; 0% never reads as "sold"', () => {
  const info = { fetchedAt: 't', gtScore: null, gtParts: null, gtVerified: null, holdersCount: null, top10Pct: null, devHoldingPct: 0,
    devAddress: 'DevW' + 'a'.repeat(36) + 'XyZ9', mintAuthority: null, freezeAuthority: null, honeypot: null, nsfw: null, hasSocials: false, categories: [], imageUrl: null };
  const market = { pool: 'P', chg5m: 1, chg1h: 2, chg24h: 3, buysM5: 3, sellsM5: 7, buysH1: 120, sellsH1: 20, buyersH1: 50, sellersH1: 10 };
  const b = buildTokenBrief(base({ info, market, devLaunchesSeen: 3 }), peers(5), DEFAULT_RADAR_CONFIG);
  const get = (l: string) => b.details.find((d) => d.label === l);
  assert.equal(get('Developer holds')?.value, '0% now (sold, or never bought)');
  assert.equal(get('Developer wallet')?.value, 'DevW…XyZ9');
  assert.equal(get('Launches by this wallet')?.value, '3 among the tokens Guardian read in 48h');
  assert.equal(get('Launches by this wallet')?.source, 'Guardian log');
  assert.equal(get('Net buys 5m / 1h')?.value, '−4 / +100 (buys minus sells)');
  const none = buildTokenBrief(base(), peers(5), DEFAULT_RADAR_CONFIG);
  assert.equal(none.details.find((d) => d.label === 'Launches by this wallet'), undefined);
  assert.equal(none.details.find((d) => d.label === 'Net buys 5m / 1h'), undefined);
});
