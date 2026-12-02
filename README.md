# Long Tail Rebalancer

An autonomous AI agent on Solana that manages a portfolio by itself:
**watch → decide → act**, with every action traceable to named numbers.

- **Rebalancer + DCA (core):** watches your Solana wallet against a target
  allocation (e.g. 50% SOL / 30% USDC / 20% JUP). When any asset drifts
  beyond ±5%, it swaps via Jupiter to rebalance. A DCA schedule buys
  $5/day of SOL with USDC.
- **Rug-pull circuit breaker (rule on the same path):** if a holding's
  price falls >25% in 15 minutes or >40% in 1 hour (Demo `market_chart`
  data), the agent exits the whole position to USDC, halts DCA for the
  cycle, and posts an incident report with the exact trigger values.
  It does NOT detect liquidity removal or holder dumps — those need
  Analyst-key endpoints that are unverified for the hackathon key
  (live-probed 2026-12-01: every `/onchain/*` endpoint returns 401
  without a key).
- **Smart-money signal (optional, signal only):** watches curated wallets'
  30-day PnL and posts an informational Telegram signal. It **never**
  auto-trades — there is no execution path from this module.

Built for the **Long Tail hackathon** (CoinGecko API × Superteam),
**AI Agents track**. Submission deadline: 16 Dec 2026 06:59 WIB.

## How CoinGecko API is used

CoinGecko data is at the heart of every decision — no price, no decision.

| What | Endpoint | Tier |
|---|---|---|
| Live prices for the watchlist | `GET /simple/price` | Free Demo |
| Market context (mcap, volume, 24h change) | `GET /coins/markets` | Free Demo |
| Historical prices (backtest + breaker 15m/1h drops) | `GET /coins/{id}/market_chart` | Free Demo |
| Trending coins | `GET /search/trending` | Free Demo |
| Liquidity events, top holders, wallet PnL, pool data | `GET /onchain/...` | Analyst key — UNVERIFIED for the hackathon key |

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
  wired into the loop. Non-mock runs refuse to start without
  `WALLET_SECRET_KEY` (a throwaway devnet keypair) — they never fall
  back to mock holdings. `--mock` is the only mock mode.
- **Acts:** swaps executed on-chain via the **Jupiter v6 swap API**
  (free, no key). Every swap's transaction signature is written to the
  decision log, and a trade is only marked `confirmed` after the
  on-chain receipt is verified (sent-but-unconfirmed is `unknown`,
  never a success).
- **Chain:** balances are read on **devnet** by default. Jupiter is
  **mainnet-only** (no devnet support, no cluster parameter), so live
  execution requires mainnet + `LIVE_MAINNET=1` — and is out of scope
  for the cron loop. The approved $2–5 mainnet micro-swap is a
  separate, explicitly approved step, never an automatic action.
  Devnet limitation, verified live 2026-12-01: there is no usable JUP
  mint on devnet — the mainnet JUP mint address is a plain system
  account there, so the RPC cannot unpack it as a mint. Devnet runs
  therefore read JUP as 0 (with a loud warning); SOL + devnet USDC
  read normally. On mainnet the same condition fails loudly instead
  of ever treating a holding as 0.
- **Loop:** GitHub Actions cron every 5 minutes (free on public repos).
  The DCA schedule and last confirmed transaction are persisted in
  `state/state.json`, so a late/missed tick does not re-fire DCA.
  State (`state/state.json`) and the decision log
  (`state/decisions.jsonl`) are committed so the static dashboard
  (GitHub Pages) can read them.

## Quick start

```bash
npm install
cp config/policy.example.json config/policy.json   # edit targets, thresholds, DCA
cp .env.example .env                                # optional: key, Telegram, wallet
npm run build
npm run dry-run -- --mock   # verify the loop with deterministic mock data (no network, no wallet)
npm run dry-run             # one live cycle against CoinGecko Demo endpoints (still dry-run: no tx sent)
npm run backtest -- --mock  # replay the policy over synthetic history
npm run backtest -- --days 30   # replay over real market_chart history
```

**Execution modes:** `EXECUTION_MODE=dry-run` (default — quotes via
Jupiter, logs the planned swap, sends nothing) or `live` (requires
`WALLET_SECRET_KEY` + a real keypair; mainnet additionally needs
`LIVE_MAINNET=1`). Non-mock runs refuse to start without a keypair.
`--mock` runs the deterministic demo portfolio with no network and no
wallet.

## Decision log

Every cycle appends one JSON line to `state/decisions.jsonl`:
timestamp, decision kind, the trigger numbers, trades, tx signatures
(sent), tx confirmations (confirmed / failed / unknown), breaker trips,
and smart-money signals. That log is the agent's receipts. A trade is
only `confirmed` after its on-chain receipt is verified.

## Dashboard

`src/dashboard/site/` is a static site (holdings, drift, breaker state,
decision log). Deploy to GitHub Pages; it reads `state/state.json` and
`state/decisions.jsonl` from the repo.

## Attribution

Price and on-chain data: [CoinGecko API](https://docs.coingecko.com/).
Swaps: [Jupiter](https://jup.ag/). Chain: Solana devnet.
