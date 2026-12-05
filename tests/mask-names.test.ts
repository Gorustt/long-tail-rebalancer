import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { maskSymbols, maskSnapshotDir } from '../src/server/mask-names';

const MINT = 'So11111111111111111111111111111111111111112';
const M2 = 'yhoxN5unTGDvEEy6W8NdTqzdR9zYPMsCdVbsEiNbaCk';

test('maskSymbols: every {mint, symbol} pair gets its display name, nested too', () => {
  const out = maskSymbols({
    targets: [{ mint: M2, symbol: 'PORNHUB', level: 'HOLD' }],
    caughtEarly: [{ mint: M2, symbol: 'P=NIS', peak: 2.6 }],
    deep: { rows: [{ mint: M2, symbol: 'KINDELIA' }] },
    noMint: { symbol: 'PORNHUB' },
  });
  assert.equal(out.targets[0].symbol, `P***HUB · ${M2.slice(0, 4)}`);
  // Masking twice changes nothing (the collector masks before and after later steps).
  assert.deepEqual(maskSymbols(out), out);
  assert.notEqual(out.caughtEarly[0].symbol, 'P=NIS');
  assert.equal(out.deep.rows[0].symbol, 'KINDELIA');
  // Without a mint the field is left as it is (it may not be a token name).
  assert.equal(out.noMint.symbol, 'PORNHUB');
  assert.equal(out.targets[0].level, 'HOLD');
});

test('maskSnapshotDir: rewrites only files that change, keeps JSON valid', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mask-'));
  fs.writeFileSync(path.join(dir, 'watch.json'), JSON.stringify({ targets: [{ mint: MINT, symbol: 'SHITCOIN' }] }));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ mode: 'snapshot' }));
  fs.writeFileSync(path.join(dir, 'bad.json'), '{not json');
  const changed = maskSnapshotDir(dir);
  assert.deepEqual(changed, ['watch.json']);
  const w = JSON.parse(fs.readFileSync(path.join(dir, 'watch.json'), 'utf8'));
  assert.equal(w.targets[0].symbol, `S***COIN · ${MINT.slice(0, 4)}`);
  assert.equal(fs.readFileSync(path.join(dir, 'bad.json'), 'utf8'), '{not json');
  assert.deepEqual(maskSnapshotDir(path.join(dir, 'missing')), []);
});

test('maskSymbols: a name next to a mint is masked, unless it already came out of displayName', () => {
  const out = maskSymbols({
    shortList: [{ mint: M2, symbol: 'P=NIS', name: 'p=nis' }],
    radar: [{ mint: M2, name: 'A very long token name …', nameUnverified: false }],
    plain: [{ mint: M2, name: 'Quantum Intelligence' }],
  });
  assert.notEqual(out.shortList[0].name, 'p=nis');
  assert.equal(out.radar[0].name, 'A very long token name …');
  assert.equal(out.plain[0].name, 'Quantum Intelligence');
});
