# Data collector (GitHub Actions)

The radar, the outcome checker and the hourly devnet anchor run in
GitHub Actions (`.github/workflows/collect.yml`), every ~15 minutes.
No private machine is needed. Actions minutes are free on a public
repository.

## Where the data lives

Branch `guardian-data`:

- `state/` — the radar's append-only logs: `flags/` (hash-chained),
  `outcomes/`, `universe/`, `snapshots/`, `flag-anchors/`,
  `decision-records/`, `history/`, `discovery/`, plus
  `intelligence.json` and `quota-counter.json`. Nothing else is ever
  copied (no `.env`, no keys, no portfolio files).
- `snapshot/` — the judge Snapshot (`scripts/export-snapshot.ts`):
  the same JSON the dashboard API serves, for GitHub Pages.

Each run restores `state/` from the branch, runs one cycle, and
commits back. It never force-pushes; a rejected push fails the run.

## Setup (repo owner, once)

1. Settings → Secrets and variables → Actions → **New repository secret**:
   - `COINGECKO_API_KEY` — required. Without it every run skips.
   - `DEVNET_KEYPAIR_JSON` — optional. The devnet keypair file's
     content (a JSON array of 64 numbers). Devnet only, never a
     mainnet key. Without it there is no hourly anchor.
   - `SOLANA_MAINNET_RPC_URL` — optional. A read-only mainnet RPC
     for the Safety reads. Default: the public endpoint.
2. Optional variable `COINGECKO_API_TIER` = `pro` or `demo`
   (unset = auto-detect).
3. Seed the data branch from the existing state so the flag chain
   continues: on the machine that holds `state/`, run
   `bash scripts/seed-data-branch.sh state`. It verifies the hash
   chain, copies only the allowlisted logs, scans for secrets and
   pushes `guardian-data` once (it refuses if the branch exists).
   To start a brand-new chain instead, run the workflow by hand
   (Actions → Data collector → Run workflow) with `start_fresh`.

Scheduled workflows only run from the default branch, so the
collector starts after this workflow is on `main`.

## Quota

The radar's own quota guard applies unchanged: it slows the cycle
above 70% of the monthly CoinGecko credit and hard-stops at 80%.

## Demo key

With a free Demo key, set the variable `COINGECKO_API_TIER` to `demo`.
The collector then runs once every 6 hours (00, 06, 12 and 18 UTC)
instead of every 15 minutes, because a Demo key has 10,000 calls a
month and one cycle uses about 80. Demo data also has no holder data,
so most decisions read "Not enough data". The free hackathon Analyst
key (set `pro`) gives full data at the normal 15-minute pace.

## Running the radar on your own machine instead

If the CoinGecko key lives on your own machine and not in the repo
secrets, run the radar there and publish each cycle to the same
branch:

```bash
bash scripts/seed-data-branch.sh state   # once, creates guardian-data
npm run radar                            # one radar cycle (your usual loop)
bash scripts/sync-data-branch.sh state   # after each cycle
```

`sync-data-branch.sh` verifies the local flag hash chain, refuses
unless every row already on `guardian-data` is still there unchanged
(append-only), copies only the radar logs, scans for secrets, exports
the Snapshot and pushes without force. Use one writer at a time:
while `COINGECKO_API_KEY` is not set as a repo secret, the Actions
collector skips every run, so the two never write at once.
