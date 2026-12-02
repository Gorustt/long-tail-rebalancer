/**
 * Fix 5 (real holdings) — the loop uses RPC balances and refuses to
 * run without a keypair instead of silently valuing mock data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';
import { loadHoldings } from '../src/agent/holdings';
import { getSplBalance, withRetry } from '../src/solana/wallet';
import { resolveLiveContext } from '../src/agent/context';
import { MINTS } from '../src/actions/rebalance';
import { loadPolicy } from '../src/agent/policy';
import * as path from 'path';

const policy = loadPolicy(path.join(__dirname, '..', '..', 'config', 'policy.example.json'));
const PRICES = { JUP: 0.9, SOL: 145, USDC: 1 };

function stubConnection() {
  return {
    getBalance: async (_owner: PublicKey) => 2.5 * LAMPORTS_PER_SOL,
    getParsedTokenAccountsByOwner: async (_owner: PublicKey, filter: { mint: PublicKey }) => {
      const mint = filter.mint.toBase58();
      const uiAmount = mint === MINTS.USDC.devnet ? 100 : mint === MINTS.JUP.devnet ? 45 : 0;
      return {
        value: [
          { account: { data: { parsed: { info: { tokenAmount: { uiAmount } } } } } },
        ],
      };
    },
  } as unknown as Connection;
}

test('loadHoldings: reads real RPC balances per target (SOL + SPL)', async () => {
  const conn = stubConnection();
  const owner = Keypair.generate().publicKey;
  const holdings = await loadHoldings(conn, owner, 'devnet', PRICES, policy);
  const bySymbol = Object.fromEntries(holdings.map((h) => [h.symbol, h]));
  assert.equal(bySymbol.SOL.amount, 2.5);
  assert.equal(bySymbol.USDC.amount, 100);
  assert.equal(bySymbol.JUP.amount, 45);
  assert.equal(bySymbol.SOL.priceUsd, 145);
  assert.equal(bySymbol.JUP.coinId, 'jupiter-exchange-solana');
});

test('loadHoldings: RPC failure propagates — never silently falls back to mock', async () => {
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

test('getSplBalance: unpackable mint on devnet -> 0 with a warning (live JUP case)', async () => {
  const unpackErr = Object.assign(
    new Error('failed to get token accounts: Invalid param: Token mint could not be unpacked'),
    { code: -32602 },
  );
  const conn = {
    getParsedTokenAccountsByOwner: async () => {
      throw unpackErr;
    },
  } as unknown as Connection;
  const warned: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => void warned.push(a.join(' '));
  try {
    const bal = await getSplBalance(conn, Keypair.generate().publicKey, MINTS.JUP.devnet, 'devnet');
    assert.equal(bal, 0);
    assert.match(warned.join(' '), /not a valid token mint on devnet/i);
  } finally {
    console.warn = origWarn;
  }
});

test('getSplBalance: unpackable mint on mainnet still THROWS (never 0 where money moves)', async () => {
  const unpackErr = Object.assign(
    new Error('failed to get token accounts: Invalid param: Token mint could not be unpacked'),
    { code: -32602 },
  );
  const conn = {
    getParsedTokenAccountsByOwner: async () => {
      throw unpackErr;
    },
  } as unknown as Connection;
  await assert.rejects(
    getSplBalance(conn, Keypair.generate().publicKey, MINTS.JUP.mainnet, 'mainnet-beta'),
    /refusing to treat holdings as 0 on mainnet/i,
  );
});

test('withRetry: -32602 invalid-params is NOT retried (fails fast)', async () => {
  let calls = 0;
  const err = Object.assign(new Error('Invalid param'), { code: -32602 });
  await assert.rejects(
    withRetry(async () => {
      calls++;
      throw err;
    }, 3, 1),
    /Invalid param/,
  );
  assert.equal(calls, 1);
});

test('withRetry: transient errors ARE retried up to the attempt limit', async () => {
  let calls = 0;
  const out = await withRetry(async () => {
    calls++;
    if (calls < 3) throw new Error('transient 429');
    return 'ok';
  }, 3, 1);
  assert.equal(out, 'ok');
  assert.equal(calls, 3);
});

test('resolveLiveContext: --mock needs no wallet', () => {
  assert.equal(resolveLiveContext({ cluster: 'devnet', mock: true }), null);
});

test('resolveLiveContext: non-mock without WALLET_PUBLIC_KEY or WALLET_SECRET_KEY throws (fail loudly)', () => {
  const prevSecret = process.env.WALLET_SECRET_KEY;
  const prevPublic = process.env.WALLET_PUBLIC_KEY;
  delete process.env.WALLET_SECRET_KEY;
  delete process.env.WALLET_PUBLIC_KEY;
  try {
    assert.throws(
      () => resolveLiveContext({ cluster: 'devnet', mock: false }),
      /refusing to fall back to mock/i,
    );
  } finally {
    if (prevSecret !== undefined) process.env.WALLET_SECRET_KEY = prevSecret;
    if (prevPublic !== undefined) process.env.WALLET_PUBLIC_KEY = prevPublic;
  }
});

test('resolveLiveContext: non-mock with a keypair returns connection + keypair', () => {
  const kp = Keypair.generate();
  const prev = process.env.WALLET_SECRET_KEY;
  process.env.WALLET_SECRET_KEY = JSON.stringify(Array.from(kp.secretKey));
  try {
    const ctx = resolveLiveContext({ cluster: 'devnet', mock: false });
    assert.ok(ctx);
    assert.equal(ctx.readOnly, false);
    assert.ok(ctx.keypair);
    assert.equal(ctx.keypair.publicKey.toBase58(), kp.publicKey.toBase58());
    assert.equal(ctx.publicKey.toBase58(), kp.publicKey.toBase58());
    assert.ok(ctx.connection.rpcEndpoint.includes('devnet'));
  } finally {
    if (prev !== undefined) process.env.WALLET_SECRET_KEY = prev;
    else delete process.env.WALLET_SECRET_KEY;
  }
});
