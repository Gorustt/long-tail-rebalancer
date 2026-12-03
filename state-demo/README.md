# state-demo/ — DEMO DATA ONLY

**This directory is demo data for the dashboard demo and documentation — mostly mock, except `intelligence.json` (see below), which is a real historical snapshot. Never present mock data as real, and never present the snapshot as fresh data.**

- Generated from the `--mock` path (`MOCK_HOLDINGS` / `MOCK_PRICES` in `src/agent/index.ts`): a fake portfolio of 6.2 SOL + 100 USDC + 45 JUP, valued at mock prices.
- `state.json` carries `"demo": true` and a `note` field saying so. `decisions.jsonl` entries carry `"mode": "demo"` and `"priceSource": "mock"`.
- `intelligence.json` is the ONE exception to "mock data": it is a byte-identical copy of the verified Gate 3 live radar snapshot (generated 2026-12-02T13:31:06Z, 6 scored tokens, 97 API calls). It is a HISTORICAL snapshot — frozen data from 2 December 2026, not fresh or real-time data. The dashboard reads it only when the runtime `state/intelligence.json` is absent (fresh clone); it never replaces live state and contains no secrets or keys.
- Known evidence limitations in `intelligence.json` (F-11): six candle evidence strings (`candle close>open`, one per token) carry values derived from OHLCV data but cite `/pools` instead of `/ohlcv`; and `holder_trend_7d` is duplicated — two identical evidence strings per token across all six tokens. These are provenance/presentation defects; the underlying values are not necessarily incorrect. The fixture remains a historical snapshot, not a live feed, and these limitations are disclosed here rather than presented as verified evidence.
- Real cycle results live in `state/` (git-ignored, never committed to the public repo) and are delivered as Actions artifacts / private storage.

If you are a judge or reviewer: the live behaviour is proven by the
workflow runs and their artifacts, not by this demo snapshot.
