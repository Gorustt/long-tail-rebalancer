# Guardian AI

**Guardian AI tells you why a token is dangerous before you buy.**

## What it does

Guardian AI is a Solana memecoin radar built on today's CoinGecko
trending pools and new pools. Every token gets two scores — **Safety**
and **Opportunity** — each with a confidence, computed from live data
only. A live chat explains the scores for any token in plain language.
For each preset (**Safe / Balanced / Degen**) the Guardian decides
**allow** or **block** from a Jupiter quote (quote-only, never a swap),
and writes the decision's hash to Solana devnet as proof. Simulation
only — no mainnet trades, no real funds, ever.

## Flow

```mermaid
flowchart LR
    A[Radar\nCoinGecko trending + new pools] --> B[Scores\nSafety + Opportunity\n+ confidence]
    B --> C[Flag log\nflagged tokens,\nhash-chained]
    C --> D[Chat\nlive answers from\nthe radar's own files]
    D --> E[Decision\nper preset, engine-computed\nJupiter quote-only]
    E --> F[Devnet memo\nguardian-decision <sha256>]
    C --> G[Hourly anchor\nguardian-flag-anchor <tipHash>]
```

The radar runs, scores, and flags. The chat reads the radar's own
files — the model never scores anything. The decision is computed by
the engine (preset verdict + danger signals + a live Jupiter quote),
and its hash is anchored on devnet. Once an hour, the head of the
flag log's hash chain is anchored too, so the log cannot be rewritten
after the fact.

## Quickstart

From a fresh clone. Node **>= 20** required. No other tooling.

```bash
git clone https://github.com/Gorustt/long-tail-rebalancer.git
cd long-tail-rebalancer
node --version            # must be >= 20
npm install
npm run build
cp .env.example .env      # then edit .env (see below)
```

