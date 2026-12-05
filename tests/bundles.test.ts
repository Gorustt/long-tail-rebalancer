import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { applyBundles, bundleSummary, funderFromTx, inGreyZone, mergeByFunder, parseTopHolders, type Funding } from '../src/agent/bundles';
import { fallbackPlan, INVESTIGATOR_CONFIG_PATH, loadInvestigatorConfig, parsePlan, planMessages, type Target } from '../src/agent/investigator';
import { makeBundleRunner } from '../scripts/investigate';

const { cfg } = loadInvestigatorConfig(path.join(process.cwd(), INVESTIGATOR_CONFIG_PATH));
const b = cfg.bundle!;
const W = (i: number) => `Wallet${String(i).padStart(3, '0')}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`;

test('bundles: inv2 config adds bundle_check with a grey zone and a changelog', () => {
  assert.equal(cfg.version, 'inv2');
  assert.ok(cfg.tools.includes('bundle_check'));
  assert.deepEqual(b.greyZone, { minTop10Pct: 10, maxTop10Pct: 30 });
  assert.equal(b.mergedTop10DangerPct, 30);
  assert.match((cfg as unknown as { changelog: string[] }).changelog.join(' '), /inv2/);
});

test('bundles: offered only in the grey zone', () => {
  const t = (top10Pct: number | null): Target => ({ mint: 'm', symbol: 'X', trigger: 'flag', why: 'It passes degen', verdict: 'passes degen', facts: [], top10Pct });
  assert.equal(inGreyZone(20, b), true);
  assert.equal(inGreyZone(45, b), false);
  assert.equal(inGreyZone(null, b), false);
  assert.match(planMessages(t(20), cfg)[1].content, /bundle_check/);
  assert.doesNotMatch(planMessages(t(50), cfg)[1].content, /bundle_check/);
  assert.deepEqual(parsePlan('{"checks":["bundle_check","sell_quote"],"why":"x"}', cfg, t(50))?.checks, ['sell_quote']);
  assert.ok(fallbackPlan(t(20), cfg).includes('bundle_check'));
  assert.ok(!fallbackPlan(t(5), cfg).includes('bundle_check'));
});

test('bundles: top holders skip the pool and program accounts', () => {
  const raw = { data: { attributes: { holders: [
    { address: 'POOL', percentage: '40', label: 'Raydium LP' },
    { address: 'PROG', percentage: '10' },
    { address: 'A', percentage: '5.5' },
    { address: 'B', percentage: 'x' },
  ] } } };
  assert.deepEqual(parseTopHolders(raw, new Set(['PROG']), 20), [{ address: 'A', pct: 5.5 }]);
});

test('bundles: funder read from a system transfer or createAccount, outer or inner', () => {
  const tx = (ixs: unknown[], inner: unknown[] = []) => ({ blockTime: 100, transaction: { message: { instructions: ixs } }, meta: { innerInstructions: [{ instructions: inner }] } });
  const tr = (source: string, destination: string) => ({ program: 'system', parsed: { type: 'transfer', info: { source, destination, lamports: 1 } } });
  assert.deepEqual(funderFromTx(tx([tr('F', 'W')]), 'W'), { funder: 'F', at: 100 });
  assert.deepEqual(funderFromTx(tx([], [{ program: 'system', parsed: { type: 'createAccount', info: { source: 'G', newAccount: 'W' } } }]), 'W'), { funder: 'G', at: 100 });
  assert.deepEqual(funderFromTx(tx([tr('W', 'Z')]), 'W'), { funder: null, at: 100 });
  assert.deepEqual(funderFromTx(null, 'W'), { funder: null, at: null });
});

test('bundles: wallets with one funder inside the window merge; far apart or unknown stay alone', () => {
  const holders = Array.from({ length: 20 }, (_, i) => ({ address: W(i), pct: 2 }));
  const funding: Record<string, Funding> = {};
  for (let i = 0; i < 8; i++) funding[W(i)] = { funder: 'BundlerFunderAAAA', at: 1000 + i * 60 };
  funding[W(8)] = { funder: 'BundlerFunderAAAA', at: 1000 + 7 * 60 + 3 * 3600 }; // hours later: its own cluster
  funding[W(9)] = { funder: null, at: null };
  const r = mergeByFunder(holders, funding, b);
  assert.equal(r.rawTop10Pct, 20);
  assert.equal(r.groups[0].wallets, 8);
  assert.equal(r.insidersPct, 16);
  assert.equal(r.mergedTop10Pct, 16 + 9 * 2);
  assert.match(bundleSummary(r, b), /^Not spread out: .* top 10 hold 34% \(20% before grouping\)/);
  const none = mergeByFunder(holders, {}, b);
  assert.equal(none.mergedTop10Pct, 20);
  assert.match(bundleSummary(none, b), /No shared funders/);
});

test('bundles: applyBundles swaps "Spread out" for a red only above the threshold', () => {
  const mk = (mint: string) => ({ mint, brief: { reds: [], greens: [{ text: 'Spread out: top 10 wallets hold 20%', source: 'GeckoTerminal' }] } });
  const tokens = [mk('hi'), mk('lo')];
  const res = (merged: number) => ({ rawTop10Pct: 20, mergedTop10Pct: merged, insidersPct: 12, groups: [{ funder: 'Bund…AAAA', wallets: 6, pct: 12 }], holdersRead: 20, fundersFound: 18 });
  const n = applyBundles(tokens, { hi: { at: 't', result: res(34) }, lo: { at: 't', result: res(25) } }, b);
  assert.equal(n, 1);
  assert.equal(tokens[0].brief.greens.length, 0);
  assert.match((tokens[0].brief.reds as { text: string }[])[0].text, /^Not spread out/);
  assert.equal(tokens[1].brief.greens.length, 1);
  applyBundles(tokens, { hi: { at: 't', result: res(34) } }, b);
  assert.equal(tokens[0].brief.reds.length, 1, 'idempotent');
});

test('bundles: runner pages signatures, reads the oldest tx and caches each wallet', async () => {
  let sigCalls = 0;
  let txCalls = 0;
  const conn = {
    getSignaturesForAddress: async () => {
      sigCalls++;
      return [{ signature: 'new' }, { signature: 'old' }];
    },
    getParsedTransaction: async (sig: string) => {
      txCalls++;
      assert.equal(sig, 'old');
      return { blockTime: 5, transaction: { message: { instructions: [{ program: 'system', parsed: { type: 'transfer', info: { source: 'FUNDER', destination: 'So11111111111111111111111111111111111111112', lamports: 1 } } }] } }, meta: null };
    },
  };
  const holders = { data: { attributes: { holders: [
    { address: 'So11111111111111111111111111111111111111112', percentage: '9' },
    { address: 'Vote111111111111111111111111111111111111111', percentage: '8' },
    { address: 'PoolAddr', percentage: '30' },
  ] } } };
  const cache: Record<string, Funding> = {};
  const run = makeBundleRunner(conn as never, async () => holders, cache, { ...b, rpcSpacingMs: 0 });
  const r = await run('mint', 'PoolAddr');
  assert.equal(r?.holdersRead, 2);
  assert.equal(cache['So11111111111111111111111111111111111111112'].funder, 'FUNDER');
  const calls = sigCalls;
  await run('mint', 'PoolAddr');
  assert.equal(sigCalls, calls, 'cached wallets are not asked again');
  assert.equal(txCalls, 2);
});
