import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const T = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'text.js')) as {
  presetIn: (q: string, fallback: string | null) => string | null;
  dangerText: (code: string) => string;
  decisionAge: (ts: string, nowMs: number, maxMin?: number) => { min: number | null; stale: boolean };
  ageText: (min: number | null) => string;
  rowVerdict: (t: unknown, preset: string) => { word: string; cls: string; reason: string; gap?: string | null };
  presetGap: (v: unknown) => string | null;
  scoreBreakdown: (t: unknown) => { safety: { label: string; pts: number }[]; safetyCaps: string[]; safetyTotal: number | null; upside: { label: string; pts: number; why: string }[]; fade: number; upsideTotal: number | null };
  UPSIDE_WEIGHTS: Record<string, number>;
  scoreWords: (name: string, score: unknown, confidence: unknown) => string;
  lookAgain: (t: unknown, nowMs?: number) => string | null;
  lookalikes: (rows: unknown[]) => Record<string, { mint: string; name: string; others: number }>;
  netBuys: (m: unknown, w: string) => number | null;
  netBuysText: (m: unknown) => string | null;
  signedPct: (p: number | null) => string | null;
  flagCardText: (c: unknown) => { group: string; cls: string; atFlag: string; sixH: string; sixHCls: string; now: string; nowCls: string; nowLabel: string; nowAt: string | null };
  lifecycle: (t: unknown) => { stage: string; label: string; title: string };
  LIFECYCLE_STAGES: string[];
  funnelStatus: (mint: string, F: unknown) => { word: string; cls: string; reason: string } | null;
  demoPick: (tokens: unknown[], preset: string, genMs: number, cycleMs: number) => { main: { mint: string } | null; passes: boolean; danger: { mint: string } | null };
};

test('presetIn: "safe" as a word is not the Safe preset (judge review bug)', () => {
  assert.equal(T.presetIn('Is Jesus safe for the Balanced preset?', 'safe'), 'balanced');
  assert.equal(T.presetIn('Is WIF safe for the Degen preset?', 'balanced'), 'degen');
  assert.equal(T.presetIn('Is BONK safe for the Safe preset?', 'degen'), 'safe');
  assert.equal(T.presetIn('Is BONK safe?', 'degen'), 'degen');
  assert.equal(T.presetIn('Show Safe picks right now', null), 'safe');
  assert.equal(T.presetIn('Balanced picks right now', null), 'balanced');
  assert.equal(T.presetIn('Is it safe to buy?', null), null);
  assert.equal(T.presetIn('anything', 'nonsense'), 'balanced');
});

test('dangerText: plain words, never a raw identifier', () => {
  assert.equal(T.dangerText('mintAuthorityActive'), 'dev can still mint more');
  assert.equal(T.dangerText('freezeAuthorityActive'), 'wallets can be frozen');
  assert.equal(T.dangerText('someNewDanger'), 'some new danger');
  assert.ok(!/[A-Z]/.test(T.dangerText('lpCreatorHeldUnlocked')));
});

test('decisionAge: a decision over an hour old is history', () => {
  const now = Date.parse('2026-12-05T14:00:00Z');
  assert.deepEqual(T.decisionAge('2026-12-05T13:30:00Z', now), { min: 30, stale: false });
  const old = T.decisionAge('2026-12-04T21:58:00Z', now);
  assert.equal(old.stale, true);
  assert.equal(T.ageText(old.min), '16 h ago');
  assert.equal(T.decisionAge('not a date', now).stale, true);
  assert.equal(T.ageText(5), '5 min ago');
  assert.equal(T.ageText(3 * 1440), '3 days ago');
});

test('replayLabel: a flag under 50% confidence reads as Not enough data, never a plain flag', () => {
  const R = (T as unknown as { replayLabel: (f: unknown) => string }).replayLabel;
  assert.equal(R({ kind: 'block', safetyConfidence: 90 }), 'Blocked');
  assert.equal(R({ kind: 'flag', safetyConfidence: 42.9, opportunityConfidence: 80 }), 'Flagged on thin data: Not enough data');
  assert.equal(R({ kind: 'flag', safetyConfidence: 83.3, opportunityConfidence: 45 }), 'Flagged on thin data: Not enough data');
  assert.equal(R({ kind: 'flag', safetyConfidence: 83.3, opportunityConfidence: 75 }), 'Flagged');
});

