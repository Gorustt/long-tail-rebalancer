import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import * as fs from 'fs';
import { applyGuard, exchangeRecheck, GUARD_CONFIG_PATH, loadGuardConfig, radarRulesFrom, timingCheck, type GuardRow } from '../src/intelligence/entry-guard';
import { chgAt, finalStatus, laneOf } from '../scripts/guard-backtest';

const root = process.cwd();
const { cfg } = loadGuardConfig(path.join(root, GUARD_CONFIG_PATH));
const rules = radarRulesFrom(JSON.parse(fs.readFileSync(path.join(root, 'config', 'radar.json'), 'utf8')));
const BINANCE = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';

const passing = (mint: string, chg24h: number): GuardRow => ({
  mint,
  safety: 86,
  safetyConfidence: 90,
  opportunity: 66,
  opportunityConfidence: 100,
  dangers: [],
  market: { chg24h },
  presets: {
    safe: { verdict: 'fail', reason: 'Opportunity 66 (confidence 100) < 70', failedOn: 'opportunity' },
    balanced: { verdict: 'pass', reason: 'ok' },
    degen: { verdict: 'pass', reason: 'ok' },
  },
  brief: { reds: [{ text: 'Shallow liquidity $31.6K', source: 'GeckoTerminal' }] },
});

test('g1 config is versioned, has a changelog, and keeps the lines the site already used as its 24h cue', () => {
  assert.equal(cfg.version, 'g1-v1');
  assert.match(cfg.changelog[0], /^g1-v1 \(2026-12-06\)/);
  assert.equal(cfg.overextension.chg24hMinPct, 300);
  assert.equal(cfg.fallingKnife.chg24hMaxPct, -50);
  const text = fs.readFileSync(path.join(root, 'src', 'dashboard', 'site', 'text.js'), 'utf8');
  assert.match(text, /kind === 'chg24h'\) return v >= 300 \|\| v <= -50/);
  const lock = fs.readFileSync(path.join(root, 'src', 'scoreboard', 'rules-lock.ts'), 'utf8');
  assert.match(lock, /memoFor\('guard', g1\.cfg\.version, g1\.sha256\)/);
});

test('g1 timing: overextended and falling-knife tokens wait; others and unknown changes are left alone', () => {
  assert.equal(timingCheck({ mint: 'a', market: { chg24h: 753 } }, cfg)?.code, 'overextended');
  assert.equal(timingCheck({ mint: 'a', market: { chg24h: -58 } }, cfg)?.code, 'fallingKnife');
  assert.equal(timingCheck({ mint: 'a', market: { chg24h: 120 } }, cfg), null);
  assert.equal(timingCheck({ mint: 'a', market: null }, cfg), null);
  const fepe = passing('FEPE', 753);
  const jesus = passing('JESUS', -58);
  const calm = passing('CALM', 40);
  const n = applyGuard([fepe, jesus, calm], cfg, rules, {});
  assert.deepEqual(n, { overextended: 1, fallingKnife: 1, exchangeHolder: 0 });
  assert.equal(fepe.presets!.balanced.verdict, 'fail');
  assert.equal(fepe.presets!.balanced.failedOn, 'timing');
  assert.equal(fepe.presets!.safe.reason, 'Opportunity 66 (confidence 100) < 70', 'a failing preset is not touched');
  assert.equal(fepe.brief!.reds![0].text, 'Up 753% in 24h, too late to chase');
  assert.equal(jesus.brief!.reds![0].text, 'Down 58% in 24h, a falling knife: let it settle');
  assert.equal(fepe.safety, 86, 'Safety is never changed by the timing rules');
  assert.equal(calm.presets!.balanced.verdict, 'pass');
  assert.equal(calm.guard, undefined);
});

