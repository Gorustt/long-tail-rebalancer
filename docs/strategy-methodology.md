# Find, Enter, Exit: methodology (draft s1-v1, written before any testing)

> **Shipped as s1-v2 (2026-12-05), `config/strategy.json`.** Strategy
> answers "Buy now, wait, or skip?" with rule **E2** below, unchanged
> (wait 30 min; price at or above the flag price, liquidity not down
> more than 10%, buys at least sells over the last 30 min; any fail is
> Skip, missing data is Not enough data), and **E0** (buy at the flag)
> as the paired baseline. E1 (entry zone) and E3 are dropped before any
> entry result was computed: an entry zone cannot be shown to work
> before the 13 Dec lock. E2 has no tunable parameter, so no time split
> is needed: every resolved token counts. Costs and exits for the test
> follow Scoreboard sb2 (3% round trip) and checker v3 (rug line −80%
> within 6 h), sold at 24 h otherwise. The config hash is anchored on
> devnet before any verdict is recorded; verdicts are hash-chained in
> `state/strategy/verdicts.jsonl` and the chain head is anchored hourly.
> Candles: `state/flag-candles` (5-min, every flagged pool).

Guardian helps with three steps: **Find** a token (Radar), **Enter** it
(Strategy) and **Exit** it (Wallet, Guardian Watch). This page fixes the
rules and the test for Find and Enter **before** any result is looked at,
so the numbers cannot be tuned to look good. Exit (Guardian Watch) uses
the same standard (section 5).

Everything here is a simulation on public data. It is not advice, no
trade is ever sent, and Jupiter is used for quotes only.

## 1. Ground rules (shared by Find, Enter and Exit)

| Rule | Value | Why |
|---|---|---|
| Rules are versioned | `config/strategy.json`, version `s1-v1`, with a changelog | A change can only ship as a new version, never by editing the old one |
| Rules lock | The config's SHA-256 is written in a devnet memo before the test period starts, like p2-v2 | Anyone can check the rules were fixed before the data |
| Flags and outcomes | The existing append-only, hash-chained flag log and checker v3 | No second source of truth |
| Time split | Logged flags are split by time at the median flag time: the first half is the **tuning** half, the second half the **test** half | The only fair way to pick a parameter on a small sample |
| What may be tuned | Only the parameters marked *tunable* below, only on the tuning half, from the listed candidates | No free search |
| What is reported | Test-half results only (tuning-half shown separately, labelled) | In-sample numbers flatter every rule |
| Uncertainty | Every rate with a Wilson 95% interval and its N | Small samples look precise when they are not |
| Small samples | Below 30 resolved trades in the test half: "k of N resolved, too early to call", no ranking of rules | Same threshold as the flag track record |
| Baselines | Random token from the same cycle, and CoinGecko's #1 trending token at the same cycle, same costs, same exit | A rule only counts if it beats doing nothing clever |
| Costs | Every simulated return pays entry and exit price impact plus fees (section 4) | A rule that only wins before costs does not win |

## 2. Find: today's top 3 per style (Radar)

**Rule F1 (fixed, nothing tunable).** At each radar cycle, for each preset
(Safe, Balanced, Degen):

1. Candidates are the tokens the preset would flag right now: Safety and
   Opportunity at or above the preset minimum (p3-v1), both confidences
   50 or more, no danger signal. These are exactly the d1-v2 "allow" rules.
2. Rank candidates by Opportunity, then by Safety, then by liquidity.
3. Show at most 3. If fewer than 3 pass, show only those and say
   "only N pass today". Never fill the list with tokens that fail.

Why: it reuses the two scores that are already logged and audited, adds
no new weights, and keeps the Find list consistent with what Guardian
would decide in chat.

**Test.** For every cycle in the test half, the top-3 basket is compared
with (a) all candidates of the preset, (b) 3 random tokens of the same
cycle, (c) the top 3 CoinGecko trending tokens of the same cycle. Each
token is bought at that cycle's price with costs and exited per section 4.
Metrics: RUN rate, RUG rate, median net return at 24h, each with N and a
Wilson 95% interval.

## 3. Enter: entry zone, max size, when to back out (Strategy)

