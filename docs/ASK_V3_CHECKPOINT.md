# Guardian Ask V3: autonomous development checkpoint

Owner objective: a natural conversational crypto intelligence assistant comparable in usefulness to Minara, not a collection of per-token or per-question patches. AI Chat first. Keep the radar and trading engine unchanged.

## Operating loop
1. Read this file and the current branch head; inspect outstanding CI runs, logs and recent diffs. Check main for conflicts. Do not re-run successful work unnecessarily.
2. Choose the highest-impact unresolved weakness and a measurable acceptance criterion. Prefer general architecture improvements over regex patches or token-specific exceptions.
3. Implement and test in guardian-conversation-v3, using CoinGecko/GeckoTerminal data only. Gemini is the existing model provider; no additional paid services.
4. Use fixtures for deterministic tests and separate real-provider tests. Record the distinction. Fix regressions without weakening validation or changing tests merely to pass.
5. Commit a coherent change, inspect GitHub Actions results, record exact SHA, observed tests, blockers, and the next action here or in an appended checkpoint log.
6. Repeat within the available session. On subsequent scheduled runs, resume from the last verified checkpoint. If access fails, report the blocker; never invent results. If another agent changed the branch, inspect before writing and avoid overwriting work.

## Verified baseline
- main: c1ad50c2660e9d0e7ae5a9a6a705d4da344162cb
- V3 tested implementation: b9cd0d4da2b5e6fa574ecd189fcbf96de45d5b48
- CI run 48189301618, job 147912607990: 25 tests passed, 0 failed, source syntax checks successful.
- Includes 18 deterministic planner and grounding validation unit tests, fixture-based Worker multi-turn tests and Ask V2 regression checks. Mocked Gemini plans do NOT prove real-model understanding.
- Current preview: ?ask=v3, /api/ask-v3. No production merge/deploy. No verified live Gemini/CoinGecko test yet.

## Priority queue
P0: Generalize evidence acquisition. Current planner still chooses one of seven intents. Introduce bounded, allowlisted composable research capabilities, semantic selection of multiple relevant evidence types, verified asset identity, fresh timestamps, explicit missing-data handling and safe budget/time limits. Reuse existing CoinGecko functions rather than adding new data providers. Add regression tests for multi-evidence requests, context switches and unseen paraphrases, including malformed or adversarial planner output.
P1: Improve natural grounded synthesis; distinguish observation from inference and unsupported questions. Numeric checks alone do not prove semantic grounding. Evaluate whether answers directly address the question and explicitly acknowledge gaps. Preserve context on provider failures. Improve source labels and scopes; never present sample flow as entire-market causation.
P2: Real model evaluation with unseen English/Indonesian multi-turn prompts, new assets, ambiguous tickers, global listings, changing topics and failed requests. Establish repeatable benchmark and score identity, context, relevance, grounding, data freshness and latency. Compare with Minara only from actual observed evidence; never assert competitor parity without a test.
P3: Candidate staging/live smoke with existing approved keys and deployment access if available. Do not expose secrets; no new API purchases. Keep production unchanged pending verified candidate and owner review. No wallet execution, transactions, or live trade actions. No ExitLens changes.
P4: Report release readiness and outstanding risks. Stop development if the owner says stop, deadline passes, target is demonstrably met, or progress is blocked by access/approval. Do not submit hackathon entries or merge/deploy production automatically under this checkpoint.