test('rowVerdict: one word and one reason, danger first, then missing data, then the preset (GMGN study item 1)', () => {
  const pass = { safety: 80, opportunity: 70, safetyConfidence: 90, opportunityConfidence: 80, presets: { balanced: { verdict: 'pass' } }, brief: { greens: [{ text: 'Deep liquidity $300K' }], reds: [] } };
  assert.deepEqual(T.rowVerdict(pass, 'balanced'), { word: 'Pass', cls: 'allow', reason: 'Deep liquidity $300K' });
  const fail = { ...pass, presets: { balanced: { verdict: 'fail' } }, brief: { greens: [], reds: [{ text: 'Thin liquidity $3.5K' }] } };
  assert.deepEqual(T.rowVerdict(fail, 'balanced'), { word: 'Wait', cls: 'wait', reason: 'Thin liquidity $3.5K', gap: null });
  assert.equal(T.presetGap({ verdict: 'fail', reason: 'Opportunity 54.2 (confidence 80) < 60' }), 'Upside 54, needs 60');
  assert.equal(T.rowVerdict({ ...fail, presets: { safe: { verdict: 'fail' } }, brief: {} }, 'safe').reason, 'Scores under the Safe bar');
  const low = { ...pass, lowConfidence: true, safetyConfidence: 28.6, opportunityConfidence: 45, brief: { notChecked: ['top-10 holder share'] } };
  assert.deepEqual(T.rowVerdict(low, 'balanced'), { word: 'Not enough data', cls: 'unknown', reason: "Missing top-10 holder share, so Guardian won't guess" });
  const bad = { ...pass, dangers: ['mintAuthorityActive', 'topHolderPctOver30'] };
  assert.deepEqual(T.rowVerdict(bad, 'balanced'), { word: 'Avoid', cls: 'block', reason: 'Dev can still mint more, one wallet holds over 30%' });
});

test('lookalikes: younger tokens sharing a name point at the oldest one; unknown ages never decide', () => {
  const m = T.lookalikes([
    { mint: 'A', name: 'P=NIS', ageHours: 14 },
    { mint: 'B', name: 'p nis', ageHours: 0.2 },
    { mint: 'C', name: 'PNIS', ageHours: null },
    { mint: 'D', name: 'Solo', ageHours: 1 },
    { mint: 'A', name: 'P=NIS', ageHours: 14 },
    { mint: 'E', name: '$', ageHours: 1 },
    { mint: 'F', name: '$', ageHours: 9 },
  ]);
  assert.deepEqual(m, { B: { mint: 'A', name: 'P=NIS', others: 2 }, C: { mint: 'A', name: 'P=NIS', others: 2 } });
  // Same age: the deeper pool counts as the original.
  assert.deepEqual(T.lookalikes([{ mint: 'X', name: 'Cat', ageHours: 5, liquidityUsd: 1000 }, { mint: 'Y', name: 'CAT', ageHours: 5, liquidityUsd: 90000 }]), { X: { mint: 'Y', name: 'CAT', others: 1 } });
  assert.deepEqual(T.lookalikes([{ mint: 'X', name: 'Cat', ageHours: null }, { mint: 'Y', name: 'Cat', ageHours: null }]), {});
});

test('netBuys: buys minus sells per window, null when a side is missing', () => {
  const m = { buysM5: 3, sellsM5: 7, buysH1: 120, sellsH1: 20 };
  assert.equal(T.netBuys(m, 'M5'), -4);
  assert.equal(T.netBuys(m, 'H1'), 100);
  assert.equal(T.netBuys({ buysH1: 5, sellsH1: null }, 'H1'), null);
  assert.equal(T.netBuys(null, 'H1'), null);
  assert.equal(T.netBuysText(m), 'Net buys 5m −4 · 1h +100');
  assert.equal(T.netBuysText({ buysH1: 1, sellsH1: 1 }), 'Net buys 1h 0');
  assert.equal(T.netBuysText({}), null);
});

