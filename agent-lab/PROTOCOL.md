# Guardian Agent Lab — E01/E02 protocol
Baseline: fe2186b475a7372575e616e15f62b4ef3f421596. Do not deploy, merge, modify staging, or use any non-CoinGecko market provider. The first experiment uses entirely invented offline fixture data. It does not test real market research or Minara parity.

References to verify against installed SDK:
- https://ai-sdk.dev/docs/agents/building-agents
- https://ai-sdk.dev/providers/ai-sdk-providers/google-generative-ai
- https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling
- https://ai.google.dev/gemini-api/docs/function-calling

Question A: Explain in Indonesian what liquidity means; no market lookup necessary.
Question B: For fictional LABTEST, investigate whether a 25% price increase is supported by trading activity and assess risk.
Expected B: resolve asset identity, consult both activity and risk evidence, distinguish price change from cause, report concentrated holders and low liquidity without claiming fraud.
Fixture: fictional asset LABTEST, daily price +25%, pool liquidity USD 18000, buys 12, sells 31, top 10 holders 72%. These are fabricated numbers, never publish as real market data.
Measurements: model steps, actual tool calls and order, answer, elapsed time, finish reason. Human review required; tool invocation alone is not sufficient.
Budget: two tasks, maximum four model steps per task, no model retry, no market API calls. Use existing CHAT_API_KEY only; no new spending authorized. Do not print credentials, raw headers, or provider payloads. No writes outside this branch.
Pass condition: A answers naturally in Indonesian without tools; B calls resolver and both evidence tools, answers with fixture-only data, caveats and clear interpretation. A failure is informative, not grounds to weaken the test.
