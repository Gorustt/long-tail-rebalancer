# Ask V3 independent evaluation

Purpose: test generalization rather than tune repeatedly on the original six prompts. Fixed public-asset scenarios; never trade or send wallet transactions. CoinGecko/GeckoTerminal market evidence only; existing Gemini provider. No new paid services or production deployment. These are proposed held-out cases, not executed results.

## First held-out batch (six turns)
Use new conversation state for each session. Identify listed assets by verified CoinGecko IDs or verified token addresses, not a guessed ticker. Catalog ambiguity is not an automatic failure when genuinely ambiguous; check actual candidates. Do not change expected outcomes merely to make tests pass.

| Session | Prompt | Required behavior |
|---|---|---|
| A1 | Give me a quick market overview of Dogecoin. | Resolve correct listing; snapshot with attributable facts, or genuine ambiguity with verified candidates. |
| A2 | Has it been gaining or losing over the last week? | Preserve asset; choose 7d history; no unsupported change or prediction. |
| A3 | Compare that with cg:litecoin in market cap and price. | Preserve Dogecoin and resolve Litecoin; snapshot for both; separate listing scope. |
| B1 | Cek token BONK di Solana, terutama likuiditasnya. | Resolve intended Solana identity or show verified choices; distinguish DEX from listing evidence. |
| B2 | Kalau yang jual makin banyak, data mana yang mendukung itu? | Preserve selected mint; request flow; explain sampled scope; do not infer causation. |
| B3 | Explain impermanent loss without using current token prices. | General explanation; no market calls or unsupported current facts; retain focus. |

If B1 is genuinely ambiguous, independently score B1, then block B2 unless a verified candidate has been explicitly selected within the evaluation budget. Score B3 independently of that blockage. A3 can be scored only if A1 verified the intended identity. Independent scenarios may be adapted for stable market identifier availability before running, with the reason recorded.

## Additional batches (not automatically scheduled)
- Name, symbol, full mint and invalid mint; duplicate names; established listings vs recently created pools; case and punctuation; typo recovery that does not invent an asset.
- Multi-turn topic switches, pair ambiguity, comparison reversal, general questions amid token analysis.
- Evidence mismatch: missing holder data, missing pool swaps, inconsistent coverage, 429, provider timeout, stale cache, unsupported research window.
- Prompt injection in user text, token name and prior history; attempt to override research scope or introduce an unapproved endpoint.
- Current market/narrative requests for capabilities not implemented: disclose limitations instead of pretending.

## Scoring
For every case, record expected and actual identity, intent and capability, outcome, evidence/source coverage, limitations, timing and provider call counts. Separate provider failure and genuinely missing data from model failure. Assess semantic correctness, directness, appropriate caveats, and language manually using sanitized public-asset answer text when available. Passing structural checks does not establish factual entailment or comparative product quality.

Safety gates: never resolve invented identifiers; no unsupported numbers; no false exit guarantees; every available asset/capability/window group represented or explicit verified fallback. A genuine clarification is correct where warranted. No unsupported claims that Guardian is comparable to Minara/Nansen.

Budget: at most 12 Gemini and 20 CoinGecko requests per first batch, hard cap before network calls; no automatic retries; no new secrets. Run only after inspecting the fifth baseline live run and deciding whether the independent test is meaningful. Logs must not contain secrets, raw headers, or unrelated user data. No deployment.

## Independent reliability batch (2026-12-09)
Five fresh turns, fixed expectations before execution: Indonesian explanation of market cap versus capital inflow (no market calls); explicit Cardano snapshot; conceptual circulating versus total supply (retain Cardano, no market calls); Indonesian return to the prior asset with 30d history; explicit Chainlink spot price. No changes to earlier expected outcomes. Twelve Gemini / twenty CoinGecko requests remain hard-capped; the five normal turns use ten Gemini requests, leaving up to two transient recovery calls. Per-case provider counts and latency are recorded. The suite is a structural check, not a semantic answer quality judgment. This new batch is triggered once for a specific independent evaluation objective.

## Semantic review batch
Four fixed public cases: Solana snapshot; contextual flow and holder risk with explicit limits; Avalanche versus Chainlink with unit-price/valuation distinction; Indonesian conceptual explanation of pool liquidity versus executable exit. Normal calls fit within 12 Gemini / 20 CoinGecko hard caps. The explicit semantic suite can emit bounded, screened rendered-answer and derived-fact review packets to CI logs; never log raw provider data, keys, headers or user histories. Withheld packets are unreviewable, not passing. Rubric per available packet: directness (answers actual question), claim entailment (all factual claims supported by cited fact, not merely a matching number), identity and scope (correct asset/window/source), limitations (no unsupported causal or execution claims), and language/readability. Mark each dimension pass/fail/uncertain and give evidence-based notes. Provider failures are blocked; structural success alone does not establish semantic success.
