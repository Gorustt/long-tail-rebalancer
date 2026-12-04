/**
 * Guardian AI v2 — quota guard + persistent counter tests (P0 Stage A3).
 *
 * Baseline: Technical Specification v1.4 §3.8 (AD-08, AD-22, AD-29)
 * and P0 Implementation Plan v1.1 (Stage A3, G-3).
 *
 * All CoinGecko access goes through a fake usage provider — no
 * network is touched. The counter lives in a temp file per test.
 *
 * Proven here:
 * - GET /key is the source of truth; under the 80% ceiling → ok.
 * - Exactly at / above 80% → cache-only (no new requests).
 * - /key unavailable → persistent counter fallback (ok / cache-only).
 * - /key unavailable + no known limit, or a corrupt counter file →
 *   blocked (fail closed, AD-29).
 * - Counter persistence across instances; period reset on the 1st;
 *   recordCalls increments; /key success persists the limit.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { QuotaGuard, QUOTA_CEILING_PCT, type QuotaUsage, type QuotaUsageProvider, type QuotaCheck } from '../src/analysis/quota';
import { QuotaStore, quotaStoreLockfile } from '../src/analysis/quota-store';
import { AnalysisError } from '../src/analysis/types';
import { discoverCandidates } from '../src/intelligence/radar';
import {
  CoinGeckoClient,
  CoinGeckoError,
  type CoinGeckoTransport,
} from '../src/intelligence/coingecko';

const NOW = new Date('2026-12-03T13:00:00.000Z');
const LIMIT = 500_000; // Analyst monthly credit (test value)
const CEILING = (QUOTA_CEILING_PCT / 100) * LIMIT; // 400,000

function tmpStore(): { store: QuotaStore; file: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-quota-'));
  const file = path.join(dir, 'quota-counter.json');
  return { store: new QuotaStore(file), file, dir };
}

function provider(usage: QuotaUsage | null | Error): QuotaUsageProvider {
  return async () => {
    if (usage instanceof Error) throw usage;
    return usage;
  };
}

test('quota: ceiling is fixed at 80% (20% reserve, AD-29)', () => {
  assert.equal(QUOTA_CEILING_PCT, 80);
  assert.equal(CEILING, 400_000);
});

test('quota: /key under the ceiling → ok (source key)', async () => {
  const { store } = tmpStore();
  const guard = new QuotaGuard(provider({ used: 100, limit: LIMIT }), store);
  assert.deepEqual(await guard.check(NOW), { decision: 'ok', source: 'key', used: 100, limit: LIMIT });
});

test('quota: /key exactly at the 80% ceiling → cache-only', async () => {
  const { store } = tmpStore();
  const guard = new QuotaGuard(provider({ used: CEILING, limit: LIMIT }), store);
  assert.deepEqual(await guard.check(NOW), { decision: 'cache-only', source: 'key', used: CEILING, limit: LIMIT });
});

test('quota: /key above the 80% ceiling → cache-only', async () => {
  const { store } = tmpStore();
  const guard = new QuotaGuard(provider({ used: 450_000, limit: LIMIT }), store);
  assert.deepEqual(await guard.check(NOW), { decision: 'cache-only', source: 'key', used: 450_000, limit: LIMIT });
});

test('quota: /key success persists the limit and last used in the counter file', async () => {
  const { store } = tmpStore();
  const guard = new QuotaGuard(provider({ used: 123_456, limit: LIMIT }), store);
  await guard.check(NOW);
  const read = await store.read(NOW);
  assert.equal(read.status, 'ok');
  if (read.status === 'ok') {
    assert.equal(read.state.monthlyLimit, LIMIT);
    assert.equal(read.state.lastKeyUsed, 123_456);
    assert.equal(read.state.period, '2026-12');
  }
});

test('quota: /key unavailable → counter fallback, under ceiling → ok (source counter)', async () => {
  const { store } = tmpStore();
  await store.noteKeyUsage(100, LIMIT, NOW); // seed a known limit
  await store.increment(50, NOW); // this app made 50 calls
  const guard = new QuotaGuard(provider(null), store);
  assert.deepEqual(await guard.check(NOW), { decision: 'ok', source: 'counter', used: 100, limit: LIMIT });
});

test('quota: /key throws → counter fallback still works', async () => {
  const { store } = tmpStore();
  await store.noteKeyUsage(100, LIMIT, NOW);
  const guard = new QuotaGuard(provider(new Error('simulated /key outage')), store);
  assert.deepEqual(await guard.check(NOW), { decision: 'ok', source: 'counter', used: 100, limit: LIMIT });
});

test('quota: fallback effective used is max(counter.used, lastKeyUsed) — never undercounts', async () => {
  const { store } = tmpStore();
  await store.noteKeyUsage(450_000, LIMIT, NOW); // account-wide used is high
  await store.increment(10, NOW); // this app only made 10 calls
  const guard = new QuotaGuard(provider(null), store);
  // Effective used is 450,000 (the /key value), not 10.
  assert.deepEqual(await guard.check(NOW), { decision: 'cache-only', source: 'counter', used: 450_000, limit: LIMIT });
});

test('quota: /key unavailable + no known limit → blocked (fail closed)', async () => {
  const { store } = tmpStore();
  const guard = new QuotaGuard(provider(null), store);
  assert.deepEqual(await guard.check(NOW), { decision: 'blocked', source: 'none', used: null, limit: null });
});

test('quota: /key unavailable + corrupt counter file → blocked (fail closed)', async () => {
  const { store, file } = tmpStore();
  fs.writeFileSync(file, 'not json{{{', 'utf-8');
  const guard = new QuotaGuard(provider(null), store);
  assert.deepEqual(await guard.check(NOW), { decision: 'blocked', source: 'none', used: null, limit: null });
});

test('quota: /key returns an invalid shape → treated as unavailable (counter fallback)', async () => {
  const { store } = tmpStore();
  await store.noteKeyUsage(100, LIMIT, NOW);
  const bad = { used: -5, limit: 0 } as unknown as QuotaUsage;
  const guard = new QuotaGuard(provider(bad), store);
  assert.deepEqual(await guard.check(NOW), { decision: 'ok', source: 'counter', used: 100, limit: LIMIT });
});

test('quota: recordCalls increments the persistent counter', async () => {
  const { store } = tmpStore();
  await store.noteKeyUsage(0, LIMIT, NOW);
  const guard = new QuotaGuard(provider(null), store);
  await guard.recordCalls(5, NOW);
  await guard.recordCalls(3, NOW);
  const read = await store.read(NOW);
  assert.equal(read.status, 'ok');
  if (read.status === 'ok') assert.equal(read.state.used, 8);
});

test('quota store: counter persists across instances (survives restart)', async () => {
  const { store, file } = tmpStore();
  await store.noteKeyUsage(0, LIMIT, NOW);
  await store.increment(42, NOW);
  const second = new QuotaStore(file);
  const read = await second.read(NOW);
  assert.equal(read.status, 'ok');
  if (read.status === 'ok') {
    assert.equal(read.state.used, 42);
    assert.equal(read.state.monthlyLimit, LIMIT);
    assert.equal(read.state.period, '2026-12');
  }
});

test('quota store: a stale period reads as a fresh counter (reset on the 1st)', async () => {
  const { store } = tmpStore();
  const november = new Date('2026-11-15T13:00:00.000Z');
  await store.noteKeyUsage(300_000, LIMIT, november);
  await store.increment(100, november);
  const read = await store.read(NOW); // December
  assert.equal(read.status, 'ok');
  if (read.status === 'ok') {
    assert.equal(read.state.period, '2026-12');
    assert.equal(read.state.used, 0);
    // The monthly limit is not carried into a new period: it must be
    // re-established by GET /key (fail closed, AD-29).
    assert.equal(read.state.monthlyLimit, null);
  }
  // And with /key unavailable in the new period, the guard blocks.
  const guard = new QuotaGuard(provider(null), store);
  assert.deepEqual(await guard.check(NOW), { decision: 'blocked', source: 'none', used: null, limit: null });
});

test('quota store: increment on a corrupt file throws (fail closed)', async () => {
  const { store, file } = tmpStore();
  fs.writeFileSync(file, 'garbage', 'utf-8');
  await assert.rejects(
    store.increment(1, NOW),
    (err: unknown) => {
      assert.ok(err instanceof AnalysisError);
      assert.equal(err.code, 'QUOTA_STORE_CORRUPT');
      return true;
    },
  );
});

test('quota store: reset clears the counter for the current period', async () => {
  const { store } = tmpStore();
  await store.noteKeyUsage(0, LIMIT, NOW);
  await store.increment(99, NOW);
  await store.reset(NOW);
  const read = await store.read(NOW);
  assert.equal(read.status, 'ok');
  if (read.status === 'ok') {
    assert.equal(read.state.used, 0);
    assert.equal(read.state.period, '2026-12');
  }
});

test('quota: intelligence client usage() returns the /key shape (fake transport)', async () => {
  const transport: CoinGeckoTransport = {
    get: async () => ({
      status: 200,
      body: { plan: 'Analyst', monthly_call_credit: 500_000, total_call_used: 123_456 },
    }),
  };
  const client = new CoinGeckoClient(transport);
  assert.deepEqual(await client.usage(), {
    plan: 'Analyst',
    monthly_call_credit: 500_000,
    total_call_used: 123_456,
  });
});

test('quota: usage() accepts the live /key shape (current_total_monthly_calls, no total_call_used)', async () => {
  // Regression test (Stage B, 2026-12-03): the live Analyst key's
  // /key response carries current_total_monthly_calls and no
  // total_call_used field. The pre-fix usage() threw on this shape,
  // which blocked every live analysis (guard fell back to an empty
  // counter → 'blocked' → 0 data calls). Body below is the real
  // response shape, verified live 2026-12-03 14:25 UTC.
  const transport: CoinGeckoTransport = {
    get: async () => ({
      status: 200,
      body: {
        plan: 'Other',
        rate_limit_request_per_minute: 500,
        monthly_call_credit: 500_000,
        current_total_monthly_calls: 319,
        current_remaining_monthly_calls: 499_681,
        api_key_rate_limit_request_per_minute: 500,
        api_key_monthly_call_credit: 500_000,
        api_key_current_total_monthly_calls: 319,
      },
    }),
  };
  const client = new CoinGeckoClient(transport);
  assert.deepEqual(await client.usage(), {
    plan: 'Other',
    monthly_call_credit: 500_000,
    total_call_used: 319,
  });
});

test('quota: intelligence client usage() throws on an unexpected /key shape', async () => {
  const badTransport: CoinGeckoTransport = {
    get: async () => ({ status: 200, body: { plan: 'Analyst' } }), // missing credit fields
  };
  const client = new CoinGeckoClient(badTransport);
  await assert.rejects(client.usage(), (err: unknown) => {
    assert.ok(err instanceof CoinGeckoError);
    assert.match(err.message, /unexpected response/);
    return true;
  });
});

// ------------------------------------------------ MVP-P0-1 Phase 3 (2/4): Protocol F lock
// Helpers for the lock tests. The holder is a wrapper process spawned
// directly under `flock -n -F -E 3` with the QUOTA_STORE_OP_HOLD hook:
// it writes its PID to the ready file (it already holds the lock —
// flock acquired it before the exec) and waits until killed.

/** Poll for a file to exist (deterministic sync, not a fixed sleep). */
async function waitForFile(file: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (fs.existsSync(file)) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Spawn a wrapper op that holds the lock until killed (hold hook). */
function spawnHolder(
  file: string,
  op: string,
  opArgs: string[],
  readyFile: string,
): ChildProcess {
  const child = spawn(
    'flock',
    ['-n', '-F', '-E', '3', quotaStoreLockfile(file), process.execPath, QuotaStore.wrapperPath(), op, file, ...opArgs],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        QUOTA_STORE_OP_HOLD: '1',
        QUOTA_STORE_OP_READY_FILE: readyFile,
      },
    },
  );
  return child;
}

