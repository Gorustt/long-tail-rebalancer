import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { applyToRadar, classifyMint, type RadarTokenLike, feeText, loadToken2022Config, TOKEN2022_CONFIG_PATH } from '../src/intelligence/token2022';
import { scanMints } from '../scripts/token2022';

const { cfg } = loadToken2022Config(path.join(__dirname, '..', '..', TOKEN2022_CONFIG_PATH));
const T22 = cfg.programs.token2022;
const mintAcct = (extensions: unknown[]) => ({ owner: T22, data: { program: 'spl-token-2022', parsed: { type: 'mint', info: { extensions } } } });
const meta = [{ extension: 'metadataPointer', state: {} }, { extension: 'tokenMetadata', state: {} }];

test('t22-v1 config: five traps, locked version name, changelog', () => {
  assert.equal(cfg.version, 't22-v1');
  assert.deepEqual(Object.keys(cfg.traps).sort(), ['defaultAccountStateFrozen', 'nonTransferable', 'pausable', 'permanentDelegate', 'transferHook']);
  assert.ok(cfg.changelog[0].startsWith('t22-v1'));
});

test('classic SPL mint and unreadable mint are never a danger', () => {
  assert.deepEqual(classifyMint({ owner: cfg.programs.token, data: {} }, cfg).traps, []);
  assert.equal(classifyMint({ owner: cfg.programs.token, data: {} }, cfg).program, 'token');
  assert.equal(classifyMint(null, cfg).program, null);
  assert.equal(classifyMint({ owner: 'Other111', data: {} }, cfg).program, 'other');
});

test('pump-style Token-2022 with metadata only: no trap', () => {
  const r = classifyMint(mintAcct(meta), cfg);
  assert.equal(r.program, 'token2022');
  assert.deepEqual(r.traps, []);
  assert.equal(r.fee, null);
  assert.deepEqual(r.extensions, ['metadata pointer', 'token metadata']);
});

test('each trap extension is a hard danger only when it is live', () => {
  const codes = (exts: unknown[]) => classifyMint(mintAcct([...meta, ...exts]), cfg).traps.map((t) => t.code);
  assert.deepEqual(codes([{ extension: 'permanentDelegate', state: { delegate: 'Del1111111111111' } }]), ['permanentDelegate']);
  assert.deepEqual(codes([{ extension: 'permanentDelegate', state: { delegate: null } }]), []);
  assert.deepEqual(codes([{ extension: 'nonTransferable' }]), ['nonTransferable']);
  assert.deepEqual(codes([{ extension: 'defaultAccountState', state: { accountState: 'frozen' } }]), ['defaultAccountStateFrozen']);
  assert.deepEqual(codes([{ extension: 'defaultAccountState', state: { accountState: 'initialized' } }]), []);
  assert.deepEqual(codes([{ extension: 'pausableConfig', state: { authority: 'Auth111111111111', paused: false } }]), ['pausable']);
  assert.deepEqual(codes([{ extension: 'pausableConfig', state: { authority: null, paused: false } }]), []);
  assert.deepEqual(codes([{ extension: 'transferHook', state: { authority: null, programId: 'Hook111111111111' } }]), ['transferHook']);
  const noHook = classifyMint(mintAcct([...meta, { extension: 'transferHook', state: { authority: 'Auth111111111111', programId: null } }]), cfg);
  assert.deepEqual(noHook.traps, []);
  assert.match(noHook.notes[0], /can add one later/);
});

test('a known transfer hook program is not a trap', () => {
  const c2 = { ...cfg, knownTransferHookPrograms: ['Hook111111111111'] };
  assert.deepEqual(classifyMint(mintAcct([{ extension: 'transferHook', state: { programId: 'Hook111111111111' } }]), c2).traps, []);
});

test('transfer fee is flagged with rate and who can change it, not a danger', () => {
  const r = classifyMint(mintAcct([...meta, { extension: 'transferFeeConfig', state: { transferFeeConfigAuthority: 'FeeAuthority1111111111', newerTransferFee: { epoch: 1, maximumFee: 5000, transferFeeBasisPoints: 250 } } }]), cfg);
  assert.deepEqual(r.traps, []);
  assert.deepEqual(r.fee, { bps: 250, maxFee: '5000', authority: 'FeeAuthority1111111111' });
  assert.equal(feeText(r.fee!), 'Transfer fee 2.5% on every transfer, including sells; FeeA…1111 can change it');
  const zero = classifyMint(mintAcct([{ extension: 'transferFeeConfig', state: { transferFeeConfigAuthority: null, newerTransferFee: { transferFeeBasisPoints: 0 } } }]), cfg);
  assert.equal(zero.fee, null);
});

test('an empty or unparseable extension list is not checked, never a danger', () => {
  const r = classifyMint(mintAcct([]), cfg);
  assert.equal(r.unchecked, true);
  assert.deepEqual(r.traps, []);
  const u = classifyMint(mintAcct([...meta, { extension: 'unparseableExtension' }]), cfg);
  assert.equal(u.unchecked, true);
});

test('applyToRadar: a trap fails every preset, leads the reds and adds a danger code', () => {
  const scans = {
    A: classifyMint(mintAcct([{ extension: 'permanentDelegate', state: { delegate: 'Del1111111111111' } }]), cfg),
    B: classifyMint(mintAcct([...meta, { extension: 'transferFeeConfig', state: { transferFeeConfigAuthority: null, newerTransferFee: { transferFeeBasisPoints: 100 } } }]), cfg),
    C: classifyMint({ owner: cfg.programs.token, data: {} }, cfg),
  };
  const tokens: RadarTokenLike[] = [
    { mint: 'A', dangers: [], presets: { safe: { verdict: 'pass' }, degen: { verdict: 'pass' } }, brief: { reds: [{ text: 'x', source: 'GeckoTerminal' }] } },
    { mint: 'B', presets: { degen: { verdict: 'pass' } }, safetyReasons: ['Mint authority revoked'] },
    { mint: 'C', presets: { degen: { verdict: 'pass' } } },
  ];
  assert.equal(applyToRadar(tokens, scans), 1);
  assert.deepEqual(tokens[0].dangers, ['t22:permanentDelegate']);
  assert.equal(tokens[0].presets!.safe.verdict, 'fail');
  assert.match(String(tokens[0].presets!.degen.reason), /^Danger: Token-2022 trap/);
  assert.equal(tokens[0].brief!.reds![0].source, 'Solana RPC (Token-2022)');
  assert.equal(tokens[0].brief!.reds!.length, 2);
  assert.equal(tokens[1].presets!.degen.verdict, 'pass');
  assert.match(String(tokens[1].safetyReasons![0]), /^Transfer fee 1%/);
  assert.equal(tokens[2].token2022, undefined);
  // Re-applying does not duplicate codes or reds.
  applyToRadar(tokens, scans);
  assert.deepEqual(tokens[0].dangers, ['t22:permanentDelegate']);
  assert.equal(tokens[0].brief!.reds!.length, 2);
});

test('scanMints batches, retries once, and marks a failed batch unreadable', async () => {
  const c = { ...cfg, read: { batchSize: 2, maxMints: 10, spacingMs: 0 } };
  let calls = 0;
  const r = await scanMints(['A', 'B', 'C'], async (chunk) => {
    calls += 1;
    if (chunk[0] === 'C') throw new Error('rpc down');
    return chunk.map(() => ({ owner: c.programs.token, data: {} }));
  }, c);
  assert.equal(r.A.program, 'token');
  assert.equal(r.C.program, null);
  assert.equal(calls, 3);
});
