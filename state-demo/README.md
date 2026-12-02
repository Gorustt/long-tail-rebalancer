# state-demo/ — DEMO DATA ONLY

**This directory is mock data for the dashboard demo and documentation. It is NOT actual data. Never present it as real.**

- Generated from the `--mock` path (`MOCK_HOLDINGS` / `MOCK_PRICES` in `src/agent/index.ts`): a fake portfolio of 6.2 SOL + 100 USDC + 45 JUP, valued at mock prices.
- `state.json` carries `"demo": true` and a `note` field saying so. `decisions.jsonl` entries carry `"mode": "demo"` and `"priceSource": "mock"`.
- Real cycle results live in `state/` (git-ignored, never committed to the public repo) and are delivered as Actions artifacts / private storage.

If you are a judge or reviewer: the live behaviour is proven by the
workflow runs and their artifacts, not by this demo snapshot.