/** Wait for a child process to exit (after SIGKILL). */
function waitForExit(child: ChildProcess, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error('timed out waiting for child exit')), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test('T60: concurrent increment() + noteKeyUsage() → no lost update (final state correct)', async () => {
  const { store } = tmpStore();
  await store.noteKeyUsage(0, LIMIT, NOW); // seed: used 0, limit known
  // Three mutations issued concurrently; the lock serializes them
  // (bounded retry on contention), so none is lost.
  await Promise.all([
    store.increment(10, NOW),
    store.noteKeyUsage(100, LIMIT, NOW),
    store.increment(5, NOW),
  ]);
  const read = await store.read(NOW);
  assert.equal(read.status, 'ok');
  if (read.status === 'ok') {
    assert.equal(read.state.used, 15, 'both increments applied (10 + 5)');
    assert.equal(read.state.lastKeyUsed, 100);
    assert.equal(read.state.monthlyLimit, LIMIT);
  }
});

test('T63: lock-acquisition failure → the store operation throws and NO write occurs without the lock', async () => {
  const { store, file, dir } = tmpStore();
  await store.noteKeyUsage(0, LIMIT, NOW);
  await store.increment(7, NOW);
  const before = fs.readFileSync(file);
  const lockfile = quotaStoreLockfile(file);
  const readyFile = path.join(dir, 'ready');
  const holder = spawnHolder(file, 'increment', ['1', String(NOW.getTime())], readyFile);
  try {
    await waitForFile(readyFile);
    // The lock is held by the wrapper process; the attempted
    // increment retries (bounded) and then fails closed.
    await assert.rejects(
      store.increment(1, NOW),
      (err: unknown) => {
        assert.ok(err instanceof AnalysisError, `expected AnalysisError, got ${err}`);
        assert.equal((err as AnalysisError).code, 'QUOTA_STORE_LOCKED');
        return true;
      },
    );
    // No write happened without the lock: the file is byte-identical.
    assert.deepEqual(fs.readFileSync(file), before);
    assert.ok(fs.existsSync(lockfile), 'lockfile anchor still exists');
  } finally {
    holder.kill('SIGKILL');
    await waitForExit(holder).catch(() => undefined);
  }
});

