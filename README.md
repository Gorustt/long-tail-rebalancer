# Long Tail Rebalancer

An autonomous AI agent on Solana that manages a portfolio by itself:
**watch → decide → act**, with every action traceable to named numbers.

- **Rebalancer + DCA (core):** watches your Solana wallet against a target
  allocation (50% SOL / 30% USDC / 20% JUP). When any asset drifts beyond
  ±5%, it plans a swap via Jupiter to rebalance. A DCA schedule buys
  $5/day of SOL with USDC.
- **Rug-pull circuit breaker:** if a holding's price falls >25% in 15 minutes
  or >40% in 1 hour, the agent **does not sell**. It produces a
  `recommendedExit` (asset, amount, reason, 24h expiry) and halts DCA for
  the cycle. Execution needs an explicit owner approval (`EXIT_APPROVED`)
  — there is no auto-exit, ever.
- **Jupiter V2 Meta-Aggregator:** swaps are planned through
  `/swap/v2/order` + `/swap/v2/execute`, with fail-closed validation on
  every order (router allowlist, `signatureFeePayer === taker`, gasless
  rejected, transaction version 0, block-height expiry). JupiterZ (RFQ)
  is excluded. Implemented and tested against **mocks only** — live
  `/order` + `/execute` calls are NOT yet proven (needs E2 live
  validation).
- **Reconciliation + UNKNOWN lock:** a trade is only `confirmed` after its
  on-chain receipt is verified against the RPC. An outcome the RPC cannot
  prove is `unknown` and fail-closed: it blocks any new order that could
  duplicate it. There is no automatic retry. Reconciliation is tested
  against a **mock/fake RPC only** — it has NOT been proven against a
  live network.
- **Token Radar (read-only):** the latest radar snapshot scores Solana
  meme tokens (momentum, liquidity, holders) from CoinGecko on-chain data.
  It never trades — it is a signal, shown on the dashboard.

> **Known issue — frozen 2 December radar snapshot:** in the Gate 3 snapshot (`state/intelligence.json`, mirrored in `state-demo/intelligence.json`), the momentum candle-direction evidence cites the token pools endpoint, although the candle value was derived from the OHLCV endpoint (`/onchain/networks/solana/pools/{pool}/ohlcv/day`); and the `holder_trend_7d` evidence appears twice per token, once from each of the top-holders and holders-chart sources. These are evidence/provenance presentation issues only — the stored candle values and existing scores are unaffected. The historical snapshot has intentionally not been rewritten. The source code has been corrected, so future snapshots generated after the fix cite the OHLCV endpoint for candle direction and emit a single `holder_trend_7d` row.
- **AI Chat (mock in this build):** a demo assistant that answers questions
  about the portfolio, last decision, radar top tokens, breaker status, and
  safeguards — computed in-page from local files only. No live AI, no key.
- **Dashboard:** six sections (Holdings, Circuit breaker, Decision log,
  Token Radar, AI Chat, FAQ) with "Data by CoinGecko API" attribution next
  to every CoinGecko-powered section.

Built for the **Long Tail hackathon** (CoinGecko API × Superteam),
**AI Agents track**. Submission deadline: 16 Dec 2026 06:59 WIB.

