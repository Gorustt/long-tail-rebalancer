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