test('T64: concurrent store operations serialize correctly (5 concurrent increments; final used = sum)', async () => {
  const { store } = tmpStore();
  await store.noteKeyUsage(0, LIMIT, NOW);
  await Promise.all([
    store.increment(1, NOW),
    store.increment(1, NOW),
    store.increment(1, NOW),
    store.increment(1, NOW),
    store.increment(1, NOW),
  ]);
  const read = await store.read(NOW);
  assert.equal(read.status, 'ok');
  if (read.status === 'ok') assert.equal(read.state.used, 5, 'all five increments applied');
});

test('T65: lockfile is a persistent anchor (exists after operations, not unlinked)', async () => {
  const { store, file } = tmpStore();
  const lockfile = quotaStoreLockfile(file);
  await store.noteKeyUsage(0, LIMIT, NOW);
  assert.ok(fs.existsSync(lockfile), 'lockfile exists after noteKeyUsage');
  await store.increment(3, NOW);
  assert.ok(fs.existsSync(lockfile), 'lockfile exists after increment');
  await store.reset(NOW);
  assert.ok(fs.existsSync(lockfile), 'lockfile exists after reset (never unlinked)');
  // A failed operation (increment on a corrupt file) also leaves the anchor.
  fs.writeFileSync(file, 'garbage', 'utf-8');
  await assert.rejects(store.increment(1, NOW));
  assert.ok(fs.existsSync(lockfile), 'lockfile exists after a failed operation');
});

