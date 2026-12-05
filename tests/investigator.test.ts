import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  appendSteps,
  cleanReport,
  fallbackPlan,
  loadInvestigatorConfig,
  parsePlan,
  pickTargets,
  readSteps,
  summarizeTraders,
  verifySteps,
  type RadarTokenLike,
} from '../src/agent/investigator';
import { investigate, type ToolContext } from '../scripts/investigate';

const { cfg, sha256 } = loadInvestigatorConfig(path.join(process.cwd(), 'config', 'investigator.json'));
const RULES = { version: cfg.version, hash: sha256 };
const T0 = Date.parse('2026-12-05T21:00:00Z');
const pass = { balanced: { verdict: 'pass' } };

test('investigator: config is inv1 with a fixed menu of four checks', () => {
  assert.equal(cfg.version, 'inv1');
  assert.deepEqual(cfg.tools, ['sell_quote', 'top_traders', 'real_volume', 'dev_history']);
  assert.match(sha256, /^[0-9a-f]{64}$/);
});

test('investigator: EXIT alerts come first, then confident preset passes by Upside; recent ones are skipped', () => {
  const radar: RadarTokenLike[] = [
    { mint: 'a', presets: pass, opportunity: 50 },
    { mint: 'b', presets: pass, opportunity: 90 },
    { mint: 'low', presets: pass, opportunity: 99, lowConfidence: true },
    { mint: 'fail', presets: { balanced: { verdict: 'fail' } }, opportunity: 99 },
    { mint: 'seen', presets: pass, opportunity: 95 },
  ];
  const alerts = [
    { mint: 'x', ts: new Date(T0 - 30 * 60_000).toISOString(), detail: 'Price -54% in 5 min' },
    { mint: 'old', ts: new Date(T0 - 5 * 3_600_000).toISOString() },
  ];
  const t = pickTargets(radar, alerts, { seen: new Date(T0 - 60 * 60_000).toISOString() }, cfg, T0);
  assert.deepEqual(t.map((x) => x.mint), ['x', 'b', 'a']);
  assert.equal(t[0].trigger, 'exit_alert');
  assert.match(t[0].why, /Price -54%/);
});

test('investigator: the AI plan keeps only menu items, at most three; bad answers fall back', () => {
  assert.deepEqual(parsePlan('ok {"checks":["top_traders","rm -rf","sell_quote","top_traders","dev_history","real_volume"],"why":"exit"}', cfg)?.checks, ['top_traders', 'sell_quote', 'dev_history']);
  assert.equal(parsePlan('no json here', cfg), null);
  assert.equal(parsePlan('{"checks":["fetch_url"]}', cfg), null);
  assert.deepEqual(fallbackPlan({ mint: 'm', symbol: null, trigger: 'exit_alert', why: '', verdict: '', facts: [] }, cfg), ['sell_quote', 'top_traders', 'dev_history']);
});

test('investigator: reports that give advice or call a token safe are refused', () => {
  assert.equal(cleanReport('This token is safe to hold.', 400), null);
  assert.equal(cleanReport('You should sell now.', 400), null);
  assert.equal(cleanReport('**Sells** go through.', 400), 'Sells go through.');
});

test('investigator: top traders summary skips bots and counts who sold out', () => {
  const body = { data: { attributes: { traders: [
    { token_balance: '0', total_buy_count: 3, total_sell_count: 2, total_buy_token_amount: '100', total_sell_token_amount: '100' },
    { token_balance: '50', total_buy_count: 1, total_sell_count: 0, total_buy_token_amount: '50', total_sell_token_amount: '0' },
    { token_balance: '1', total_buy_count: 900, total_sell_count: 900, total_buy_token_amount: '10', total_sell_token_amount: '9' },
  ] } } };
  assert.equal(summarizeTraders(body, cfg.topTraders), 'Of the 2 biggest traders, 1 sold out and 1 still hold');
  assert.equal(summarizeTraders({}, cfg.topTraders), null);
});

const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
  exitByMint: { m: { status: 'NO_ROUTE', text: 'No sell route: Jupiter found no way to sell $100.' } },
  realVolume: new Map(),
  radarBy: new Map([['m', { mint: 'm', devLaunchesSeen: 4, info: { devHoldingPct: 12.5 } }]]),
  traders: async () => { throw new Error('down'); },
  cfg,
  ...over,
});
const target = { mint: 'm', symbol: 'M', trigger: 'exit_alert' as const, why: 'Guardian Watch said get out', verdict: 'passes no preset', facts: [] };
let n = 0;
const now = () => new Date(T0 + n++ * 1000).toISOString();

test('investigator: the AI picks checks and writes the report; the verdict stays with the rules', async () => {
  const answers = ['{"checks":["sell_quote","dev_history"],"why":"Exit alert, so test the sell route first."}', 'Jupiter found no route to sell $100. The creator holds 12.5% and launched 4 tokens in 48h.'];
  const provider = { model: 'gemini-x', complete: async () => answers.shift()! };
  const steps = await investigate(target, ctx(), provider, 'r1', now);
  assert.deepEqual(steps.map((s) => `${s.step}:${s.actor}`), ['trigger:guardian', 'plan:ai', 'check:guardian', 'check:guardian', 'report:ai', 'verdict:rules']);
  assert.match(steps[2].text, /No sell route/);
  assert.match(steps[3].text, /holds 12\.5%.*launched 4 tokens/);
  assert.equal(steps[1].model, 'gemini-x');
  assert.equal(steps[5].text, 'The locked rules decide, not the AI: passes no preset.');
});

test('investigator: without AI it runs the standard checks, says so, and survives a failed call', async () => {
  const steps = await investigate(target, ctx(), null, 'r2', now);
  assert.match(steps[1].text, /^AI unavailable/);
  const tt = steps.find((s) => s.tool === 'top_traders');
  assert.match(tt!.text, /could not be read/);
  assert.equal(steps.find((s) => s.step === 'report')!.actor, 'guardian');
  const broken = { model: 'g', complete: async () => { throw new Error('400'); } };
  const s2 = await investigate(target, ctx(), broken, 'r3', now);
  assert.equal(s2[1].actor, 'guardian');
});

test('investigator: steps are hash-chained, verify, and a broken chain refuses appends', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-'));
  const steps = await investigate(target, ctx(), null, 'r4', now);
  appendSteps(dir, [], steps, RULES);
  const rows = readSteps(dir);
  assert.equal(rows.length, steps.length);
  assert.ok(verifySteps(rows));
  const bad = rows.map((r, i) => (i === 2 ? { ...r, text: 'edited' } : r));
  assert.equal(verifySteps(bad), false);
  assert.throws(() => appendSteps(dir, bad, steps, RULES), /broken/);
});

test('investigator: the preset words name the presets like the UI ("passes the Balanced and Degen presets")', () => {
  const radar: RadarTokenLike[] = [
    { mint: 'one', presets: { degen: { verdict: 'pass' } }, opportunity: 60 },
    { mint: 'two', presets: { balanced: { verdict: 'pass' }, degen: { verdict: 'pass' } }, opportunity: 70 },
    { mint: 'all', presets: { safe: { verdict: 'pass' }, balanced: { verdict: 'pass' }, degen: { verdict: 'pass' } }, opportunity: 80 },
  ];
  const t = pickTargets(radar, [], {}, cfg, T0);
  assert.deepEqual(t.map((x) => x.why), ['It passes the Safe, Balanced and Degen presets', 'It passes the Balanced and Degen presets', 'It passes the Degen preset']);
});
