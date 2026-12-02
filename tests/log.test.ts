/**
 * Tahap 1 — unit tests for the centralized logger (src/agent/log.ts).
 * Hermetic: no network, no wallet, no filesystem. Each case sets
 * SANITIZED_LOG explicitly (with restore) so results do not depend
 * on the ambient environment (CI sets SANITIZED_LOG=1 on the test step).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatFatal,
  installGlobalHandlers,
  isSanitizedLog,
  sanitizeLine,
} from '../src/agent/log';

function withSanitized(on: boolean, fn: () => void) {
  const prev = process.env.SANITIZED_LOG;
  if (on) process.env.SANITIZED_LOG = '1';
  else delete process.env.SANITIZED_LOG;
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env.SANITIZED_LOG;
    else process.env.SANITIZED_LOG = prev;
  }
}

const ADDR = 'B'.repeat(44); // synthetic repeated-char address (valid base58 format, no owner — never a real address)
const SIG = '5'.repeat(44) + 'K'.repeat(44); // 88-char base58, synthetic

test('sanitizeLine redacts a 44-char base58 address', () => {
  assert.equal(sanitizeLine(`wallet ${ADDR} balance`), 'wallet [REDACTED] balance');
});

test('sanitizeLine redacts an 88-char base58 signature', () => {
  assert.equal(sanitizeLine(`tx ${SIG} confirmed`), 'tx [REDACTED] confirmed');
});

test('sanitizeLine redacts dollar amounts', () => {
  assert.equal(sanitizeLine('Total: $1,234.56 and $0.09'), 'Total: $[REDACTED] and $[REDACTED]');
});

test('sanitizeLine redacts bare 7+ digit numbers', () => {
  assert.equal(sanitizeLine('lamports 2500000000 slot 309123456'), 'lamports [REDACTED] slot [REDACTED]');
});

test('sanitizeLine leaves safe lines unchanged', () => {
  for (const line of [
    'Decision: no-data (dry-run)',
    'Prices: live-demo (CoinGecko demo mode, 1 calls)',
    'Trades planned: 0',
    'txSignatures: 0',
    'CoinGecko request failed — cycle aborted, no decision, no transaction.',
  ]) {
    assert.equal(sanitizeLine(line), line, `safe line must pass through unchanged: ${line}`);
  }
});

test('formatFatal sanitized: CoinGecko 429 with canary body -> classified, no body', () => {
  withSanitized(true, () => {
    const err = new Error(`CoinGecko 429 on /simple/price: {"error":"limit","addr":"${ADDR}","sig":"${SIG}"}`);
    const out = formatFatal(err);
    assert.equal(out, 'CoinGecko request failed — cycle aborted, no decision, no transaction.');
    assert.equal(out.includes(ADDR), false);
    assert.equal(out.includes(SIG), false);
    assert.equal(out.includes('429'), false, 'no status code interpolation either');
  });
});

test('formatFatal sanitized: unknown error with canary URL + stack + signature -> generic', () => {
  withSanitized(true, () => {
    const err = new Error(`fetch failed for https://api.telegram.org/bot123456:AAF${SIG}/sendMessage addr ${ADDR}`);
    err.stack = `Error: fetch failed\n    at somewhere (${ADDR})\n    tx ${SIG}`;
    const out = formatFatal(err);
    assert.match(out, /^Cycle failed \(Error\) — no decision, no transaction\.$/);
    assert.equal(out.includes(ADDR), false);
    assert.equal(out.includes(SIG), false);
    assert.equal(out.includes('https://'), false, 'no URL in sanitized output');
    assert.equal(out.includes('at somewhere'), false, 'no stack trace in sanitized output');
  });
});

test('formatFatal sanitized: ProEndpointError classified by name', () => {
  withSanitized(true, () => {
    const err = new Error('Pro-only endpoint /coins/markets needs COINGECKO_API_KEY (Analyst key not set yet)');
    err.name = 'ProEndpointError';
    assert.equal(
      formatFatal(err),
      'Pro-only endpoint requested without an API key — cycle aborted, no decision, no transaction.',
    );
  });
});

test('formatFatal sanitized: weird error name falls back to Error', () => {
  withSanitized(true, () => {
    const err = new Error('something broke');
    err.name = 'Weird Name With Spaces';
    assert.match(formatFatal(err), /^Cycle failed \(Error\) — no decision, no transaction\.$/);
  });
});

test('formatFatal non-sanitized returns the full message (control)', () => {
  withSanitized(false, () => {
    const err = new Error(`CoinGecko 429 on /simple/price: ${ADDR}`);
    assert.equal(formatFatal(err), `Error: CoinGecko 429 on /simple/price: ${ADDR}`);
  });
});

test('formatFatal never throws on weird inputs', () => {
  withSanitized(true, () => {
    for (const input of [null, undefined, 'plain string reason', 42, {}]) {
      assert.doesNotThrow(() => formatFatal(input));
      assert.match(formatFatal(input), /Cycle failed \(/);
    }
  });
});

test('installGlobalHandlers is idempotent', () => {
  // node --test runs each file in its own process, so installing
  // handlers here cannot leak into other test files.
  const before = process.listenerCount('uncaughtException');
  installGlobalHandlers();
  const afterFirst = process.listenerCount('uncaughtException');
  installGlobalHandlers();
  const afterSecond = process.listenerCount('uncaughtException');
  assert.equal(afterFirst, before + 1, 'first install adds exactly one listener');
  assert.equal(afterSecond, afterFirst, 'second install is a no-op');
  assert.equal(isSanitizedLog(), process.env.SANITIZED_LOG === '1');
});