> **Status — Stage 1 MVP (2026-12-03):** dry-run only, `LIVE_MAINNET` OFF.
> No real signing, no transactions, no wallet funding. Build, typecheck,
> and tests pass (810 tests, 0 failures, verified 2026-12-04). The full P-5 risk score is
> Stage 2 — not enforced yet, and its coverage gate is NOT enforced
> either; MVP trades are gated by basic size, slippage (50 bps cap),
> and balance checks only. See [docs](#risk-score-p-5) below.

## Screenshots

Dashboard with the demo snapshot (`state-demo/` — mock portfolio, labelled
as demo data) and the Gate 3 live radar snapshot (2026-12-02, 6 scored
tokens, 97 API calls). The Decision Log entry visible in the screenshot
is the **pre-A8 demo fixture** — it is NOT output of the current code
(it shows the JUP exit as a `dry-run-planned` trade; current code emits
a `recommendedExit` instead). Current behaviour is shown by the mock
dry-run in the [Demo](#demo-reproduce-the-screenshots) section.

![Dashboard — Holdings, Circuit breaker, Decision log, Token Radar, AI Chat, FAQ](docs/demo-dashboard.png)

AI Chat (mock) answering a safeguards question from local files only:

![AI Chat (mock) — safeguards answer](docs/demo-aichat.png)

## How CoinGecko API is used

CoinGecko data is at the heart of every decision — no price, no decision.

| What | Endpoint | Tier |
|---|---|---|
| Live prices for the watchlist | `GET /simple/price` | Free Demo |
| Market context (mcap, volume, 24h change) | `GET /coins/markets` | Free Demo |
| Historical prices (backtest + breaker 15m/1h drops) | `GET /coins/{id}/market_chart` | Free Demo |
| Trending coins | `GET /search/trending` | Free Demo |
| On-chain token/pool data, top holders, holder charts | `GET /onchain/...` | Analyst key — used by Token Radar |
| Liquidity events, wallet PnL | `GET /onchain/...` | Analyst key — UNVERIFIED for the hackathon key |

The core loop runs entirely on **free Demo endpoints** — it works before
the hackathon Analyst key arrives. Setting `COINGECKO_API_KEY` switches
the client to the Pro base URL (`pro-api.coingecko.com`, `x-cg-pro-api-key`
header) and unlocks the Pro-only signals. **Never commit the key** —
it lives in `.env` locally and in GitHub Actions secrets in CI.

Note (live-probed 2026-12-01): the `/onchain/*` endpoints
(`token_price`, `pools`, `trades`, `liquidity_events`, `top_holders`,
`wallets/*`) return **401 without an API key** — they are NOT usable on
Demo despite appearing in endpoint lists. The loop therefore uses only
`/simple/price`, `/coins/markets`, and `market_chart` until the Analyst
key is verified. Pool-based Risk Guardian signals are not implemented
until the key proves they exist.

Price data provided by [CoinGecko](https://www.coingecko.com/).

## How Solana is used

- **Reads:** wallet balances via Solana RPC (`@solana/web3.js`),
  keyed by a read-only public key (`WALLET_PUBLIC_KEY`). The agent never
  holds a private key in this build.
- **Acts (planned, dry-run):** swaps are planned through the
  **Jupiter V2 Meta-Aggregator** (`/swap/v2/order` + `/swap/v2/execute`,
  `excludeRouters=jupiterz`, `maxSupportedTransactionVersion=0`). In
  dry-run mode the order is validated and logged, never signed or sent.
  Jupiter V2 is implemented and mock-tested; live `/order` + `/execute`
  calls are NOT yet proven (needs E2 live validation). On the live path,
  every swap's transaction signature is written to the decision log, and
  a trade is only marked `confirmed` after the on-chain receipt is
  verified (sent-but-unconfirmed is `unknown`, never a success); in
  dry-run no signature exists, because nothing is signed.
- **Safety rails:** atomic state writes (tmp + fsync + rename), durable
  approval consumption (an approval is locked for one intent, then
  consumed permanently before any broadcast attempt), block-height
  expiry (never time-based), and an UNKNOWN lock that blocks duplicate
  positions. At-most-once is the guarantee; exactly-once is never claimed.
- **Chain:** balances are read on **devnet** by default. Jupiter is
  **mainnet-only** (no devnet support, no cluster parameter), so live
  execution requires mainnet + `LIVE_MAINNET=1` — and is out of scope
  for this build. Devnet limitation, verified live 2026-12-01: there is
  no usable JUP mint on devnet — the mainnet JUP mint address is a plain
  system account there, so the RPC cannot unpack it as a mint. Devnet
  runs therefore read JUP as 0 (with a loud warning); SOL + devnet USDC
  read normally. On mainnet the same condition fails loudly instead of
  ever treating a holding as 0.
- **Loop:** GitHub Actions cron every 5 minutes (free on public repos).
  The DCA schedule and last confirmed transaction are persisted in
  `state/state.json`, so a late/missed tick does not re-fire DCA.
  `state/` is runtime state only — it is git-ignored and never
  committed to the public repo. A fresh clone therefore has no runtime
  state; the dashboard shows the demo fixtures in `state-demo/` instead
  (see [Dashboard](#dashboard) and [Demo](#demo-reproduce-the-screenshots)).

## Risk score (P-5)

The full P-5 risk score (formula over 5 factor families F1–F5, with a
coverage gate and an EMERGENCY level) is **Stage 2 — designed, not yet
implemented**. This build does not fabricate a score: the dashboard FAQ
says so plainly, and the coverage gate is **NOT enforced** in this build.
MVP trades are gated only by the basic checks
(order-size floor, 50 bps slippage cap, balance ceiling, drift-still-valid,
per-trade abort). DCA never advances on an aborted trade.

## Quick start

```bash
npm install
cp config/policy.example.json config/policy.json   # edit targets, thresholds, DCA
cp .env.example .env                                # optional: key, Telegram, wallet
npm run build
npm run dry-run -- --mock   # verify the loop with deterministic mock data (no network, no wallet)
npm run dry-run             # one cycle against CoinGecko Demo endpoints (still dry-run: no tx sent)
npm run backtest -- --mock  # replay the policy over synthetic history
npm run backtest -- --days 30   # replay over real market_chart history
```

**Execution modes:** `EXECUTION_MODE=dry-run` (default and only mode in
this build — quotes via Jupiter, logs the planned swap, sends nothing).
`--mock` runs the deterministic demo portfolio with no network and no
wallet. Live execution is out of scope for this build and needs separate,
explicit owner approval.

## Demo (reproduce the screenshots)

```bash
# 1. Mock dry-run — the current code behaviour, in your terminal:
npm run dry-run -- --mock
# Expected: exit 0; "EXIT_APPROVED: no matching owner approval for
# recommended exit JUP $40.5 — exit NOT executed"; SOL → USDC $211.85
# dry-run-planned; DCA halted.

# 2. Dashboard — serve the static site with the demo snapshot:
python3 -m http.server 8125 --directory /tmp/demo-final
# (stage it first: copy src/dashboard/site/ to /tmp/demo-final/site and
#  state-demo/state.json + state-demo/decisions.jsonl +
#  state-demo/intelligence.json (the Gate 3 snapshot) to
#  /tmp/demo-final/state/)
# Open http://localhost:8125/site/index.html — all six sections render,
# console shows zero errors.
```

`state-demo/` is mock data only (`"demo": true`, `"mode": "demo"`,
`"priceSource": "mock"`). Real cycle results live in `state/`
(git-ignored, never committed to the public repo).

## Decision log

Every cycle appends one JSON line to `state/decisions.jsonl`:
timestamp, decision kind, the trigger numbers, trades, tx signatures
(sent), tx confirmations (confirmed / failed / unknown), breaker trips,
and smart-money signals. That log is the agent's receipts. A trade is
only `confirmed` after its on-chain receipt is verified.

Note: the Decision Log entry shown in the dashboard screenshot is the
pre-A8 demo fixture from `state-demo/` — it is NOT output of the current
code. Current behaviour is the mock dry-run in the
[Demo](#demo-reproduce-the-screenshots) section.

## Dashboard

`src/dashboard/site/` is a static site (Holdings, Circuit breaker,
Decision log, Token Radar, AI Chat (mock), FAQ). GitHub Pages deploys it
via `.github/workflows/pages.yml` on every push to `main` that touches
the dashboard, the demo snapshot, or the workflow itself (plus manual
`workflow_dispatch`); the artifact is exactly 6 files (dashboard ×3 +
root redirect to `site/` + `state-demo/intelligence.json` + `.nojekyll`), guarded by the workflow's
allowlist/schema/secret scans. Pages source is GitHub Actions
(already set via API 2026-12-04). The dashboard reads
`state/state.json`, `state/decisions.jsonl`, and
`state/intelligence.json`. In a fresh clone `state/` does not exist
(git-ignored, never committed), so Holdings and the Decision log show
their empty states and Token Radar falls back to the demo fixture
`state-demo/intelligence.json` (the Gate 3 snapshot, labelled
"Demo snapshot"). To reproduce the screenshots, stage the demo
fixtures into a `state/` directory as described in
[Demo](#demo-reproduce-the-screenshots). Each section loads
independently — a missing file blanks only its own section, never the
whole page.

## Attribution

Price and on-chain data: [CoinGecko API](https://docs.coingecko.com/)
— shown as "Data by CoinGecko API" next to every CoinGecko-powered
section of the dashboard. Swaps: [Jupiter](https://jup.ag/). Chain:
Solana devnet.
