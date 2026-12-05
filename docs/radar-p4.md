# Radar p4 (in test): p4-v1, p4-v2, now p4-v3

Radar p4-v1 is a new, versioned flag config built from the radar audit of 5 Dec 2026. It runs in **test mode** beside the locked radar: the locked config (`config/radar.json`, p3-v1 on p2-v2), the locked flag log and decision config d1-v2 do not change. p4-v1 is promoted only if it beats GeckoTerminal trending and the live radar after costs on the later half of the test log.

Simulation only, not advice. Safety is a screening signal, not a guarantee.

## What the audit found

- The radar's flag candidates were mostly GeckoTerminal's trending order. Opportunity barely reordered it.
- The newest-pool slots were taken unfiltered; in the audit sample all 11 resolved new-pool flags were rugs.
- **Regression on record:** since about 07:10 UTC on 5 Dec, the locked flag step reads only the top 8 by the old v0 composite plus the trending fill, so new-pair tokens scored by the full path never reach a flag. This was not a planned rule change. The locked log is append-only and is not rewritten; p4-v1 removes that ordering from its own flag step.
- Safety was nearly constant across tokens, presets were nested thresholds on the same two scores, and 85% of flags had a Safety or Opportunity confidence under 50.

## The four changes (`config/radar-p4.json`)

1. **Candidates:** the new-pair funnel's top 4 (below) and the Guardian list's top 4 (Discovery dsc-v1, tokens that pass its gates, by its pre-rank), one entry per token, plus the live radar's own scored tokens. Guardian-list tokens are fetched and scored by exactly the same code as the live radar (same Safety gather, scorer and Safety screen), in a separate lane. Rows are ordered by Opportunity, then Safety.
2. **Confidence guard:** Safety or Opportunity confidence under 50 is never a flag. It is logged as a block with "not enough data", the same line as decision config d1-v2.
3. **New checks, per preset:** top 10 holders and the largest holder (pools, vaults and burn addresses left out), holder count, developer holding (CoinGecko token info), and a launch check for snipers and bundles.
4. **Presets differ in kind:**

| | Safe | Balanced | Degen |
|---|---|---|---|
| Phase | graduated or plain pools | graduated or plain pools | bonding curve allowed |
| Pool age | 24h+ | 1h+ | any |
| LP | burned or locked (confirmed) | | |
| Reserve | $50k+ | $20k+ | $10k+ |
| Opportunity / Safety | 70 / 85 | 60 / 70 | 50 / 50 |
| Top 10 / largest holder | ≤30% / ≤10% | ≤40% / ≤15% | ≤50% / ≤20% |
| Holders | 300+ | 150+ | 50+ |
| Developer holding | ≤5% | ≤5% | ≤10% |
| Launch: buy share in first 4 blocks / bundled blocks | ≤20% / 0 | ≤30% / ≤1 | ≤40% / ≤1, required for a bonding-curve token |

A token outside a preset's kind (phase, age, LP, reserve) gets no row for that preset. A check whose input is missing is listed as "not checked" on the row; it does not block, except the launch check for a Degen bonding-curve token and the kind checks above.

## New-pair funnel

Added before p4-v1 was anchored (no p4 flag or funnel result existed yet), so it is part of p4-v1 and covered by the same devnet memo. It answers one question: which pairs under 24h old are worth a look right now. Code: `src/intelligence/funnel.ts`, config: the `funnel` block of `config/radar-p4.json`.

| Stage | Keeps a pair when | Data (CoinGecko API) |
|---|---|---|
| 0. Universe | under 24h old, reserve $8k+, 100+ trades in 1h | two megafilter searches (newest, new and trending in 1h; server floors 100+ holders and top 10 at most 40%) plus trending 5m / 1h / 6h / 24h |
| 1. Alive | 30 min old or more, a trade in the last 5 min, 30+ traders in 1h, not up 400%+ in 1h | the same lists, no extra call |
| 2. Safe | mint and freeze revoked, not a honeypot, developer at most 5%, 100+ holders, top 10 at most 30% with pools and LP left out, no copycat of a deeper token's symbol | token info (cached 6h), top holders (cached 1h) |
| 3. Organic | Real Volume rv1 not "Mostly fake", not one-sided buying (90%+ of 100+ traders only bought); p4-v1 only: holders up 10%+ in about an hour | pool trades (cached 30 min); p4-v1 only: holders chart (cached 1h) |
| 4. Rank | fixed weights, p4-v2: activity .235, organic .235, buy pressure .176, depth .177, momentum .118, freshness .059 (p4-v1: .20, .20, holder growth .15, .15, .15, .10, .05); top 8, never padded | no extra call |

