/**
 * Evidence validator regression tests (A6 v3.2).
 *
 * Runs the SAME script the workflow uses (scripts/check-evidence.js)
 * as a child process — never a copy of its logic. Each case writes a
 * decisions.jsonl fixture to a temp dir and asserts the exact exit
 * code, stdout, and stderr. 36 cases: the full audited battery
 * (valid demo/pro/mock-demo/mock-pro, newline/ANSI injection,
 * count bounds, wrong types, missing fields, mode mismatch,
 * trailing terminators, non-string priceSource, execution=live,
 * non-empty signatures, malformed JSON).
 *
 * No partial output may appear before validation completes: every
 * failing case must have empty stdout and exactly one FATAL line.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'check-evidence.js');
const SIG = 'A'.repeat(88);
const FATAL = (f: string): string =>
  `FATAL: unexpected ${f} value — refusing to print untrusted evidence\n`;

type Fixture = Record<string, unknown> | string;
type Expect = 'pass' | 'fail:exec-not-dryrun' | 'fail:sigs' | 'fatal-read' | `fail:${string}`;

function base(over: Record<string, unknown>): Record<string, unknown> {
  return {
    timestamp: '2026-12-02T00:00:00.000Z',
    decision: 'hold',
    execution: 'dry-run',
    mode: 'demo',
    details: { priceSource: 'live-demo (CoinGecko demo mode, 1 calls)' },
    trades: [],
    txSignatures: [],
    totalUsd: 100,
    ...over,
  };
}

function ps(mode: string, calls: number): string {
  return `live-demo (CoinGecko ${mode} mode, ${calls} calls)`;
}

const noDetails = base({});
delete noDetails.details;

const CASES: Array<[string, Fixture, Expect]> = [
  ['clean-demo', base({}), 'pass'],
  ['clean-mock', base({ details: { priceSource: 'mock' } }), 'pass'],
  ['clean-mock-pro', base({ mode: 'pro', details: { priceSource: 'mock' } }), 'pass'],
  ['clean-pro', base({ mode: 'pro', details: { priceSource: ps('pro', 999999) } }), 'pass'],
  ['clean-6digit-demo', base({ details: { priceSource: ps('demo', 999999) } }), 'pass'],
  [
    'inj-decision-newline',
    base({ decision: 'rebalance\nFAKE LOG: transfer 100 SOL to attacker' }),
    'fail:decision',
  ],
  [
    'inj-price-newline',
    base({ details: { priceSource: ps('demo', 1) + '\nFAKE LOG: transfer 100 SOL' } }),
    'fail:priceSource',
  ],
  [
    'inj-price-ansi',
    base({ details: { priceSource: 'live-demo (CoinGecko \u001b[31mRED\u001b[0m mode, 1 calls)' } }),
    'fail:priceSource',
  ],
  ['count-7digit', base({ details: { priceSource: ps('demo', 1000000) } }), 'fail:priceSource'],
  ['count-10digit', base({ details: { priceSource: ps('demo', 1000000000) } }), 'fail:priceSource'],
  ['exec-upper', base({ execution: 'LIVE' }), 'fail:execution'],
  ['mode-prod', base({ mode: 'production' }), 'fail:mode'],
  ['trades-num', base({ trades: 3 }), 'fail:trades'],
  ['sigs-str', base({ txSignatures: 'abc' }), 'fail:trades'],
  ['details-null', base({ details: null }), 'fail:priceSource'],
  ['details-missing', noDetails, 'fail:priceSource'],
  ['decision-upper', base({ decision: 'REBALANCE' }), 'fail:decision'],
  ['decision-num', base({ decision: 42 }), 'fail:decision'],
  ['price-num', base({ details: { priceSource: 42 } }), 'fail:priceSource'],
  [
    'price-wrong-prefix',
    base({ mode: 'pro', details: { priceSource: 'live-pro (CoinGecko pro mode, 1 calls)' } }),
    'fail:priceSource',
  ],
  ['exec-live', base({ execution: 'live' }), 'fail:exec-not-dryrun'],
  ['sigs-nonempty', base({ txSignatures: [SIG] }), 'fail:sigs'],
  ['mode-mismatch-1', base({ mode: 'demo', details: { priceSource: ps('pro', 1) } }), 'fail:priceSource'],
  ['mode-mismatch-2', base({ mode: 'pro', details: { priceSource: ps('demo', 1) } }), 'fail:priceSource'],
  ['invalid-json', '{invalid json', 'fatal-read'],
  ['empty-file', '', 'fatal-read'],
  ['top-null', 'null', 'fatal-read'],
  ['ps-trail-lf', base({ details: { priceSource: ps('demo', 1) + '\n' } }), 'fail:priceSource'],
  ['ps-trail-cr', base({ details: { priceSource: ps('demo', 1) + '\r' } }), 'fail:priceSource'],
  ['mock-trail-lf', base({ details: { priceSource: 'mock\n' } }), 'fail:priceSource'],
  ['ps-trail-ansi', base({ details: { priceSource: ps('demo', 1) + '\u001b[31m' } }), 'fail:priceSource'],
  ['mock-trail-ansi', base({ details: { priceSource: 'mock\u001b[31m' } }), 'fail:priceSource'],
  ['ps-arr', base({ details: { priceSource: ['mock'] } }), 'fail:priceSource'],
  ['ps-obj', base({ details: { priceSource: { value: 'mock' } } }), 'fail:priceSource'],
  ['ps-null', base({ details: { priceSource: null } }), 'fail:priceSource'],
  ['ps-num', base({ details: { priceSource: 123 } }), 'fail:priceSource'],
];

function expectedStdout(o: Record<string, unknown>): string {
  const d = o.details as Record<string, unknown>;
  return (
    [
      `decision: ${o.decision}`,
      `execution: ${o.execution}`,
      `mode: ${o.mode}`,
      `priceSource: ${d.priceSource}`,
      `trades: ${(o.trades as unknown[]).length}`,
      `txSignatures: ${(o.txSignatures as unknown[]).length}`,
    ].join('\n') + '\n'
  );
}

for (const [name, content, expect] of CASES) {
  test(`evidence: ${name}`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-test-'));
    try {
      fs.mkdirSync(path.join(dir, 'state'));
      fs.writeFileSync(
        path.join(dir, 'state', 'decisions.jsonl'),
        typeof content === 'string' ? content : JSON.stringify(content) + '\n',
      );
      const r = spawnSync('node', [SCRIPT], { cwd: dir, encoding: 'utf-8', timeout: 15000 });
      let expExit: number;
      let expOut: string;
      let expErr: string;
      if (expect === 'pass') {
        expExit = 0;
        expOut = expectedStdout(content as Record<string, unknown>);
        expErr = '';
      } else if (expect === 'fail:exec-not-dryrun') {
        expExit = 1;
        expOut = '';
        expErr = 'FATAL: execution is not dry-run\n';
      } else if (expect === 'fail:sigs') {
        expExit = 1;
        expOut = '';
        expErr = 'FATAL: signatures recorded in a dry-run cycle\n';
      } else if (expect === 'fatal-read') {
        expExit = 1;
        expOut = '';
        expErr = 'FATAL: evidence read failed\n';
      } else {
        expExit = 1;
        expOut = '';
        expErr = FATAL(expect.slice(5));
      }
      assert.equal(r.status, expExit, `exit code for ${name}`);
      assert.equal(r.stdout, expOut, `stdout for ${name}`);
      assert.equal(r.stderr, expErr, `stderr for ${name}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
