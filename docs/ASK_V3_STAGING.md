# Guardian V3 local staging (private, loopback only)

This harness serves the actual dashboard and the actual branch Worker V3 using the same origin, not the production Worker. No deployment, trades, quotes, wallet execution, or external market provider. Only /api/ask-v3 and a local health response are enabled. Browser network connections are same-origin only; other dashboard live functions are intentionally unavailable. Source links still open public CoinGecko/GeckoTerminal pages. The snapshot is a locally supplied public export and may be stale; the Worker research uses live CoinGecko and existing Gemini credentials.

## Run on a laptop
- Check out guardian-conversation-v3, Node.js 22 recommended.
- Obtain the existing public guardian-data snapshot (e.g. git worktree add --detach ../guardian-data origin/guardian-data); set GUARDIAN_SNAPSHOT_DIR to its snapshot folder. Do not copy private wallet state.
- Supply existing COINGECKO_API_KEY and CHAT_API_KEY securely in the local environment, never in the repository, browser, chat, or shell command history. No new purchases.
- Run node scripts/ask-v3-local-staging.mjs and open http://127.0.0.1:8788/?ask=v3.
- Stop with Ctrl+C. Model budget is 30 calls per day per process, not an independent global production quota; requests still consume the existing provider quota. Do not expose this harness with port forwarding, tunnels or a public proxy. A remote private staging site requires a separate Worker/site plus authenticated access and approval, not the production workflows.

## Smoke checklist (manual; not executed by CI)
1. Verify STAGING marker, Quick/Deep controls, no production API request in browser network tab.
2. Ask an English snapshot for a verified listed asset, follow up in Indonesian without repeating identity, ask an educational question, then return to the previous asset.
3. Switch to a new token, compare two verified assets, test genuine ambiguity and candidate selection.
4. Deep Research: inspect actual round receipts; distinguish unavailable evidence from complete analysis.
5. Match every F citation to its individual source, timestamp, cache status and gaps; compare exact units and temporal scope.
6. Test network interruption, rate limit and provider failure; verify no invented market claims and context retention.
7. Test desktop and mobile viewport (including keyboard, scroll and source disclosure); record screenshots only after verifying real rendering.
8. Compare equivalent public prompts with Minara if both products are accessible, judge relevance and evidence fairly.

CI tests the HTTP boundary with mocked worker fetch. It does not prove browser rendering or live credentials. This is a local testing path, not a private URL accessible from the owner's phone yet.