- **Missing data is "not checked", never passed.** A pair without the data for a stage stops there and cannot reach the short list. Under p4-v1 the one exception was holder growth: when the chart had no point 40 to 120 minutes back, it was listed as not checked and left out of the score instead. p4-v2 does not use holder growth (see below).
- **Calls:** at most 20 a cycle (p4-v2: info 6, top holders 4, trades 7, no chart; p4-v1: trades 4, chart 3; the rest for the lists), all paused above the 70% quota ceiling. A Demo key has no megafilter, so the funnel runs in **limited mode** on `new_pools` and says so.
- **Each cycle logs** `state/discovery/p4/funnel/YYYY-MM-DD.jsonl`: in and out counts per stage, why pairs were dropped, what was not checked, and the short list with the path each pair took. `latest.json` feeds the New pairs tab.
- **Thresholds** were set from published studies and trading-tool presets before any Guardian funnel data existed: Bitquery's Solana launchpad year, MemeFees on Pump.fun graduations, the arXiv papers "Catching the Rug" (2608.20271), "Early Rug Pull Detection on Solana" (2611.13342) and "A Midsummer Meme's Dream" (2507.01963), DEXScreener's trending docs, and the GMGN, Photon and Axiom filter presets.

### Does each stage earn its place?

The Discovery shadow log gets these baskets each cycle, one entry per token per basket per 24h, all priced the same way as the others:

- **f2:** the funnel's short list (at most 8).
- **rnd:** 8 random pairs from the same universe (seeded shuffle), the "no filter" baseline.
- **aliveDrop / aliveKeep, safeDrop / safeKeep, organicDrop / organicKeep:** up to 4 random pairs each that a stage dropped and kept.

On the test half at +24h, a stage **earns its place** only when the rug rate of the pairs it dropped is above the rug rate of the pairs it kept with the Wilson 95% intervals apart, with 30+ resolved pairs on each side. Under 30 it reads "too early to call". A stage that is not shown to earn its place is reported as such, and a later version drops it.

### Promotion rule (set before any result)

The funnel stays in test. Radar's live picks stay as they are until, on the test half at +24h with 30+ resolved trades per basket, f2 beats GeckoTerminal 1h trending top 8 (gtH1) and dsc-v1 (d2) on median return after costs with a rug rate no higher, and beats random new pairs (rnd) on rug rate. Only then does it go live, as a new version with a changelog. Otherwise the Radar keeps GeckoTerminal's list as the default and says so.

## p4-v2 (5 Dec): holder growth is no longer a gate

**Why.** The funnel's own log (the first 7 cycles of p4-v1, 12:45 to 14:15 UTC on 5 Dec, guardian-data `a56e3bd`) showed the holder-growth gate measuring the wrong pools. The holders chart was read for at most 3 pairs a cycle, and a pool a few hours old has fewer than 2 chart points, so the gate dropped the older pairs it could measure (3 to 6 a cycle from 13:30 on, at least half of the stage's drops) and let the young pairs it could not measure through as "not checked". The one pair on the 14:15 short list was there because its growth was not measured. A gate that applies to some pairs and not others by age is not a filter, so p4-v2 removes it rather than tuning its threshold.

**What changed** (`config/radar-p4.json`, changelog line "p4-v2"):

- `organic.minHolderGrowthPct`: 10 → `null` (no gate, and nothing listed as "not checked" for it).
- `weights.holderGrowth`: .15 → 0; the other six weights scaled by 1/0.85 and rounded so they sum to 1. A pair's score is the same as p4-v1 gave it when its growth was not measured, up to rounding.
- `organic.maxChartCalls` 3 → 0 and `maxTradeCalls` 4 → 7: the 3 chart calls now read pool trades, so Real Volume is checked for more pairs. The cap of 20 calls a cycle is unchanged.
- Everything else, stages 0 to 2, the rest of stage 3, the Guardian-list lane, presets, launch check and confidence guard, is byte-for-byte p4-v1 (a test checks this).

