/**
 * Guardian AI v2 — quote/execution separation guard (P0 Stage A5).
 *
 * Baseline: Technical Specification v1.4 §6 rule 6 + §8 and P0
 * Implementation Plan v1.1 (Stage A5).
 *
 * Proven here (static import-graph check over src/analysis/ and
 * src/chat/):
 * - No import of `executeOrder` or any signing material (Keypair,
 *   loadKeypairFromEnv, sign/send transaction helpers) anywhere in
 *   the analysis or chat layer.
 * - No import from the execution layer (src/actions/*) and no import
 *   from src/agent/* except the three read-only modules the
 *   pre-existing AI Chat design already uses (see below).
 * - `new PublicKey()` appears only in src/analysis/validate.ts,
 *   where it is the validation itself (inside try/catch, A1 rule 1).
 *
 * Read-only agent imports (pre-existing AI Chat design, NOT
 * execution): src/agent/state (loadAgentState reads state),
 * src/agent/decision-log (DecisionLog reads decisions.jsonl),
 * src/agent/policy (loadPolicy reads policy.json). These three read
 * files; they cannot sign, approve, or execute. Every other
 * src/agent/* import (approval-store, exit-approval, intent,
 * unknown-lock, index, context, holdings, log) is forbidden, as is
 * any src/actions/* import. If the owner wants zero agent imports
 * in chat, that is a separate decision requiring a chat refactor —
 * it is out of Stage A scope.
 *
 * The guard logic (checkImports) is a pure function, so the negative
 * tests prove it turns red on a forbidden import without modifying
 * any real file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

const REPO = path.join(__dirname, '..', '..');
const SCAN_DIRS = ['src/analysis', 'src/chat'];

/** Named imports that are execution or signing material (forbidden). */
const FORBIDDEN_NAMES = new Set([
  'executeOrder',
  'Keypair',
  'loadKeypairFromEnv',
  'signTransaction',
  'signMessage',
  'sendTransaction',
  'sendAndConfirmTransaction',
  'signAllTransactions',
]);

/** Read-only agent modules (see header). Everything else under src/agent/ is forbidden. */
const READ_ONLY_AGENT_MODULES = new Set(['src/agent/state', 'src/agent/decision-log', 'src/agent/policy']);

/** Files where `new PublicKey(` is allowed (it is the validation itself, A1 rule 1). */
const PUBLIC_KEY_ALLOWED_FILES = new Set(['src/analysis/validate.ts']);

export interface ImportViolation {
  file: string;
  importSpecifier: string;
  reason: string;
}

/** Strip line comments and block comments (string literals are left intact; the codebase has no comment-like strings in imports). */
function stripComments(content: string): string {
  return content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '$1');
}

/** Resolve a relative import specifier to a repo-relative path (without extension). */
function resolveSpecifier(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const fromDir = path.dirname(fromFile);
  const resolved = path.normalize(path.join(fromDir, specifier));
  return resolved.replace(/\\/g, '/').replace(/\.tsx?$/, '');
}