test('signedPct: real minus, one decimal, null when unknown', () => {
  assert.equal(T.signedPct(12.34), '+12.3%');
  assert.equal(T.signedPct(-4), '−4%');
  assert.equal(T.signedPct(0), '0%');
  assert.equal(T.signedPct(null), null);
});

test('flagCardText: scores at flag, 6h result after costs, latest close', () => {
  const base = { mint: 'm', symbol: 'X', ts: '2026-12-05T10:00:00Z', entryPriceUsd: 1, latestAt: '2026-12-05T18:00:00Z' };
  const won = T.flagCardText({ ...base, group: 'allowed', status: 'done', returnPct: 45.5, rug: false, latestPct: 80,
    scores: { safety: 81.2, safetyConfidence: 78, opportunity: 53, opportunityConfidence: 100 } });
  assert.equal(won.group, 'Allowed');
  assert.equal(won.cls, 'allow');
  assert.equal(won.atFlag, 'Safety 81 (78% checked) · Upside 53 (100% checked)');
  assert.equal(won.sixH, '+45.5% after costs');
  assert.equal(won.sixHCls, 'up');
  assert.equal(won.now, '+80% vs the flag price');
  const rug = T.flagCardText({ ...base, group: 'not-enough-data', status: 'done', returnPct: -91, rug: true, latestPct: null, scores: null });
  assert.equal(rug.group, 'Not enough data');
  assert.equal(rug.cls, 'unknown');
  assert.equal(rug.atFlag, 'Scores not recorded');
  assert.equal(rug.sixH, 'Rugged within 6h, −91% after costs');
  assert.equal(rug.sixHCls, 'down');
  assert.equal(rug.now, 'No later price');
  assert.equal(won.nowLabel, 'Latest close');
});

test('flagCardText: a last candle that started before the flag reads as no trades since', () => {
  // Flag at 01:25 falls in the 01:15 candle; GeckoTerminal skips empty candles, so nothing later exists.
  const c = T.flagCardText({ mint: 'm', symbol: 'P', ts: '2026-12-05T01:25:00Z', entryPriceUsd: 1, latestAt: '2026-12-05T01:15:00Z',
    group: 'allowed', status: 'done', returnPct: -3, rug: false, latestPct: 0, scores: null });
  assert.equal(c.nowLabel, 'Last trade');
  assert.equal(c.now, 'No trades since the flag, 0% vs the flag price');
  assert.equal(c.nowAt, '2026-12-05T01:15:00Z');
});

test('lifecycle: New under 70% on the curve, Near-bond at 70%+, Migrated for any real pool', () => {
  assert.equal(T.lifecycle({ phase: 'bonding-curve', graduationPct: 12 }).stage, 'new');
  assert.equal(T.lifecycle({ phase: 'bonding-curve' }).stage, 'new');
  assert.equal(T.lifecycle({ phase: 'bonding-curve', graduationPct: 69.9 }).label, 'New launch');
  const nb = T.lifecycle({ phase: 'bonding-curve', graduationPct: 70 });
  assert.deepEqual([nb.stage, nb.label], ['nearBond', 'Almost listed']);
  assert.match(nb.title, /70% of the way/);
  assert.equal(T.lifecycle({ phase: 'migrated', graduationPct: 100 }).stage, 'migrated');
  assert.equal(T.lifecycle({ phase: 'other' }).label, 'Listed');
  assert.equal(T.lifecycle(null).stage, 'migrated');
  assert.deepEqual(T.LIFECYCLE_STAGES, ['new', 'nearBond', 'migrated']);
});