**Side by side on the same cycles.** Every pair p4-v1 dropped for holder growth had already passed Real Volume and the one-sided check (the chart is read only after both), so under p4-v2 it would have passed the organic stage:

| Cycle (UTC) | Safe | p4-v1 organic | dropped only for holder growth | p4-v2 organic (same cycle) |
|---|---|---|---|---|
| 12:45 | 4 | 0 | 0 | 0 |
| 13:00 | 8 | 2 | 0 | 2 |
| 13:15 | 9 | 5 | 0 | 5 |
| 13:30 | 11 | 3 | 3 | 6 |
| 13:45 | 11 | 1 | 5 | 6 |
| 14:00 | 12 | 2 | 4 | 6 |
| 14:15 | 14 | 1 | 6 | 7 |

The p4-v2 column is a lower bound: with 7 trade calls instead of 4, some pairs that were "not checked" for Real Volume (1 to 4 a cycle) would be read too, and could pass or drop. The short list is still capped at 8 and never padded.

**What this does and does not show.** It shows the gate was the stage's main drop and that it fell on measurable pairs only. It does not show that the pairs p4-v1 dropped do better or worse: none has a 24h outcome yet (the first resolve from about 13:00 UTC on 6 Dec), so this is **too early to call**. The organicDrop / organicKeep baskets keep testing whether the organic stage earns its place, and the promotion rule above is unchanged. p4-v2 writes no flag until the collector's rules lock records its exact hash on devnet.

## p4-v3 (5 Dec): bot-farm checks

**Why.** At 15:00 UTC on 5 Dec the funnel's two top picks, USFF and QRL, were one bot farm. Each pool had about 2,000 holders, and 39 of the first 40 wallets after the pool held exactly 0.0499% of supply. The pool itself held 0.19% to 0.67% of supply, so FDV was 75x to 271x what it held. About 1,700 to 1,950 buyers arrived in the last hour on pools 10 to 13 hours old. The two pools had nearly the same holder and buyer counts. QRL also listed the website of Quantum Resistant Ledger (theqrl.org, CoinGecko #184), a different coin. Every check p4-v2 had passed them: the top 10 held only 0.5%, and Real Volume rv1 read the farm's own buys as real.

**What changed** (`config/radar-p4.json`, changelog line "p4-v3"; `config/radar-p4-v2.json` keeps the anchored p4-v2 bytes):

- top_holders is read with 40 holders instead of 20 (same call).
- **Equal holders** (safe stage): out when 30 or more of the first 40 non-pool holders hold the same balance within ±2%.
- **Thin pool** (safe stage): out when FDV is over 50x the pool's reserve and the pool holds under 1% of supply.
- **Look-alike** (safe stage): out when the token lists the website or X account of a ranked coin (CoinGecko top 1,500) with the same symbol and is not that coin. At most 4 lookups a cycle, cached 24h by symbol; only tokens that list links and pass every other safe check are looked up.
- **Buyer burst** (organic stage, 0 calls): out when a pool at least 6h old had 200+ buyers in the last hour and its 6h buyers are at most 1.1x that.
- **Twins** (organic stage, 0 calls): out when two pairs in the same cycle have holders, 24h buyers and 1h buyers all within 5% (each with 500+ holders and 500+ 24h buyers).
- A pair dropped for a farm check is marked for 48h and kept out of the p4 lane. The call cap goes from 20 to 26 a cycle.
- Everything else is byte-for-byte p4-v2 (a test checks this).

**Thresholds from the shadow log.** 124 tokens logged on 5 Dec up to 15:10 UTC, measured with the same calls at 15:10. The highest equal-balance count among tokens that were not farms was 24 of 40 (QI); the farms had 39, so the cut is 30. Burst starts at 6h so a real 4.6h-old runner (TROLLF5, +30%) is not caught. The thin-pool check would hit RAY, TRUMP, JLP, KMNO, ORCA and MET if they were in the funnel: their liquidity is spread over many pools. They are not, because the funnel only screens pools under 24h old.

