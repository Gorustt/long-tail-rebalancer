# Scoreboard sb1 → sb2: side-by-side on the same trades

**Why sb2.** The judge review (5 Dec) found that sb1's "Guardian allowed"
row counted every first radar flag, including flags whose Safety or
Opportunity confidence was under 50. Under d1-v2 Guardian answers those
"Not enough data", never Allow, so sb1 charged Guardian for calls it did
not make. sb2 splits the group; every other rule (entry price, $100,
6h exit on the same pool, 3% cost, rug = low at 20% of entry within 6h,
baselines, 30 to call) is byte-for-byte sb1. `config/scoreboard-sb1.json`
keeps the anchored sb1 rules so its devnet memo still verifies.

**How to reproduce.** Fetch the `guardian-data` branch, then score the
same logs and the same cached candles under each rules file, with no
CoinGecko calls:

```
npm run build
node dist/scripts/scoreboard.js --stateDir <guardian-data>/state --config config/scoreboard-sb1.json --cacheOnly --out /tmp/sb1.json
node dist/scripts/scoreboard.js --stateDir <guardian-data>/state --config config/scoreboard.json --cacheOnly --out /tmp/sb2.json
```

**Result, 6h horizon** (guardian-data commit `a56e3bd`, 5 Dec 14:15 UTC;
cached candles only, so a trade without a cached 6h close stays open).
Buy everything Guardian scored: 104 tokens, mean −19.3% (95% −25.8 to
−12.5), 16.3% rugs. CoinGecko trending: 29 tokens, mean −15.8%.

| Preset | sb1 "allowed" (any flag) | sb2 allowed (confidence 50+) | sb2 Not enough data |
|---|---|---|---|
| Safe | 10 · −47.5% · 2 rugs | 2 · −26.0% · 0 rugs | 8 · −52.9% · 2 rugs |
| Balanced | 21 · −35.1% · 2 rugs | 5 · −23.5% · 0 rugs | 16 · −38.7% · 2 rugs |
| Degen | 53 · −24.2% · 9 rugs | 5 · −23.5% · 0 rugs | 48 · −24.3% · 9 rugs |

Each cell: finished trades · mean return per $100 after costs · rugs.

**What this does and does not show.** Every rug in sb1's allowed group
came from a flag Guardian would have answered "Not enough data". The
confident group is still tiny (2 to 5 trades, all intervals overlap),
so this is **too early to call** and the page says so. sb2 changes
which trades are labelled Allow; it does not change a single score,
threshold or trade, and the losing low-confidence flags stay on the
board in their own row.
