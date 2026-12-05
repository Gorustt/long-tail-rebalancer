# Proof of Decision (P4)

Every Guardian decision produces an auditable record, and the
record's hash is anchored on Solana devnet. 'Sent' is never
'succeeded': a record is `anchored` only after its memo tx is
confirmed on devnet; until then it is `pending`.

## The decision

Computed by the engine (`src/decision/decision.ts`), never by the
model, for one token + one preset:

- **allow** iff ALL of: the token passes the preset's locked
  thresholds (engine-computed preset verdicts, config `p2-v2`),
  no danger signal, a live Jupiter quote exists, and
  |price impact| is below the preset's limit.
- **block** otherwise, with every reason spelled out (preset
  fail, danger, missing score, quote unavailable, impact over
  the limit). A missing quote or a missing score can never
  allow.

**Price-impact limits are LOCKED** (owner approval 2026-12-05):
Safe 1%, Balanced 2%, Degen 5% of the preset's SOL size (Safe
0.25, Balanced 0.5, Degen 1 SOL). They live in `config/radar.json`
under `decision` (version `d1-v2`), versioned separately from the
radar thresholds (`p2-v2`) — locking them never re-opens the radar
config. A decision record carries both versions as `p2-v2/d1-v2`.
`d1-v2` adds the low-confidence guard: Safety or Opportunity
confidence below 50 means the verdict is "Not enough data", never
an allow, unless a real danger is measured (which still blocks).
Live reference: a 0.5 SOL SOL→QI quote on 2026-12-05 showed
|impact| ≈ 0.011% — real trending tokens sit far inside even the
Safe limit, so the limits only bind on genuinely thin pools.
Confirmation waits on HTTP polling (`getSignatureStatuses`),
not on a websocket: `confirmTransaction` hung for 3+ minutes on
2026-12-05 while the memo tx was already confirmed on devnet
(this VM's egress breaks wss).

## The quote

One Jupiter quote per decision, taker-less `GET /order`
(SOL → token, preset size). Quote-only by API construction:
the response carries `transaction: null`; this module never
calls `/execute`, never builds a swap, never signs one. The
quote is validated with the P0 quote-only validator
(`validateQuoteResponse` in `src/analysis/quote.ts`): router in
{metis, dflow, okx}, `gasless === false`, `outAmount` a
non-negative integer string. The live API sends `priceImpactPct`
as a STRING (e.g. `"-0.00024..."`) — numeric strings are parsed
to numbers; a non-numeric or absent value stays null and the
decision blocks on it. The record stores the out amount,
price impact, router, and route AMM labels.

## The record

`DecisionRecord` (`schemaVersion: 1`, `recordType: 'decision'`):
mint, symbol, preset, Safety score + confidence, Opportunity
score, verdict, reasons, quote, price-impact limit applied,
config version, decidedAt. Stored locally, append-only, at
`state/decision-records/YYYY-MM-DD.jsonl` (UTC day, same
convention as the flag log). The record's hash is
`sha256(canonicalJson(record))` — canonical JSON sorts object
keys recursively, so the hash is reproducible by anyone from
the stored record.

The stored line also carries `recordHash`, `proofStatus`
(`anchored` | `pending`), and `memoTx` (the devnet signature,
null while pending). Marking a record anchored rewrites only
its proof fields; the record content and hash never change.

## The memo (devnet)

The memo text is `guardian-decision <sha256hex>` (64 hex
chars), sent via the Memo program
(`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) as a
transaction with a SINGLE Memo instruction — no transfers, no
other instructions, fee ~5,000 lamports, paid by the devnet
memo wallet. Hash-only, no-funds memo txs are pre-approved
for broadcast (owner, 2026-12-04/05). Mainnet is never
touched.

The memo wallet is a dedicated devnet keypair. Its file lives
OUTSIDE the repo (`~/.config/long-tail/devnet-keypair.json`,
0600); the path is in `.env` as `DEVNET_KEYPAIR_PATH`. The
loader (`loadDevnetKeypair`) refuses any path inside the repo,
and the secret is never logged, printed, or stored in any
record. The wallet's public key is the only thing ever shown.

When the wallet is unfunded (or the keypair is not
configured), the decision still computes and the chat card
still shows — with `devnet proof pending` — and the record
waits in the queue. The queue is the records file itself:
pending rows are drained oldest-first whenever a funded
keypair is available (at each decision, and at each anchor
run). Draining needs a balance of at least 10,000 lamports.

## The flag-log anchor

Once an hour, the tip hash of the flag-log hash chain (the
`hash` of the newest flag row) is written to devnet as
`guardian-flag-anchor <tipHash>`. This proves the flag log was
not altered after outcomes were known: any edit to a past flag
row changes every later hash in the chain, so the anchored tip
no longer matches. Anchor rows live in
`state/flag-anchors/YYYY-MM-DD.jsonl` (anchoredAt, tipHash,
proofStatus, memoTx) and use the same pending queue as
decision memos. The hourly job is `guardian-flag-anchor`
(cron); the anchor CLI is `node
dist/src/decision/anchor-cli.js [stateDir]` with `SOLANA_RPC_URL`
(devnet) + `DEVNET_KEYPAIR_PATH` in env. An empty flag log
anchors nothing; an unfunded wallet queues the anchor and
exits 0. The "How we measure" docs (P6) will explain the
anchor to readers.

## The chat card

`GuardianDecisionCard` on every token answer: verdict, reason,
the Jupiter quote (out amount, impact, router, route), and —
once anchored — the devnet memo tx signature + Explorer link
(`https://explorer.solana.com/tx/<sig>?cluster=devnet`). While
proof is pending the card says so explicitly. The preset is
the one the question names ("<preset> preset" or "for/on
<preset>"), else Balanced. The bare word "safe" in "Is BB84
safe?" does not select the Safe preset. Without a decision
service (or when it fails) the answer keeps the pending card;
the answer itself never breaks.

## Cost (devnet SOL)

One memo tx ≈ 5,000 lamports (one signature). Per day:
24 hourly anchors (0.00012 SOL) + one memo per chat decision
(a handful per day at current volume). Even 100 decisions/day
is ≈ 0.00062 SOL/day — 1 SOL funds roughly 1,600–8,000 days
of proofs at this rate. The devnet wallet holds only test SOL
(no monetary value); it is funded from the public devnet
faucet.
