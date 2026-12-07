// Guardian's on-demand check in the Worker must be the radar's locked rules, not a look-alike:
// the same functions give the same answers on the same inputs, and the config copy matches config/radar.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

declare const require: (p: string) => any;
const req = require;
const load = new Function('u', 'return import(u)') as (u: string) => Promise<any>;
const dist = (p: string) => req(path.join(process.cwd(), 'dist', p));

test('shield: the Worker config copy matches config/radar.json', async () => {
  const sh = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'shield.mjs')).href);
  const file = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config', 'radar.json'), 'utf8'));
  const C = sh.RADAR_CFG;
  assert.equal(C.version, file.version);
  assert.deepEqual(C.safety.penalties, file.safety.penalties);
  assert.deepEqual(C.safety.thresholds, file.safety.thresholds);
  assert.deepEqual([...C.safety.dangerSignals].sort(), [...file.safety.dangerSignals].sort());
  assert.deepEqual(C.opportunity.weights, file.opportunity.weights);
  assert.deepEqual(C.opportunity.fade, file.opportunity.fade);
  assert.equal(C.opportunity.youngMaxAgeHours, file.opportunity.youngMaxAgeHours);
  for (const k of ['safe', 'balanced', 'degen']) {
    assert.equal(C.presets[k].safetyMin, file.presets[k].safetyMin);
    assert.equal(C.presets[k].opportunityMin, file.presets[k].opportunityMin);
  }
  const ss = dist('src/intelligence/safety-screen.js');
  const screen = file.safetyScreen ?? ss.DEFAULT_SAFETY_SCREEN;
  const { comment: _c, ...screenVals } = JSON.parse(JSON.stringify(screen));
  assert.deepEqual(C.safetyScreen, screenVals);
});

test('shield: same answers as the engine on many inputs', async () => {
  const sh = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'shield.mjs')).href);
  const rs = dist('src/intelligence/radar-scores.js');
  const ss = dist('src/intelligence/safety-screen.js');
  const rt = dist('src/chat/radar-tools.js');
  const cfg = rs.parseRadarConfig(JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config', 'radar.json'), 'utf8')));
  const screenCfg = cfg.safetyScreen ?? ss.DEFAULT_SAFETY_SCREEN;
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
  for (let i = 0; i < 600; i++) {
    const s: any = {
      mintAuthorityActive: pick([true, false, null]),
      freezeAuthorityActive: pick([true, false, null]),
      totalReserveUsd: pick([null, 500, 9999, 10000, 45000, 2e6]),
      topHolderPctExclPoolBurn: pick([null, 3, 15, 15.1, 25, 26, 30, 31, 60]),
      top10Pct: pick([null, 20, 50, 50.5, 80]),
      lpCreatorHeldUnlocked: pick([true, false, null]),
    };
    const ebc = pick([undefined, null, 30, 61]);
    if (ebc !== undefined) s.earlyBuyerConcentrationPct = ebc;
    const ctx = {
      phase: pick(['bonding-curve', 'other']), ageHours: pick([null, 0.5, 12, 30, 400]),
      holderCount: pick([null, 50, 299, 300, 70000]), liquidityUsd: pick([null, 5000, 20000, 60000]),
      honeypot: pick(['yes', 'no', null]), devHoldingPct: pick([null, 2, 11]),
    };
    const a = sh.applySafetyScreen(sh.scoreSafety(s), ctx);
    const b = ss.applySafetyScreen(rs.scoreSafety(s, cfg), ctx, screenCfg);
    assert.equal(a.score, b.score, `safety ${i}`);
    assert.equal(a.confidence, b.confidence, `safety conf ${i}`);
    assert.deepEqual(a.dangers, b.dangers, `dangers ${i}`);
    const o: any = {
      ageHours: pick([null, 0.2, 20, 167, 400]), holderGrowthPct: pick([null, -10, 0, 7, 30]),
      uniqueBuyers: pick([null, 5, 40, 200]), volumeTrendPct: null, txTrendPct: null,
      buySellRatio: pick([null, 0.2, 0.5, 0.8]), liquidityTrendPct: null, trending: pick([null, true, false]),
      volumeDownPolls: 0, priceVsPeakPct: null, liquidityVsPeakPct: null, holderDeclining: false,
    };
    const x = sh.scoreOpportunity(o);
    const y = rs.scoreOpportunity(o, cfg);
    assert.equal(x.score, y.score, `upside ${i}`);
    assert.equal(x.confidence, y.confidence, `upside conf ${i}`);
    const pa = sh.presetVerdicts(a, x);
    const pb = rt.presetVerdicts(b, y, cfg);
    for (const k of ['safe', 'balanced', 'degen']) assert.equal(pa[k].verdict, pb[k].verdict, `preset ${k} ${i}`);
  }
});

