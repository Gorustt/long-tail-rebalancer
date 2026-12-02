/**
 * Tahap 0B — read-only mode (WALLET_PUBLIC_KEY) regression tests.
 *
 * Security constraints proven here (owner approval 2026-12-02):
 *  - balances are read from a bare public address; no signer exists
 *  - invalid public key fails safe (throws, never a silent zero/fallback)
 *  - both wallet env vars set at once fails safe (ambiguous)
 *  - an RPC failure is an error, never a fake zero balance
 *  - read-only + EXECUTION_MODE=live is forced to dry-run — no path
 *    can sign or broadcast a transaction
 *  - an empty wallet proves the no-data path end to end (binary)
 *  - sanitized output is proven by canary tests (T-SAN-1 funded
 *    wallet, T-SAN-2 injected RPC error): no wallet address, mint,
 *    signature, balance, or raw error text may reach stdout/stderr
 *    when SANITIZED_LOG=1
 *
 * The binary test needs the public CoinGecko Demo endpoint (keyless)
 * for live prices; the Solana RPC is stubbed locally. It never touches
 * a real wallet: the address is a freshly generated random public key
 * used for its address string only (the secret is never used).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { effectiveExecutionMode, loadPublicKeyFromEnv, resolveLiveContext } from '../src/agent/context';
import { loadHoldings } from '../src/agent/holdings';
import { loadPolicy } from '../src/agent/policy';

const REPO = path.join(__dirname, '..', '..');
const policy = loadPolicy(path.join(REPO, 'config', 'policy.example.json'));
const PRICES = { JUP: 0.9, SOL: 145, USDC: 1 };

function withEnv(env: Record<string, string | undefined>, fn: () => void) {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    prev[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    fn();
  } finally {
    for (const k of Object.keys(env)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

test('read-only: valid WALLET_PUBLIC_KEY returns a signer-less read-only context', () => {
  const addr = Keypair.generate().publicKey.toBase58();
  withEnv({ WALLET_PUBLIC_KEY: addr, WALLET_SECRET_KEY: undefined }, () => {
    const ctx = resolveLiveContext({ cluster: 'devnet', mock: false });
    assert.ok(ctx);
    assert.equal(ctx.readOnly, true);
    assert.equal(ctx.keypair, undefined);
    assert.equal(ctx.publicKey.toBase58(), addr);
    assert.ok(ctx.connection.rpcEndpoint.includes('devnet'));
  });
});

test('read-only: invalid WALLET_PUBLIC_KEY throws fail-safe (never a silent zero)', () => {
  withEnv({ WALLET_PUBLIC_KEY: 'not-an-address', WALLET_SECRET_KEY: undefined }, () => {
    assert.throws(() => resolveLiveContext({ cluster: 'devnet', mock: false }), /not a valid Solana address/i);
    assert.throws(() => loadPublicKeyFromEnv(), /not a valid Solana address/i);
  });
});

test('read-only: both wallet env vars set throws (ambiguous, fail-safe)', () => {
  const kp = Keypair.generate();
  withEnv(
    {
      WALLET_PUBLIC_KEY: kp.publicKey.toBase58(),
      WALLET_SECRET_KEY: JSON.stringify(Array.from(kp.secretKey)),
    },
    () => {
      assert.throws(() => resolveLiveContext({ cluster: 'devnet', mock: false }), /both WALLET_PUBLIC_KEY/i);
    },
  );
});

test('read-only: effectiveExecutionMode forces dry-run even when live is requested', () => {
  const addr = Keypair.generate().publicKey.toBase58();
  withEnv({ WALLET_PUBLIC_KEY: addr, WALLET_SECRET_KEY: undefined }, () => {
    const ctx = resolveLiveContext({ cluster: 'devnet', mock: false });
    assert.equal(effectiveExecutionMode(ctx, 'live'), 'dry-run');
    assert.equal(effectiveExecutionMode(ctx, 'dry-run'), 'dry-run');
  });
  // Mock mode (null context) honours the requested mode unchanged.
  assert.equal(effectiveExecutionMode(null, 'live'), 'live');
  assert.equal(effectiveExecutionMode(null, 'dry-run'), 'dry-run');
  const kp = Keypair.generate();
  withEnv({ WALLET_PUBLIC_KEY: undefined, WALLET_SECRET_KEY: JSON.stringify(Array.from(kp.secretKey)) }, () => {
    const ctx = resolveLiveContext({ cluster: 'devnet', mock: false });
    assert.equal(ctx?.readOnly, false);
    assert.equal(effectiveExecutionMode(ctx, 'live'), 'live');
  });
});

test('read-only: loadHoldings reads an empty wallet from a bare public key (no signer)', async () => {
  const conn = {
    getBalance: async () => 0,
    getParsedTokenAccountsByOwner: async () => ({ value: [] }),
  } as unknown as Connection;
  const owner = Keypair.generate().publicKey; // address only; secret never used
  const holdings = await loadHoldings(conn, owner, 'devnet', PRICES, policy);
  const bySymbol = Object.fromEntries(holdings.map((h) => [h.symbol, h.amount]));
  assert.equal(bySymbol.SOL, 0);
  assert.equal(bySymbol.USDC, 0);
  assert.equal(bySymbol.JUP, 0);
});

test('read-only: RPC failure is an error, never a fake zero balance', async () => {
  const conn = {
    getBalance: async () => {
      throw new Error('simulated RPC outage');
    },
    getParsedTokenAccountsByOwner: async () => ({ value: [] }),
  } as unknown as Connection;
  await assert.rejects(
    loadHoldings(conn, Keypair.generate().publicKey, 'devnet', PRICES, policy),
    /simulated RPC outage/,
  );
});

test('binary: read-only + EXECUTION_MODE=live is forced dry-run, proves no-data, sends nothing', async (t) => {
  // Live-network test: needs the public CoinGecko Demo endpoint
  // (keyless) for prices. The Demo limit is shared per egress IP and
  // small (observed: 5×200 then 429, retry-after 60s) — the client
  // waits out a 429, so a rate-limited run is SKIPPED (loudly) rather
  // than failed: after a non-zero run, one probe decides — 429 now
  // means the limit was active, 200 means the child hung for another
  // reason and the test must fail. The forcing itself is proven
  // hermetically by the unit tests above, so a skip loses no proof.
  // Solana RPC is stubbed locally; no real wallet is touched.
  // Local stub RPC: empty wallet for every address, method calls recorded.
  const methods: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => void (body += c));
    req.on('end', () => {
      const payload = JSON.parse(body || '{}') as { method?: string; id?: unknown };
      methods.push(payload.method ?? '');
      const result =
        payload.method === 'getBalance'
          ? { context: { slot: 1 }, value: 0 }
          : payload.method === 'getTokenAccountsByOwner'
            ? { context: { slot: 1 }, value: [] }
            : null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          result === null
            ? { jsonrpc: '2.0', error: { code: -32601, message: 'Method not found' }, id: payload.id }
            : { jsonrpc: '2.0', result, id: payload.id },
        ),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-readonly-'));
  try {
    const addr = Keypair.generate().publicKey.toBase58();
    const env: Record<string, string> = { ...(process.env as Record<string, string>) };
    env.STATE_DIR = tmp;
    env.WALLET_PUBLIC_KEY = addr;
    delete env.WALLET_SECRET_KEY;
    delete env.COINGECKO_API_KEY;
    env.SOLANA_RPC_URL = `http://127.0.0.1:${port}`;
    env.EXECUTION_MODE = 'live'; // the dangerous setting — must be forced to dry-run
    // NOTE: spawn (async), NOT spawnSync — spawnSync blocks this
    // process's event loop, so the stub RPC server above could never
    // answer the child: a textbook deadlock (child waits for the RPC,
    // test process waits for the child). With async spawn the loop
    // stays alive and the stub answers while the child runs.
    const child = spawn('node', ['dist/src/agent/index.js'], { cwd: REPO, env });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => void (stdout += d));
    child.stderr?.on('data', (d) => void (stderr += d));
    const timedOut = await new Promise<boolean>((resolve) => {
      // 75s: long enough for one 429 retry-after (60s) to resolve; a
      // second 429 waits 120s more, which the post-mortem probe below
      // then identifies as rate-limited (window still open).
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(true);
      }, 75_000);
      child.on('close', () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    const status = timedOut ? null : child.exitCode;
    const out = `${stdout}\n${stderr}`;
    if (status !== 0) {
      // Was this a CoinGecko rate limit? One probe decides.
      let limited = /CoinGecko 429|Rate Limit/i.test(out);
      if (!limited) {
        try {
          const probe = await fetch(
            'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd',
            { signal: AbortSignal.timeout(10_000) },
          );
          limited = probe.status === 429;
        } catch {
          limited = true; // endpoint unreachable counts as unavailable, not a code failure
        }
      }
      if (limited) {
        t.skip('CoinGecko Demo rate-limited during the run; skipping live binary check');
        return;
      }
      assert.equal(status, 0, `read-only run must exit 0, got: ${out.slice(-800)}`);
    }
    assert.match(out, /Decision: no-data \(dry-run\)/);
    assert.match(out, /Prices: live-demo/);
    // No signing/broadcast path was ever reached at the RPC level.
    assert.ok(methods.includes('getBalance'), 'SOL balance was read');
    assert.ok(methods.includes('getTokenAccountsByOwner'), 'SPL balances were read');
    assert.equal(methods.includes('sendTransaction'), false, 'sendTransaction must never be called');
    const logPath = path.join(tmp, 'decisions.jsonl');
    const entry = JSON.parse(fs.readFileSync(logPath, 'utf-8').trim().split('\n').pop() as string) as {
      decision: string;
      execution: string;
      mode: string;
      totalUsd: number;
      trades: unknown[];
      txSignatures: string[];
    };
    assert.equal(entry.decision, 'no-data');
    assert.equal(entry.execution, 'dry-run');
    assert.equal(entry.mode, 'demo');
    assert.equal(entry.totalUsd, 0);
    assert.deepEqual(entry.trades, []);
    assert.deepEqual(entry.txSignatures, []);
    const state = JSON.parse(fs.readFileSync(path.join(tmp, 'state.json'), 'utf-8')) as {
      totalUsd: number;
      priceSource: string;
    };
    assert.equal(state.totalUsd, 0);
    assert.match(state.priceSource, /live-demo/);
  } finally {
    server.close();
  }
});

// Canaries — FIXED fake values, never real data. If any of these
// strings appears in sanitized output, the sanitizer has a hole.
const CANARY_MINT = 'So11111111111111111111111111111111111111112'; // wSOL mint (public, well-known)
const CANARY_SIG = '5'.repeat(44) + 'K'.repeat(44); // 88-char base58, synthetic (repeated chars)

// One probe: is the CoinGecko Demo endpoint rate-limited right now?
// Shared by the live binary tests below (same logic as the R7 probe).
async function coinGeckoLimited(): Promise<boolean> {
  try {
    const probe = await fetch(
      'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd',
      { signal: AbortSignal.timeout(10_000) },
    );
    return probe.status === 429;
  } catch {
    return true; // endpoint unreachable counts as unavailable, not a code failure
  }
}

// Run the cycle binary once (async spawn — never spawnSync, same
// deadlock reason as R7) and capture combined stdout+stderr.
function runBinary(env: Record<string, string>, timeoutMs = 75_000): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('node', ['dist/src/agent/index.js'], { cwd: REPO, env });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => void (stdout += d));
    child.stderr?.on('data', (d) => void (stderr += d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ status: null, out: `${stdout}\n${stderr}` });
    }, timeoutMs);
    child.on('close', () => {
      clearTimeout(timer);
      resolve({ status: child.exitCode, out: `${stdout}\n${stderr}` });
    });
  });
}

test('sanitized: funded wallet prints no address, mint, balance, or holdings (T-SAN-1)', async (t) => {
  // Stub RPC returns NONZERO balances: 2.5 SOL + one parsed token
  // account (canary mint, uiAmount 100) for every SPL query, so USDC
  // and JUP are both funded. The binary must print the 4-line
  // sanitized summary only — and the decision-log FILE must still
  // record totalUsd > 0, proving the test is not vacuous.
  const tokenAcctPubkey = Keypair.generate().publicKey.toBase58();
  const parsedAccount = {
    pubkey: tokenAcctPubkey,
    account: {
      data: {
        parsed: {
          info: {
            mint: CANARY_MINT,
            tokenAmount: { amount: '100000000', decimals: 6, uiAmount: 100 },
          },
          type: 'account',
        },
        program: 'spl-token',
        space: 165,
      },
      executable: false,
      lamports: 2039280,
      owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      rentEpoch: 0,
    },
  };
  const methods: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => void (body += c));
    req.on('end', () => {
      const payload = JSON.parse(body || '{}') as { method?: string; id?: unknown };
      methods.push(payload.method ?? '');
      const result =
        payload.method === 'getBalance'
          ? { context: { slot: 1 }, value: 2_500_000_000 }
          : payload.method === 'getTokenAccountsByOwner'
            ? { context: { slot: 1 }, value: [parsedAccount] }
            : null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          result === null
            ? { jsonrpc: '2.0', error: { code: -32601, message: 'Method not found' }, id: payload.id }
            : { jsonrpc: '2.0', result, id: payload.id },
        ),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-san1-'));
  try {
    const addr = Keypair.generate().publicKey.toBase58();
    const env: Record<string, string> = { ...(process.env as Record<string, string>) };
    env.STATE_DIR = tmp;
    env.WALLET_PUBLIC_KEY = addr;
    delete env.WALLET_SECRET_KEY;
    delete env.COINGECKO_API_KEY;
    env.SOLANA_RPC_URL = `http://127.0.0.1:${port}`;
    env.EXECUTION_MODE = 'live';
    env.SANITIZED_LOG = '1';
    const { status, out } = await runBinary(env);
    if (status !== 0) {
      if (/CoinGecko 429|Rate Limit/i.test(out) || (await coinGeckoLimited())) {
        t.skip('CoinGecko Demo rate-limited during the run; skipping live binary check');
        return;
      }
      assert.equal(status, 0, `funded sanitized run must exit 0, got: ${out.slice(-800)}`);
    }
    // Sanitized summary lines are present…
    assert.match(out, /Decision: \S+ \(dry-run\)/);
    assert.match(out, /Prices: live-demo/);
    assert.match(out, /Trades planned: \d+/);
    assert.match(out, /txSignatures: \d+/);
    // …and nothing sensitive may appear.
    assert.equal(out.includes(addr), false, 'wallet address must not appear in sanitized output');
    assert.equal(out.includes(CANARY_MINT), false, 'canary mint must not appear in sanitized output');
    assert.equal(out.includes(tokenAcctPubkey), false, 'token account address must not appear in sanitized output');
    assert.equal(/\$[\d,]/.test(out), false, 'no dollar amount may appear in sanitized output');
    assert.equal(out.includes('Total:'), false, 'no Total: line in sanitized output');
    assert.equal(out.includes('Reason:'), false, 'no Reason: line in sanitized output');
    assert.equal(out.includes('Trade '), false, 'no Trade lines in sanitized output');
    assert.equal(/\n  (SOL|USDC|JUP):/.test(out), false, 'no holdings lines in sanitized output');
    // Non-vacuity: the data really existed — the log FILE records it.
    const logPath = path.join(tmp, 'decisions.jsonl');
    const entry = JSON.parse(fs.readFileSync(logPath, 'utf-8').trim().split('\n').pop() as string) as {
      decision: string;
      execution: string;
      totalUsd: number;
      txSignatures: string[];
    };
    assert.ok(entry.totalUsd > 0, `decision log must record funded holdings (totalUsd > 0), got ${entry.totalUsd}`);
    assert.notEqual(entry.decision, 'no-data', 'a funded wallet must not decide no-data');
    assert.equal(entry.execution, 'dry-run');
    assert.deepEqual(entry.txSignatures, []);
  } finally {
    server.close();
  }
});

test('sanitized: injected RPC error prints no canary address, signature, or mint (T-SAN-2)', async (t) => {
  // Stub BOTH balance-read RPC methods return a JSON-RPC error whose
  // message contains the wallet address, a canary signature, the
  // canary mint, and a fake balance. (Policy targets iterate JUP
  // first, so getTokenAccountsByOwner is hit before getBalance — the
  // stub must error on either.) Sanitized run: exit non-zero, no
  // canary in output. Control run (no SANITIZED_LOG): the canary
  // MUST appear — proving the test can detect a leak.
  const methods: string[] = [];
  let addr = '';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => void (body += c));
    req.on('end', () => {
      const payload = JSON.parse(body || '{}') as { method?: string; id?: unknown };
      methods.push(payload.method ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (payload.method === 'getBalance' || payload.method === 'getTokenAccountsByOwner') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32602,
              message: `Simulated RPC failure for wallet ${addr}: debit 999.99 SOL attempted, tx ${CANARY_SIG}, mint ${CANARY_MINT}`,
            },
            id: payload.id,
          }),
        );
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32601, message: 'Method not found' }, id: payload.id }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-san2-'));
  try {
    addr = Keypair.generate().publicKey.toBase58();
    const baseEnv: Record<string, string> = { ...(process.env as Record<string, string>) };
    baseEnv.STATE_DIR = tmp;
    baseEnv.WALLET_PUBLIC_KEY = addr;
    delete baseEnv.WALLET_SECRET_KEY;
    delete baseEnv.COINGECKO_API_KEY;
    baseEnv.SOLANA_RPC_URL = `http://127.0.0.1:${port}`;
    baseEnv.EXECUTION_MODE = 'live';
    // Sanitized run.
    const sanEnv = { ...baseEnv, SANITIZED_LOG: '1' };
    const san = await runBinary(sanEnv);
    if (san.status === 0) {
      assert.fail(`injected-error run must exit non-zero, got 0: ${san.out.slice(-800)}`);
    }
    const rpcReached = methods.includes('getBalance') || methods.includes('getTokenAccountsByOwner');
    if (!rpcReached) {
      // No balance-read RPC path was reached — CoinGecko must have
      // failed first (rate limit). Same probe logic as R7.
      if (/CoinGecko 429|Rate Limit/i.test(san.out) || (await coinGeckoLimited())) {
        t.skip('CoinGecko Demo rate-limited during the run; skipping live binary check');
        return;
      }
      assert.fail(`RPC path was not reached (no balance-read call): ${san.out.slice(-800)}`);
    }
    assert.equal(san.out.includes(addr), false, 'wallet address must not appear in sanitized error output');
    assert.equal(san.out.includes(CANARY_SIG), false, 'canary signature must not appear in sanitized error output');
    assert.equal(san.out.includes(CANARY_MINT), false, 'canary mint must not appear in sanitized error output');
    assert.equal(san.out.includes('999.99'), false, 'fake balance text must not appear in sanitized error output');
    assert.match(san.out, /Cycle failed \(SolanaJSONRPCError\) — no decision, no transaction\./);
    // Control run: same stub, SANITIZED_LOG explicitly removed (the
    // test process itself may run with it set, e.g. in CI) — the
    // canary MUST appear.
    methods.length = 0;
    const ctlEnv = { ...baseEnv };
    delete ctlEnv.SANITIZED_LOG;
    const ctl = await runBinary(ctlEnv);
    assert.notEqual(ctl.status, 0, 'control run must also exit non-zero');
    assert.ok(
      methods.includes('getBalance') || methods.includes('getTokenAccountsByOwner'),
      'control run must reach the RPC path',
    );
    assert.ok(ctl.out.includes(CANARY_SIG), 'control run must show the canary (test detects leaks)');
  } finally {
    server.close();
  }
});