test('funnelStatus: shortlisted, dropped or not checked, from the latest cycle only; unknown stays unknown', () => {
  const F = {
    shortList: [{ mint: 'A', path: 'alive 1h, dev 0%' }, { mint: 'B', path: 'x' }],
    leftOut: [
      { mint: 'C', droppedAt: 'safe', notCheckedAt: null, reasons: ['developer holds 20% (over 5%)'], notChecked: [] },
      { mint: 'D', droppedAt: null, notCheckedAt: 'organic', reasons: [], notChecked: ['Real Volume'] },
    ],
  };
  assert.deepEqual(T.funnelStatus('B', F), { word: 'Top new pick #2', cls: 'allow', reason: '' });
  assert.deepEqual(T.funnelStatus('C', F), { word: 'Failed the safety check', cls: 'block', reason: 'developer holds 20% (over 5%)' });
  assert.deepEqual(T.funnelStatus('D', F), { word: "Couldn't check real trading", cls: 'unknown', reason: 'missing real trading volume' });
  assert.equal(T.funnelStatus('Z', F), null);
  assert.equal(T.funnelStatus('A', null), null);
});

test('demoPick: this cycle only, a token that passes the preset first, then trending order', () => {
  const gen = Date.parse('2026-12-05T14:30:00Z');
  const cyc = 10 * 60_000;
  const now = '2026-12-05T14:29:00Z';
  const old = '2026-12-05T12:00:00Z';
  const tok = (mint: string, o: Record<string, unknown> = {}) => ({ mint, ts: now, safety: 80, opportunity: 60, safetyConfidence: 80, opportunityConfidence: 80, presets: { balanced: { verdict: 'fail' } }, ...o });
  const pass = { balanced: { verdict: 'pass' } };
  const rows = [
    tok('STALE', { ts: old, presets: pass, trendingRank: 1 }),
    tok('T1', { trendingRank: 1 }),
    tok('T3', { trendingRank: 3, presets: pass }),
    tok('LOW', { presets: pass, lowConfidence: true }),
    tok('P', { presets: pass, opportunity: 90 }),
    tok('DNG', { trendingRank: 2, dangers: ['mintAuthorityActive'], presets: pass }),
  ];
  const p = T.demoPick(rows, 'balanced', gen, cyc);
  assert.equal(p.main!.mint, 'T3', 'passes Balanced and trending beats a non-trending pass');
  assert.equal(p.passes, true);
  assert.equal(p.danger!.mint, 'DNG', 'a token with a danger never counts as a pass');
  // Nothing passes Safe: the trending top from this cycle, never the stale row.
  const s = T.demoPick(rows, 'safe', gen, cyc);
  assert.deepEqual([s.main!.mint, s.passes], ['T1', false]);
  assert.deepEqual(T.demoPick([tok('X', { ts: old })], 'balanced', gen, cyc), { main: null, passes: false, danger: null });
});

test('lookAgain: a minutes-old token is "too new to check" until its last look, then plain "not enough data"', () => {
  const now = Date.parse('2026-12-05T18:00:00Z');
  const t = { lowConfidence: true, presets: {}, ageHours: 0.01, looks: 1, firstSeenAt: '2026-12-05T17:58:00Z' };
  assert.match(T.lookAgain(t, now) as string, /reads it again about 20 minutes later/);
  assert.match(T.lookAgain({ ...t, looks: 2 }, now) as string, /tries once more/);
  assert.equal(T.lookAgain({ ...t, looks: 3 }, now), null);
  assert.equal(T.lookAgain({ ...t, firstSeenAt: '2026-12-05T10:00:00Z' }, now), null);
  assert.equal(T.lookAgain({ ...t, ageHours: 30 }, now), null);
  assert.equal(T.rowVerdict({ ...t, firstSeenAt: new Date().toISOString() }, 'balanced').word, 'Not enough data');
});

test('riskCue: warning numbers are amber or red, never green', () => {
  const T = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'text.js')) as { riskCue: (k: string, v: unknown) => string };
  assert.equal(T.riskCue('chg24h', '3715.685'), 'risk');
  assert.equal(T.riskCue('chg24h', -60), 'risk');
  assert.equal(T.riskCue('chg24h', 40), '');
  assert.equal(T.riskCue('liquidity', 77778), 'warn');
  assert.equal(T.riskCue('liquidity', 250000), '');
  assert.equal(T.riskCue('largest', 1.81), '');
  assert.equal(T.riskCue('liquidity', null), '');
});