test('T70: the ACTUAL wrapper process is the lock holder via flock -F (SIGKILL releases the lock)', async () => {
  const { store, file, dir } = tmpStore();
  await store.noteKeyUsage(0, LIMIT, NOW);
  const lockfile = quotaStoreLockfile(file);
  const readyFile = path.join(dir, 'ready');
  // (1) Run a wrapper op via flock -F with the hold hook. The spawned
  // process is the flock process that execs into the wrapper — with
  // -F there is no fork, so the spawned PID IS the wrapper's PID.
  const holder = spawnHolder(file, 'increment', ['1', String(NOW.getTime())], readyFile);
  try {
    // (2) Deterministic sync: wait for the ready file (written by the
    // wrapper AFTER it starts, when it already holds the lock) — never
    // a fixed sleep. The ready file's PID must equal the spawned
    // child's PID, proving the spawned process IS the lock holder.
    await waitForFile(readyFile);
    const holderPid = Number(fs.readFileSync(readyFile, 'utf-8').trim());
    assert.equal(holderPid, holder.pid, 'ready-file PID equals the spawned PID (no fork: the wrapper IS the holder)');
    // Independent contention proof: a second store operation fails
    // while the first is held (it retries, then fails closed).
    await assert.rejects(
      store.increment(1, NOW),
      (err: unknown) => {
        assert.ok(err instanceof AnalysisError);
        assert.equal((err as AnalysisError).code, 'QUOTA_STORE_LOCKED');
        return true;
      },
    );
    // (3) SIGKILL the lock-holding wrapper process.
    holder.kill('SIGKILL');
    await waitForExit(holder);
    // (4) The kernel releases the lock: the next operation succeeds.
    const after = await store.increment(1, NOW);
    assert.equal(after.used, 1, 'next operation succeeds after the holder is killed');
    // (5) The lockfile anchor still exists and was not unlinked.
    assert.ok(fs.existsSync(lockfile), 'lockfile anchor still exists');
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) {
      holder.kill('SIGKILL');
      await waitForExit(holder).catch(() => undefined);
    }
  }
});

