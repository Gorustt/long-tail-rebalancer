#!/usr/bin/env node
/**
 * Quota store operation wrapper — MVP-P0-1 Phase 3, Protocol F.
 *
 * Invoked ONLY under `flock -n -F -E 3` by QuotaStore.runLocked:
 *
 *   flock -n -F -E 3 <lockfile> <node> scripts/quota-store-op.cjs <op> <filePath> [args...]
 *
 * With `-F` (--no-fork) flock execs this script, so THIS process is
 * the lock holder (same PID as the spawned flock process — there is
 * no separate flock parent). The kernel releases the lock when this
 * process exits or is killed (including SIGKILL). The lockfile is a
 * persistent anchor and is never unlinked by this script.
 *
 * Operations (args after <filePath>):
 *   increment <n> <nowMs>              → prints the new state as JSON
 *   noteKeyUsage <used> <limit> <nowMs> → prints the new state as JSON
 *   reset <nowMs>                       → prints nothing
 *
 * Exit codes: 0 = success; 1 = the operation failed (one JSON line
 * `{"code","message"}` on stderr — the caller reconstructs the error
 * with its code, so QUOTA_STORE_CORRUPT survives the subprocess
 * boundary). A lock conflict never reaches this script: flock exits
 * 3 before exec when the lock is held.
 *
 * Test-only hold hook (T70): when QUOTA_STORE_OP_HOLD is set, this
 * script writes its PID to QUOTA_STORE_OP_READY_FILE (it already
 * holds the lock — flock acquired it before the exec) and then waits
 * until killed, so a test can prove the wrapper process itself is
 * the lock holder and that the kernel releases the lock on SIGKILL.
 * Production never sets this variable.
 */
const fs = require('fs');
const path = require('path');

const storeModulePath = path.join(__dirname, '..', 'dist', 'src', 'analysis', 'quota-store.js');

async function main() {
  const { QuotaStore } = require(storeModulePath);
  const [op, filePath, ...args] = process.argv.slice(2);
  if (!op || !filePath) {
    throw new Error('usage: quota-store-op.cjs <increment|noteKeyUsage|reset> <filePath> [args...]');
  }

  // Test-only hold hook (T70) — BEFORE the operation, so the holder
  // has done no write yet; it purely holds the lock until killed.
  if (process.env.QUOTA_STORE_OP_HOLD) {
    const readyFile = process.env.QUOTA_STORE_OP_READY_FILE;
    if (readyFile) fs.writeFileSync(readyFile, String(process.pid), 'utf-8');
    // Keep the event loop alive: a bare never-resolving promise does
    // NOT keep Node alive (the loop exits when it has no handles, so
    // the process would exit 0 and release the lock). The interval is
    // the handle that holds the process — and the lock — until the
    // test SIGKILLs it.
    setInterval(() => {}, 1000);
    await new Promise(() => {
      // Never resolves — wait until SIGKILL/SIGTERM.
    });
    return;
  }

  const store = new QuotaStore(filePath);
  let result = null;
  if (op === 'increment') {
    const n = Number(args[0]);
    const now = new Date(Number(args[1]));
    result = await store.incrementDirect(n, now);
  } else if (op === 'noteKeyUsage') {
    const used = Number(args[0]);
    const limit = Number(args[1]);
    const now = new Date(Number(args[2]));
    result = await store.noteKeyUsageDirect(used, limit, now);
  } else if (op === 'reset') {
    const now = new Date(Number(args[0]));
    await store.resetDirect(now);
    result = null;
  } else {
    throw new Error(`unknown quota store operation: ${op}`);
  }
  if (result !== null && result !== undefined) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
}

main().catch((err) => {
  const code = err && err.code ? String(err.code) : 'QUOTA_STORE_OP_FAILED';
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${JSON.stringify({ code, message })}\n`);
  process.exit(1);
});