test('scoreWords: under 50% checked the number is hidden', () => {
  assert.equal(T.scoreWords('Safety', 100, 42.9), 'Safety: not enough data (43% checked)');
  assert.equal(T.scoreWords('Upside', 61.4, 80), 'Upside 61 (80% checked)');
});

test('score breakdown: site weights equal the locked radar config', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const cfg = require(path.join(process.cwd(), 'config', 'radar.json'));
  assert.deepEqual(T.UPSIDE_WEIGHTS, cfg.opportunity.weights);
});

test('score breakdown: Safety points, caps and Upside parts add up, fading shown as the gap', () => {
  const b = T.scoreBreakdown({
    safety: 74, opportunity: 55,
    safetyReasons: ['Mint authority revoked', 'Only 7 holders (-10)', 'Capped at 74: only 60% of the checks ran'],
    opportunityParts: [{ key: 'holderGrowth', score: 100, reason: 'holders +91%' }, { key: 'age', score: 50, reason: 'pool age 3h' }],
  });
  assert.deepEqual(b.safety, [{ label: 'Mint authority revoked', pts: 0 }, { label: 'Only 7 holders', pts: -10 }]);
  assert.deepEqual(b.safetyCaps, ['Capped at 74: only 60% of the checks ran']);
  // (100*20 + 50*15) / 35 = 78.6; final 55 -> fading -23.6
  assert.equal(b.upside[0].label, 'Holder growth');
  assert.equal(b.upside[0].pts, 57.1);
  assert.equal(b.upside[1].pts, 21.4);
  assert.equal(b.fade, -23.6);
  assert.equal(T.scoreBreakdown({ opportunity: 78.6, opportunityParts: [{ key: 'holderGrowth', score: 100 }, { key: 'age', score: 50 }] }).fade, 0);
});

test('site: app.js declares each top-level function once (a later copy would silently replace the first)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const src: string = require('fs').readFileSync(path.join(process.cwd(), 'src', 'dashboard', 'site', 'app.js'), 'utf8');
  const names = [...src.matchAll(/^ {2}function (\w+)\(/gm)].map((m) => m[1]);
  const dup = names.filter((n, i) => names.indexOf(n) !== i);
  assert.deepEqual(dup, []);
});

test('every GuardianText function the site calls is exported', () => {
  const fs = require('fs') as typeof import('fs');
  const api = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'text.js')) as Record<string, unknown>;
  for (const f of ['app.js', 'wallet.js']) {
    const src = fs.readFileSync(path.join(process.cwd(), 'src', 'dashboard', 'site', f), 'utf8');
    const used = new Set([...src.matchAll(/\bTXT\.([A-Za-z_]+)/g)].map((m) => m[1]));
    for (const name of used) assert.ok(name in api, `${f} uses TXT.${name}, which text.js does not export`);
  }
});

test('exitCap: biggest sell under 5% loss, or a plain warning', () => {
  const T2 = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'text.js')) as { exitCap: (s: unknown) => string | null };
  assert.equal(T2.exitCap([{ usd: 100, route: true, lossPct: 0.2 }, { usd: 1000, route: true, lossPct: 0.7 }, { usd: 10000, route: true, lossPct: 9 }]), 'Can exit up to ~$1,000 with under 5% loss');
  assert.equal(T2.exitCap([{ usd: 100, route: true, lossPct: 6 }, { usd: 1000, route: true, lossPct: 27 }]), 'Even a $100 sell loses 5% or more');
  assert.equal(T2.exitCap([{ usd: 100, route: false }]), null);
  assert.equal(T2.exitCap(undefined), null);
});