## Verified development history (2026-12-09)
- Multi-tool execution supports snapshot, spot, history, risk, flow, and exit_sample; up to four validated capability requests and two assets. Per-turn provider reads are memoized and bounded to 12 unique requests. Facts include asset, capability, window and source metadata.
- Evidence synthesis requires coverage of each available asset/capability/window group. Unsupported numerical tokens and citations fail closed to verified evidence fallback. This is not a semantic-entailment proof.
- Fixture CI run 48193847081 at 05ca98e62d40f78a0119ac4bfa07e581286bef20: 43 tests passed, 0 failed. Previous runs: 25, 29, 31, 37 passing tests.
- Real-provider run 48192390985: 0/6 pass, 4 fail, 2 blocked. Run 48192768836: 1/6 pass, 3 fail, 2 blocked. Run 48193458223: 3/6 pass, 2 fail, 1 blocked. The third run passed SOL snapshot, contextual sell-flow and switching to BTC; entry used evidence fallback after unsupported number validation, and mixed comparison failed on redundant subject fields.
- Normalization commits 8ad05f2 and 1d71aea accept redundant active/mixed subject fields without introducing unverified identities. Exact numeric synthesis prompt strengthened; no relaxation of the numeric or citation validator. Regression tests added at 2d853de and 01d642c.
- Fourth real-provider benchmark run 48193847067 completed: 5/6 pass, 1 fail, 0 blocked. Flow research succeeded but synthesis fell back; a timeout was suspected, not proven. Adaptive model budgets and safe per-phase diagnostics implemented in e4a428a; CI 48194535112 verified 44/44 tests. Fifth live run triggered at aa869b3fb67572df5257a664f6b3116f4a864744; inspect actual run logs before claiming results. Each benchmark is capped at 12 Gemini and 20 CoinGecko calls; do not trigger repeated paid/limited API tests without a concrete diagnostic or independent evaluation objective.

## Current next action
Inspect fifth live run at aa869b3. If model failure persists, use modelDiagnostics to distinguish timeouts, HTTP failures, incomplete output and validation rejection. Independent evaluation plan: docs/ASK_V3_INDEPENDENT_EVAL.md. Keep production unchanged; no additional purchases or automatic deployment.

## Checkpoint: 2026-12-09, latest observed run before coverage-contract change
- Inspected branch head 188d3f6429f6b76b858c4c96faae72f862881d04, main c1ad50c2660e9d0e7ae5a9a6a705d4da344162cb; branch 51 commits ahead, 0 behind.
- CI 48199563705, job 147948085871: syntax checks and 62/62 fixture tests passed.
- Live Deep Research run 48199563667, job 147948085873: 3/4 pass, 1 fail, 0 blocked. Gemini 11 and CoinGecko 15 calls, all HTTP 200. Follow-up selling activity collected flow, exit_sample, history and risk, but synthesis rejected with missing_evidence_coverage (1 group). No evidence validator relaxation.
- Bounded change in this commit: expose the validator's mandatory groups and eligible reference IDs explicitly in synthesis input; instruct model to plan and audit group coverage; add two deterministic tests. No new provider calls, no production changes. New CI and independent live validation not yet observed.
- Next: inspect new fixture CI; if green, consider one bounded live diagnostic run for coverage adherence, or coordinate with existing agent to avoid duplicating calls. A prompt change cannot prove semantic grounding or release readiness.

- Implementation commit 53a2b280254eefe0e32f71ddc14769362ec908e4; CI 48199922341, job 147949320822: 64/64 fixture tests passed (both new coverage tests passed), syntax checks successful. Local clone unavailable due to DNS; actual validation ran in GitHub Actions. Triggering one bounded Deep Research live evaluation of the explicit coverage contract; outcome not yet observed.

## Checkpoint: general answer reliability
- Head inspected: 5c620264c22a0697702430c90b0a01c0ca9c990b; 53 commits ahead of main, 0 behind.
- Fixture CI 48200047563, job 147949746917: 64/64 pass.
- Live Deep Research 48200047647, job 147949747128: 3 pass, 0 fail, 1 blocked; 11 Gemini calls (9 HTTP 200), 14 CoinGecko calls (all HTTP 200). The previously rejected selling-activity follow-up now passed with four evidence groups; one separate deep planner timed out at 5s, and the conceptual liquidity-pool answer timed out at 14s. This single run does not establish repeatability.
- Change: general conceptual synthesis uses a smaller output budget and concise prompt, plus at most one retry on transient transport failure/timeout when at least 8s remain in the existing 38s deadline. Existing per-call quota check remains; no retry for HTTP errors or invalid output. Grounded synthesis and validation are unchanged. Added two mocked reliability tests. No live rerun in this change to conserve existing quota.
- Next: inspect fixture CI; evaluate the general-answer latency/reliability separately, with unseen conceptual questions and explicit accounting of retry calls, before claiming live readiness. Previous local DNS statement was not independently verified in this session; test evidence here is GitHub Actions.

