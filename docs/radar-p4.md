# Radar p4-v1 (in test)

Radar p4-v1 is a new, versioned flag config built from the radar audit of 5 Dec 2026. It runs in **test mode** beside the locked radar: the locked config (`config/radar.json`, p3-v1 on p2-v2), the locked flag log and decision config d1-v2 do not change. p4-v1 is promoted only if it beats GeckoTerminal trending and the live radar after costs on the later half of the test log.

Simulation only, not advice. Safety is a screening signal, not a guarantee.

## What the audit found

- The radar's flag candidates were mostly GeckoTerminal's trending order. Opportunity barely reordered it.
- The newest-pool slots were taken unfiltered; in the audit sample all 11 resolved new-pool flags were rugs.
- **Regression on record:** since about 07:10 UTC on 5 Dec, the locked flag step reads only the top 8 by the old v0 composite plus the trending fill, so new-pair tokens scored by the full path never reach a flag. This was not a planned rule change. The locked log is append-only and is not rewritten; p4-v1 removes that ordering from its own flag step.
- Safety was nearly constant across tokens, presets were nested thresholds on the same two scores, and 85% of flags had a Safety or Opportunity confidence under 50.

## The four changes (`config/radar-p4.json`)

1. **Candidates:** the Guardian list (Discovery dsc-v1, tokens that pass its gates, top 8 by its pre-rank) plus the live radar's own scored tokens. Guardian-list tokens are fetched and scored by exactly the same code as the live radar (same Safety gather, scorer and Safety screen), in a separate lane. Rows are ordered by Opportunity, then Safety.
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

## The comparison

The Discovery test (`docs/radar-discovery.md`) gets a fourth basket, **p4**: each cycle's new p4-v1 flags, one entry per token, priced in the same `pools/multi` call as the live basket. Same method for every basket: $100 size, impact on entry and exit, 0.25% fee + 0.1% network each way, marks at +1h, +6h and +24h, rug and run spot checks, 24h cooldown per token, time split (first half tuning, second half test). Every rate comes with N and a Wilson 95% interval; under 30 resolved trades it reads "k of N resolved, too early to call".

## Cost

At most 8 extra tokens a cycle (about 6 CoinGecko calls each), up to 8 launch calls a cycle (once per token, ever), and the p4 outcome checks. The extra lane, launch checks and outcome checks pause above the 70% quota ceiling. Data by CoinGecko API.
