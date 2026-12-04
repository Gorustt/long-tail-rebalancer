# Flag log, outcomes and honest metrics — LOCKED 2026-12-05

The definitions in this document are locked by the owner (2026-12-05).
They live in `config/radar.json` (`presets`, `outcomes`, `flags`) and
must NOT be changed after seeing data — changing them after the fact
would let the metrics be tuned to the results. If a definition ever
needs to change, the change is a new version: old flags keep the
version they were written with (each flag row records
`safetyVersion`, `opportunityVersion` and the `configHash` of
`config/radar.json`), and old flags are never re-scored.

## Why this exists

Guardian's claim is "caught early": it flags a runner *before* the
run. That claim is only honest if the flag, the result and the
measurement are all recorded independently:

- The **flag log** records the decision at the moment it was made,
  with the data available at that moment only.
- The **outcome** comes from CoinGecko OHLCV *after* the flag.
- The **metrics** are computed from those two logs, with baselines
  on the same universe and the same time window.

No number on the dashboard is typed by hand. If N < 30, the UI shows
"Collecting data · N=…" and no percentage.

## The flag log (`state/flags/YYYY-MM-DD.jsonl`)

Append-only, one JSON line per flag or block. A flag is the first
time a token meets a preset's thresholds:

| Preset | Opportunity ≥ | Safety ≥ | Simulated size |
|---|---|---|---|
| Safe | 70 | 85 | 0.25 SOL |
| Balanced | 60 | 70 | 0.5 SOL |
| Degen | 50 | 50 | 1.0 SOL |

A flag additionally requires **no danger signal** (active mint/freeze
authority, LP held by the creator and not locked, top holder > 30%).
A token whose Opportunity meets a preset's minimum but whose Safety
does not (or which carries a danger signal) is recorded as a **BLOCK**
with the reason — because a block that later rugs is a "rug avoided"
and a block that later runs is a "false block".

Each row records: `flagId`, `kind` (flag/block), `ts`, `preset`,
`mint`, `pool`, `phase` (bonding curve / migrated / other),
`graduationPct`, `priceUsd`, `marketCapUsd`, `liquidityUsd`,
`holders`, `safety`, `safetyConfidence`, `opportunity`,
`opportunityConfidence`, `confidence`, `reason`, the first-5-minutes
trade summary (`earlyTrades`: unique buyers, buy/sell ratio, top-3
buyer concentration), `safetyVersion`, `opportunityVersion`,
`configHash`.

**Chained hash.** Each row carries `prevHash` (the previous row's
hash, `''` for the first) and `hash = sha256(prevHash + canonical
JSON of the row without its hash)`. The log is never edited or
recomputed; `verifyFlagChain` detects any tamper.

**Cooldown.** One flag (or block) per token per preset per 24 hours.

**Low confidence flags are allowed.** A token with confidence 33%
(because top-holder data is unavailable) can still be flagged — the
confidence is recorded on the row and the metrics are split per
confidence bucket (high ≥ 80, mid 50–80, low < 50). Data unavailable
is never danger.

## The universe log (`state/universe/YYYY-MM-DD.jsonl`)

Every pool the discovery step saw (trending_pools page 1 + new_pools
pages 1–5), from the responses **already fetched** — no extra API
calls. One row per pool per cycle: `mint`, `pool`, `priceUsd`,
`liquidityUsd`, `volumeH24Usd`, `poolCreatedAt`, `ageHours`, `source`.
Only ~6–8 tokens are scored per cycle, which is too few to measure
how many runners were missed; the universe is the baseline for
recall: of the tokens in the universe that became a RUN within 24h,
how many did Guardian flag first?

## Outcome definitions (locked)

| Term | Definition |
|---|---|
| **RUN** | Price reaches **2x** the flag price within **24h**, with pool liquidity staying ≥ **$10,000**. |
| **LEAD TIME** | Time from the flag to the first price ≥ **1.5x** the flag price. |
| **late** | The token already rose ≥ **50%** in the **1 hour before** the flag. |
| **RUG** | Within **6h** after a flag/block, price falls ≥ **80%** OR liquidity falls ≥ **70%**. |