test('shield: a live token check reads the same inputs the radar uses', async () => {
  const sh = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'shield.mjs')).href);
  const r = { liq: 1050000, ageH: 17000, holders: { count: 68850, chg7d: 0.4, top: 3.1, top10: 27.5, bonding: false } };
  const raw = {
    info: { data: { attributes: { mint_authority: 'no', freeze_authority: 'no', is_honeypot: 'no' } } },
    pool: { data: { attributes: { locked_liquidity_percentage: 100 } } },
    token: { included: [{ type: 'pool', attributes: { address: 'P', reserve_in_usd: '1590000' } }] },
    topHolders: { data: { attributes: { holders: [{ address: 'P', percentage: '40' }, { address: 'A', percentage: '5.8' }, { address: 'B', percentage: '3' }] } } },
  };
  const trades = { data: [{ attributes: { kind: 'buy', tx_from_address: 'a' } }, { attributes: { kind: 'buy', tx_from_address: 'b' } }, { attributes: { kind: 'sell', tx_from_address: 'c' } }] };
  const c = sh.shieldCheck(r, raw, trades, false);
  assert.equal(c.version, 'p3-v1');
  assert.equal(c.dangers.length, 0);
  assert.equal(c.safetyConfidence, 90); // 6 of 6 on-chain, 2 of 3 market (dev holding unknown)
  assert.ok(c.safety <= 86, 'confidence cap applies');
  assert.equal(c.opportunityConfidence, 65); // three trend inputs need an earlier cycle
  assert.equal(c.lowConfidence, false);
  // A live mint authority is a danger whatever else the token shows.
  const bad = sh.shieldCheck(r, { ...raw, info: { data: { attributes: { mint_authority: 'yes', freeze_authority: 'no' } } } }, trades, false);
  assert.deepEqual(bad.dangers, ['mintAuthorityActive']);
  assert.equal(sh.inTrending({ data: [{ relationships: { base_token: { data: { id: 'solana_X' } } } }] }, 'X'), true);
  assert.equal(sh.inTrending({ data: [] }, 'X'), null);
});

test('shield: the holder exclusions and the primary pool follow the engine', async () => {
  const sh = await load(pathToFileURL(path.join(process.cwd(), 'worker', 'shield.mjs')).href);
  const sf = dist('src/intelligence/safety.js');
  assert.deepEqual([...sh.HOLDER_EXCLUSIONS].sort(), [...sf.POOL_PROGRAM_HOLDER_EXCLUSIONS].sort());
  const raw = {
    token: { included: [{ type: 'pool', attributes: { address: 'P1', reserve_in_usd: '1000' } }, { type: 'pool', attributes: { address: 'P2', reserve_in_usd: '5000' } }] },
    topHolders: { data: { attributes: { holders: [
      { address: 'P1', percentage: '60' }, { address: '11111111111111111111111111111111', percentage: '10' },
      { address: 'V', label: 'Raydium LP', percentage: '9' }, { address: 'A', percentage: '8.5' }, { address: 'B', percentage: '2' },
    ] } } },
  };
  const ei = sh.engineInputs(raw);
  assert.equal(ei.primaryReserveUsd, 5000);
  assert.equal(ei.topHolderPct, 8.5);
  assert.equal(ei.top10Pct, 10.5);
});