### 3.1 Candidate entry rules (fixed now)

| Rule | What it does | Tunable |
|---|---|---|
| **E0 buy-at-flag** (baseline) | Buy at the flag price | none |
| **E1 pullback** | Place a limit at flag price × (1 − k). k = max(5%, m × ATR₁ₕ / price), ATR from the four 15-min CoinGecko OHLCV candles before the flag. Fills if a later candle's low reaches the limit within 2h; otherwise no trade | m ∈ {0.5, 1.0, 1.5}, chosen on the tuning half |
| **E2 confirmation** | Wait 30 min. Buy only if price ≥ flag price, liquidity is not down more than 10%, and the buy-side count is at least the sell-side count over that window; otherwise skip | none |
| **E3 short wait** | Wait 15 min. Buy only if price ≥ flag price × (1 − x); otherwise skip. Added before any test because the Watch replay showed most price rugs land within 15 min of the flag | x ∈ {0, 5%, 10%}, chosen on the tuning half |

**Default.** E0 stays the default unless a candidate beats it on the test
half on median net return *and* does not raise the RUG exposure, with
at least 30 resolved trades. If none does, Strategy says so plainly and
shows buy-at-flag.

Skipped or unfilled trades are not hidden: each rule reports how many
flags it **missed**, and how many of those missed flags became RUNs.

### 3.2 Entry zone shown in the app

Zone = [flag price × (1 − k), flag price], with k from the chosen rule
(E1) or 0 (E0). Shown with the OHLCV source and the time it was read.

### 3.3 Max buy size

The largest size from the ladder $50, $100, $250, $500, $1,000, $2,500,
$5,000 whose **Jupiter quote** (keyless, quote only) shows price impact
within the preset's d1-v2 limit: Safe 1%, Balanced 2%, Degen 5%. The
ladder is searched with at most 3 quotes (binary search). Why: it reuses
the locked decision limits and needs no wallet.

### 3.4 When to back out (cancel before buying)

Fixed, nothing tunable: cancel if any of these happens before the entry
fills.

1. Liquidity falls 15% or more from the flag (early version of the
   −30% fade rule).
2. A danger signal appears, or Safety drops below the preset minimum.
3. Price runs 30% above the flag price: Guardian does not chase.
4. Two hours pass without a fill.

## 4. Costs and exit used in every simulated trade

- **Size**: $100 per simulated trade.
- **Price impact**: the stored Jupiter quote at that size when there is
  one; otherwise the constant-product estimate size ÷ (liquidity ÷ 2 +
  size), on both entry and exit. Labelled per trade.
- **Fees**: 0.25% pool fee each way, plus 0.1% network and priority
  allowance each way.
- **Exit for Find and Enter tests**: the earlier of the RUG crossing
  (checker v3, sold at the crossing candle's close) or 24h after entry
  (sold at that close). Every entry rule uses the same exit, so only the
  entry differs.

## 5. Exit (Guardian Watch) uses the same standard

The Watch alert rules are versioned, locked by memo, tuned only on the
first half by time and reported on the second. Metrics: share of RUGs
alerted before the RUG crossing and the median warning time, false
alarms (alerts on tokens that went on to RUN or stayed flat), and the
net return of "sell on alert" against "hold 24h", with costs, N and
Wilson 95% intervals, and "too early to call" below 30.

## 6. Data the test needs

- Checker v3 already reads 15-min OHLCV candles from CoinGecko onchain
  for every flag. From `s1-v1` the collector **stores** those candles
  (`state/candles/`), so every entry rule replays on the exact same
  prices. Flags from before that date replay on the radar's 15-min cycle
  prices instead, and are labelled as such.
- Nothing in the test reads a price from after the moment a rule would
  have acted.

## Changelog

- **s1-v2** (2026-12-05): ships E2 as the verdict and E0 as the
  baseline; drops E1 and E3; costs and exits as in the note at the
  top. Written before any entry result was computed.

- **s1-v1** (2026-12-05, draft): first version, written before any
  Find or Enter result was computed. Same day, still before any test:
  added E3 (15-min wait), prompted by the Guardian Watch replay's rug
  timing, not by any entry result.