test('countFrame: tile numbers count up keeping prefix, suffix, decimals and commas (P1-20)', () => {
  const T2 = T as unknown as { countFrame: (s: string, k: number) => string };
  assert.equal(T2.countFrame('$57.2K', 0), '$0.0K');
  assert.equal(T2.countFrame('$57.2K', 1), '$57.2K');
  assert.equal(T2.countFrame('+1,987.1% ⚠', 0), '+0.0% ⚠');
  assert.equal(T2.countFrame('+1,987.1% ⚠', 1), '+1,987.1% ⚠');
  assert.equal(T2.countFrame('−3.29%', 0.5), '−2.88%');
  assert.equal(T2.countFrame('—', 0.3), '—');
  assert.equal(T2.countFrame('6,018', 0), '0');
});

test('animPlan: steps in order, card after the steps, everything within 3 seconds (P1-20)', () => {
  const T2 = T as unknown as { animPlan: (n: number, p: number) => { steps: { on: number; done: number }[]; card: number; count: number; countMs: number; pills: number[]; receipt: number; end: number } };
  for (const [n, p] of [[6, 5], [1, 0], [0, 5], [12, 5]]) {
    const a = T2.animPlan(n, p);
    assert.equal(a.steps.length, n);
    for (let i = 1; i < n; i++) assert.ok(a.steps[i].on > a.steps[i - 1].on);
    for (const s of a.steps) assert.ok(s.done > s.on && s.done < a.card);
    assert.ok(a.count + a.countMs <= 3000);
    for (let i = 1; i < p; i++) assert.ok(a.pills[i] >= a.pills[i - 1]);
    assert.ok(a.pills.every((x) => x <= 3000) && a.receipt <= 3000 && a.end <= 3000);
  }
});

