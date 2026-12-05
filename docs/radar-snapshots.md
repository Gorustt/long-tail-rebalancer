# Radar snapshots (backtest dataset)

**Schema v1 — one JSON line per scored token per cycle.**

| Field | Meaning |
|---|---|
| `ts` | Cycle time (run `generatedAt`, ISO) |
| `runId` | Radar cycle id (matches `state/history/`) |
| `mint` | Token mint address |
| `symbol` | Token symbol (nullable) |
| `pool` | Primary pool address (largest by reserve) |
| `phase` | `bonding-curve` / `migrated` / `other` (from `launchpad_details`) |
| `graduationPct` | Graduation % while on the bonding curve, else null |
| `priceUsd` | Token price in USD |
| `volumeH24Usd` | Volume, last 24h, USD |
| `liquidityUsd` | Total reserve across pools, USD |
| `holders` | Holder count (latest `holders_chart` point) |
| `safety` | Safety score 0–100 (P2-3), null when the RPC inputs were not gathered |
| `safetyConfidence` | Share of safety signals available, 0–100 |
| `opportunity` | Opportunity score 0–100 (P2-4, wired 2026-12-05) |
| `opportunityConfidence` | Share of opportunity components available, 0–100 |
| `confidence` | v0 overall confidence 0–100 |
| `tradeVolumeUsd` | Latest-trades page volume in USD (volume trend input) |
| `tradeCount` | Latest-trades page trade count (tx trend input) |
| `trendingRank` | 1-based rank in `trending_pools` (owner 2026-12-05); null when not trending |
| `scoring` | `'full'` (full path) or `'light'` (trending-light path, owner 2026-12-05); rows before the change have no field (= `'full'`). **This is the coverage-change marker: split before/after metrics on it.** |

**Trending (owner 2026-12-05, mandatory):** the CoinGecko Solana
`trending_pools` endpoint is fetched **every** discovery cycle
(1 call, page 1, 20 pools) and every pool enters the universe log
with its `trendingRank` + time. A trending token is scored for
Safety + Opportunity like any other token: the top 10 trending go
to the 30-minute tier, the rest to the 60-minute tier (Dec 6 tiered
schedule; the fast tier's cap of 6 stays for young runner
candidates). A trending token with low Safety still shows, labelled
Danger — a trader should see what is hot *and* dangerous. The
trending list is also baseline (b) in the outcome evaluator
(`docs/flags-and-outcomes.md`). In the P6 UI the Radar menu gets a
"Trending" filter on `trendingRank`.

**Trending-light coverage (owner 2026-12-05, mandatory):** every
top-10 trending mint the full path did not score (dropped by the
4 NEW / 4 TRENDING slot cap, or screened out by the v0 screen) is
scored anyway from the `trending_pools` response + Solana RPC —
and, since the 2026-12-05 light-scoring fix, **promoted to a full
assessment** with 3 extra CoinGecko calls per token
(`top_holders`, `holders_chart` 7d, one page of pool `trades`) plus
one `trades/range` call only when the pool is young (age < 10 min
at the cycle, same gate/clamp as the full path). CoinGecko
`top_holders` was chosen over RPC `getTokenLargestAccounts`:
the RPC call 429'd on the public endpoint (13.8 s, probed live
2026-12-05) and returns amounts, not percentages. The same locked
scorers (`scoreSafety` / `scoreOpportunity` / `classifyAdvice`,
same p2-v2 config) run; the v0 screen is recorded in `missing[]`
("scored anyway: trending rank N") instead of applied. The
promotion covers every Safety/Opportunity preset input; the two
residuals cap, never inflate, and touch only the v0
composite/advice: M keeps `candle: null` (band capped at 70), L
keeps the single discovery-pool reserve (−10). A token is marked
`scoring: 'full'` **iff every promotion fetch succeeded** (plus the
early range when its gate fired); any failure leaves it `'light'`
with the failure recorded in `missing[]`. When the quota guard
decision is `'cache-only'` the promotion client is withheld (the
guard budget wins) and the token stays light with its 0-call
values. Honest gaps lower confidence, never the score:
`uniqueBuyers` is null (the h24 buyer count would saturate the
trades-page scale), volume/tx trends are null (h24 volume is not
the latest-trades volume). Liquidity trend + price/liquidity peaks
DO use snapshot history. A light token is screened only when price
AND reserve AND volume are all null, or it has no pool address.
Light rows carry `scoring: 'light'`; a light-scored mint is removed
from `screenedOut` (never both). Snapshot cap is 18 rows (8 full
slots + 10 trending ranks).

