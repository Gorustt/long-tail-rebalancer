import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { runInNewContext } from 'node:vm';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const T = require(path.join(process.cwd(), 'src', 'dashboard', 'site', 'text.js')) as {
  movementReceipt: (m: unknown) => { name: string; markdown: string } | null;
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

test('Ask progress separates plans from actual checks and displays partial or failed results', async () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const app = readFileSync(path.join(process.cwd(), 'src', 'dashboard', 'site', 'app.js'), 'utf8');
  const src = app.slice(app.indexOf('  function say('), app.indexOf('  function aiFold('));
  for (const fails of [false, true]) {
    const summary = { textContent: '' };
    const typing = { outerHTML: '' };
    const steps = { open: true, querySelector: () => summary };
    const bot = { innerHTML: '', offsetTop: 10, querySelector: (sel: string) => sel === '.steps' ? steps : typing };
    const thread = { appendChild: () => {}, scrollHeight: 10, scrollTop: 0, offsetTop: 0 };
    const say = runInNewContext(src + '\nsay', { $: () => thread, document: { createElement: () => bot }, esc: (x: string) => x }) as (checks: string[], work: Promise<string>) => void;
    let resolve!: (html: string) => void;
    let reject!: (reason: Error) => void;
    const work = new Promise<string>((ok, bad) => { resolve = ok; reject = bad; });
    say(['CoinGecko', 'Honeypot check'], work);
    assert.match(bot.innerHTML, /Planned checks/);
    assert.doesNotMatch(bot.innerHTML, /✓|Checked 2 sources/);
    if (fails) reject(new Error('offline'));
    else resolve('<p>CoinGecko answered. Honeypot: Not checked.</p>');
    await work.catch(() => null);
    await new Promise<void>((done) => setImmediate(done));
    assert.match(summary.textContent, /Request finished .*planned checks/);
    assert.doesNotMatch(summary.textContent, /Checked 2 sources/);
    assert.match(typing.outerHTML, fails ? /couldn't read the data/ : /Honeypot: Not checked/);
  }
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

test('Ask clears welcome prompts and folds away market activity after the first question', () => {
  const fs = require('fs') as typeof import('fs');
  const dir = path.join(process.cwd(), 'src', 'dashboard', 'site');
  const app = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(dir, 'style.css'), 'utf8');
  // Two optional examples sit below the primary input.
  assert.equal((html.match(/class="cat"[^>]*data-(?:q|case)=/g) || []).length, 2);
  assert.match(html, /<h1>Ask Guardian<\/h1>/);
  assert.match(html, /<p class="disc">Simulation only · not financial advice<\/p>/);
  const ask = app.slice(app.indexOf('  function ask('), app.indexOf('/* ---------- carousel'));
  assert.match(ask, /\$\('hello'\)[^;]*;\s*if \(h\) h\.remove\(\)/);
  assert.match(ask, /\$\('cats'\)[^;]*;\s*if \(cs\) cs\.remove\(\)/);
  assert.doesNotMatch(ask, /\$\('c[123]'\)/, 'the chat never writes into the carousel');
  assert.match(ask, /feed\.open = false; feed\.hidden = true/);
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

test('Optional market activity cards can move by hand, never by timer', () => {
  const fs = require('fs') as typeof import('fs');
  const dir = path.join(process.cwd(), 'src', 'dashboard', 'site');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  assert.match(html, /data-step="-1" aria-label="Previous card"/);
  assert.match(html, /data-step="1" aria-label="Next card"/);
  assert.match(js, /toCard\(b\.hasAttribute\('data-step'\) \? idx\(\) \+ Number/);
  const carousel = js.slice(js.indexOf('  function carousel()'), js.indexOf('/* ---------- radar'));
  assert.doesNotMatch(carousel, /setInterval|setTimeout/);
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

test('Ask sends free text to the Worker instead of routing exit keywords to the wallet', () => {
  const fs = require('fs') as typeof import('fs');
  const js = fs.readFileSync(path.join(process.cwd(), 'src', 'dashboard', 'site', 'app.js'), 'utf8');
  const ask = js.slice(js.indexOf('  function ask(question,'), js.indexOf('/* ---------- carousel'));
  assert.match(ask, /if \(S.bridge && S.bridge.chat\)[^]*askAi\(q\)/);
  assert.doesNotMatch(ask, /exitHelp\(|portfolioAnswer\(|findTok|wantExit/i);
  assert.match(ask, /mints.length === 1 && D.by\[mints\[0\]\]/, 'offline only selects a known exact address');
});

test('Ask ambiguity lists selectable exact addresses and clears the old token context', () => {
  const fs = require('fs') as typeof import('fs');
  const js = fs.readFileSync(path.join(process.cwd(), 'src/dashboard/site/app.js'), 'utf8');
  const render = js.slice(js.indexOf('  function renderAsk('), js.indexOf('  function askAi('));
  const mint = 'J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump';
  const f = runInNewContext(render + '\nrenderAsk', { LAST: mint, md: String, esc: String }) as (x: unknown) => string;
  const html = f({ answer: 'Pick a token.', resolution: { code: 'ambiguous', options: [{ mint, sym: 'TripleT' }, { mint: 'oops', sym: 'Other' }] } });
  assert.match(html, new RegExp('data-q="Check ' + mint + '"'));
  assert.doesNotMatch(html, /Other|oops/);
});

test('Chat-first: Ask opens first, tabs read Ask · Agent · Radar · Wallet, Radar shows one list at a time', () => {
  const fs = require('fs') as typeof import('fs');
  const dir = path.join(process.cwd(), 'src', 'dashboard', 'site');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  const tabs = html.slice(html.indexOf('<nav class="tabs"'), html.indexOf('</nav>'));
  assert.deepEqual([...tabs.matchAll(/<\/span>(\w+)<\/button>/g)].map((m) => m[1]), ['Ask', 'Agent', 'Radar', 'Wallet']);
  assert.match(html, /<section class="view on" id="v-home" aria-label="Ask">/);
  assert.match(app, /view: 'home'/);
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
  // The panel uses the Worker's verdict, not a practice-wallet badge from the saved Radar row.
  assert.match(app, /var sv = VC\[b\.verdict\] \? \{ v: b\.verdict, cls: VC\[b\.verdict\] \} : \{ v: 'Not enough data', cls: 'Nod' \}/);
  for (const s of ["Guardian ran its own radar rules (", 'Read only: not logged, no trade.', 'data-deep="', "rsec('What stands out'"]) assert.ok(app.includes(s), s);
  assert.match(css, /\.tiles\.t3\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)\}/);
});

test('Ask quick brief: verdict, grounded reason, limitation and source before expandable details', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const app = readFileSync(path.join(process.cwd(), 'src/dashboard/site/app.js'), 'utf8');
  const section = app.slice(app.indexOf('  function researchBrief('), app.indexOf('  function renderAsk('));
  const txt = (x: unknown) => String(x ?? '');
  const esc = (x: unknown) => txt(x).replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const render = runInNewContext(section + '\nresearchAnswer', {
    NAMES: { balanced: 'Balanced' }, CFG: { balanced: { safetyMin: 70, opportunityMin: 60 } },
    S: { preset: 'balanced' }, D: { raw: {} }, ATT: 'Source attribution',
    isNum: (x: unknown) => typeof x === 'number' && Number.isFinite(x),
    esc, when: () => '8 Dec 14:20 WIB', dangerWord: txt, plainKey: txt, masked: () => false,
    short: txt, nameOf: (t: { sym: string }) => t.sym, avatar: () => '', showed: () => null,
    age: txt, usd: txt, pct: txt, hpills: () => '', flowRow: () => '', spark: () => '',
    tile: (label: string, value: string) => label + ': ' + value,
    rsec: (label: string, body: string) => body ? '<h4>' + label + '</h4>' + body : '',
    inline: esc, minus: txt,
  }) as (input: Record<string, unknown>, token: null) => string;
  const mint = 'J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump';
  const check = { version: 'p3-v1', safety: 86, opportunity: 29, presets: { balanced: { failedOn: 'opportunity', reason: 'Opportunity 29 < 60' } }, dangers: [], notChecked: ['volume trend'] };
  const research = { mint, sym: 'TripleT', at: '2026-12-08T07:20:00Z', checks: [{ k: 'Honeypot check', s: 'na' }], check,
    selectedEvidence: [{ text: 'Validated pool movement', source: 'pool' }] };
  const b = { verdict: 'Wait', answer: 'Unverified free text', ai: { lead: 'Model prose in details only' }, research };
  const html = render(b, null);
  const foldedAt = html.indexOf('<details class="brief-evidence">');
  assert.ok(foldedAt > 0, 'quick check evidence is collapsed');
  const top = html.slice(0, foldedAt);
  assert.match(top, /TripleT.*>Wait<.*Upside score is below the Balanced minimum.*Live sellability was not verified/);
  assert.match(top, /geckoterminal\.com\/solana\/tokens\/J8PS.*Report 8 Dec 14:20 WIB/);
  assert.doesNotMatch(top, /Model prose|Flow|Chart|Volume trend/i);
  assert.match(html.slice(foldedAt), /Validated pool movement.*Risk checks.*Not checked/);
  assert.doesNotMatch(html, /Model prose/);
  assert.match(render({ ...b, research: { ...research, deep: { on: true } } }, null), /brief-evidence" open/);
  const noData = render({ verdict: 'Not enough data', research: { ...research, check: null, at: undefined } }, null);
  assert.match(noData, /Not enough data.*does not support an entry verdict/);
  assert.doesNotMatch(noData.slice(0, noData.indexOf('<details class="brief-evidence">')), /Report|Safety score|simulated entry/);
  const risk = render({ verdict: 'Avoid', research: { ...research, checks: [{ k: 'Honeypot check', s: 'fail' }], check: { ...check, dangers: ['honeypotFlagged'] } } }, null);
  assert.match(risk, />Avoid<.*Risk flagged:.*live sellability check flagged a risk/);
});

test('Ask follow-up uses the same mint, pool, priced unit and fresh read; cached reports do not change the baseline', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const app = readFileSync(path.join(process.cwd(), 'src', 'dashboard', 'site', 'app.js'), 'utf8');
  const source = app.slice(app.indexOf('  var ASK_OBSERVATIONS'), app.indexOf('  function renderAsk('));
  const compare = runInNewContext(source + '\nobserveAsk', {
    isNum: (n: unknown) => typeof n === 'number' && Number.isFinite(n),
    pct: (n: number) => (n > 0 ? '+' : '') + n.toFixed(1) + '%', when: (n: number) => new Date(n).toISOString(),
  }) as (research: object, compare: boolean) => string | null;
  const mk = (m: string, pool: string, price: number, minute: number, cached = false, basis = 'token-usd') => ({
    mint: m, poolAddress: pool, price, at: `2026-12-08T07:${String(minute).padStart(2, '0')}:00Z`, priceBasis: basis,
    calls: [{ name: basis === 'pool-usd' ? 'Pool, liquidity lock' : 'Token and top pools', ok: true, cached }],
  });
  assert.match(compare(mk('A', 'Pool A', 100, 10), true)!, /No earlier comparable check/);
  assert.match(compare(mk('A', 'Pool A', 112, 11, true), true)!, /No new comparable price read/);
  assert.match(compare(mk('A', 'Pool A', 115, 12), true)!, /\+15\.0% versus the 2026-12-08T07:10:00\.000Z/);
  assert.match(compare(mk('B', 'Pool A', 100, 13), true)!, /No earlier comparable check/);
  assert.match(compare(mk('A', 'Pool B', 200, 14), true)!, /pool or price source changed/);
  assert.match(compare(mk('A', 'Pool B', 150, 15, false, 'pool-usd'), true)!, /pool or price source changed/);
  assert.match(compare(mk('A', 'Pool B', 145, 14, false, 'pool-usd'), true)!, /not newer/);
  assert.match(compare(mk('A', 'Pool B', 150, 16, false, 'pool-usd'), true)!, /reported the same price.*may not have refreshed/);
  assert.match(compare(mk('A', 'Pool B', 180, 17, false, 'pool-usd'), true)!, /\+20\.0% versus the 2026-12-08T07:15:00\.000Z/);
});

test('Ask comparison renders comparable metrics, sources and next actions for both addresses', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const app = readFileSync(path.join(process.cwd(), 'src', 'dashboard', 'site', 'app.js'), 'utf8');
  const source = app.slice(app.indexOf('  function compareAnswer('), app.indexOf('  function renderAsk('));
  const render = runInNewContext(source + '\ncompareAnswer', {
    esc: (x: string) => x.replace(/</g, '&lt;'), short: (s: string) => s.slice(0,4) + '…' + s.slice(-4),
    isNum: (n: unknown) => typeof n === 'number' && Number.isFinite(n), usd: (n: number) => '\$' + n,
    when: (x: string) => x,
  }) as (comparison: object) => string;
  const a = 'J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump';
  const b = '47hWbSCwAVc6KqznKJkZfmEzEAQ18xhn8B4NsJv91Rmj';
  const html = render({ lead: 'Partial data', rows: [{ mint: a, status: 'cached', symbol: '<A>', liquidity: 0, marketCap: null },
    { mint: b, status: 'unavailable', liquidity: 99, marketCap: 98 }] });
  assert.match(html, /&lt;A>/);
  assert.match(html, /Source<\/a> · Cached/);
  assert.match(html, /Total liquidity<\/dt><dd>\$0<\/dd>/);
  assert.match(html, /Data unavailable/);
  assert.match(html, /Market cap<\/dt><dd>Not available<\/dd>/);
  assert.doesNotMatch(html, /\$99|\$98/);
  for (const m of [a, b]) {
    assert.ok(html.includes('geckoterminal.com/solana/tokens/' + m));
    assert.ok(html.includes('data-q="Check ' + m + '"'));
  }
  assert.match(render({ rows: [{ mint: a }, { mint: a }] }), /couldn’t verify/);
});

test('Ask price move links each pool and gives a same-token window toggle', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const app = readFileSync(path.join(process.cwd(), 'src', 'dashboard', 'site', 'app.js'), 'utf8');
  const source = app.slice(app.indexOf('  function movementAnswer('), app.indexOf('  function renderAsk('));
  const render = runInNewContext(source + '\nmovementAnswer', {
    esc: (s: string) => s.replace(/</g, '&lt;'), short: (s: string) => s.slice(0,4) + '…' + s.slice(-4),
    isNum: (n: unknown) => typeof n === 'number' && Number.isFinite(n), usd: (n: number) => '$' + n,
    pct: (v: number) => (v > 0 ? '+' : '') + v + '%', when: (t: string | number) => String(t),
    TXT: T,
  }) as (movement: object) => string;
  const mint = 'J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump';
  const address = '3KFCgJ5R3zshW8hTDbzjSrrKSRYmKvsMfhc4Vo4iddxD';
  const html = render({ mint, window: '1h', quoteSymbol: 'SOL', otherQuote: 1, lead: 'The pools disagree.', gap: 'Cause not verified.',
    rows: [{ address, label: 'DEX', status: 'ok', change: -5, liquidity: 40 }, { address: 'invalid', label: 'Wrong pool', status: 'ok', change: 100 }],
    crossCheck: { start: 1770000000, end: 1770003600, lead: 'History did not verify both.', rows: [{ address, change: null }] } });
  assert.ok(html.includes('geckoterminal.com/solana/pools/' + address));
  assert.match(html, /Same quote: SOL.*Other quote tokens excluded/);
  assert.match(html, /class="dn">-5%/);
  assert.doesNotMatch(html, /Wrong pool/);
  assert.match(html, /Price history cross-check.*History did not verify both.*Closed USD price window.*Not verified/);
  assert.ok(html.includes('data-q="Check 24h price move for ' + mint + '"'));
  assert.doesNotMatch(html, /Copy evidence note/); // Missing report time.
  const withNote = render({ mint, window: '1h', at: '2026-12-08T09:00:00Z', rows: [{ address, status: 'ok', change: -5 }] });
  assert.match(withNote, /aria-label="Evidence note text" readonly rows="6"># Guardian evidence note/);
  assert.match(withNote, /Copy evidence note/);
  assert.ok(withNote.includes('data-q="Check 1h trade activity for '+mint+'"'));
  const activity={address,status:'sample',buyUsd:700,sellUsd:900,count:2,lead:'More volume on sell side',scope:'Not proof of why.'};
  const withFlow=render({mint,window:'1h',rows:[{address,status:'ok',change:-5}],activity});
  assert.match(withFlow,/Sampled buy\/sell activity.*\$700 buys.*\$900 sells.*2 verified swap rows.*Not proof of why/);
  const wrong=render({mint,window:'1h',rows:[{address,status:'ok',change:-5}],activity:{...activity,address:mint}});
  assert.doesNotMatch(wrong,/\$900 sells/);
  const compared=render({mint,window:'1h',rows:[{address,status:'ok',change:-5}],activity:{...activity,trend:{
    lead:'Sell value rose and sell share fell.',
    prior:{sellUsd:100,sellShare:71.4,count:3},recent:{sellUsd:200,sellShare:9.1,count:3},
  }}});
  assert.match(compared,/Compared with the prior hour.*Prior hour: \$100 sold · 71\.4%.*Latest hour: \$200 sold · 9\.1%/);
  const currentDay=render({mint,window:'24h',rows:[{address,status:'ok',change:-5}],activity});
  assert.ok(currentDay.includes('data-q="Compare trade activity over the last two hours for '+mint+'"'));

});

test('Local movement receipt excludes prompts, wallet/API data, prices and volume; preserves exact source and window', () => {
  const mint = 'J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump';
  const first = '3KFCgJ5R3zshW8hTDbzjSrrKSRYmKvsMfhc4Vo4iddxD';
  const second = '5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9';
  const bad = 'https://untrusted.example/';
  const report = { mint, window: '1h', at: '2026-12-08T09:00:12Z', cached: true,
    question: 'hidden question', wallet: 'hidden wallet', apiKey: 'hidden key', lead: bad,
    rows: [{ address: first, status: 'ok', change: 7.1, liquidity: 93323, volume: 5550, label: bad },
      { address: second, status: 'ok', change: -4.4 }, { address: bad, status: 'ok', change: 7400 }],
    crossCheck: { start: 1796716800, end: 1796720400, rows: [{ address: first, change: 6.3 }, { address: second, change: null }, { address: bad, change: 56 }] } };
  const receipt = T.movementReceipt(report)!;
  assert.equal(receipt.name, 'guardian-evidence-J8PSdNP3-1h-2026-12-08.md');
  assert.ok(receipt.markdown.includes('geckoterminal.com/solana/tokens/' + mint));
  assert.ok(receipt.markdown.includes('pools/' + first + '): Up'));
  assert.ok(receipt.markdown.includes('pools/' + second + '): Down'));
  assert.match(receipt.markdown, /pools\/[A-Za-z0-9]+\): Not verified/);
  assert.match(receipt.markdown, /Closed USD price window.*Z to .*Z/);
  assert.match(receipt.markdown, /Pool read: cached/);
  assert.match(receipt.markdown, /does not establish a liquidity withdrawal/);
  assert.doesNotMatch(receipt.markdown, /hidden|untrusted|93323|5550|7\.1|4\.4|6\.3/);
  assert.equal(T.movementReceipt({ ...report, mint: bad }), null);
  assert.equal(T.movementReceipt({ ...report, rows: [] }), null);
  assert.doesNotMatch(T.movementReceipt({ ...report, crossCheck: { ...report.crossCheck, end: 1796720399 } })!.markdown, /Same-window/);
});

test('Global market card names listing, links provenance, notes missing fields and excludes chain risk claims', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const app = readFileSync(path.join(process.cwd(), 'src', 'dashboard', 'site', 'app.js'), 'utf8');
  const source = app.slice(app.indexOf('  function listedMarketAnswer('),app.indexOf('  function renderAsk('));
  const render = runInNewContext(source+'\nlistedMarketAnswer', {
    esc: (v: string) => String(v).replace(/</g,'&lt;'), usd: (v: number) => '$'+v, pct: (v: number) => v+'%',
    isNum: (v: unknown) => typeof v === 'number' && Number.isFinite(v), when:(v:string)=>v,
    tile:(a:string,b:string)=>'<span>'+a+' '+b+'</span>',
  }) as (m:unknown)=>string;
  const html=render({id:'ethereum',name:'Ethereum',symbol:'ETH',price:3200,vol:null,cap:null,change:0,updatedAt:'2026-12-08T10:00:00Z',old:true});
  assert.match(html,/Ethereum \(ETH\).*Price: \$3200/);
  assert.match(html,/24h change 0%.*24h volume Not available/);
  assert.match(html,/coingecko.com\/en\/coins\/ethereum.*More than 15 min old/);
  assert.match(html,/Contract safety, pools and trading on a specific chain were not checked/);
  assert.doesNotMatch(render({id:'https://other.example'}),/href/);
});

test('Listed history chart uses actual sample times and labels the requested window separately', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const app=readFileSync(path.join(process.cwd(),'src','dashboard','site','app.js'),'utf8');
  const source=app.slice(app.indexOf('  function listedHistoryAnswer('),app.indexOf('  function renderAsk('));
  const render=runInNewContext(source+'\nlistedHistoryAnswer',{
    esc:(v:unknown)=>String(v).replace(/</g,'&lt;'),isNum:(v:unknown)=>typeof v==='number'&&Number.isFinite(v),
    usd:(v:number)=>'$'+v,pct:(v:number)=>Math.round(v)+'%',when:(t:number|string)=>new Date(t).toISOString(),
  }) as (m:unknown)=>string;
  const a=Date.parse('2026-12-08T09:00Z');
  const html=render({id:'ethereum',mode:'history',days:7,points:[[a,100],[a+360000,110],[a+3600000,80]]});
  assert.match(html,/7-day request · -20% between available samples/);
  assert.match(html,/M5\.0 .*L34\.0 .*L295\.0/);
  assert.match(html,/2026-12-08T09:00:00.000Z.*2026-12-08T10:00:00.000Z/);
  assert.match(html,/History cg:ethereum 30d/);
  assert.match(render({id:'ethereum',mode:'ath',high:180,highAt:null}),/all-time high: \$180.*Date unavailable/);
  assert.match(render({id:'ethereum',mode:'history',days:7,points:[[a,100]]}),/Not enough verified/);
});

test('Contract price card separates routed quote, missing change and last-trade time', () => {
  const {readFileSync}=require('node:fs') as typeof import('node:fs');
  const app=readFileSync(path.join(process.cwd(),'src','dashboard','site','app.js'),'utf8');
  const src=app.slice(app.indexOf('  function contractPriceAnswer('),app.indexOf('  function renderAsk('));
  const render=runInNewContext(src+'\ncontractPriceAnswer',{
    esc:(v:unknown)=>String(v),usd:(v:number)=>'$'+v,pct:(v:number)=>v+'%',when:(s:string)=>s,
    isNum:(v:unknown)=>typeof v==='number'&&Number.isFinite(v),
  }) as (c:unknown)=>string;
  const mint='J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump';
  const html=render({mint,price:5.2,change:null,lastTradeAt:'2026-12-08T08:00Z',cached:true});
  assert.match(html,/On-chain price: \$5.2.*24h change: Not available/);
  assert.ok(html.includes('geckoterminal.com/solana/tokens/'+mint));
  assert.match(html,/Cached · Last trade 2026-12-08T08:00Z.*not a global listing price/);
  assert.match(render({mint,price:0}),/No verified/);
});

test('Market pulse separates search interest from movement and links an exact second-step lookup', () => {
  const {readFileSync}=require('node:fs') as typeof import('node:fs');
  const app=readFileSync(path.join(process.cwd(),'src','dashboard','site','app.js'),'utf8');
  const src=app.slice(app.indexOf('  function marketPulseAnswer('),app.indexOf('  function renderAsk('));
  const render=runInNewContext(src+'\nmarketPulseAnswer',{
    esc:(x:unknown)=>String(x).replace(/</g,'&lt;'),
    isNum:(x:unknown)=>typeof x==='number'&&Number.isFinite(x),when:(x:string)=>x,
    tile:(a:string,b:string)=>a+': '+b,usd:(x:number)=>'$'+x,pct:(x:number)=>x+'%',
  }) as (p:unknown)=>string;
  const html=render({mode:'both',stats:{cap:2e12,change:-7,btcShare:51.4,updatedAt:'2026-12-08T10:00Z'},attention:[{id:'bitcoin',name:'Bitcoin'},{id:'https://bad.example'}]});
  assert.match(html,/Market cap: \$2.00T.*24h cap change: -7%.*24h volume: Not available/);
  assert.match(html,/Bitcoin share: 51.4%/);
  assert.match(html,/coingecko.com\/en\/coins\/bitcoin.*data-q="Market cg:bitcoin"/);
  assert.match(html,/Being searched is not the same as gaining price or trading volume/);
  assert.doesNotMatch(html,/bad.example/);
  assert.match(render({mode:'both',stats:{cap:2e12},attention:null}),/Search trends are unavailable/);
});

test('Exit Check card separates proof from a quote and drops unsafe links', () => {
  const {readFileSync}=require('node:fs') as typeof import('node:fs');
  const app=readFileSync(path.join(process.cwd(),'src','dashboard','site','app.js'),'utf8');
  const index=readFileSync(path.join(process.cwd(),'src','dashboard','site','index.html'),'utf8');
  assert.match(index,/data-q="Is this token safe to buy\?"/);
  assert.doesNotMatch(app,/function exitTemplate/);
  const src=app.slice(app.indexOf('  function exitEvidenceAnswer('),app.indexOf('    if (b.pulse)'));
  const render=runInNewContext(src+'\n}\nrenderAsk',{
    esc:(x:unknown)=>String(x).replace(/</g,'&lt;').replace(/"/g,'&quot;'),
    isNum:(x:unknown)=>typeof x==='number'&&Number.isFinite(x),when:(x:string)=>x,
    usd:(x:number)=>'$'+x,LAST:null,
  }) as (p:unknown)=>string;
  const mint='J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump', address='3KFCgJ5R3zshW8hTDbzjSrrKSRYmKvsMfhc4Vo4iddxD';
  const signature='2'.repeat(87);
  const records=[{signature,usd:493,at:'2026-12-08T10:00:00Z'},{signature:'javascript:bad',usd:501,at:'2026-12-08T10:00:00Z'}];
  const html=render({mint,exitCheck:{address,examples:records,observed:8,verified:5,size:500,cached:true,lead:'Recent sales',gap:'Not a quote.'}});
  assert.ok(html.includes('https://www.geckoterminal.com/solana/pools/'+address));
  assert.ok(html.includes('https://explorer.solana.com/tx/'+signature));
  assert.match(html,/cached data.*\$493 historical swap.*5 of 8.*within 25%.*Not a quote/);
  assert.doesNotMatch(html,/devnet|javascript:bad|\$501/);
  const dated=render({mint,exitCheck:{address,examples:records,at:'2026-12-08T12:00Z',sampleWindow:{firstAt:'2026-12-08T09:00Z',lastAt:'2026-12-08T11:55Z'}}});
  assert.match(dated,/2h 0m before this check/);
  assert.match(dated,/Verified swaps in this sample: 2026-12-08 09:00 UTC to 2026-12-08 11:55 UTC. Not a complete trade history/);
  assert.match(render({mint:'bad',exitCheck:{address,examples:records}}),/couldn’t verify the token/);
  const second='5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9', quote='So11111111111111111111111111111111111111112';
  const old={address,quoteMint:quote,lead:'Found in second',firstLead:'No example in first',liquidity:200,comparison:{address:second,quoteMint:quote,lead:'Matched',liquidity:170,examples:records}};
  const multi=render({mint,exitCheck:old});
  assert.match(multi,/Found in second.*First pool.*No example in first.*\$200.*Second pool.*Matched.*\$170.*\$493 historical swap/);
  assert.doesNotMatch(multi,/\$370|javascript:bad/);
  const wrong=render({mint,exitCheck:{...old,comparison:{...old.comparison,quoteMint:mint}}});
  assert.match(wrong,/No example in first.*additional pool could not be verified/);
  assert.doesNotMatch(wrong,/Found in second|\$493 historical swap/);
});

test('Ask carries the last movement window only for the exact active token and clears it on another answer', () => {
  const {readFileSync}=require('node:fs') as typeof import('node:fs');
  const app=readFileSync(path.join(process.cwd(),'src','dashboard','site','app.js'),'utf8');
  const request=app.slice(app.indexOf('  function chatRequest('),app.indexOf('  function bridgeChat('));
  const answer=app.slice(app.indexOf('  function renderAsk('),app.indexOf('  function askAi('));
  const box=runInNewContext(request+answer+'\n({chatRequest,renderAsk})',{
    LAST:null,LAST_MOVE:null,LAST_MARKET:null,TZ:'Asia/Jakarta',S:{preset:'balanced'},marketPulseAnswer:()=>'',movementAnswer:()=>'',exitEvidenceAnswer:()=>'',listedMarketAnswer:()=>'',listedHistoryAnswer:()=>'',listedPairAnswer:()=>'',LAST_MARKET_DAYS:null,LAST_MARKET_PAIR:null,
  }) as {chatRequest:(q:string,d?:string)=>any,renderAsk:(b:unknown)=>string};
  const mint='J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump';
  const other='47hWbSCwAVc6KqznKJkZfmEzEAQ18xhn8B4NsJv91Rmj';
  assert.equal(box.chatRequest('Was it sell pressure?').movementContext,undefined);
  box.renderAsk({mint,movement:{mint,window:'24h'}});
  assert.equal(box.chatRequest('Was it sell pressure?').mint,mint);
  assert.equal(box.chatRequest('Was it sell pressure?').movementContext.window,'24h');
  assert.equal(box.chatRequest('Deep research',other).movementContext,undefined);
  box.renderAsk({mint:other,exitCheck:{}});
  assert.equal(box.chatRequest('Was it sell pressure?').mint,other);
  assert.equal(box.chatRequest('Was it sell pressure?').movementContext,undefined);
  box.renderAsk({mint,movement:{mint,window:'7d'}});
  assert.equal(box.chatRequest('Was it sell pressure?').movementContext,undefined);
  box.renderAsk({mint:other,movement:{mint,window:'24h'}});
  assert.equal(box.chatRequest('Was it sell pressure?').mint,undefined);
  box.renderAsk({mint,movement:{mint,window:'24h'}});
  box.renderAsk({pulse:{}});
  assert.equal(box.chatRequest('Was it sell pressure?').movementContext,undefined);
  box.renderAsk({mint:null,source:'coingecko-market',market:{id:'bitcoin'}});
  assert.equal(box.chatRequest('How far is it from its ATH?').marketContext,'bitcoin');
  assert.equal(box.chatRequest('Deep research',other).marketContext,undefined);
  box.renderAsk({mint:null,source:'coingecko-market-history',marketHistory:{id:'ethereum',mode:'history',days:30}});
  assert.equal(box.chatRequest('And 30 days?').marketContext,'ethereum');
  assert.equal(box.chatRequest('Same for Bitcoin.').marketDays,30);
  box.renderAsk({mint:null,source:'coingecko-listed-comparison',marketPair:{assets:[{id:'bitcoin'},{id:'ethereum'}]}});
  assert.deepEqual(Array.from(box.chatRequest('Kalau volumenya?').marketPairContext),['bitcoin','ethereum']);
  assert.equal(box.chatRequest('Deep research',other).marketPairContext,undefined);
  box.renderAsk({mint:other,movement:{mint:other,window:'1h'}});
  assert.equal(box.chatRequest('Was it sell pressure?').marketContext,undefined);
  assert.equal(box.chatRequest('Kalau volumenya?').marketPairContext,undefined);
  box.renderAsk({mint:null,source:'coingecko-market',market:{id:'../bitcoin'}});
  assert.equal(box.chatRequest('And 30 days?').marketContext,undefined);

});

test('Buy Risk Check puts verified flags first and offers the exact-token exit evidence as a follow-up', () => {
  const {readFileSync}=require('node:fs') as typeof import('node:fs');
  const app=readFileSync(path.join(process.cwd(),'src','dashboard','site','app.js'),'utf8');
  const src=app.slice(app.indexOf('  function buyRiskAnswer('),app.indexOf('  function askAi('));
  const render=runInNewContext(src+'\nrenderAsk',{esc:String,short:(x:string)=>x.slice(0,4),when:String,isNum:Number.isFinite,usd:(n:number)=>'$'+n,LAST:null,LAST_MOVE:null});
  const mint='J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump';
  const result=render({mint,buyRisk:{mint,lead:'CoinGecko reports that accounts can still be frozen.',meaning:'This can prevent transfers.',limit:'Selling was not verified.',poolNote:'No exact pool',checks:[
    {name:'Selling restriction',state:'unknown',text:'Unknown'},{name:'Account freeze',state:'flag',text:'Can freeze'},
  ]}});
  assert.match(result,/accounts can still be frozen.*This can prevent transfers.*Selling was not verified.*See the evidence.*Account freeze.*Risk flag.*Selling restriction.*Not verified/);
  assert.ok(result.includes('data-q="Exit check for '+mint+'"'));
  assert.match(render({mint:'bad',buyRisk:{mint}}),/couldn’t verify/);
});

test('Holder concentration shows source time, not fresh report time, and rejects the wrong token', () => {
  const {readFileSync}=require('node:fs') as typeof import('node:fs');
  const app=readFileSync(path.join(process.cwd(),'src','dashboard','site','app.js'),'utf8');
  const src=app.slice(app.indexOf('  function holderConcentrationAnswer('),app.indexOf('  function askAi('));
  const render=runInNewContext(src+'\nrenderAsk',{esc:String,short:(s:string)=>s.slice(0,4),when:String,LAST:null,LAST_MOVE:null});
  const mint='J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump';
  const check={mint,lead:'CoinGecko reports 33%.',sourceAt:'2026-12-05T00:00:00Z',at:'2026-12-08T12:00:00Z',older:true,limit:'Does not establish ownership'};
  const html=render({mint,holderCheck:check});
  assert.match(html,/CoinGecko reports 33%.*Holder data updated 2026-12-05.*more than 24 hours old.*Does not establish ownership/);
  assert.doesNotMatch(html,/2026-12-08/);
  assert.match(render({mint:'bad',holderCheck:check}),/couldn’t verify/);
  assert.ok(html.includes('data-q="Check holder count for '+mint+'"'));
  const history=render({mint,holderHistory:{mint,lead:'6 fewer holder addresses',limit:'Not a concentration measure',older:true,
    latest:{at:'2026-12-07T10:00:00Z',count:94},earlier:{at:'2026-12-06T10:00:00Z',count:100}}});
  assert.match(history,/Holder count.*6 fewer holder addresses.*Latest observation: 2026-12-07.*Earlier: 2026-12-06.*Not a concentration measure/);
  assert.doesNotMatch(history,/Check holder count change/);
});

test('Recorded judge case is one click, labeled historical, with a separate exact-mint live action', () => {
  const {readFileSync}=require('node:fs') as typeof import('node:fs');
  const site=path.join(process.cwd(),'src','dashboard','site');
  const index=readFileSync(path.join(site,'index.html'),'utf8'),app=readFileSync(path.join(site,'app.js'),'utf8');
  assert.match(index,/id="cat-case" data-case="triplet".*Replay a real case: TripleT/);
  const start=app.indexOf('  function recordedTripleT('),end=app.indexOf('  function listedMarketAnswer(');
  const scope={esc:String,short:(x:string)=>x.slice(0,4),when:String,isNum:Number.isFinite,usd:(x:number)=>'$'+x.toFixed(2),pct:(x:number)=>x+'%',TXT:null};
  const funcs=runInNewContext(app.slice(start,end)+'\n({recordedTripleT,movementAnswer})',scope);
  const m=funcs.recordedTripleT(), html=funcs.movementAnswer(m), mint=m.mint;
  assert.match(html,/Recorded case · Not live.*2026, 12:02 UTC/);
  assert.match(html,/doesn’t support the idea that selling picked up/);
  assert.match(html,/\$2069\.48 sold · 65\.7%.*\$11\.78 sold · 3\.5%/);
  assert.match(html,/https:\/\/www\.geckoterminal\.com\/solana\/pools\/3KFC/);
  assert.ok(html.includes('data-q="Check 1h trade activity for '+mint+'"'));
  assert.match(html,/Check current data/);
  assert.match(html,/<details class="brief-evidence"><summary>See the evidence<\/summary>.*2069/);
  assert.doesNotMatch(html,/Copy evidence note|Same window as last check/);
  assert.equal(m.activity.trend.prior.end,m.activity.trend.recent.start);
  const a=app.slice(app.indexOf('  function ask(question,'),app.indexOf('\n  function ',app.indexOf('  function ask(question,')+3));
  const messages:string[]=[];
  const ask=runInNewContext(a+'\nask',{
    ...scope, ...funcs, pinPoolHours:(x:unknown)=>x, S:{view:'home',bridge:null},LAST:mint,LAST_MOVE:{mint,window:'1h'},ASK_PENDING:false,
    say:(_:unknown,x:string)=>messages.push(x), document:{createElement:()=>({})},
    $:(id:string)=>id==='thread'?{appendChild:()=>{},scrollHeight:1}:null,
    exactAskMints:()=>[mint],D:{by:{}},
    askAi:()=>{throw new Error('an offline replay must not call the Worker');},
  });
  ask('Recorded case question',null,'triplet');
  ask('Check 1h trade activity for '+mint,'Check current TripleT activity');
  assert.match(messages[0],/Recorded case · Not live/);
  assert.match(messages[1],/live evidence check is unavailable/);
  assert.doesNotMatch(messages[1],/Recorded case|2069/);
});

test('Ask starts with an input and a closed market activity disclosure', () => {
  const {readFileSync}=require('node:fs') as typeof import('node:fs');
  const site=path.join(process.cwd(),'src','dashboard','site');
  const index=readFileSync(path.join(site,'index.html'),'utf8');
  assert.match(index,/<h1>Ask Guardian<\/h1>[\s\S]+<form id="ask"[\s\S]+<details class="ask-activity" id="ask-activity">/);
  assert.doesNotMatch(index,/<details[^>]*id="ask-activity"[^>]*\bopen\b/);
});

test('Listed comparison links both exact assets and declines a ranking on mismatched times',()=>{
  const fs=require('node:fs') as typeof import('node:fs');
  const app=fs.readFileSync(path.join(process.cwd(),'src','dashboard','site','app.js'),'utf8');
  const a=app.indexOf('  function listedPairAnswer('), z=app.indexOf('  function listedMarketAnswer(');
  const run=runInNewContext(app.slice(a,z)+'\nlistedPairAnswer',{isNum:Number.isFinite,esc:String,when:String,usd:(x:number)=>'$'+x,pct:(x:number)=>x+'%'});
  const vx={id:'bitcoin',name:'Bitcoin',cap:1000,updatedAt:'2026-12-08T13:20:00Z'};
  const vy={id:'ethereum',name:'Ethereum',cap:500,updatedAt:'2026-12-08T13:19:00Z'};
  assert.match(run({assets:[vx,vy],metric:'cap',order:0}),/Bitcoin reports the higher market cap.*coingecko.com\/en\/coins\/bitcoin.*coingecko.com\/en\/coins\/ethereum/);
  const result=run({assets:[vx,{...vy,updatedAt:'2026-12-08T13:10:00Z'}],metric:'cap',order:0});
  assert.match(result,/too far apart to rank/);
  assert.doesNotMatch(result,/reports the higher/);
  assert.match(run({assets:[vx,{...vy,cap:null}],metric:'cap',order:null}),/didn’t report market cap.*Not available/);
});

test('WIF and BONK Exit Check replays preserve exact pool, coverage and separate current-data action', () => {
  const {readFileSync}=require('node:fs') as typeof import('node:fs');
  const app=readFileSync(path.join(process.cwd(),'src','dashboard','site','app.js'),'utf8');
  const start=app.indexOf('  function recordedExitCase('),end=app.indexOf('  function buyRiskAnswer(',start);
  const {recordedExitCase,exitEvidenceAnswer}=runInNewContext(app.slice(start,end)+'\n({recordedExitCase,exitEvidenceAnswer})',{
    esc:String,when:String,isNum:Number.isFinite,usd:(v:number)=>'$'+v.toFixed(2),
  });
  for(const id of ['wif','bonk']){
    const a=recordedExitCase(id+'-500'),b=recordedExitCase(id+'-1000');
    assert.equal(a.mint,b.mint);
    assert.equal(a.exitCheck.address,b.exitCheck.address);
    assert.equal(a.exitCheck.quoteMint,b.exitCheck.quoteMint);
    assert.deepEqual(a.exitCheck.sampleWindow,b.exitCheck.sampleWindow);
    const small=exitEvidenceAnswer(a),large=exitEvidenceAnswer(b);
    assert.match(small,/Recorded case, not live.*Sales near \$500.*Historical swaps, not a quote.*What about \$1,000\?.*See the evidence.*solana.com\/tx\//);
    assert.match(large,/Same pool and recorded sample/);
    assert.ok(large.includes('data-q="Exit check for '+b.mint+' $1000"'));
    assert.doesNotMatch(large,/Trade samples were requested again|What about \$1,000/);
    if(id==='wif') {
      assert.match(large,/No comparable sale near \$1,000 was verified in the checked sample/);
      assert.doesNotMatch(large,/solana.com\/tx\//);
    }else assert.match(large,/\$942\.01 historical swap/);
  }
  assert.equal(recordedExitCase('constructor-500'),null);
});

test('Identical token names show full contracts and clearly pool-scoped context on choice', () => {
  const {readFileSync}=require('node:fs') as typeof import('node:fs');
  const app=readFileSync(path.join(process.cwd(),'src','dashboard','site','app.js'),'utf8');
  const source=app.slice(app.indexOf('  function renderAsk('),app.indexOf('  function askAi('));
  const render=runInNewContext(source+'\nrenderAsk',{
    LAST:null,LAST_MOVE:null,LAST_MARKET:null,LAST_MARKET_PAIR:null,md:String,isNum:Number.isFinite,
    usd:(x:number)=>'$'+x,esc:(x:unknown)=>String(x).replace(/</g,'&lt;').replace(/"/g,'&quot;'),
  });
  const mint='4CxjZyMNoF1p6eXHXHv1TWpS2X47CuUmLwtGe18spump';
  const pool='Ho1aSG6WGH1FfXdEHrK2f4Ggt1Hoxo9s5jcLMDqeyeBz';
  const html=render({mint:null,answer:'Choose which token',resolution:{code:'ambiguous',total:10,options:[
    {mint,sym:'MIHAO',name:'ni hao cat',pool:{address:pool,quote:'SOL',dex:'pumpswap',volume24h:622685}},
    {mint:pool,sym:'MIHAO',name:'ni hao cat',pool:{address:'bad',quote:'SOL',volume24h:9999999}},
  ]}});
  assert.match(html,/Showing 2 of 10 matches found.*Pool volume is not a recommendation/);
  assert.ok(html.includes(mint));
  assert.match(html,/ni hao cat \(MIHAO\).*Paired with SOL · pumpswap · 24h volume in this pool: \$622685/);
  assert.doesNotMatch(html,/9999999/);
  const third='EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';
  const folded=render({mint:null,answer:'Choose which token',resolution:{code:'ambiguous',total:10,options:[{mint},{mint:pool},{mint:third}]}});
  assert.match(folded,/Showing 2 of 10 matches found/);
  assert.ok(folded.indexOf(mint)<folded.indexOf('<details'));
  assert.ok(folded.indexOf('<details')<folded.indexOf(third));
  assert.match(folded,/<summary>Show 1 more match<\/summary>/);
});

test('Established ticker answer shows one token with provenance, alternatives only on request', () => {
  const {readFileSync}=require('node:fs') as typeof import('node:fs');
  const app=readFileSync(path.join(process.cwd(),'src','dashboard','site','app.js'),'utf8');
  const a=app.indexOf('  function establishedMarketAnswer('),b=app.indexOf('  function askAi(',a);
  const scope:any={LAST:null,LAST_MOVE:null,LAST_MARKET:null,short:(m:string)=>m.slice(0,4),when:String,
    usd:(v:number)=>'$'+v,pct:(v:number)=>v+'%',isNum:Number.isFinite,tile:(n:string,v:string)=>n+': '+v,esc:String};
  const render=runInNewContext(app.slice(a,b)+'\nrenderAsk',scope);
  const mint='4CxjZyMNoF1p6eXHXHv1TWpS2X47CuUmLwtGe18spump', pool='Ho1aSG6WGH1FfXdEHrK2f4Ggt1Hoxo9s5jcLMDqeyeBz', alt='8SgrE4156njxnRZV9oGc1vfWGxbenVwJTKEkZdMkSGy8';
  const reply={source:'coingecko-established-solana-match',mint,establishedMarket:{mint,address:pool,listing:'ni-hao-cat-2',
    name:'ni hao cat',price:0.0034,change24h:-3.2,alternatives:[{mint:alt,name:'ni hao cat'}]}};
  const html=render(reply);
  assert.match(html,/ni hao cat · Solana · 4Cxj.*CoinGecko’s listing matches this contract.*Price: \$0\.0034.*Not a safety rating/);
  assert.ok(html.includes('https://www.coingecko.com/en/coins/ni-hao-cat-2'));
  assert.match(html,/<summary>Different token\?<\/summary>/);
  assert.equal(scope.LAST,mint);
  assert.match(render({...reply,mint:alt}),/couldn’t verify/);
  assert.equal(scope.LAST,null);
});
