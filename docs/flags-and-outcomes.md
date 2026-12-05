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
buyer concentration), `scoring` (`'full'` | `'light'`; rows written
before the field existed read as `'full'`), `safetyVersion`,
`opportunityVersion`, `configHash`.

**Chained hash.** Each row carries `prevHash` (the previous row's
hash, `''` for the first) and `hash = sha256(prevHash + canonical
JSON of the row without its hash)`. The log is never edited or
recomputed; `verifyFlagChain` detects any tamper.

**Cooldown.** One flag (or block) per token per preset per 24 hours.
The cooldown is scoring-aware (owner 2026-12-05): a `'light'` row
never blocks a later `'full'` row for the same (mint, preset, kind)
— otherwise the 24h cooldown would lock the provisional light flag
in as the only record and the full flag could never enter the main
metrics. A `'full'` row DOES block a later `'light'` row.

**Metrics are split by scoring (owner 2026-12-05).**
`computePresetMetrics(preset, flags, outcomes)` defaults to the
`'full'` rows — the main metrics, and the only ones the P6 "Caught
early" card reads. `{ scoring: 'light' }` returns the separate
light metrics. The per-confidence buckets (high ≥ 80, mid 50–80,
low < 50) apply within each split, so the 24h report shows
per-preset metrics split full vs light AND per confidence —
including how many Low-confidence tokens passed Degen and then
RUGged.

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
2026-12-05, limit=1500 answers 400). RUN/LEAD use the candle
**high** (the price reached it); RUG uses the candle **close** (the
price fell and stayed down). When a pump-then-rug happens, the first
event wins: a 2x before the rug is a RUN (the trader could exit at
take-profit). For a bonding-curve token the checker follows the
migrated pool after graduation — but only when the destination pool
is the deeper market now (outcome-checker **v2**, 2026-12-05); if
the flag pool is still deeper it is still the live market and the
checker stays on it. When the pool does switch, the new pool's
price must be continuous with the flag price: if its first candle
never traded near the flag price, the series is broken (a pool
change, not a crash) and no price verdict is drawn. A liquidity
RUG is stamped at the checkpoint that first confirmed the low
reserve, never backdated to the first candle. Candles with a
non-positive price are missing data, never a -80% drop. Each
outcome row carries `checkerVersion` (`v2`); v1 rows (no version)
are archived in `state/outcomes-archive-v1/`.

## Check schedule (owner 2026-12-05)

Each flag/block is checked at **+1h, +3h, +6h, +12h, +24h** — NOT
every 15 minutes. One 15-minute OHLCV call already covers 25h, so
each checkpoint costs 2–3 calls (token for the migration follow +
OHLCV + pools for the fresh reserve). The lead time is computed
from the candles, not from the check time, so the definitions above
are unchanged. A check that lands late (e.g. the checker was down)
runs at the latest due checkpoint — each check re-reads the full
candle history, so nothing is lost. A **confirmed RUG stops
further checks**; a **RUN keeps being checked until +24h** so the
peak is final. At the +24h checkpoint a PENDING is finalised to
EXPIRED (the window is done). Outcome rows live in
`state/outcomes/YYYY-MM-DD.jsonl` and carry a `checkpoint` field
(`1h` / `3h` / `6h` / `12h` / `24h`).

**Quota guard (owner 2026-12-05):** above **70%** of the monthly
quota the outcome-check cycle and the 60-minute slow-tier scoring
are skipped for that cycle — discovery and the flag log keep
running (they are the backtest dataset). The hard guard (80%)
still applies on top: at ≥ 80% new_pools is skipped too.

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
the entry quote's price impact. The exit (take-profit / stop-loss /
fade exit / 24h timeout) is computed from the same 15-minute
candles, minus the entry quote's price impact and the fees. Fees
(swap + estimated priority fee) are counted. P&L, trades, wins and
rugs avoided are computed from the flag + outcome logs. The "Replay
24h" button replays from the flag log + real outcomes (one small
JSON file, no API calls) — never hardcoded numbers. The UI always
carries the label "Simulation · no real funds".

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
- Outcome check (checkpoints +1/+3/+6/+12/+24h, owner 2026-12-05):
  2–3 calls per due flag per checkpoint — about 12.5 calls per flag
  over its 24h life. At the observed flag rate (~1.7 rows/cycle
  after the first backlog cycle, ~160 flag/block rows/day) that is
  ~2,000/day (less with early RUG stops — a confirmed RUG ends
  after its first checkpoint). The old every-15-min cadence would
  have cost ~96 checks × ~160 open flags × 2.5 calls ≈ 38,000/day
  at the same flag volume — the checkpoint schedule is what makes
  the outcome log affordable at all. 0 when nothing is due.
- Universe log: 0 calls (reuses the discovery responses).
- Trending: 1 call per discovery cycle (`trending_pools`, page 1,
  20 pools) — already in the discovery budget; the rank is recorded
  on every universe + snapshot row at no extra cost.