## Checkpoint: independent conceptual and market context evaluation
- Implementation 91585c4c5a9ba35945c225b24332319b934cb250: CI 48200343526, job 147950751429, 66/66 fixtures passed; both new general transport recovery tests passed. Main comparison: 54 ahead, 0 behind before this change.
- Added a separate five-turn reliability suite using unseen public prompts: Indonesian educational opening, Cardano snapshot, interleaved conceptual supply question, return to Cardano 30d history, then explicit Chainlink switch. Existing 12 Gemini / 20 CoinGecko hard cap retained, two possible extra calls budgeted for conceptual transient retries. Added per-case provider call accounting. No product behavior or validator changes in this evaluation commit.
- Triggered one independent live run; outcome pending. Assess identity, capability, retained focus, absence of market reads on general questions, latency and retry cost. Structural success alone is not semantic correctness; raw answers are not logged.

## Checkpoint: bounded semantic planner recovery
- Head 13956e29d6fe0c1262c226a6030aba0e7ff44c0a, 55 ahead/0 behind main. CI 48200548947, job 147951464099: 66/66 fixtures pass.
- Independent reliability live 48200548944, job 147951464070: 4 pass, 0 fail, 1 blocked. 9 Gemini calls (7 HTTP 200), 5 CoinGecko calls (all HTTP 200). Indonesian concept and Cardano snapshot passed; interleaved conceptual question blocked by 10s planner timeout but retained Cardano; subsequent 30d history passed; explicit Chainlink switch passed via deterministic fallback after another planner timeout. Per-turn times 10.616s, 3.926s, 10.004s, 1.857s, 10.977s. No semantic quality claim.
- Change: quick-chat planner retries only transient timeout/request errors once for questions lacking a safe explicit fallback, with at least 22s remaining in the existing deadline; 6s retry budget. General synthesis shares the one-recovery allowance. No retry on validation/HTTP failures, no deep planner retry, no additional market reads on failed plans. Three fixture tests added. New CI pending; no additional live run triggered.
- Next: verify CI, then evaluate answer semantic quality with bounded sanitized public-asset evidence/answer review rather than repeated structural smoke calls. Live recovery efficacy is unverified.

## Checkpoint: semantic review infrastructure
- Inspected head 2bd02bde475f46273522793a0ffaee175d4cf3cd, 56 ahead/0 behind main. CI 48200786751, job 147952277521: 69/69 fixture tests passed, including three planner recovery tests.
- Added four fixed public-asset semantic evaluation turns and an allowlisted, bounded review packet containing only rendered answer, numbered derived evidence, scope/window, retrieval time and gaps. Packet is withheld for suspicious content, missing credentials, unapproved source, excess length or exact/encoded credential match; no raw provider output, raw headers or user histories are included. Only the explicit semantic suite emits review packets. Added three mock tests and benchmark syntax checks to CI. No product runtime changes or live run triggered in this commit.
- Next: inspect CI for review infrastructure before triggering one semantic run. Manually assess directness, entailment, scope, caveats and language against the captured evidence. Do not equate structural PASS with semantic PASS or Minara parity.

- Semantic review infrastructure commit f13ac8e002d7a1a39284aba2e7d889139b407585: CI 48201059026, job 147953187705, 72/72 fixtures passed; benchmark/helper syntax and all three packet safety tests passed. Branch 57 ahead/0 behind main before this change. Triggering one bounded live semantic evaluation with the predeclared four cases, unchanged API caps and screened public-asset review packets. No product runtime changes. Outcome pending; review available packets against the rubric before claiming semantic results.