test('g1 exchange wallet: Binance left out like a pool, danger dropped, Safety recomputed with the locked penalties', () => {
  const act: GuardRow = {
    mint: 'ACT',
    safety: 40,
    safetyConfidence: 100,
    opportunity: 55,
    opportunityConfidence: 100,
    safetyRaw: { score: 40, confidence: 100 },
    safetyCaps: ['Capped at 90: no screen can prove a token safe'],
    safetyReasons: ['Mint authority revoked', 'Top holder 41.1% of supply (-40)', 'Top 10 holders 74.6% (-20)'],
    top1Pct: 41.07,
    top10Pct: 74.6,
    dangers: ['topHolderPctOver30'],
    market: { chg24h: 6 },
    presets: { safe: { verdict: 'fail', reason: 'Danger: topHolderPctOver30' }, balanced: { verdict: 'fail', reason: 'Danger: topHolderPctOver30' }, degen: { verdict: 'fail', reason: 'Danger: topHolderPctOver30' } },
  };
  const holders = [41.07, 13.84, 8.58, 2.94, 2, 1.5, 1.2, 1, 0.9, 0.8, 0.7].map((pct, i) => ({ address: i === 0 ? BINANCE : `w${i}`, pct }));
  const zerebro: GuardRow = { ...act, mint: 'ZEREBRO', dangers: ['topHolderPctOver30'], presets: { balanced: { verdict: 'fail', reason: 'Danger: topHolderPctOver30' } } };
  const n = applyGuard([act, zerebro], cfg, rules, { ACT: holders, ZEREBRO: holders.map((h, i) => (i === 0 ? { ...h, address: '42brAg' } : h)) });
  assert.equal(n.exchangeHolder, 1);
  assert.deepEqual(act.dangers, []);
  assert.equal(act.safety, 90, '40 + 60 refunded, then the 90 cap');
  assert.equal(act.presets!.balanced.verdict, 'fail');
  assert.equal(act.presets!.balanced.failedOn, 'opportunity');
  assert.equal(act.presets!.degen.verdict, 'pass');
  assert.match(act.safetyReasons![0], /Top holder is Binance's exchange wallet \(41\.1%\), left out like pools/);
  assert.ok(!act.safetyReasons!.some((r) => /^Top holder 41\.1% of supply/.test(r)));
  assert.deepEqual(zerebro.dangers, ['topHolderPctOver30'], 'an unlabelled top holder stays a danger');
  // Safety caps that never bit the first time still hold after the refund (live ACT, 6 Dec: 40 + 60 had shown 100).
  const live = exchangeRecheck({ ...act, safety: 40, safetyRaw: { score: 40, confidence: 83.3 }, safetyConfidence: 78.3, safetyCaps: [], dangers: ['topHolderPctOver30'] }, holders, cfg, rules);
  assert.equal(live?.safety, 81.3, '50 + 0.4 x 78.3, under the 90 ceiling');
  assert.deepEqual(live?.caps, ['Capped at 90: no screen can prove a token safe', 'Capped at 81.3: only 78% of the checks ran']);
  assert.equal(exchangeRecheck({ ...act, safetyConfidence: 100, safetyCaps: [], phase: 'bonding-curve', dangers: ['topHolderPctOver30'] }, holders, cfg, rules)?.safety, 65);
  assert.equal(exchangeRecheck({ ...act, safetyConfidence: 100, safetyCaps: [], ageHours: 3, dangers: ['topHolderPctOver30'] }, holders, cfg, rules)?.safety, 80);
  assert.ok(rules.caps && rules.caps.ceiling === 90, 'caps come from the locked radar screen config');
  // The next holder over the line keeps the danger.
  const big = exchangeRecheck({ ...act, dangers: ['topHolderPctOver30'] }, [{ address: BINANCE, pct: 40 }, { address: 'x', pct: 35 }], cfg, rules);
  assert.equal(big?.danger, true);
});

test('g1 backtest helpers: newest snapshot within 30 minutes, lanes, final outcome per flag', () => {
  const snaps = new Map([['M', [{ ms: 1000, chg24h: 500 }, { ms: 60_000, chg24h: 120 }]]]);
  assert.equal(chgAt(snaps, 'M', 61_000), 120);
  assert.equal(chgAt(snaps, 'M', 60_000 + 31 * 60_000), null);
  assert.equal(chgAt(snaps, 'X', 61_000), null);
  assert.equal(laneOf(500, cfg), 'overextended');
  assert.equal(laneOf(-60, cfg), 'fallingKnife');
  assert.equal(laneOf(10, cfg), 'kept');
  assert.equal(laneOf(null, cfg), 'notMeasured');
  const st = finalStatus([{ flagId: 'a', status: 'PENDING' }, { flagId: 'a', status: 'RUG' }, { flagId: 'a', status: 'EXPIRED' }, { flagId: 'b', status: 'EXPIRED' }]);
  assert.equal(st.get('a'), 'RUG');
  assert.equal(st.get('b'), 'EXPIRED');
});
