/**
 * Warning-printer regression tests (Diff A).
 *
 * T-WARN-1: with NODE_OPTIONS=--no-warnings, a warning carrying a
 *   newline/ANSI name and canary text must not appear in output;
 *   only the handler's fixed constant line may print.
 * T-WARN-2: control without the flag — Node's default warning
 *   printer must print the warning (proving the handler alone does
 *   not suppress it). The child env explicitly deletes NODE_OPTIONS
 *   so an ambient CI value cannot mask the control.
 *
 * Both tests spawn a child node process: NODE_OPTIONS is read at
 * startup, so it cannot be set in-process. The child loads the
 * BUILT logger (dist/src/agent/log.js) — the workflow builds before
 * testing, same as the binary tests in read-only.test.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const LOG_JS = path.join(__dirname, '..', 'src', 'agent', 'log.js');
const CONSTANT = 'Process warning occurred — details withheld.\n';
const NAME_CANARY = 'Evil\nCANARY_WARN_7F3A9\u001b[31m';
const MSG_CANARY = 'canary message CANARY_MSG_9B2E1 with \u001b[31mANSI\u001b[0m';

const CHILD_SRC = `
const { installGlobalHandlers } = require(process.argv[2]);
const spec = JSON.parse(process.argv[3]);
installGlobalHandlers();
const err = new Error(spec.message);
err.name = spec.name;
process.emitWarning(err);
`;

function runProbe(opts: { noWarnings: boolean; name: string; message: string }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warn-test-'));
  try {
    const childPath = path.join(dir, 'probe.cjs');
    fs.writeFileSync(childPath, CHILD_SRC);
    const env: NodeJS.ProcessEnv = { ...process.env, SANITIZED_LOG: '1' };
    if (opts.noWarnings) env.NODE_OPTIONS = '--no-warnings';
    else delete env.NODE_OPTIONS;
    return spawnSync(
      'node',
      [childPath, LOG_JS, JSON.stringify({ name: opts.name, message: opts.message })],
      { cwd: dir, encoding: 'utf-8', env, timeout: 15000 },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('T-WARN-1: with --no-warnings, crafted warning name/message never reach stderr', () => {
  const r = runProbe({ noWarnings: true, name: NAME_CANARY, message: MSG_CANARY });
  assert.equal(r.status, 0, 'child must exit 0');
  assert.equal(r.stdout, '', 'child prints nothing to stdout');
  assert.equal(r.stderr, CONSTANT, 'stderr must be exactly the handler constant line');
  assert.equal(r.stderr.includes('CANARY_WARN_7F3A9'), false, 'name canary must not leak');
  assert.equal(r.stderr.includes('CANARY_MSG_9B2E1'), false, 'message canary must not leak');
  assert.equal(r.stderr.includes('\u001b'), false, 'no ANSI escape in stderr');
});

test('T-WARN-2: control without the flag — Node default printer prints the warning', () => {
  const r = runProbe({
    noWarnings: false,
    name: 'TestWarningControl',
    message: 'benign control message for T-WARN-2',
  });
  assert.equal(r.status, 0, 'child must exit 0');
  assert.equal(r.stdout, '', 'child prints nothing to stdout');
  assert.ok(r.stderr.includes('TestWarningControl'), 'default printer must print the warning name');
  assert.ok(
    r.stderr.includes('benign control message for T-WARN-2'),
    'default printer must print the warning message',
  );
  assert.ok(
    r.stderr.includes('Process warning occurred — details withheld.'),
    'handler constant line must still print',
  );
});
