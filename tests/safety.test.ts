/**
 * P2-3 safety inputs — tests. Pure + fake RPC, no live network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import {
  gatherSafety,
  connectionToSafetyRpc,
  BURN_ADDRESS,
  SafetyRpc,
  MintAuthorityInfo,
  PoolAccountInfo,
  LpMintInfo,
} from '../src/intelligence/safety';
import { scoreSafety } from '../src/intelligence/radar-scores';
import {
  RAYDIUM_CPMM_PROGRAM,
  PUMPSWAP_PROGRAM,
  METEORA_DLMM_PROGRAM,
  METEORA_DAMM_V2_PROGRAM,
  METEORA_DAMM_V1_PROGRAM,
  PUMP_PROGRAM,
} from '../src/intelligence/pool-state';

const SI_MINT = 'DEW9dSN6QpWyNthphCpMmAbZP1Q4cEKR9xQXAri98WDP';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const LP_MINT = bs58.encode(Buffer.alloc(32, 7));
const POOL = bs58.encode(Buffer.alloc(32, 9));
const CREATOR = bs58.encode(Buffer.alloc(32, 11));

function putMint(buf: Buffer, offset: number, mint: string): void {
  Buffer.from(bs58.decode(mint)).copy(buf, offset);
}

function cpmmBuffer(lpSupply: bigint): Buffer {
  const buf = Buffer.alloc(637);
  putMint(buf, 136, LP_MINT);
  putMint(buf, 168, SI_MINT);
  putMint(buf, 200, SOL_MINT);
  putMint(buf, 40, CREATOR);
  buf.writeBigUInt64LE(lpSupply, 333);
  buf.writeUInt8(0, 329);
  return buf;
}

function pumpSwapBuffer(lpSupply: bigint): Buffer {
  const buf = Buffer.alloc(245);
  buf.writeUInt16LE(0, 9);
  putMint(buf, 11, CREATOR);
  putMint(buf, 43, SI_MINT);
  putMint(buf, 75, SOL_MINT);
  putMint(buf, 107, LP_MINT);
  buf.writeBigUInt64LE(lpSupply, 203);
  return buf;
}

function dlmmBuffer(): Buffer {
  const buf = Buffer.alloc(904);
  buf.writeUInt16LE(20, 80);
  buf.writeUInt8(0, 82);
  putMint(buf, 88, SI_MINT);
  putMint(buf, 120, SOL_MINT);
  putMint(buf, 848, CREATOR);
  return buf;
}

function dammV2Buffer(): Buffer {
  const buf = Buffer.alloc(1112);
  putMint(buf, 168, SI_MINT);
  putMint(buf, 200, SOL_MINT);
  buf.writeUInt8(0, 481);
  buf.writeBigUInt64LE(7563700448685650312n, 552);
  putMint(buf, 648, CREATOR);
  return buf;
}

function dammV1Buffer(): Buffer {
  const buf = Buffer.alloc(540);
  putMint(buf, 8, LP_MINT);
  putMint(buf, 40, SI_MINT);
  putMint(buf, 72, SOL_MINT);
  buf.writeUInt8(1, 233);
  buf.writeBigUInt64LE(33909344672n, 395);
  buf.writeBigUInt64LE(33909344673n, 532);
  return buf;
}

class FakeRpc implements SafetyRpc {
  constructor(
    private readonly authorities: Map<string, MintAuthorityInfo | null> = new Map(),
    private readonly pools: Map<string, PoolAccountInfo | null> = new Map(),
    private readonly lpMints: Map<string, LpMintInfo | null> = new Map(),
  ) {}
  async getMintAuthorities(mint: string): Promise<MintAuthorityInfo | null> {
    return this.authorities.get(mint) ?? null;
  }
  async getPoolAccount(address: string): Promise<PoolAccountInfo | null> {
    return this.pools.get(address) ?? null;
  }
  async getLpMintInfo(lpMint: string): Promise<LpMintInfo | null> {
    return this.lpMints.get(lpMint) ?? null;
  }
}

const REVOKED: MintAuthorityInfo = { mintAuthority: null, freezeAuthority: null };
const HOLDERS = {
  holders: [
    { address: 'HolderA11111111111111111111111111111111', percentage: 2 },
    { address: 'HolderB11111111111111111111111111111111', percentage: 1 },
  ],
  lastUpdatedAt: '2026-12-05T00:00:00Z',
};

test('S1: clean CPMM token, LP burned -> safety 100, confidence 100', async () => {
  const rpc = new FakeRpc(
    new Map([[SI_MINT, REVOKED]]),
    new Map([[POOL, { owner: RAYDIUM_CPMM_PROGRAM, data: cpmmBuffer(1000n) }]]),
    new Map([[LP_MINT, { supply: 0n, mintAuthority: null }]]),
  );
  const g = await gatherSafety({ mint: SI_MINT, primaryPoolAddress: POOL, holders: HOLDERS, totalReserveUsd: 500_000, rpc });
  assert.equal(g.poolKind, 'raydium-cpmm');
  assert.equal(g.input.mintAuthorityActive, false);
  assert.equal(g.input.freezeAuthorityActive, false);
  assert.equal(g.input.lpCreatorHeldUnlocked, false);
  assert.equal(g.input.topHolderPctExclPoolBurn, 2);
  assert.equal(g.input.top10Pct, 3);
  const s = scoreSafety(g.input);
  assert.equal(s.score, 100);
  assert.equal(s.confidence, 100);
  assert.deepEqual(s.dangers, []);
});

test('S2: mint authority active -> safety 40, DANGER', async () => {
  const rpc = new FakeRpc(
    new Map([[SI_MINT, { mintAuthority: CREATOR, freezeAuthority: null }]]),
    new Map([[POOL, { owner: RAYDIUM_CPMM_PROGRAM, data: cpmmBuffer(1000n) }]]),
    new Map([[LP_MINT, { supply: 0n, mintAuthority: null }]]),
  );
  const g = await gatherSafety({ mint: SI_MINT, primaryPoolAddress: POOL, holders: HOLDERS, totalReserveUsd: 500_000, rpc });
  const s = scoreSafety(g.input);
  assert.equal(s.score, 40);
  assert.deepEqual(s.dangers, ['mintAuthorityActive']);
});

test('S3: PumpSwap LP burned -> lpCreatorHeldUnlocked false', async () => {
  const rpc = new FakeRpc(
    new Map([[SI_MINT, REVOKED]]),
    new Map([[POOL, { owner: PUMPSWAP_PROGRAM, data: pumpSwapBuffer(4193388314922n) }]]),
    new Map([[LP_MINT, { supply: 0n, mintAuthority: null }]]),
  );
  const g = await gatherSafety({ mint: SI_MINT, primaryPoolAddress: POOL, holders: HOLDERS, totalReserveUsd: 466_365, rpc });
  assert.equal(g.poolKind, 'pumpswap');
  assert.equal(g.input.lpCreatorHeldUnlocked, false);
  assert.ok(g.evidence.some((e) => e.includes('burned')));
});

test('S4: DAMM v1 ~100% locked -> lpCreatorHeldUnlocked false', async () => {
  const rpc = new FakeRpc(
    new Map([[SI_MINT, REVOKED]]),
    new Map([[POOL, { owner: METEORA_DAMM_V1_PROGRAM, data: dammV1Buffer() }]]),
  );
  const g = await gatherSafety({ mint: SI_MINT, primaryPoolAddress: POOL, holders: HOLDERS, totalReserveUsd: 500_000, rpc });
  assert.equal(g.poolKind, 'meteora-damm');
  assert.equal(g.input.lpCreatorHeldUnlocked, false);
  assert.ok(g.evidence.some((e) => e.includes('LP lock (DAMM v1): 99.99% of LP supply locked')));
});

test('S5: DLMM -> no LP check, lpCreatorHeldUnlocked stays null', async () => {
  const rpc = new FakeRpc(
    new Map([[SI_MINT, REVOKED]]),
    new Map([[POOL, { owner: METEORA_DLMM_PROGRAM, data: dlmmBuffer() }]]),
  );
  const g = await gatherSafety({ mint: SI_MINT, primaryPoolAddress: POOL, holders: HOLDERS, totalReserveUsd: 500_000, rpc });
  assert.equal(g.poolKind, 'meteora-dlmm');
  assert.equal(g.input.lpCreatorHeldUnlocked, null);
  assert.ok(g.evidence.some((e) => e.includes('no LP mint')));
  const s = scoreSafety(g.input);
  assert.equal(s.score, 100);
  assert.ok(s.unavailable.includes('LP lock/burn state'));
});

test('S6: DAMM v2 -> permanent_lock_liquidity recorded, no LP check', async () => {
  const rpc = new FakeRpc(
    new Map([[SI_MINT, REVOKED]]),
    new Map([[POOL, { owner: METEORA_DAMM_V2_PROGRAM, data: dammV2Buffer() }]]),
  );
  const g = await gatherSafety({ mint: SI_MINT, primaryPoolAddress: POOL, holders: HOLDERS, totalReserveUsd: 500_000, rpc });
  assert.equal(g.poolKind, 'meteora-damm-v2');
  assert.equal(g.input.lpCreatorHeldUnlocked, null);
  assert.ok(g.evidence.some((e) => e.includes('permanent_lock_liquidity 7563700448685650312')));
});

test('S7: RPC all failing -> every signal null, safety 100 with confidence 0', async () => {
  const throwing: SafetyRpc = {
    async getMintAuthorities(): Promise<MintAuthorityInfo | null> {
      throw new Error('rpc down');
    },
    async getPoolAccount(): Promise<PoolAccountInfo | null> {
      throw new Error('rpc down');
    },
    async getLpMintInfo(): Promise<LpMintInfo | null> {
      throw new Error('rpc down');
    },
  };
  const g = await gatherSafety({ mint: SI_MINT, primaryPoolAddress: POOL, holders: null, totalReserveUsd: null, rpc: throwing });
  const s = scoreSafety(g.input);
  assert.equal(s.score, 100);
  assert.equal(s.confidence, 0);
  assert.equal(s.unavailable.length, 6);
});

test('S8: top holders exclude the burn address and the pool address', async () => {
  const rpc = new FakeRpc(
    new Map([[SI_MINT, REVOKED]]),
    new Map([[POOL, { owner: RAYDIUM_CPMM_PROGRAM, data: cpmmBuffer(1000n) }]]),
    new Map([[LP_MINT, { supply: 0n, mintAuthority: null }]]),
  );
  const holders = {
    holders: [
      { address: BURN_ADDRESS, percentage: 40 },
      { address: POOL, percentage: 30 },
      { address: 'HolderA11111111111111111111111111111111', percentage: 5 },
      { address: 'HolderB11111111111111111111111111111111', percentage: 3 },
    ],
    lastUpdatedAt: '2026-12-05T00:00:00Z',
  };
  const g = await gatherSafety({ mint: SI_MINT, primaryPoolAddress: POOL, holders, totalReserveUsd: 500_000, rpc });
  assert.equal(g.input.topHolderPctExclPoolBurn, 5);
  assert.equal(g.input.top10Pct, 8);
});

test('S9: bonding-curve pool -> thin liquidity not applicable, safety 100', async () => {
  const rpc = new FakeRpc(
    new Map([[SI_MINT, REVOKED]]),
    new Map([[POOL, { owner: PUMP_PROGRAM, data: Buffer.alloc(206) }]]),
  );
  const g = await gatherSafety({ mint: SI_MINT, primaryPoolAddress: POOL, holders: HOLDERS, totalReserveUsd: 1_574, rpc });
  assert.equal(g.poolKind, 'bonding-curve');
  assert.equal(g.input.totalReserveUsd, null);
  assert.equal(g.input.lpCreatorHeldUnlocked, null);
  const s = scoreSafety(g.input);
  assert.equal(s.score, 100);
  assert.equal(s.confidence, 66.7);
});

test('S10: connectionToSafetyRpc adapts a Connection (shape check only)', () => {
  const fakeConn = {
    getParsedAccountInfo: async () => ({ value: null }),
    getAccountInfo: async () => null,
  } as unknown as Parameters<typeof connectionToSafetyRpc>[0];
  const rpc = connectionToSafetyRpc(fakeConn);
  assert.equal(typeof rpc.getMintAuthorities, 'function');
  assert.equal(typeof rpc.getPoolAccount, 'function');
  assert.equal(typeof rpc.getLpMintInfo, 'function');
});

test('S11: connectionToSafetyRpc retries a transient RPC failure once (2026-12-05: QI + BB84 mint reads failed in the cycle, succeed in isolation)', async () => {
  let calls = 0;
  const parsed = {
    value: {
      data: {
        parsed: { info: { mintAuthority: null, freezeAuthority: null }, type: 'mint' },
        program: 'spl-token',
        space: 82,
      },
    },
  };
  const fakeConn = {
    getParsedAccountInfo: async () => {
      calls += 1;
      if (calls === 1) throw new Error('429 Too Many Requests');
      return parsed;
    },
    getAccountInfo: async () => null,
  } as unknown as Parameters<typeof connectionToSafetyRpc>[0];
  const rpc = connectionToSafetyRpc(fakeConn, 0);
  const auth = await rpc.getMintAuthorities(SI_MINT);
  assert.deepEqual(auth, { mintAuthority: null, freezeAuthority: null });
  assert.equal(calls, 2);
});

test('S12: connectionToSafetyRpc gives up after the retry (the gatherer then records unavailable)', async () => {
  const fakeConn = {
    getParsedAccountInfo: async () => {
      throw new Error('429 Too Many Requests');
    },
    getAccountInfo: async () => null,
  } as unknown as Parameters<typeof connectionToSafetyRpc>[0];
  const rpc = connectionToSafetyRpc(fakeConn, 0);
  await assert.rejects(rpc.getMintAuthorities(SI_MINT), /429/);
});

test('S13: connectionToSafetyRpc paces the reads (owner 2026-12-05: the cycle scores up to 18 tokens, a burst 429s on the free public RPC)', async () => {
  const starts: number[] = [];
  const parsed = {
    value: {
      data: {
        parsed: { info: { mintAuthority: null, freezeAuthority: null }, type: 'mint' },
        program: 'spl-token',
        space: 82,
      },
    },
  };
  const fakeConn = {
    getParsedAccountInfo: async () => {
      starts.push(Date.now());
      return parsed;
    },
    getAccountInfo: async () => null,
  } as unknown as Parameters<typeof connectionToSafetyRpc>[0];
  const rpc = connectionToSafetyRpc(fakeConn, 0, 50);
  const results = await Promise.all([
    rpc.getMintAuthorities(SI_MINT),
    rpc.getMintAuthorities(SI_MINT),
    rpc.getMintAuthorities(SI_MINT),
  ]);
  assert.equal(results.length, 3);
  assert.ok(results.every((r) => r !== null && r.mintAuthority === null));
  // 3 calls at 50ms intervals span >= 100ms (10ms slack for scheduling).
  assert.ok(
    starts[2] - starts[0] >= 90,
    `paced starts span ${starts[2] - starts[0]}ms, expected >= 90ms: ${starts.join(', ')}`,
  );
});