**Holder concentration (owner 2026-12-05):** the Safety top-1 /
top-10 exclude pool/program accounts — the burn address, the AMM
authorities/programs that own pool vaults (Raydium CPMM + AMM v4
authorities, PumpSwap, DLMM, DAMM v1/v2, pump.fun curve program),
the Token program, the pool address, the LP mint, and the parsed
pool vaults (CPMM only — verified offsets). Verified live 2026-12-05
on BB84: the #2 top holder (11.42%) was the Raydium CPMM authority,
so the old top-10 of 72.9% counted the pool itself; the real top-10
is 61.5%. A holder that cannot be classified (e.g. the pool layout
is unknown) makes the top-holder signals unavailable — confidence
down, never danger.

**Storage:** `state/snapshots/YYYY-MM-DD.jsonl` (one file per UTC day).
`state/` is gitignored — the data is never committed. Only this schema
and a small example are committed.

**Schedule:** every 15 min from the night of 5 Dec (light schedule —
discovery 15 min, fast tier scored every 15 min); from 6 Dec the
tiered schedule (discovery 10 min, fast tier 15 min for tokens
< 7 days + runner candidates, max 6 tokens, slow tier 60 min).

**Companion logs (P2-4, same cadence, same gitignore):**
- `state/universe/YYYY-MM-DD.jsonl` — every pool discovery saw
  (mint, pool, price, liquidity, volume, age), from the responses
  already fetched; the recall baseline.
- `state/flags/YYYY-MM-DD.jsonl` — flag/block rows with a chained
  hash (see `docs/flags-and-outcomes.md`).
- `state/outcomes/YYYY-MM-DD.jsonl` — outcome rows for open flags
  (RUN/RUG/PENDING/EXPIRED, lead time, peak).

**Example line** (synthetic values, shape only):

```json
{"ts":"2026-12-05T00:31:00.000Z","runId":"radar-2026-12-05T00-31-00-000Z-abc123","mint":"MintA1111111111111111111111111111111111","symbol":"AAA","pool":"PoolA1","phase":"bonding-curve","graduationPct":12.5,"priceUsd":0.0001,"volumeH24Usd":6000,"liquidityUsd":1574,"holders":150,"safety":100,"safetyConfidence":66.7,"opportunity":null,"opportunityConfidence":null,"confidence":100}
```

**Backtest use (P5):** a row's `ts` + `mint` joins to the price 24h later
(via pool OHLCV or the next day's rows) to measure: % of flagged
runners still up after 24h, and how many danger-flagged tokens rugged.

## Second look (added 5 Dec)

Measured on 5 Dec: 238 of the day's 255 radar tokens were pump.fun launches read about one minute after they were created. At that age CoinGecko has no holder list, no holder chart and often no reserve yet, and the trend checks need an earlier row, so 238 of 238 ended as "Not enough data" and were never read again. A live probe the same day read 20 of those tokens again hours later: all 20 had a reserve by then and 16 had a holder list.

So each cycle now reads again up to 6 tokens whose latest row is under the confidence line, first seen 20 minutes to 6 hours ago, at least 20 minutes after their latest look, at most 3 looks in all (`src/intelligence/recheck.ts`). The fetch, the Safety checks, the scores and the confidence line (under 50 answers "Not enough data") are unchanged. A second-look token gets a new snapshot row and history record, so the Radar shows its newest answer. It is never a flag candidate and never enters the p4 test lane, so the flag log and the anchored p4 rules are untouched. While a further look is coming, the Radar says "Too new to check" in plain words instead of "Not enough data".
