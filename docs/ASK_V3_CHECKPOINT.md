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
- Fourth real-provider benchmark run 48193847067 at 05ca98e (full SHA above) is in progress at the time of this checkpoint. Do not claim results until the run logs are inspected. Each benchmark is capped at 12 Gemini and 20 CoinGecko calls; do not trigger repeated paid/limited API tests without a concrete diagnostic or independent evaluation objective.

## Current next action
Inspect live run 48193847067. If it fails, fix the observed root cause and add general regression checks rather than special-casing prompts. If it passes, design an independent held-out benchmark (unseen names, tokens, languages, multi-turn references, market scopes, malformed/ambiguous identifiers), then run a bounded live evaluation. Evaluate answer relevance and limitations separately from automated schema/citation checks. Do not claim Minara parity. Keep production unchanged until staging validation and owner review. Preserve the previous operating loop and constraints.
