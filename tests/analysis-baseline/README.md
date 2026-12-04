# E2 Regression Baseline — Dataset Directory

**Baseline: Technical Specification v1.4 §13.1 (AD-26), Stage E
Implementation Plan §5.2 E-P1-2, E2 Preparation Report
(`~/workspace/long-tail/e2-preparation-report-2026-12-04.md`).**

This directory holds the E2 regression dataset: one JSON file per
§13.1 case (9 cases), each with its dataset(s) and its expected
outcome. The test file `tests/analysis-baseline.test.ts` loads these
files and runs each variant **twice** against the real `analyzeToken`
pipeline (determinism as a harness property, per owner decision G1).

## Schema (per case file)

```json
{
  "id": "case-01",
  "title": "...",
  "specRef": "v1.4 §13.1 case 1",
  "adRules": ["AD-17", "AD-19"],
  "provenance": {
    "label": "REAL | SYNTHETIC | MIXED",
    "basis": "one-line derivation of the dataset",
    "real": ["values copied verbatim from a real source"],
    "synthetic": ["values modeled or forced for the case"]
  },
  "variants": [
    {
      "id": "1",
      "dataset": { "...": "..." },
      "expected": { "...": "..." }
    }
  ]
}
```

## Dataset fields

| Field | Meaning |
|---|---|
| `mint` | Input address analyzed (literal base58). |
| `token` | `tokenBody` overrides: name, symbol, priceUsd, marketCapUsd (null allowed), fdvUsd, totalReserveUsd, volumeH24. |
| `pools` | Array of `FakePool`: address, reserveUsd, h1, h24, volumeH24, uniqueTradersH24, createdAt. |
| `holders` | Top-10 holders: address + percentage (sum = top10SumPct). |
| `chart` | Holders-chart points: [ISO timestamp, holder count]. |
| `ohlcv` | Daily candles for the largest pool: [ts, open, high, low, close, volume]. |
| `failPaths` | `{ endpoint: HTTP status }` — the fake CoinGecko transport throws for these paths (modeled fetch failure). |
| `client` | `"working"` (serves the dataset) or `"failing"` (throws 500 for every path — modeled CoinGecko outage). Default `"working"`. |
| `amountUsdc` | USDC nominal for the quote (decimal string). Absent = no quote attempted. |
| `quote` | `{ "outAmount": "<raw>" }` (fake Jupiter answers /order with this output) or `{ "failStatuses": [500, 500, 500] }` (modeled Jupiter failure; 3×500 exhausts getOrder's 3 attempts with backoff). |
| `cacheSeed` | `{ tokenAgeMin, poolsAgeMin, holdersAgeMin, chartAgeMin, ohlcvAgeMin }` — ages in minutes relative to the fixed `now` (2026-12-03T13:00:00Z). The cache is seeded with the SI default `Fetched` values at those ages. Absent = empty cache. |
| `quota` | `{ "used": <n>, "limit": <n> }` — fake GET /key usage for the QuotaGuard. Absent = no guard (fetching allowed). |
| `rpc` | `{ "owner": "<program id>", "data": "empty" }` — fake RPC account owner for the input mint (case 9 only). |

## Expected fields (derived from the AD rules BEFORE the pipeline runs)

| Field | Meaning |
|---|---|
| `status` | Expected `AnalysisStatus` (exact). |
| `reasons` | Expected `reasons` array (exact, deep-equal). |
| `composite` | Expected radar composite (dataset-integrity check only; asserted only where the full dataset is present and the scoring is unaffected by the case condition). |
| `recordQuoteDeviationBps` | Expected `quote.deviationBps` on the stored record (proves a red-flag quote existed but was preempted, cases 1–2; or the quote value, cases 3, 6). |
| `recordFailureReason` | Expected `failureReason` on the stored record (case 9). |
| `fakeCoinGeckoCalls` | Expected number of fake CoinGecko transport calls during the run. |
| `jupiterOrderCalls` | Expected number of fake Jupiter /order calls (default 0). |
| `validPoolCount` | Expected `poolTable.validPoolCount`. |
| `referencePrice` | Expected `referencePrice` (proves the cached data was served, cases 7a/8a). |
| `momentumConfirmed` | Expected `momentum.confirmed` (case 6: false — RO-02). |
| `liquidityBlocked` | Expected `liquidity.layakDipantauBlocked` (case 6: true — RO-01). |
| `liquidityAbsoluteStatus` | Expected `liquidity.absoluteLayer.status` (case 6: `undecided` — RO-01). |
| `liquidityQuoteStatus` | Expected `liquidity.quoteLayer.status` (case 6: `pass` — the good quote). |

A mismatch between the pipeline output and the expected outcome in
these files is a **finding**, never a reason to edit the expected
outcome. The expected outcomes were written from the AD rules and
the code paths they exercise (see the preparation report §3) before
any pipeline run.

## Provenance rules (P0-5b)

- Every case file labels its data REAL, SYNTHETIC, or MIXED, with
  the real and synthetic parts listed separately.
- REAL values come from the Gate 3 fixture
  (`state-demo/intelligence.json`, generatedAt 2026-12-02T13:31:06Z)
  or the SI default fake dataset (`tests/fake-coingecko.ts`), which
  itself mirrors SI's real Gate 3 aggregates.
- All stored baseline records use origin `"fixture"` — never
  `"live"`. No fake record is ever stored with the `live` label.
- The frozen Gate 3 defect F-11 (candle evidence strings citing
  `/pools` instead of `/ohlcv` + duplicated `holder_trend_7d`
  strings) does not affect this dataset: these files hold raw API
  response arguments, not Radar evidence strings, and expected
  outcomes are derived from the pipeline, never copied from
  evidence strings.

## Fixed test conditions

- `now` = 2026-12-03T13:00:00.000Z for every run (same window as E1).
- Config = the production file `config/analysis.json`
  (RO-01 threshold null, RO-02 poolScope/minChangePct null,
  deviationMode `absolute`, threshold 300 bps, minPools 3).
- Taker = `PLACEHOLDER_TAKER` (fixed seed fill(7)); forbidden
  takers = guardian address (fixed seed fill(11)) via
  `WALLET_PUBLIC_KEY`, as in `tests/compare.test.ts`.
- No live requests: every CoinGecko, RPC, and Jupiter call goes
  through a fake. The fake Jupiter throws on any `/execute` URL.
