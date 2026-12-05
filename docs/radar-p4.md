# Radar p4-v1 (in test)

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
| 3. Organic | Real Volume rv1 not "Mostly fake", not one-sided buying (90%+ of 100+ traders only bought), holders up 10%+ in about an hour | pool trades (cached 30 min), holders chart (cached 1h) |
| 4. Rank | fixed weights: activity .20, organic .20, holder growth .15, buy pressure .15, depth .15, momentum .10, freshness .05; top 8 | no extra call |

- **Missing data is "not checked", never passed.** A pair without the data for a stage stops there and cannot reach the short list. The one exception is holder growth: when the chart has no point 40 to 120 minutes back, it is listed as not checked and left out of the score instead.
- **Calls:** at most 20 a cycle (info 6, top holders 4, trades 4, chart 3, the rest for the lists), all paused above the 70% quota ceiling. A Demo key has no megafilter, so the funnel runs in **limited mode** on `new_pools` and says so.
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

## Launch check

From the pool's first minute of trades (`/onchain/networks/solana/pools/{pool}/trades/range`), one call per token, cached for good in `state/discovery/p4/launch.json`.

- **Sniper share:** buy volume in the first 4 blocks over all buy volume in the first minute.
- **Bundled blocks:** blocks among the first 4 with 3 or more different buying wallets.

The endpoint returns at most 100 trades, the latest in the window (probed live 5 Dec). So the first minute counts as **measured** only when it holds under 100 trades, or when its earliest returned trade is within 10 seconds of the pool's creation. Otherwise the launch is "not measured" and never guessed.

## Pre-registration on devnet

The rules lock (`src/scoreboard/rules-lock.ts`, run by the collector) sends one devnet memo per version, `guardian-radar-rules|p4-v1:<sha256 of config/radar-p4.json>` (and `guardian-discovery-rules|dsc-v1:<sha256>`). The p4 lane writes **no flag until that exact hash is recorded** in `state/scoreboard/rules-lock.json`. Any rule change has to ship as a new version with a changelog.

## What it writes

Everything under `state/discovery/p4/`, never the locked logs:

- `flags/YYYY-MM-DD.jsonl`: its own append-only hash-chained flag log, 24h cooldown per token, preset and kind, ids starting `p4-`, `configHash` = `p4-v1:<sha256>`.
- `outcomes/`: RUN / RUG outcomes with the same checker (v3) and checkpoints as the locked flags.
- `snapshots/`: past rows of the Guardian-list tokens, for the Opportunity trend inputs.
- `launch.json` and `latest.json` (last cycle's verdict per token and preset, display only).
- `funnel/`: the new-pair funnel's cycle log, its cache and `latest.json`.

## The comparison

The Discovery test (`docs/radar-discovery.md`) gets a fourth basket, **p4**: each cycle's new p4-v1 flags, one entry per token, priced in the same `pools/multi` call as the live basket. Same method for every basket: $100 size, impact on entry and exit, 0.25% fee + 0.1% network each way, marks at +1h, +6h and +24h, rug and run spot checks, 24h cooldown per token, time split (first half tuning, second half test). Every rate comes with N and a Wilson 95% interval; under 30 resolved trades it reads "k of N resolved, too early to call".

## Cost

At most 8 extra tokens a cycle (about 6 CoinGecko calls each), up to 20 funnel calls a cycle, up to 8 launch calls a cycle (once per token, ever), and the p4 outcome checks. The extra lane, funnel, launch checks and outcome checks pause above the 70% quota ceiling. Data by CoinGecko API.
