# Wallet holdings status (h1-v1, added 5 Dec)

Paste a Solana wallet address on the Wallet screen. Guardian reads which tokens it holds and gives each one a status: **Get out**, **Take profit**, **Careful**, **OK to hold** or **Not enough data**. A **Why?** tap shows the verdict first and at most three reasons, each tied to a number and the CoinGecko API call it came from.

Rules: `config/holdings.json` (version h1-v1). Its sha256 is anchored on Solana devnet (memo `guardian-holdings-rules|h1-v1:<sha256>`) by the collector before any status is recorded. A change ships as a new version with a changelog line. No hit rate is shown before 30 statuses resolve.

## Data (CoinGecko API only)

| What | Call |
|---|---|
| Tokens held, value, price, 24h change, pool money | `GET /onchain/wallets/{address}/balances?networks=solana` |
| The holder's average buy price | `GET /onchain/wallets/{address}/pnl?networks=solana` |
| Top pool and logo | `GET /onchain/networks/solana/tokens/multi/{mints}?include=top_pools` |
| Price trend, pullback from today's high, trade pace | `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?limit=48` |
| Did the token's top traders sell out or keep holding | `GET /onchain/networks/solana/tokens/{mint}/top_traders` |

Read only: nothing is signed, and the address is not stored or logged. Stablecoins, SOL and tokens worth under $1 are left out; the 6 biggest tokens are checked.

## Rule (first match wins)

1. **Get out**: pool money under $10k; or 50%+ under today's high and still falling over 6 h; or 70%+ of the top traders sold out and the price falls over 6 h.
2. **Take profit**: up 100%+ on your average buy price (or 100%+ in 24 h when no buy price exists) **and** the run fades: trade pace of the last 6 h under 0.7x the 18 h before, or 20%+ under today's high.
3. **Careful**: down 20%+ in 24 h, down 15%+ in 6 h, half the top traders sold out, or trade pace under 0.5x.
4. **OK to hold**: none of the above.

A check without data is skipped and named under "Not checked". Top traders are CoinGecko's top traders by profit; wallets with more than 1,500 trades are left out as bots. They are never called "smart money".

## Where it runs

- Running Guardian yourself (`npm start` with `COINGECKO_API_KEY`): any wallet, live, via `GET /api/holdings?address=…`.
- The public site has no server and never holds a key, so it shows one real wallet the collector reads hourly: the first top trader of today's #1 trending token who still holds it.

A screening signal, not advice. Simulation only.