/** Check one file's imports; returns its violations (empty when clean). */
function checkFile(file: string, content: string): ImportViolation[] {
  const violations: ImportViolation[] = [];
  const code = stripComments(content);

  // Import statements: import ... from 'spec' | import 'spec' | require('spec').
  const importRe = /(?:import\s+(?:[^'"]+\s+from\s+)?|require\()\s*['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = importRe.exec(code)) !== null) {
    const specifier = match[1];
    const resolved = resolveSpecifier(file, specifier);
    if (resolved === null) continue; // package import (e.g. 'bs58', '@solana/web3.js')
    if (resolved.startsWith('src/actions/')) {
      violations.push({ file, importSpecifier: specifier, reason: 'import from the execution layer src/actions/* is forbidden' });
    } else if (resolved.startsWith('src/agent/') && !READ_ONLY_AGENT_MODULES.has(resolved)) {
      violations.push({ file, importSpecifier: specifier, reason: `import from ${resolved} is forbidden (only the read-only agent modules ${[...READ_ONLY_AGENT_MODULES].join(', ')} are allowed)` });
    }
  }

  // Named imports: import { a, b } from 'spec'.
  const namedRe = /import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"]/g;
  while ((match = namedRe.exec(code)) !== null) {
    const names = match[1]
      .split(',')
      .map((part) => part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim())
      .filter((name) => name.length > 0);
    for (const name of names) {
      if (FORBIDDEN_NAMES.has(name)) {
        violations.push({ file, importSpecifier: name, reason: `named import "${name}" is execution/signing material and is forbidden` });
      }
    }
  }

  // `new PublicKey(` must only appear where it is the validation itself.
  if (!PUBLIC_KEY_ALLOWED_FILES.has(file) && /new\s+PublicKey\s*\(/.test(code)) {
    violations.push({ file, importSpecifier: 'new PublicKey()', reason: '`new PublicKey()` is only allowed in src/analysis/validate.ts (A1 rule 1)' });
  }

  return violations;
}

/** Check a list of files; returns all violations. */
export function checkImports(files: Array<{ path: string; content: string }>): ImportViolation[] {
  return files.flatMap((f) => checkFile(f.path, f.content));
}

/** Recursively collect .ts files (excluding test files) under a directory. */
function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

test('read-only guard: no forbidden import in src/analysis/ or src/chat/ (guard green on current code)', () => {
  const files = SCAN_DIRS.flatMap((dir) => collectTsFiles(path.join(REPO, dir))).map((full) => ({
    path: path.relative(REPO, full).replace(/\\/g, '/'),
    content: fs.readFileSync(full, 'utf-8'),
  }));
  assert.ok(files.length > 0, 'the guard must scan at least one file');
  assert.ok(files.some((f) => f.path.startsWith('src/analysis/')), 'src/analysis/ must be scanned');
  assert.ok(files.some((f) => f.path.startsWith('src/chat/')), 'src/chat/ must be scanned');
  const violations = checkImports(files);
  assert.deepEqual(violations, [], `forbidden imports found: ${JSON.stringify(violations, null, 2)}`);
});

test('read-only guard: a forbidden executeOrder import is caught', () => {
  const violations = checkImports([
    { path: 'src/analysis/quote.ts', content: "import { getOrder, executeOrder } from '../solana/jupiter';\n" },
  ]);
  assert.equal(violations.length, 1);
  assert.match(violations[0].reason, /executeOrder/);
});

test('read-only guard: a signing import (Keypair / loadKeypairFromEnv) is caught', () => {
  const violations = checkImports([
    { path: 'src/analysis/analyze.ts', content: "import { Keypair } from '@solana/web3.js';\n" },
    { path: 'src/chat/engine.ts', content: "import { loadKeypairFromEnv } from '../solana/wallet';\n" },
  ]);
  assert.equal(violations.length, 2);
  assert.ok(violations.every((v) => /Keypair|loadKeypairFromEnv/.test(v.importSpecifier)));
});

test('read-only guard: an import from the execution layer is caught', () => {
  const violations = checkImports([
    { path: 'src/analysis/analyze.ts', content: "import { rebalance } from '../actions/rebalance';\n" },
    { path: 'src/chat/engine.ts', content: "import { resolveLiveContext } from '../agent/context';\n" },
    { path: 'src/chat/engine.ts', content: "import { consumeApproval } from '../agent/approval-store';\n" },
  ]);
  assert.equal(violations.length, 3);
  assert.ok(violations.every((v) => /execution layer|agent/.test(v.reason)));
});

test('read-only guard: `new PublicKey()` outside validate.ts is caught', () => {
  const violations = checkImports([
    { path: 'src/analysis/pools.ts', content: 'const k = new PublicKey(addr);\n' },
    { path: 'src/chat/context.ts', content: 'const k = new PublicKey(addr);\n' },
  ]);
  assert.equal(violations.length, 2);
  assert.ok(violations.every((v) => v.importSpecifier === 'new PublicKey()'));
});

test('read-only guard: the pre-existing read-only agent imports are allowed', () => {
  const violations = checkImports([
    { path: 'src/chat/context.ts', content: "import { loadAgentState } from '../agent/state';\nimport { DecisionLog } from '../agent/decision-log';\nimport { loadPolicy } from '../agent/policy';\n" },
  ]);
  assert.deepEqual(violations, []);
});

test('read-only guard: ordinary read imports (PublicKey, bs58, local modules) are allowed', () => {
  const violations = checkImports([
    {
      path: 'src/analysis/validate.ts',
      content:
        "import { PublicKey } from '@solana/web3.js';\nimport bs58 from 'bs58';\nimport { getConnection } from '../solana/wallet';\nconst k = new PublicKey(addr);\n",
    },
  ]);
  assert.deepEqual(violations, []);
});

test('read-only guard: a commented-out forbidden import does not count', () => {
  const violations = checkImports([
    { path: 'src/analysis/analyze.ts', content: "// import { executeOrder } from '../solana/jupiter';\n/* import { Keypair } from '@solana/web3.js'; */\n" },
  ]);
  assert.deepEqual(violations, []);
});