test('T71: lockfile not unlinked + next operation re-acquires the lock after release', async () => {
  const { store, file } = tmpStore();
  const lockfile = quotaStoreLockfile(file);
  await store.noteKeyUsage(0, LIMIT, NOW);
  // First operation acquires the lock, completes, releases it.
  await store.increment(2, NOW);
  assert.ok(fs.existsSync(lockfile), 'lockfile exists after the first operation');
  // The next operation re-acquires the same lock cleanly (no stale lock).
  const after = await store.increment(3, NOW);
  assert.equal(after.used, 5, 'second operation succeeds (lock re-acquired after release)');
  assert.ok(fs.existsSync(lockfile), 'lockfile still exists after re-acquisition');
});

test('T66: noteKeyUsage fails (lock contention) but /key succeeds → check() returns the live /key decision + persistWarning', async () => {
  const { store, file, dir } = tmpStore();
  await store.noteKeyUsage(0, LIMIT, NOW); // seed a known limit
  // Hold the lock with a wrapper process, so the guard's noteKeyUsage
  // (inside check()) cannot acquire it.
  const readyFile = path.join(dir, 'ready');
  const holder = spawnHolder(file, 'increment', ['1', String(NOW.getTime())], readyFile);
  try {
    await waitForFile(readyFile);
    const guard = new QuotaGuard(provider({ used: 100, limit: LIMIT }), store);
    const check = await guard.check(NOW);
    // The decision comes from the LIVE /key data (not from a failed
    // store write, and never 'blocked' for a storage failure).
    assert.equal(check.decision, 'ok');
    assert.equal(check.source, 'key');
    assert.equal(check.used, 100);
    assert.equal(check.limit, LIMIT);
    // The storage failure is reported, not thrown.
    assert.ok(typeof check.persistWarning === 'string' && check.persistWarning.length > 0, 'persistWarning set');
    assert.match(check.persistWarning, /locked/, 'persistWarning names the lock contention');
  } finally {
    holder.kill('SIGKILL');
    await waitForExit(holder).catch(() => undefined);
  }
});

/** A guard whose check() returns a canned result (isolates the Radar's surfacing of persistWarning). */
class PersistWarningGuard extends QuotaGuard {
  override async check(): Promise<QuotaCheck> {
    return {
      decision: 'ok',
      source: 'key',
      used: 100,
      limit: LIMIT,
      persistWarning: 'simulated persist failure',
    };
  }
}

/** Minimal stub transport for T67 (empty discovery, both sources succeed). */
class EmptyDiscoveryTransport implements CoinGeckoTransport {
  readonly requested: string[] = [];
  async get(p: string): Promise<{ status: number; body: unknown }> {
    this.requested.push(p);
    return { status: 200, body: { data: [], included: [] } };
  }
}

test('T67: Radar surfaces persistWarning as discovery-quota-persist-failed in discoveryWarnings', async () => {
  const { store } = tmpStore();
  const guard = new PersistWarningGuard(provider({ used: 100, limit: LIMIT }), store);
  const client = new CoinGeckoClient(new EmptyDiscoveryTransport());
  const d = await discoverCandidates(client, { nowMs: NOW.getTime(), quotaGuard: guard });
  assert.ok(
    d.discoveryWarnings.includes('discovery-quota-persist-failed: simulated persist failure'),
    `expected persist-failed warning, got: ${JSON.stringify(d.discoveryWarnings)}`,
  );
  // The decision was 'ok', so both sources were still requested.
  assert.deepEqual(d.discoverySources, ['trending_pools', 'new_pools']);
});