Source: CoinGecko pool OHLCV for the flag's pool, **15-minute
candles** (100 candles = 25h in one call). Minute candles cannot
cover 24h in one call — the API's limit is below 1500 (probed live
2026-12-05, limit=1500 answers 400) — and 15-minute candles match
the 15-minute check cadence. RUN/LEAD use the candle **high** (the
price reached it); RUG uses the candle **close** (the price fell and
stayed down). When a pump-then-rug happens, the first event wins: a
2x before the rug is a RUN (the trader could exit at take-profit).
For a bonding-curve token the checker follows the migrated pool
after graduation.

Outcome rows live in `state/outcomes/YYYY-MM-DD.jsonl`, checked every
15 minutes for open flags only (2–3 CoinGecko calls per open flag:
token for the migration follow + OHLCV + pools for the fresh
reserve; zero calls when nothing is open).

## No lookahead

Features come only from data **before** the flag; results only from
data **after** it. The evaluator splits the candles at the flag time
itself (the "late" check is the only use of pre-flag data). The
Opportunity trends and fade inputs come from the Guardian's own
previous snapshot rows — the snapshot file is written after the
radar returns, so it never contains the current run. A unit test
(`outcomes.test.ts`, "NO LOOKAHEAD") asserts that a 2x *before* the
flag does not make a RUN.

## Metrics (per preset)

- **N flags**, **N resolved** (RUN / RUG / EXPIRED — PENDING excluded).
- **Precision** = RUN / resolved flags.
- **Median lead time** over RUN flags.
- **% late**.
- **Rugs avoided** = blocks whose outcome is RUG.
- **False blocks** = blocks whose outcome is RUN.
- All split per confidence bucket.
- **Recall** = universe RUNs flagged before the 2x crossing /
  universe RUNs.
- **Baselines**, same universe and same window: (a) **random** —
  N universe mints picked with a fixed seed; (b) **trending** —
  the CoinGecko trending_pools list. Shown side by side with
  Guardian's precision.
- **LIVE vs RETRO.** LIVE is the forward test running since
  2026-12-05 00:58 WIB (the first snapshot run). RETRO is OHLCV
  history, using only the features that were truly available at the
  time. The demo uses LIVE numbers only.

## Simulation "follow Guardian" (P4/P5)

On a flag, the simulation takes a **real Jupiter quote** for the
preset's size (Balanced 0.5 SOL) and stores the out amount and price
impact — no transaction. Exit follows the preset's locked rules
(take-profit / stop-loss / fade exit / 24h timeout). The exit price
is a real Jupiter quote when live, otherwise the OHLCV price minus
the entry quote's price impact. Fees (swap + estimated priority
fee) are counted. P&L, trades, wins and rugs avoided are computed
from the flag + outcome logs. The "Replay 24h" button replays from
the flag log + real outcomes (one small JSON file, no API calls) —
never hardcoded numbers. The UI always carries the label
"Simulation · no real funds".

## Why young tokens are watched closely

Most rug pulls happen within the first hour of a token's life and
are predictable from the first 5 minutes of trades (arXiv
2608.20271). That is why Guardian captures the first 5 minutes of
trades while a token is young (a bonding-curve token or one younger
than 1 hour) and its first 5 minutes are still fresh (pool age
< 10 min) — the latest-trades endpoint only returns recent trades,
so the early minutes are lost if we wait — and why the early-buyer
concentration (top-3 buyers' share of first-5-min buy volume) is a
Safety input. The range window's end is clamped to now: a `to` in
the future makes the API answer 400 (seen live 2026-12-05).

## Credit

- Latest trades: +1 call per scored token per cycle (was already in
  the P2-2 budget as the 6th per-token call; OHLCV replaced
  top_traders there).
- First-5-minutes range: +1 call per first-seen young token only.
- Outcome check: 2–3 calls per open flag per 15-min check; 0 when
  nothing is open.
- Universe log: 0 calls (reuses the discovery responses).
