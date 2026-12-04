/**
 * Fake Jupiter transport for Stage C quote tests.
 *
 * Everything here is a TEST FIXTURE. The addresses are derived
 * from public fixed seeds (fill(7) / fill(11)) — provably not real
 * wallets, never funded, never used for signing. The fake fetch
 * records every call and THROWS on any /execute URL: the quote
 * path must never reach the execution endpoint, even in tests.
 *
 * The fake builds a real deserializable V0 transaction with
 * @solana/web3.js (the same shape the production validator
 * deserializes) — it does NOT import the production mock from the
 * execution layer.
 */
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import type { OrderResponse } from '../src/solana/jupiter';

/** Placeholder taker for quote tests: fixed public seed fill(7). */
export const PLACEHOLDER_TAKER = Keypair.fromSeed(new Uint8Array(32).fill(7));

/** Public address of the guardian wallet (fixed public seed fill(11)). */
export const GUARDIAN_WALLET_ADDRESS = Keypair.fromSeed(
  new Uint8Array(32).fill(11),
).publicKey.toBase58();

/** Default forbidden-takers list for tests (the guardian address). */
export const TEST_FORBIDDEN_TAKERS: string[] = [GUARDIAN_WALLET_ADDRESS];

/** A recorded fake-fetch call. */
export interface RecordedCall {
  url: string;
  method: string;
  body: string;
  headers: Record<string, string>;
}

/** Minimal fake Response: ok/status + json()/text(). */
export interface FakeResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}

/** Build a JSON fake response with the given status. */
export function okJson(body: unknown, status = 200): FakeResponse {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => text,
  };
}

/**
 * Build a base64 V0 transaction whose first (fee-payer) account is
 * `payer` and which has one required signer per entry in
 * `extraSigners` (each signs a trivial 1-lamport transfer, so the
 * compiled message lists them as signers). The transaction is
 * UNSIGNED (zeroed signatures) — exactly what the /order endpoint
 * returns.
 */
export function makeTxBase64(payer: string, extraSigners: string[] = []): string {
  const payerKey = new PublicKey(payer);
  const recipient = new PublicKey('11111111111111111111111111111111');
  const instructions = [
    SystemProgram.transfer({ fromPubkey: payerKey, toPubkey: recipient, lamports: 1 }),
  ];
  for (const signer of extraSigners) {
    instructions.push(
      SystemProgram.transfer({
        fromPubkey: new PublicKey(signer),
        toPubkey: recipient,
        lamports: 1,
      }),
    );
  }
  const message = new TransactionMessage({
    payerKey,
    recentBlockhash: '11111111111111111111111111111111',
    instructions,
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(message).serialize()).toString('base64');
}

/** Build a valid OrderResponse for the given taker. */
export function makeQuoteOrder(
  taker: string,
  overrides: Partial<OrderResponse> & { priceImpactPct?: number } = {},
): OrderResponse {
  const order: OrderResponse = {
    transaction: makeTxBase64(taker),
    requestId: 'req-test-0001',
    outAmount: '200000000000',
    router: 'metis',
    transactionVersion: 0,
    lastValidBlockHeight: 300_000_000,
    signatureFeePayer: taker,
    gasless: false,
  };
  return { ...order, ...overrides };
}

/**
 * Build a base64 VERSION-1 transaction (hand-crafted wire bytes).
 * web3.js 1.98 cannot serialize V1 messages, but it can
 * deserialize them — and a V1 message has a DIFFERENT wire layout
 * from V0 (config mask + transaction config, no address-table
 * lookups), so flipping a byte in a V0 message can never produce
 * a valid V1 message. This helper builds the V1 layout directly
 * (see MessageV1.deserialize): [0x81][header][configMask u32]
 * [blockhash][instructionCount][keyCount][keys][instruction
 * header][indexes][data]. Used only for the Q2 "deserialized
 * version 1" case: the validator must reject it on the version
 * check, not on deserialization.
 */
export function makeV1TxBase64(payer: string): string {
  const payerBytes = Buffer.from(new PublicKey(payer).toBytes());
  const recipient = Buffer.alloc(32, 0);
  const sysprog = Buffer.from(new PublicKey('11111111111111111111111111111111').toBytes());
  const message = Buffer.concat([
    Buffer.from([0x81]), // version prefix: versioned flag | 1
    Buffer.from([1, 0, 1]), // header: 1 signer, 0 readonly signed, 1 readonly unsigned
    Buffer.from([0, 0, 0, 0]), // configMask u32 LE = 0 (no priority fee / limits)
    Buffer.alloc(32, 0), // recent blockhash (zeros)
    Buffer.from([1]), // instructionCount = 1
    Buffer.from([3]), // staticAccountKeysLength = 3
    payerBytes,
    recipient,
    sysprog, // [payer, recipient, system program]
    Buffer.from([2]), // instruction header: programIdIndex = 2 (system program)
    Buffer.from([2]), // accountKeyIndexesLength = 2
    Buffer.from([12, 0]), // dataLength u16 LE = 12
    Buffer.from([0, 1]), // accountKeyIndexes: payer, recipient
    Buffer.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]), // transfer ix: ix=2, lamports=1
  ]);
  return Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 0), message]).toString('base64');
}

/**
 * Build a fake fetch that answers /order with `order` and records
 * every call. Throws immediately on any /execute URL. `failStatuses`
 * is a queue of HTTP statuses to answer with (in order) before the
 * success response — used to exercise getOrder retries.
 */
export function makeOrderFetch(
  order: OrderResponse,
  opts: { failStatuses?: number[] } = {},
): { fetchFn: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const failStatuses = [...(opts.failStatuses ?? [])];
  const fetchFn = (async (url: unknown, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    const urlStr = String(url);
    if (urlStr.includes('/execute')) {
      throw new Error(`fake Jupiter: /execute must never be called (url: ${urlStr})`);
    }
    calls.push({
      url: urlStr,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : '',
      headers: init?.headers ?? {},
    });
    const fail = failStatuses.shift();
    if (fail !== undefined) {
      return okJson({ error: `fake status ${fail}` }, fail);
    }
    return okJson(order);
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}