## Checkpoint: semantic review findings and source-faithful synthesis
- Inspected head 498b296460a380ee311fb0a4fceb70a81cce7384, 58 ahead/0 behind main. CI 48201216162, job 147953712672: 72/72 fixtures pass.
- Live semantic run 48201215963, job 147953711691: structural 4/4 pass, 0 fail/blocked, 8 Gemini and 9 CoinGecko calls, all HTTP 200. Four review packets available; benchmark summary and step success observed.
- Manual rubric (directness / entailment / scope / caveats / language): case 1 pass / uncertain (missing USD) / pass / pass / fail (English prompt, Indonesian output); case 2 pass / uncertain (USD omitted and snapshot timestamp loses UTC marker) / fail (requested 24h vs actual 00:53–01:01 UTC sample not clearly distinguished) / pass / fail; case 3 uncertain (lists both metrics without clear comparative conclusion) / uncertain (USD missing) / pass / pass / fail; case 4 pass / pass for conceptual explanation / pass / pass / pass (Indonesian; AMM discussion reasonably caveated). These are qualitative judgments, not independent provider-data verification. No Minara parity claim.
- Change: preserve source dollar prefix in numeric slot rendering and payload while keeping numeric checks and slot indices unchanged; reject a duplicated dollar prefix; explicitly instruct current-question language, comparable metric conclusions, source currency and actual sample coverage. Two mock tests added. No change to market data providers, radar/engine, or evidence coverage rules. New CI pending. Prompt changes alone do not guarantee language or semantic correctness.
- Next: inspect CI; review another bounded semantic batch only with specific evaluation objective, including language, currency and sampled coverage, and assess release risks. No new live run in this commit.

## Checkpoint: syntax regression correction
- Head aadfb537c74fbe53b56e3449037ae90dc0905364, 59 ahead/0 behind main. CI 48201439469, job 147954484833 failed at syntax check (ask-conversation.mjs line 82); no tests ran. Cause: JavaScript replacement-string interpolation of dollar-apostrophe in the generated patch duplicated a suffix of the source. Rebuilt the intended patch against the verified parent 498b296 with literal replacement callbacks and checked source anchors/size. Retained both new tests, all original validators, and intended multilingual/unit/scope improvements. No live run until fixture CI is green. Next: inspect new CI and only then run a bounded semantic comparison.

- Correction 461b3cdea25bb9e1a161b08356f8d59ae31d66d2 verified: CI 48201742929, job 147955521402, 74/74 fixtures passed, including both unit preservation and synthesis prompt tests. Main comparison: 60 ahead/0 behind. Triggering one paired semantic evaluation on the same four public cases as run 48201215963 to isolate the language, currency, comparison and sample scope changes. Same 12 Gemini/20 CoinGecko hard caps. Assess actual rendered answers and derived evidence, not structural PASS alone. No production deployment; live outcome not yet observed.

## Checkpoint: paired semantic review and atomic temporal evidence
- Head 565480dcd5b30a80a6b86e33cc605db83af129f0, 61 ahead/0 behind main. CI 48202055690, job 147956582787: 74/74 fixtures passed.
- Paired semantic live run 48202055671, job 147956582209: 4/4 structural pass, 8 Gemini and 9 CoinGecko calls, all HTTP 200. All four review packets available. Compared with run 48201215963: language matches improved from 1/4 to 3/4, all displayed monetary metrics in the three market answers retain dollar signs, comparison directly states higher unit price and market cap. Case 1 still Indonesian for English prompt. Case 2 introduced a material time error: source sample 01:00–01:07 UTC, response 01:00 to 07:07 UTC; holder snapshot also dropped Z. Numeric validation had accepted recombined components. Case 4 explanation generally useful, but locked assets are not necessarily the relevant cause of reduced executable liquidity. No Minara parity or semantic all-pass claim.
- Change: add atomic temporal slots and exact cited timestamp/range validation, with only range connector/UTC whitespace normalization. Numeric validation and evidence coverage remain intact. Three new deterministic tests cover recombined endpoints, reversed ranges, omitted timezone and uncited slots. No extra provider calls. New CI pending; no live run triggered. Language consistency remains unresolved and needs an explicit language-routing evaluation; avoid further generic prompt-only claims.