test('design D: chat templates go after the first question, the carousel turns on its own, chat never touches it', () => {
  const fs = require('fs') as typeof import('fs');
  const dir = path.join(process.cwd(), 'src', 'dashboard', 'site');
  const app = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(dir, 'style.css'), 'utf8');
  // Ask opener option 8: three "Try asking" questions under the ask box; each is a question to the chat, not a tab switch.
  assert.equal((html.match(/class="cat"[^>]*data-q=/g) || []).length, 3);
  assert.match(html, /Hi, I'm Guardian/);
  assert.match(html, /<p class="disc">Simulation only · not financial advice<\/p>/);
  const ask = app.slice(app.indexOf('  function ask('), app.indexOf('/* ---------- carousel'));
  assert.match(ask, /\$\('hello'\)[^;]*;\s*if \(h\) h\.remove\(\)/);
  assert.match(ask, /\$\('cats'\)[^;]*;\s*if \(cs\) cs\.remove\(\)/);
  assert.doesNotMatch(ask, /\$\('c[123]'\)/, 'the chat never writes into the carousel');
  // Thinking steps fold to "Checked N sources in Xs".
  assert.match(app, /Thinking · ' \+ n \+ ' checks/);
  assert.match(app, /'Checked ' \+ n \+ ' source'/);
  // Carousel: 4.5 s auto-advance, 8 s pause after a touch.
  assert.match(app, /Date\.now\(\) - paused < 8000/);
  assert.match(app, /\}, 4500\);/);
  // AI Chat doesn't scroll; only its box does. The Radar card fills the first screen with its tabs,
  // header and attribution fixed and only the list scrolling; Guardian Scout sits below it (P0-12).
  assert.match(css, /#v-home\.on[^{]*\{[^}]*overflow:hidden/);
  assert.match(css, /#rcard\{[^}]*height:calc\(100dvh[^}]*overflow:hidden/);
  assert.match(html, /<\/div>\s*<div id="scout-root"/);
  // Scout must be reachable on a phone: its header shows under the radar card and swipes past the list end reach the page.
  assert.doesNotMatch(css, /#rlist\{[^}]*overscroll-behavior:contain/);
  assert.match(fs.readFileSync(path.join(dir, 'scout.js'), 'utf8'), /class="sc-div sc-jump" data-sc="jump"/);
  assert.match(html, /id="rlist"><\/div><div class="rsrc">[^]*GeckoTerminal[^]*CoinGecko API/);
  // Agent replay counters never show a negative number on the first animation frame.
  assert.match(fs.readFileSync(path.join(dir, 'agent.js'), 'utf8'), /Math\.min\(1, Math\.max\(0, \(t - t0\) \/ 700\)\)/);
});

test('design D: the agent action leads the verdict, and screen words stay plain', () => {
  const fs = require('fs') as typeof import('fs');
  const app = fs.readFileSync(path.join(process.cwd(), 'src', 'dashboard', 'site', 'app.js'), 'utf8');
  const shown = app.slice(app.indexOf('  function shown('), app.indexOf('  function tile('));
  assert.ok(shown.indexOf('t.gone') < shown.indexOf("'EXIT'"), 'Sold comes before Get out, which comes before the verdict');
  assert.match(app, /\. I no longer hold it\./);
  assert.match(app, /'Sold when Watch said get out'/);
  assert.match(app, /'Not enough data, so no call'/);
  assert.match(app, /' is below ' \+ N \+ '\\'s '/);
  // "You can get out" is only offered when Guardian hasn't sold and Watch hasn't said get out.
  const card = app.slice(app.indexOf('  function tokenCard('), app.indexOf('/* ---------- chat'));
  assert.ok(card.indexOf('if (!top)') < card.indexOf('You can get out.'));
  // No API path, file name or version code on screen; the key never reaches the browser.
  assert.doesNotMatch(app, /'[^']*\b(pf2|p4-v\d|sb\d|rv1)\b[^']*'/);
  assert.match(app, /CoinGecko API \(Analyst plan\), key kept on the server/);
  assert.doesNotMatch(app, /x-cg-pro-api-key|COINGECKO_API_KEY/);
});

test('design D: the home carousel turns by itself and by hand, left and right', () => {
  const fs = require('fs') as typeof import('fs');
  const dir = path.join(process.cwd(), 'src', 'dashboard', 'site');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  assert.match(html, /data-step="-1" aria-label="Previous card"/);
  assert.match(html, /data-step="1" aria-label="Next card"/);
  assert.match(js, /toCard\(b\.hasAttribute\('data-step'\) \? idx\(\) \+ Number/);
  assert.match(js, /toCard\(idx\(\) \+ 1\)/);
  assert.match(js, /paused = Date\.now\(\);\n\s+toCard/);
  // A sideways swipe that starts on a card's list must reach the carousel, not stop in the list.
  const css = fs.readFileSync(path.join(dir, 'style.css'), 'utf8');
  assert.match(css, /\.car>\.card>div:last-child\{[^}]*overflow-x:hidden[^}]*overscroll-behavior-x:auto;overscroll-behavior-y:contain/);
  assert.doesNotMatch(css, /\.car>\.card>div:last-child\{[^}]*overscroll-behavior:contain/);
});

test('design D: a token Guardian holds shows the position first, not an entry verdict', () => {
  const fs = require('fs') as typeof import('fs');
  const js = fs.readFileSync(path.join(process.cwd(), 'src', 'dashboard', 'site', 'app.js'), 'utf8');
  assert.match(js, /if \(t\.held\) return \{ v: 'Holding', cls: 'Enter' \};/);
  assert.match(js, /I hold this now and no Watch alert says get out\./);
  assert.match(js, /As a new entry today: /);
});

test('design D: one label set on screen, the Safety number follows the verdict colour, masked tickers keep their stars', () => {
  const fs = require('fs') as typeof import('fs');
  const dir = path.join(process.cwd(), 'src', 'dashboard', 'site');
  const js = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  assert.match(js, /v: t\.v === 'Pass' \? 'Entry OK' : t\.v/);
  assert.match(html, /data-f="Pass">Entry OK</);
  assert.doesNotMatch(html, />Pass</);
  assert.match(js, /col = verdictColor\(sv\.cls\)/);
  assert.match(js, /style="color:' \+ col \+ '">Safety ' \+ sf/);
  assert.match(js, /function nameOf\(t\) \{ return masked\(t\.sym\) \? \(t\.sym\.indexOf\('·'\) > 0 \? t\.sym/);
});

test('a question about Guardian itself goes to the live AI, not the exit helper', () => {
  const fs = require('fs') as typeof import('fs');
  const js = fs.readFileSync(path.join(process.cwd(), 'src', 'dashboard', 'site', 'app.js'), 'utf8');
  const grab = (name: string) => {
    const m = js.match(new RegExp('var ' + name + ' = (.+);\\n'));
    assert.ok(m, name + ' is defined');
    return (q: string) => new Function('q', 'return ' + m![1])(q) as boolean;
  };
  const wantExit = grab('wantExit'), aboutMe = grab('aboutMe');
  const exitHelper = (q: string) => wantExit(q) && !aboutMe(q);
  assert.equal(exitHelper('Do you buy and sell tokens yourself?'), false);
  assert.equal(exitHelper('Can Guardian sell for me?'), false);
  assert.equal(exitHelper('Should I sell now?'), true);
  assert.equal(exitHelper('When do I get out?'), true);
  assert.match(js, /if \(wantExit && !aboutMe\) \{ say\(\['My open positions'/);
});

test('redesign (Dec 8): Home opens first, tabs read Home · Ask · Radar · Wallet, Radar shows one list at a time', () => {
  const fs = require('fs') as typeof import('fs');
  const dir = path.join(process.cwd(), 'src', 'dashboard', 'site');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  const tabs = html.slice(html.indexOf('<nav class="tabs"'), html.indexOf('</nav>'));
  assert.deepEqual([...tabs.matchAll(/<\/span>(\w+)<\/button>/g)].map((m) => m[1]), ['Home', 'Ask', 'Radar', 'Wallet']);
  assert.match(html, /<section class="view on" id="v-agent" aria-label="Home">/);
  assert.match(app, /view: 'agent'/);
  // Home numbers are the Wallet's numbers, filled in the same place.
  assert.match(app, /\$\('kp1'\)\.textContent = dollars\(g\.equityUsd\)/);
  assert.match(app, /\$\('kp2'\)\.textContent = isNum\(ra\)/);
  // Radar: Trending | Scout picks; Scout starts hidden and can't be forced visible by its own display rule.
  assert.match(html, /data-r="trend" class="on"[^]*data-r="scout"/);
  assert.match(html, /<div id="scout-root" class="sc" hidden>/);
  assert.match(fs.readFileSync(path.join(dir, 'style.css'), 'utf8'), /#scout-root\[hidden\]\{display:none\}/);
  // Wallet: Guardian's practice wallet first, the device's own paper buys after it.
  assert.ok(html.indexOf("Guardian's practice wallet") < html.indexOf('<div id="vault">'));
});

test('Ask research answer (Dec 8): verdict first, numbers from the Worker, checks, locked rules and the CoinGecko calls', () => {
  const fs = require('fs');
  const dir = path.join(process.cwd(), 'src', 'dashboard', 'site');
  const app: string = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  const css: string = fs.readFileSync(path.join(dir, 'style.css'), 'utf8');
  assert.match(app, /preset: S\.preset, mint: deepMint \|\| LAST \|\| undefined/);
  for (const s of ["rsec('Flow'", "rsec('Holders'", "rsec('Risk checks'", "rsec('If Guardian held it'", 'How Guardian checked (', "['Not checked', 'Nod']", 'What its rules would do, not advice.', 'Data by CoinGecko API']) assert.ok(app.includes(s), s);
  // A token off the radar gets Guardian's own on-demand check (the Worker's verdict word); with no check, Not enough data.
  assert.match(app, /var sv = t \? shown\(t\) : ck && b\.verdict \? \{ v: b\.verdict, cls: VC\[b\.verdict\] \|\| 'Nod' \} : \{ v: 'Not enough data', cls: 'Nod' \}/);
  for (const s of ["Guardian ran its own radar rules (", 'Read only: not logged, no trade.', 'data-deep="', "rsec('What stands out'"]) assert.ok(app.includes(s), s);
  assert.match(css, /\.tiles\.t3\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)\}/);
});
