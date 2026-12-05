# API audit, 5 Dec 2026

Every CoinGecko call in the radar, funnel, token page and outcome
checker was checked against the live endpoint pages on
docs.coingecko.com, using CoinGecko's recommended agent skill
(`coingecko/skills`) and the CoinGecko docs MCP. The Solana devnet
receipt code was checked against the Solana Foundation's
`solana-dev-skill` (2.9.0) and the Solana docs MCP.

## Findings

| # | Endpoint | Docs say | What we did | Action |
|---|---|---|---|---|
| 1 | `tokens/{mint}/top_holders` | `holders` defaults to 10 (Solana max 40) | No param, so 10 rows. The pool (labelled `LP`) is usually holder #1, so after excluding it our "top 10" was 9 wallets, about 1 to 3 points low | Now asks for 20. Locked scores still read the first 10 exactly as before. The true top 10 is logged as a **shadow** (`facts.top10PctOf20`, funnel `top10ExclPoolOf20`). A scoring change waits for a new versioned config with a backtest |
| 2 | `pools/{pool}/trades`, `ohlcv` | `token` defaults to `base` | Our token was the base in every pool sampled | No change; noted |
| 3 | `pools/{pool}/trades` | Last 300 trades in 24h; `include_anomalous` defaults to false | Radar fetch passes `include_anomalous=true`, the funnel uses the default | Noted; both feed rv1 Real Volume, which drops anomalies itself |
| 4 | `ohlcv` | `include_empty_intervals` defaults to false | A quiet pool's last candle can be older than the flag, so the Scoreboard card showed "Latest close" from before the flag | Card now reads "Last trade (time)" and "No trades since the flag" |
| 5 | `pools/multi`, `simple/token_price` | Up to 50 pools / 100 tokens on Analyst | We send 30 / 100 | OK |
| 6 | `pools/megafilter` | `checks=no_honeypot` not supported on Solana | Not used | OK |
| 7 | `trending_pools`, `new_pools` | `page` above 10 is paid-only | We use pages 1 to 5 | OK |
| 8 | Demo plan | No megafilter, top_holders, holders_chart, top_traders, categories, wallets or token trades | Judges on Demo get "Not enough data", as designed | OK |
| 9 | Rate limits | Every request counts, errors included; Demo is 100 calls/min | Quota guard counts all calls | OK |

## Analyst endpoints we do not use yet

- `tokens/{mint}/liquidity_events` (Solana PumpSwap and Meteora DAMM v2, data from May 2026): LP removal, a direct EXIT signal for migrated tokens in Guardian Watch.
- `tokens/{mint}/trades`: trades across all pools of a token, not just the primary pool.
- `top_holders?include_pnl_details=true`: average buy price and unrealized PnL of the largest holders, i.e. dump pressure.
- `pools/trending_search`: what GeckoTerminal users are searching, an attention signal.
- `megafilter` checks `good_gt_score` and `has_social`.

## Solana devnet receipts

- Memos are legacy transactions sent with preflight on and confirmed by polling with a 60 s wall-clock limit. That matches current practice for a memo-only transaction.
- The skill recommends reading transactions with `maxSupportedTransactionVersion: 1` since v1 transactions went live on 15 Sep 2026. Our reconciler asks for 0, which is fine for our own legacy memos. Reading v1 needs `@solana/web3.js` 1.99.0 or newer, a dependency bump that is held for approval.