| Check | Logged tokens it removes | On a short list (f2) | Since logged |
|---|---|---|---|
| Equal holders | 9 (8 farm pools + BQPCoin) | USFF, QRL | farms −1% to +7%; BQPCoin −97% |
| Thin pool | 7 (all farm pools) | USFF, QRL | −1% to +7% |
| Buyer burst | 5 (all farm pools) | USFF, QRL | −1% to +7% |
| Twins | 12, in batches: the USFF/QRL/OTF/ACR farm (6 pools), 4 tokens launched together with 1,114 to 1,116 holders each (Sonic, Terrorist, tttt, a frog token), 2 QC pools | USFF, QRL | mixed: tttt −99%, the rest −1% to +32%, the frog token's price is not usable |
| Look-alike | QRL (theqrl.org, checked live) | QRL | +2% to +7% |

**What this does and does not show.** The farms did not crash in the hours after they were logged (they are held flat by the farm), so p4-v3 does not claim it avoided a loss here. It claims the short list stops showing pairs whose holders and buyers are not real people. Whether that improves returns is **too early to call** and is tested by the same promotion rule. Real Volume rv1 is a locked config and still reads farm buys as real; a fix needs a new version (rv2). p4-v3 writes no flag until the collector's rules lock records its exact hash on devnet.

## Launch check

From the pool's first minute of trades (`/onchain/networks/solana/pools/{pool}/trades/range`), one call per token, cached for good in `state/discovery/p4/launch.json`.

- **Sniper share:** buy volume in the first 4 blocks over all buy volume in the first minute.
- **Bundled blocks:** blocks among the first 4 with 3 or more different buying wallets.

The endpoint returns at most 100 trades, the latest in the window (probed live 5 Dec). So the first minute counts as **measured** only when it holds under 100 trades, or when its earliest returned trade is within 10 seconds of the pool's creation. Otherwise the launch is "not measured" and never guessed.

## Pre-registration on devnet

The rules lock (`src/scoreboard/rules-lock.ts`, run by the collector) sends one devnet memo per version, `guardian-radar-rules|<version>:<sha256 of config/radar-p4.json>` (p4-v1 on 5 Dec 12:45 UTC; `config/radar-p4-v1.json` keeps its exact bytes so that memo still verifies; p4-v2 on 5 Dec 15:01 UTC, kept in `config/radar-p4-v2.json`; p4-v3 is sent by the first collector run after it merges) (and `guardian-discovery-rules|dsc-v1:<sha256>`). The p4 lane writes **no flag until that exact hash is recorded** in `state/scoreboard/rules-lock.json`. Any rule change has to ship as a new version with a changelog.

## What it writes

Everything under `state/discovery/p4/`, never the locked logs:

- `flags/YYYY-MM-DD.jsonl`: its own append-only hash-chained flag log, 24h cooldown per token, preset and kind, ids starting `p4-`, `configHash` = `<version>:<sha256>`, so p4-v1 and p4-v2 flags stay apart in the same chain.
- `outcomes/`: RUN / RUG outcomes with the same checker (v3) and checkpoints as the locked flags.
- `snapshots/`: past rows of the Guardian-list tokens, for the Opportunity trend inputs.
- `launch.json` and `latest.json` (last cycle's verdict per token and preset, display only).
- `funnel/`: the new-pair funnel's cycle log, its cache and `latest.json`.

## The comparison

The Discovery test (`docs/radar-discovery.md`) gets a fourth basket, **p4**: each cycle's new p4 flags, one entry per token (the version in force at a cycle is the one in the rules lock at that time), priced in the same `pools/multi` call as the live basket. Same method for every basket: $100 size, impact on entry and exit, 0.25% fee + 0.1% network each way, marks at +1h, +6h and +24h, rug and run spot checks, 24h cooldown per token, time split (first half tuning, second half test). Every rate comes with N and a Wilson 95% interval; under 30 resolved trades it reads "k of N resolved, too early to call".

## Cost

At most 8 extra tokens a cycle (about 6 CoinGecko calls each), up to 20 funnel calls a cycle, up to 8 launch calls a cycle (once per token, ever), and the p4 outcome checks. The extra lane, funnel, launch checks and outcome checks pause above the 70% quota ceiling. Data by CoinGecko API.