Edit `.env` and set at least `COINGECKO_API_KEY` to a CoinGecko
**Pro / Analyst** key and `CHAT_API_KEY` to a Gemini key (see
[Getting free keys](#getting-free-keys)). Both are required for the
full flow: the radar needs the Analyst key, and the chat-decision
step needs the Gemini key — without it the chat answers only FAQ
topics and never computes a decision card. Leave the optional
server variables (`GUARDIAN_STATE_DIR`, `GUARDIAN_POLICY_PATH`,
`GUARDIAN_ANALYSIS_CONFIG`) commented out: an empty value is
exported as `""` and the server treats `""` as a set value, which
breaks its defaults (a `GUARDIAN_STATE_DIR=""` makes the chat look
for state in `""`, so no token is ever found).
The app does **not** load `.env` by itself — source it before every
command:

```bash
set -a; source .env; set +a
```

Create a devnet keypair (outside the repo) and fund it, so decisions
can be anchored on devnet:

```bash
node scripts/new-devnet-keypair.js
# prints the public key; fund it at https://faucet.solana.com
# then set DEVNET_KEYPAIR_PATH in .env to the printed path
```

Run one radar cycle (from the repo root — the radar writes `state/`
under the working directory):

```bash
set -a; source .env; set +a
npm run radar
```

You should see a table of scored tokens, then:

```
Snapshot: state/intelligence.json
History: state/history/... (cycle radar-..., committed)
```

Start the chat backend (a second terminal, same repo root):

```bash
set -a; source .env; set +a
node dist/src/server/main.js
# Guardian backend listening on 127.0.0.1:3100 (engine: llm (...), demo mode: off)
```

Open <http://127.0.0.1:3100/chat> and ask about any token from the
radar table, for example:

> Is BB84 safe for the Balanced preset?

The answer comes with the Guardian's decision card: verdict, reasons,
the Jupiter quote, and — when the devnet wallet is funded — a link to
the decision memo on Solana Explorer. Without a funded devnet keypair
the card reads **"devnet proof pending"** instead of a link.

Total time for the Quickstart above (fresh clone to first decision
card): about **10 minutes**, measured 2026-12-05 — clone ~1s,
`npm install` ~4s, `npm run build` ~19s, first radar cycle ~4m10s
(the slow part: ~80 CoinGecko calls), server start + first chat
question ~10s. Later radar cycles are similar; the cycle time is
dominated by CoinGecko response times.

## Getting free keys

- **CoinGecko API key (Analyst / Pro) — required for the radar.**
  The hackathon gives free Analyst API access — claim it from the
  Long Tail listing on Superteam Earn before 13 Dec 2026. A free
  **Demo** key is not enough for the radar: the radar client is
  Pro-only by design (see [How CoinGecko API is used](#how-coingecko-api-is-used)),
  and a Demo key is rejected by the Pro endpoint. The Demo key still
  works for the legacy rebalancer agent's Demo endpoints
  (`/simple/price`, `/coins/markets`) and for trying the Demo API by
  hand — get one free from the
  [CoinGecko API dashboard](https://www.coingecko.com/en/api).
- **Gemini key — required for the chat-decision flow.** Free from
  [Google AI Studio](https://aistudio.google.com/). Set `CHAT_API_KEY`
  (and leave `CHAT_MODEL=gemini-3.1-flash-lite`, the default). Without
  it the server still starts, but the chat answers only FAQ-style
  topics (portfolio, radar top tokens, breaker, safeguards) from the
  old rule-based responder — it never explains a token and never
  computes a decision card, because the token grounding and the
  decision run only on the LLM path. There is no way to see a
  decision card without this key.
- **Devnet keypair + SOL — free.** Create one outside the repo with
  `node scripts/new-devnet-keypair.js` (or with the Solana CLI:
  `solana-keygen new --no-bip39-passphrase --outfile ~/.config/long-tail/devnet-keypair.json`).
  Fund it at [faucet.solana.com](https://faucet.solana.com)
  (paste the public key, claim SOL). One memo costs ~5,000 lamports,
  so even a small claim covers ~1,000,000 memos. This keypair is
  devnet-only and worthless on mainnet — never use a mainnet keypair
  here.

## How CoinGecko API is used

Data by CoinGecko API. Every market number in the product comes from
the CoinGecko API; on-chain reads (mint/freeze authority, pool
accounts) come from Solana RPC, never from a third-party market API.

| Endpoint | Feeds | Calls per 15-min cycle |
|---|---|---|
| `GET /onchain/networks/solana/trending_pools` | Discovery: today's trending Solana pools | 1 |
| `GET /onchain/networks/solana/new_pools` | Discovery: newest Solana pools (pages 1–5) | up to 5 |
| `GET /onchain/networks/solana/tokens/{mint}` | Token info: price, market cap, launchpad | 1 per scored token |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | Token pools: which pool is primary | 1 per scored token |
| `GET /onchain/networks/solana/tokens/{mint}/top_holders` | **Safety**: holder concentration (top-1 / top-10) | 1 per scored token |
| `GET /onchain/networks/solana/tokens/{mint}/holders_chart` | **Opportunity**: holder growth over 7 days | 1 per scored token |
| `GET /onchain/networks/solana/pools/{pool}/trades` | **Opportunity**: latest trades (volume, tx trend, buy/sell ratio, unique buyers) | 1 per scored token |
| `GET /onchain/networks/solana/pools/{pool}/trades/range` | **Safety**: early-buyer concentration (first 5 min) + early price range | 1 per scored token (pool < 10 min old) |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/{day\|hour\|minute}` | Price history + **outcome checks** (15-min candles, limit 100) | 1 per scored token (day) + 2–3 per flag when an outcome checkpoint is due |
| `GET /key` | Quota guard: plan, monthly credit, calls used | 1 |
| `GET /ping` | Connectivity + credential check at startup | 1 per run |

Measured 2026-12-05 on the Analyst key (500,000 credits/month):
**~84 calls per 15-min cycle, ~8,064/day, ~242,000/month — about 48%
of quota.** A quota guard slows the cycle above 70% of the monthly
credit and hard-stops it at 80%.

**Analyst-only vs Demo.** `top_holders`, `holders_chart`,
`top_traders`, `megafilter`, `trades/range`, and `/key` are not
available on the Demo plan, and the radar client sends every call to
the Pro endpoint (`pro-api.coingecko.com`, `x-cg-pro-api-key` header)
with **no Demo fallback** — a missing or Demo key makes the radar exit
1 instead of returning degraded data. `top_traders` is used only by
the analysis path (as a proxy for the early-buyer signal), not by the
scheduled cycle. The legacy rebalancer agent (`npm start`) uses only
free Demo endpoints (`GET /simple/price`, `GET /coins/markets`) and
runs without any key.

## How Solana is used

- **Mainnet RPC reads (read-only, never a transaction).** The radar
  reads token mint accounts (mint authority, freeze authority) and DEX
  pool accounts (LP authority, vaults, LP supply) from mainnet via
  `SOLANA_MAINNET_RPC_URL` (default: the public mainnet endpoint).
  These feed the Safety score; missing data lowers confidence, never
  the score.
- **Jupiter quote-only at decision time.** Each decision takes one
  taker-less `GET /swap/v2/order` (SOL → token, preset size) and
  validates it with the quote-only validator (router in
  `{metis, dflow, okx}`, `gasless === false`, `outAmount` a
  non-negative integer string). The response carries
  `transaction: null`; the code never calls `/execute`, never builds
  a swap, never signs one. Preset sizes and price-impact limits:

  | Preset | Size | Price-impact limit |
  |---|---|---|
  | Safe | 0.25 SOL | 1% |
  | Balanced | 0.5 SOL | 2% |
  | Degen | 1 SOL | 5% |

  A decision is **allow** only if the token passes its preset, has no
  danger signal, has both scores, has a live Jupiter quote, and the
  quote's |price impact| is below the preset's limit. Anything else
  is **block**, with every reason spelled out. Jupiter is mainnet-only
  (no devnet support), but the quote is read-only — no funds move.
- **Devnet memo (Proof of Decision).** Every decision record is
  hashed with SHA-256 over its canonical JSON and the hash is written
  to Solana devnet as a single Memo instruction:
  `guardian-decision <sha256>`. Memo program:
  `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`. One instruction,
  ~5,000 lamports, no transfer. The record is `pending` until its
  memo is confirmed on devnet, then `anchored`.
- **Hourly flag-log anchor.** Once an hour the head of the flag log's
  hash chain is anchored the same way:
  `guardian-flag-anchor <tipHash>`. Anyone can verify the log was not
  rewritten: recompute the chain from `state/flags/` and compare its
  head with the memo on Explorer.
- **How anyone can verify a decision.** Take the record from
  `state/decision-records/<UTC date>.jsonl`, recompute
  `sha256(canonical JSON)` of the record (without the `recordHash`,
  `proofStatus`, and `memoTx` fields), and compare it with the memo
  text of the transaction linked from the decision card. If they match,
  the decision on chain is exactly the decision the Guardian computed.
- **Our public devnet wallet:**
  `J7Nu5SMCzGKG1FaqswKpxQ1DNzjWqQCXnhyXpq8YMuBG`
  (devnet-only, funded by the owner via faucet.solana.com, 5 SOL on
  2026-12-05). Verified proofs from the live run:

  | Proof | Transaction (devnet) |
  |---|---|
  | BB84, Balanced, **allow** | [3dnHtJSk…](https://explorer.solana.com/tx/3dnHtJSkL4DHCPHjKRvtjGXmR6N2nswCVevNT4JRp114P3WRPaE4ebLDPwNHVwaA4BhcT1NSFjXSwgFxs7jN12Sc?cluster=devnet) |
  | BB84, Safe, **block** (Safety 80 < 85) | [2PJbmMD7…](https://explorer.solana.com/tx/2PJbmMD7SA4B9yzJhfgPLM1CoJX3GFHj9EftKYcxF4sA3X6KStipWdkptkoMuqNt8ZhmECFwHoaZjkbvRAriT8MB?cluster=devnet) |
  | Flag-log anchor, tip `551c97d1…` | [4GVmjgGh…](https://explorer.solana.com/tx/4GVmjgGh4QcBjASEdMFSexAZmaKmZ8q9qwAznkyuh2vbS9A2tAxyLEVMZGLuL58KmaDESAhYuK4BfpVXKVrV15AN?cluster=devnet) |

## How we measure

The radar and the measurement rules are locked (`config/radar.json`,
version `p2-v2` for the radar thresholds, `d1-v1` for the decision
limits) and are not changed after seeing data.

| Preset | Opportunity ≥ | Safety ≥ | Simulated size | Take profit | Stop loss | Timeout |
|---|---|---|---|---|---|---|
| Safe | 70 | 85 | 0.25 SOL | +60% | −20% | 24h |
| Balanced | 60 | 70 | 0.5 SOL | +100% | −30% | 24h |
| Degen | 50 | 50 | 1 SOL | +200% | −50% | 24h |

- **RUN**: price reaches **2×** the flag price within **24h**, with
  pool liquidity staying ≥ **$10,000**.
- **LEAD TIME**: time from the flag to the first price ≥ **1.5×** the
  flag price. A flag only counts as "caught early" if it fired before
  the run.
- **late**: the token already rose ≥ **50%** in the **1 hour before**
  the flag — a late flag, not an early catch.
- **RUG**: within **6h** after a flag (or a block), price falls ≥
  **80%** OR liquidity falls ≥ **70%**. A block that later rugs is a
  "rug avoided"; a block that later runs is a "false block".
- **Outcome checks**: each flag is checked at **+1/+3/+6/+12/+24h**
  (not every 15 minutes — one 15-min OHLCV call already covers 25h).
  A confirmed RUG stops further checks; a RUN keeps being checked
  until +24h so the peak is final.
- **Baselines**: every metric is compared against a random baseline
  and a CoinGecko-trending baseline, so a score is never reported
  without knowing what "doing nothing" would have scored.
- **Confidence**: Safety and Opportunity are always shown with their
  confidence. Below 50% the token is labelled **"Low confidence ·
  not enough data"**. Metrics are split per confidence group
  (<50% vs ≥50%), and per scoring depth (full vs light).
- **Small samples**: when N < 30 the UI shows **"Collecting data ·
  N=…"** and no percentage. No number is typed by hand.

### Backtest results

TODO — filled after P5 (backtest + simulation P&L, 10–11 Dec 2026).
No backtest numbers are claimed here until they are measured.

## Safety & keys

- Keys live only in `.env` (gitignored) and are sent only as headers
  to their own service — CoinGecko as `x-cg-pro-api-key`, Gemini as
  `Authorization`, Jupiter as `x-api-key` when set. They are never in
  client code, never in the repo, never printed or logged.
- The devnet keypair is a **file outside the repo**
  (`DEVNET_KEYPAIR_PATH`); it is never committed and its secret is
  never displayed. It is devnet-only and worthless on mainnet.
- A pre-push key check runs before every push
  (`scripts/check-no-secrets.sh`, wired into `scripts/pre-commit.sh`):
  it scans the working tree for secret patterns (keys, tokens, PEM
  headers) and refuses any `.env` file in the tree at all — the live
  `.env` is never committed and lives only on the operator's machine.
- No mainnet transactions, ever. Jupiter is quote-only. The only
  transactions the Guardian makes are devnet memos (~5,000 lamports,
  no transfer). The rebalancer agent runs in dry-run by default.
- The model never scores, authorizes, or signs anything. Decisions
  are engine-computed; the chat only explains them.

## Disclaimer

Simulation only. Guardian AI is a hackathon demo: it scores tokens,
explains them, and anchors its decisions on devnet. It is **not
financial advice**, it never trades with real funds, and past flags
are not a promise of future results. Do your own research before
buying any token.

## Screenshots

*Placeholders — filled after the P6 UI build (11–12 Dec 2026).*

- Dashboard (Radar + scores + confidence) — *to be added*
- Chat (decision card with Explorer link) — *to be added*
- Flag history (RUN / RUG outcomes) — *to be added*

---

Built for the **Long Tail hackathon** (CoinGecko API × Superteam),
**AI Agents track**. Submission deadline: 16 Dec 2026 06:59 WIB.
Price and on-chain data by [CoinGecko API](https://docs.coingecko.com/)
— shown as "Data by CoinGecko API" in the product. Swaps quoted by
[Jupiter](https://jup.ag/). Chain: Solana (mainnet reads, devnet proof).
