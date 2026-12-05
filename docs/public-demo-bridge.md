# Public demo bridge (P0-8)

The public page on GitHub Pages has no server, so it cannot hold an API
key. The bridge is a small Cloudflare Worker (free plan) that holds the
keys and gives the page three read-only routes:

| Route | What it does |
|---|---|
| `GET /api/health` | Which parts are on, the chat model, and the CoinGecko quota brake. Never shows a key. |
| `GET /api/cg/<path>` | One CoinGecko onchain read, Solana only, from an allowlist of the endpoints Guardian uses (token, info, pools, top holders, holders chart, top traders, pool, trades, OHLCV, trending, new pools, token price). Wallet endpoints are not allowed. |
| `POST /api/chat` | Live AI chat. The answer is written only from Guardian's saved radar numbers (or, for a contract address Guardian has not scored, live CoinGecko numbers with the verdict "Not enough data"). The verdict always comes from Guardian's locked rules, never from the AI. |

Code: [`worker/guardian-api.mjs`](../worker/guardian-api.mjs) (no
dependencies). Config: [`worker/wrangler.toml`](../worker/wrangler.toml).
Tests: `tests/worker-bridge.test.ts`.

## Limits

- Each CoinGecko answer is cached 60 seconds per address and query.
- Per IP: 30 CoinGecko reads and 6 chat questions a minute (Cloudflare's
  free rate-limit binding, with an in-memory fallback).
- Chat: at most 300 questions a day in total (`CHAT_DAILY_LIMIT`), 300
  characters each.
- Quota brakes, read from CoinGecko's `/key` every 10 minutes:
  - at 70% of the monthly credit, the heavy endpoints (trades, OHLCV,
    holders chart, top traders, new pools) stop, the cache grows to 5
    minutes and the per-IP limit drops to 10 a minute;
  - at 80%, every live CoinGecko read stops, so the collector keeps its
    budget.
- Only `https://gorustt.github.io` may call it from a browser (CORS).
- When the bridge is down, busy or braked, the page answers from the saved
  snapshot, as before.

## Setup (owner, once, free)

1. Create a free Cloudflare account at dash.cloudflare.com, open
   **Workers & Pages** once and pick a `workers.dev` subdomain.
2. Create an API token: My Profile → API Tokens → Create Token → template
   **Edit Cloudflare Workers**. Copy the token and your **Account ID**
   (Workers & Pages overview, right side).
3. In the GitHub repo → Settings → Secrets and variables → Actions:
   - Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
   - (Already there: `COINGECKO_API_KEY`, `CHAT_API_KEY`. The deploy job
     copies them into the Worker as Worker secrets.)
4. Run **Deploy public demo bridge (Cloudflare Worker)** in the Actions
   tab. The log shows the Worker address,
   `https://guardian-api.<your-subdomain>.workers.dev`.
5. Add the repo **variable** `GUARDIAN_API_URL` with that address (no
   trailing slash), then re-run **Deploy dashboard to GitHub Pages**. The
   page reads the address from a meta tag set at deploy time.

`scripts/check-no-secrets.sh` runs before every Worker deploy and fails
on any key-shaped value in the repo.
