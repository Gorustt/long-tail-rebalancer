# Radar discovery v2 (dsc-v1, shadow)

How Guardian finds tokens, and the test that decides whether its own
discovery replaces GeckoTerminal's trending list. Fixed **before** any
result was looked at. Config: `config/discovery.json` (version `dsc-v1`,
its SHA-256 is written on every shadow row). Code:
`src/intelligence/discovery-v2.ts`. Simulation on public data only, not
advice; it changes no flag and no decision while it is in shadow.

## 1. Universe (where tokens come from)

Every cycle (15 min), through the CoinGecko API only:

| List | Endpoint | Calls |
|---|---|---|
| GeckoTerminal trending 5m, 1h, 6h | `/onchain/networks/solana/trending_pools?duration=…` | 0 extra (the Radar already reads them) |
| GeckoTerminal trending 24h | same, `duration=24h` | 1 |
| Megafilter `runners-1h`: 1h trending, reserve ≥ $20k, ≥ 150 tx in 1h, pool ≤ 7 days | `/onchain/pools/megafilter` | 1 (paid key only) |
| Megafilter `fresh-5m`: 5m trending, reserve ≥ $8k, ≥ 40 buys in 1h, pool ≤ 12h | same | 1 (paid key only) |

Each token keeps **one** pool: the listed pool with the largest reserve
(the same-pool rule used everywhere in Guardian). Every list it appeared
in is kept with its rank.

## 2. Pre-rank (list numbers only, 0 extra calls)

**Gates** (all must pass, each failure is shown in words): reserve ≥
$10,000; ≥ 30 traders (buyers + sellers) in the last hour; pool at least
10 minutes old; not up 400% or more in the last hour; not a **copycat**
(another token in the same universe with the same symbol and a deeper
pool); not **one-sided** (90% or more of the last hour's traders only
bought, with at least 100 traders: what micro-buy bots look like).

**Score 0–100**, five parts, fixed weights:

| Part | Weight | 0 at | 1 at |
|---|---|---|---|
| Activity: 1h traders (log) | 30% | 30 | 3,000 |
| Buy pressure: share of 1h traders who bought | 20% | 45%, and 90% or more | 70% |
| Depth: reserve (log) | 20% | $10k | $1M |
| Momentum: 1h price change | 20% | −20% or ≤ the 400% gate | +10% to +60% |
| Freshness: pool age | 10% | 7 days | 6h or younger |

A part whose data is missing is left out and the other weights are
scaled up; **completeness** (0–100) says how much of the weight had data.
The picks are the best 8 passing tokens.

## 3. The test

Each cycle logs three baskets of up to 8 tokens with their entry price
and reserve:

- **d2**: this pre-rank's picks;
- **gtH1**: GeckoTerminal's 1h trending top 8, in its order, as a
  GeckoTerminal user sees it (no gates);
- **live**: the current radar, tokens with Opportunity confidence ≥ 50,
  best Opportunity first.

Every pool is read again at +1h, +6h and +24h through
`pools/multi` (grace 30 min, 90 min, 3h; a late or failed read counts as
missing, never as a loss or a rug).

- **Costs** (same as s1-v1): $100 per trade, impact size ÷ (reserve ÷ 2
  + size) on entry and exit, 0.25% pool fee + 0.1% network each way.
- **Rug** (spot, at the marks): price at 20% of entry or less, or reserve
  down 70% or more. A rugged trade exits at the rug mark.
- **Run** (spot, at the marks): price 2x entry or more.
- **One entry per token per 24h** in each basket.
- **Time split**: cycles before the median cycle are the tuning half,
  the rest the test half. Only the test half is the result.
- Every rate carries N and a Wilson 95% interval. Under 30 resolved
  trades a basket reads "k of N resolved, too early to call".

## 4. When d2 goes live

Only as a new version with a changelog, and only if on the test half,
at +24h, with at least 30 resolved trades per basket, d2 beats **both**
gtH1 and live on median net return **and** its rug rate is not higher.
Otherwise the Radar keeps GeckoTerminal's own trending list as the
default, and says so.

## Changelog

- **dsc-v1** (2026-12-05): first version, written before any shadow
  result existed.
- **dsc-v1 revision** (2026-12-05, still before the first shadow row):
  one live dry run of the universe (lists only, no outcome read) showed
  copycat symbols at the top (QC x3, QRL x4) and pools where 95-99% of
  1,000-2,000 hourly traders only bought. Added the copycat and
  one-sided gates; activity saturates at 3,000 traders (was 1,000); buy
  pressure peaks at 70% and falls to 0 at 90%.
