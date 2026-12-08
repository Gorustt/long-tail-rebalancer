# Guardian AI

**Guardian AI helps you test a claim about a Solana token before you act on it.**

**Live demo (no install, no key): <https://gorustt.github.io/long-tail-rebalancer/>**

Demo video (under 3 min): _link added at submission_

### Try the chat case first (candidate build)

Open Guardian and select **Replay a real case: TripleT**. In under a minute, check whether price action and the change in selling support the same story. Open the pool link to verify the source. The replay is a dated summary derived from actual CoinGecko responses, not live data. **Check current data** runs a separate check and may give a different answer or say that data is unavailable; it never silently swaps in the replay.

CoinGecko supplies Solana pool price changes and observed swaps. Guardian uses the exact token pair to determine which swap legs were buys or sells, compares two non-overlapping one-hour samples, and separates sell value from share of sampled swap value. Solana supplies the exact token mints, on-chain pools and directional swap records; no wallet or transaction is needed for this chat case. A finding in one pool does not establish a market-wide cause.

The replay and live-case entry point are implemented in the local chat candidate. They are not implied to be available on the public link above until the candidate is released.


### Proof, from its own logs (5 Dec 2026, 19:00 UTC)

- **Rugs within 6 hours of being seen:** Guardian's yes (Balanced) 0 of 6, "Not enough data" 2 of 17, buy everything it checked 18 of 115, CoinGecko trending 2 of 29. Too early to call: under 30 of Guardian's own picks have finished, so no win rate is claimed yet. Live numbers: the Scoreboard in the demo.
- **Last 24 hours:** 8,635 pools read, 325 tokens scored, 63 flagged, 32 devnet receipts.
- **Every rule locked on Solana devnet before use**, and every flag in a hash-chained log anchored hourly on devnet.

Safety is a screening signal, not a guarantee. Simulation only, not financial advice: no mainnet trades, no real funds, ever. Data by CoinGecko API.

## For judges: what is live, simulated, or not built

**Live (real data, running now, no laptop needed):**
- Radar: CoinGecko trending and new Solana pools, read every 15 minutes by a GitHub Actions collector, scored for Safety and Upside with a confidence for each.
- Flag log: hash-chained, anchored hourly on Solana devnet. Every rule version is locked on devnet before it is used.
- Chat: Gemini explains the radar's own numbers and cites each CoinGecko call. With no AI quota it still answers from the radar data.
- Jupiter quotes at decision time, and the exit check (`xc1`): sell quotes back to SOL at $100, $1,000 and $10,000. Quote only, nothing is ever swapped. The exit check runs in test mode and does not change any verdict yet.
- Guardian Watch exit alerts in the browser, and on Telegram when a bot token is set. A "Get out" alert links to Guardian's exit page: Jupiter's own swap box with the token preset to sell for SOL, where you connect your wallet and sign yourself.
- Devnet memo receipts for every decision.
- Token-2022 trap scan (`t22-v1`): every radar mint is read with Solana RPC. A Token-2022 extension that lets someone take, freeze, block or reroute tokens (permanent delegate, non-transferable, frozen by default, pausable, transfer hook) makes the token Avoid in every preset. A transfer fee is shown with its rate and who can change it.
- AI investigator (`inv2`): after a flag or a Watch exit alert, the AI picks up to 3 extra checks (sell quote, top traders, real volume, creator wallet, and, when the top 10 hold 10% to 30%, a bundle check), Guardian runs them, and the AI writes a short report. The locked rules keep the verdict. Every step is in a hash-chained log anchored on devnet and shown in the 24-hour Agent log on the Strategy tab. Without an AI key the same checks run and the report is a labelled template.
- Deployer book (`dv1`): every creator wallet CoinGecko reports is kept for good with each token it launched and how that token ended in Guardian's flag log (RUG or RUN). The token page shows the creator's history. Once `dv1` is locked on devnet, a creator whose earlier token rugged marks the token Avoid. `snapshot/deployers.json` holds the backtest comparison (past flags whose creator had rugged before, and how they ended).
- Entry guard (`g1-v1`): a token up 300% or more in 24h waits (too late to chase), and one down 50% or more waits (a falling knife: let it settle); both only turn an Entry OK into Wait. A known exchange hot wallet (Binance's) is left out of the top-holder checks, as pools are, so a token whose top holder is an exchange is no longer Avoid for that alone. Locked on devnet before it applies; `snapshot/guard.json` lists what it changed. The backtest is `scripts/guard-backtest.ts` on the flag log and the practice trades (3 guarded flags so far: too early to call).
- Danger-signal report card (`sc1`): for each danger signal, how often tokens rugged with it vs without it among every token Guardian checked, with a Wilson 95% interval. It says "Collecting data" until 30 tokens on each side. Report only: a signal that clearly rugs more becomes a rule only as a new rules version with a changelog and a devnet lock.
- Holder pills: every token row and page shows Top 10 · Dev · Snipers · Insiders as % of supply (pool left out). Snipers (Snipers log sn2.1) is the supply that wallets which bought in the first 15 seconds of the token's launch pool (the pump.fun bonding curve for graduated tokens) still hold, matched against CoinGecko's top 40 holders, so it shows as a floor, "≥ x%"; "—" when the launch was not read in full. Top 10 over 30% and Dev over 5% show in red. Display only.
- Snipers log (sn2.1): every paper buy in every book and baseline records Snipers bought at launch % (supply bought in the first 15 seconds, net per wallet: buys minus sells inside those 15 seconds; later sales do not reduce it) and Snipers still held % (what those wallets still hold when Guardian buys), plus the day's fear and greed value as market context. A measurement only, hash-chained and anchored on devnet; both numbers are assessed at about 30 rugs.
- Bundle check (`inv2`): the top 20 holders without the pool are grouped by the wallet that first sent each of them SOL (Solana RPC, cached per wallet). If wallets funded by one source within 2 hours push the top 10 above 30%, the token page says "Not spread out" instead of "Spread out". A screening signal, not a guarantee.

**Simulated (real prices, no real money):**
- Scoreboard: $100 paper buys of every flag, sold after 6 hours, with 3% costs.
- Practice portfolio (`pf1`, then `pf2`): $1,000 of play money that Guardian buys and sells by locked rules, next to a "buy every trending token" book. `pf2` adds one rule: no entry into a token whose Guardian Watch said get out in the last 24 hours, or that Guardian sold in the last 6 hours. Every trade is in a hash-chained log anchored on devnet.
- Wallet tab, three pages: **Guardian** (its own $1,000 paper wallet: total value, change, cash and a plain token list), **My wallet** (paste any Solana address, read only) and **Alerts** (every get-out and careful call from Guardian Watch; token rows in the wallets carry no in/out advice). Tap any token in either wallet for the Open position sheet: MC, PNL in $ and %, balance, invested / sold, buys / sells, Guardian's locked exit plan, Share PNL and Sell position. Sell 25%, 50% or 100% is simulated: a live Jupiter quote through the bridge (`GET /api/quote`, quote only: no taker, no transaction, nothing signed) with 1.5% fees taken off, shown in a one-line toast; the position stays. On the public site, My wallet reads the pasted wallet live through the bridge (`/onchain/wallets/{address}/balances`, then `/onchain/networks/solana/tokens/multi` for MC and logo); tapping a token reads that wallet's trades in it (`/onchain/networks/solana/wallets/{address}/trades?token=`) to add up invested, sold, buys, sells and PNL.
- Backtest and the 24-hour Strategy replay.

**Not built:**
- Real trades or a connected wallet. Guardian never signs or holds keys, by design.
- A win rate. None is claimed until 30 of Guardian's own picks have finished.

## How it works

```mermaid
flowchart LR
    A[Radar\nCoinGecko trending + new pools] --> B[Scores\nSafety + Opportunity\n+ confidence]
    B --> C[Flag log\nhash-chained,\nanchored hourly on devnet]
    C --> D[Chat\nexplains from the\nradar's own data]
    D --> E[Decision\nper preset\nJupiter quote-only]
    E --> F[Devnet receipt\nguardian-decision sha256]
```

The model never scores or decides. Scores come from the radar,
verdicts from the engine's locked rules (the versions are listed under
"How we measure"), and the chat only explains them, quoting numbers from tool
results. When the AI quota runs out, the chat still answers from the
radar data instead of failing. Safety is a screening signal, not a
guarantee.

The dashboard is one page with no framework: about 70 KB of HTML, CSS
and JavaScript (21 KB gzipped), system fonts and inline SVG icons. It
works the same on a phone (bottom tabs) and a desktop.

## What to try

1. **Agent** (front page): what Guardian did on its own. Its results come first: the practice portfolio's balance, rugs avoided (tokens it refused that rugged within 6 hours) and exits before a rug (tokens that rugged within 6 hours after it sold). Raw counts only until 30 closed trades. Under them, the last 24 hours in Guardian's own words ("Guardian skipped X", "Guardian entered X", "Guardian exited X"), the investigator's findings, and entry timing: every flagged token starts as Wait; 30 minutes later Guardian checks price, liquidity and buys vs sells once more.
2. **Positions**: what Guardian holds in its $1,000 practice portfolio and every trade, next to a book that buys every CoinGecko trending token. Paper trades by rules locked on devnet; nothing is signed or sent. When Guardian Watch fires on a token Guardian holds, the position closes on the next run and, if a Telegram bot is set, Guardian sends the exit.
3. **Watch**: paste a Solana wallet and get Get out, Take profit, Careful or OK to hold per token, with the reasons. The public page shows a real wallet recorded hourly; any wallet works on the local server.
4. **Radar** ("What Guardian is watching"): today's trending first, then new pairs. Each row gives one word and one reason for your preset (Safe, Balanced or Degen). Tap a token for its page.
5. **Ask Guardian** (chat icon at the top): today's #1 trending token, checked live, with every CoinGecko call behind the answer. **Settings** (gear icon) holds the Docs.

The public page reads real data that the collector exports every 15 minutes on GitHub Actions. Under 50% of checks run, Guardian says "Not enough data" instead of guessing.

<details><summary>More detail for the public page</summary>


Open **<https://gorustt.github.io/long-tail-rebalancer/>**.

The public page runs in **Snapshot mode**: it reads real radar data
that the Data collector exports every 15 minutes on GitHub Actions,
and shows the export time at the top. Things to try:

1. **Radar**: every row opens with one word and one reason for your
   preset (Pass, Wait, Avoid or Not enough data), then the numbers.
   A younger token that reuses an older token's name is tagged
   "Copycat of X" and links to the older one; the dev's current
   holding and the last hour's net buys (buys minus sells) sit on the
   row. Tap any token: the drawer shows its Safety and
   Opportunity with confidence, a verdict per preset, any measured
   danger, the developer wallet and the launches Guardian saw from it,
   price, liquidity and links to GeckoTerminal and Solscan.
2. **Ask Guardian** from the drawer: the chat answers from the same
   data, with a preset table.
3. **Strategy**: "Buy now, wait, or skip?". Every flagged token starts
   as **Wait**; 30 minutes later Guardian checks price, liquidity and
   buys vs sells once more and answers **Buy now** or **Skip**, with a
   5-minute candle chart, the top traders who bought cheaper, and a
   "Does waiting help?" box that tests the rule on its own log (rules
   `config/strategy.json` s1-v2, locked on devnet first; under 30
   resolved tokens it says "too early to call"). Below it: presets, the
   24h Replay and the hourly devnet anchor.

Rows whose confidence is below 50 are hidden by default on the Passes
and Danger lists, and marked "Not enough data" everywhere else:
Guardian answers "Not enough data" for them instead of guessing. When the
public demo bridge is online (a free Cloudflare Worker, see
[docs/public-demo-bridge.md](docs/public-demo-bridge.md)), the public chat adds
a live AI explanation and reads a new contract address live from CoinGecko;
the keys stay on that Worker. New devnet receipts need the local server below.


</details>

## Run it locally

From a fresh clone. Node **>= 20** required. No other tooling.

```bash
git clone https://github.com/Gorustt/long-tail-rebalancer.git
cd long-tail-rebalancer
node --version            # must be >= 20
npm install
npm run build
cp .env.example .env      # then edit .env (see below)
```

Edit `.env` and set at least `COINGECKO_API_KEY` to a CoinGecko key
and `CHAT_API_KEY` to a Gemini key (see
[Getting free keys](#getting-free-keys)). The CoinGecko key can be
**Pro / Analyst** (full data) or a free **Demo** key (limited data —
set `COINGECKO_API_TIER=demo`); with no key at all, set
`COINGECKO_API_TIER=demo` and the radar runs against the public base
without a key (the keyless stand-in: discovery works, per-token
endpoints are skipped, scoring is light). If the tier is unset the
radar auto-detects it — Pro `/ping` first, on 401 the Demo base.
The chat-decision step needs the Gemini key: without it the chat
answers with a plain message ("Chat needs a Gemini API key…") plus,
for a token question, the engine-rendered verdict and decision card —
never the old FAQ. Leave the optional server variables
(`GUARDIAN_STATE_DIR`, `GUARDIAN_POLICY_PATH`,
`GUARDIAN_ANALYSIS_CONFIG`) commented out: the code now treats an
empty value as unset (so `GUARDIAN_STATE_DIR=""` no longer breaks
its defaults), but the commented-out form keeps the file an
explicit record of the operator's choices.
The app does **not** load `.env` by itself — source it before every
command:

```bash
set -a; source .env; set +a
```

Create a devnet keypair (outside the repo) and fund it, so decisions
can be anchored on devnet:

```bash
node scripts/new-devnet-keypair.js
# prints the public key; fund it at https://faucet.solana.com
# then set DEVNET_KEYPAIR_PATH in .env to the printed path
```

Run one radar cycle (from the repo root — the radar writes `state/`
under the working directory):

```bash
set -a; source .env; set +a
npm run radar
```

First radar cycle takes ~8-10 min on a Demo key (the Demo transport
paces at 1 call per 6s) and ~4 min on an Analyst key.

With a Demo key every decision shows Not enough data (holder data
missing). The full allow/block flow needs an Analyst key.

You should see a table of scored tokens, then:

```
Snapshot: state/intelligence.json
History: state/history/... (cycle radar-..., committed)
```

Start the chat backend (a second terminal, same repo root):

```bash
set -a; source .env; set +a
node dist/src/server/main.js
# Guardian backend listening on 127.0.0.1:3100 (engine: llm (...), demo mode: off)
```

Open <http://127.0.0.1:3100/chat> and ask about any token from the
radar table, for example:

> Is BB84 safe for the Balanced preset?

The answer comes with the Guardian's decision card: verdict, reasons,
the Jupiter quote, and — when the devnet wallet is funded — a link to
the decision memo on Solana Explorer. Without a funded devnet keypair
the card reads **"devnet proof pending"** instead of a link.

Total time for the Quickstart above (fresh clone to first decision
card): about **10 minutes** on an Analyst key, measured 2026-12-05 —
clone ~1s, `npm install` ~4s, `npm run build` ~19s, first radar cycle
~4m10s (the slow part: ~80 CoinGecko calls), server start + first
chat question ~10s. On a Demo key the first cycle takes longer —
about **8m16s** for the cycle alone (measured 2026-12-05, keyless
public base, 83 calls), because the Demo transport paces at 1 call
per 6s, so a full Quickstart on Demo is about **9 minutes**. Later
radar cycles are similar; the cycle time is dominated by CoinGecko
response times (Analyst) or by the Demo pacing (Demo).

## Getting free keys

- **CoinGecko API key — required for the radar.** Two plans work:
  - **Analyst / Pro** (full data). The hackathon gives free Analyst
    API access — claim it from the Long Tail listing on Superteam
    Earn before 13 Dec 2026. Set `COINGECKO_API_KEY` to the key and
    `COINGECKO_API_TIER=pro` (or leave the tier unset — it
    auto-detects).
  - **Demo** (free, limited data). Get one free from the
    [CoinGecko API dashboard](https://www.coingecko.com/en/api). Set
    `COINGECKO_API_KEY` to the key and `COINGECKO_API_TIER=demo`.
    With no key at all, set only `COINGECKO_API_TIER=demo` and the
    radar runs against the public base without a key — discovery
    works, the per-token endpoints are skipped, and scoring is
    light. See the Demo vs Analyst table in
    [How CoinGecko API is used](#how-coingecko-api-is-used).
- **Gemini key — required for the chat-decision flow.** Free from
  [Google AI Studio](https://aistudio.google.com/). Set `CHAT_API_KEY`
  (and leave `CHAT_MODEL=gemini-3.1-flash-lite`, the default). Without
  it the server still starts, but the chat answers with a plain
  message ("Chat needs a Gemini API key (free at Google AI Studio).
  See README > Getting free keys.") — and, for a token question, the
  engine-rendered verdict + decision card under it. It never answers
  with the old rule-based FAQ, and the model explanation needs the
  key.
- **Devnet keypair + SOL — free.** Create one outside the repo with
  `node scripts/new-devnet-keypair.js` (or with the Solana CLI:
  `solana-keygen new --no-bip39-passphrase --outfile ~/.config/long-tail/devnet-keypair.json`).
  Fund it at [faucet.solana.com](https://faucet.solana.com)
  (paste the public key, claim SOL). One memo costs ~5,000 lamports,
  so even a small claim covers ~1,000,000 memos. This keypair is
  devnet-only and worthless on mainnet — never use a mainnet keypair
  here.

## How CoinGecko API is used

Data by CoinGecko API. Every endpoint call below was checked on 5 Dec
against CoinGecko's recommended agent skill (`coingecko/skills`) and the
live API docs; see [docs/api-audit.md](docs/api-audit.md).

Every market number in the product comes from
the CoinGecko API; on-chain reads (mint/freeze authority, pool
accounts) come from Solana RPC, never from a third-party market API.

| Endpoint | Feeds | Calls per 15-min cycle | Demo |
|---|---|---|---|
| `GET /onchain/networks/solana/trending_pools` | Discovery: today's trending Solana pools | 1 | OK |
| `GET /onchain/networks/solana/new_pools` | Discovery: newest Solana pools (pages 1–5) | up to 5 | OK |
| `GET /onchain/networks/solana/tokens/{mint}` | Token info: price, market cap, launchpad | 1 per scored token | Needs a Demo key |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | Token pools: which pool is primary | 1 per scored token | Needs a Demo key |
| `GET /onchain/networks/solana/tokens/{mint}/top_holders` | **Safety**: holder concentration (top-1 / top-10); asks for 20 so the true top 10 without the pool is logged as a shadow metric | 1 per scored token | Analyst-only |
| `GET /onchain/networks/solana/tokens/{mint}/holders_chart` | **Opportunity**: holder growth over 7 days | 1 per scored token | Analyst-only |
| `GET /onchain/networks/solana/pools/{pool}/trades` | **Opportunity**: latest trades (volume, tx trend, buy/sell ratio, unique buyers) | 1 per scored token | Needs a Demo key |
| `GET /onchain/networks/solana/pools/{pool}/trades/range` | **Safety**: early-buyer concentration (first 5 min) + early price range | 1 per scored token (pool < 10 min old) | Analyst-only |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/{day\|hour\|minute}` | Price history + **outcome checks** (15-min candles, limit 100) | 1 per scored token (day) + 2–3 per flag when an outcome checkpoint is due | Needs a Demo key |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5` | **Backtest data**: 5-min candles for every flagged pool, 1 h before the first flag to 24 h after the last (`state/flag-candles`), and the Strategy chart | up to 30 (hourly while a flag is under 6 h old, then every 3 h, one final read) | Needs a Demo key |
| `GET /onchain/networks/solana/pools/{pool}` | **Strategy**: the 30-minute re-check (price, `reserve_in_usd`, `transactions.m30` buys vs sells) | 1–2 per flagged token | Needs a Demo key |
| `GET /onchain/networks/solana/tokens/{mint}/top_traders` | **Strategy context**: how many top traders still hold and how much cheaper they bought (bots over 1,500 trades left out; no "smart money" label) | up to 8, hourly per waiting token | Analyst-only |
| `GET /onchain/networks/solana/tokens/{mint}/info` | **Context** in the token drawer: GT score and its five parts, holder count and top-10 share, developer holding and developer wallet (launches per wallet are counted over Guardian's own last 48 h of reads), mint / freeze authority, honeypot flag, socials. Display only, not a scoring input under p2-v2 | up to 12 (trending first, then this cycle's flags; cached 1 h per token) | Needs a Demo key |
| `GET /onchain/networks/solana/trending_pools?duration=5m` | **Context**: "Hot 5m" badge, the tokens rising fastest in the last 5 minutes | 1 | Needs a Demo key |
| `GET /onchain/wallets/{address}/balances?networks=solana` | **My wallet** (site, through the bridge): the pasted wallet's tokens, read only | 1 per wallet read, on demand | Bridge key |
| `GET /onchain/networks/solana/tokens/multi/{mints}` | **My wallet**: MC and logo for up to 12 held tokens | 1 per wallet read, on demand | Bridge key |
| `GET /onchain/networks/solana/wallets/{address}/trades?token={mint}` | **Open position sheet**: invested / sold, buys / sells and PNL for one token in a real wallet | 1 per tapped token, on demand | Bridge key |
| `GET /key` | Quota guard: plan, monthly credit, calls used | 1 | Analyst-only |
| `GET /ping` | Connectivity + credential check at startup | 1 per run | OK |

**Ask tab, any Solana token (on demand, through the bridge).** A token
Guardian's radar never picked up is read live from CoinGecko at
question time, never from Guardian's stored data alone:
`search/pools` (name or ticker), `tokens/{mint}?include=top_pools`,
`tokens/{mint}/info`, `top_holders`, `holders_chart`, `top_traders`,
`trending_pools`, `pools/{pool}`, `pools/{pool}/ohlcv/hour`,
`pools/{pool}/trades` (plus `tokens/{mint}/pools` when the token page
names no pool). A read that fails is asked once more before the card
says "not available". Guardian then runs its own locked radar rules
(p3-v1 Safety screen, Upside, presets) on those answers in the Worker
(`worker/shield.mjs`, checked against the engine on 600 inputs by
`tests/worker-shield.test.ts`), so the card shows Entry OK / Wait /
Avoid, or Not enough data only when under half of the checks could
run. Read only: nothing is logged and no trade is made. About 11
calls a question. **Deep research** adds `pools/{pool}/ohlcv/day?limit=30`
(30-day high, 7d and 30d) and `/coins/{id}` (all-time high, when
CoinGecko lists the token as a coin): about 13 calls, capped at 100 a day.

Token logos, the 5m / 1h / 24h price change and last hour's buyers
vs sellers come from fields the discovery and pool answers already
carry (`image_url`, `price_change_percentage`, `transactions`), so
they cost no extra calls. Logos load only from CoinGecko and
GeckoTerminal hosts. `scripts/api-probe.ts` (workflow "CoinGecko API
probe") checks 21 endpoints with the repo key in one run and prints
each status and field list, never the key.

Measured 2026-12-05 on the Analyst key (500,000 credits/month):
**~84 calls per 15-min cycle before the token-info context, at most
~97 with it (usually fewer: each token is cached for an hour), about
48–56% of quota.** A quota guard slows the cycle above 70% of the monthly
credit and hard-stops it at 80%.

**Demo vs Analyst.** The "Demo" column above is what a free Demo key
(or the keyless public base) can do. "OK" means verified live
2026-12-05 on the public base without a key. "Needs a Demo key"
means the endpoint is on the Demo plan (per CoinGecko's plan docs)
but requires a key — it returned 401 without one, so it could not be
verified keyless; with a real Demo key it works. "Analyst-only"
means the endpoint is not on the Demo plan at all (per CoinGecko's
plan docs, and verified: 401 without a key) — the radar skips it,
records the data as missing, and lowers **confidence, never Safety**
(the locked rule: unavailable data is not danger). Rows and flags
carry `scoring: light` when a promotion fetch failed, `full` when
all of them succeeded. The radar never exits on one rejected
endpoint; it only fails when `/ping` fails on both bases. On Demo
the transport paces at 1 call per 6s (10/min, under the Demo
30/min limit) and the quota guard counts against the Demo plan's
10,000 credits/month. `top_traders` is Analyst-only; in the scheduled cycle it feeds only the
Strategy context line, never a score or a verdict. The legacy rebalancer agent
(`npm start`) uses only free Demo endpoints (`GET /simple/price`,
`GET /coins/markets`) and runs without any key.

### Why the CoinGecko API

Guardian is built on what the CoinGecko onchain (GeckoTerminal) API
returns, and each plan unlocks concrete checks. Plan access below is
from CoinGecko's endpoint overview (docs.coingecko.com, read
2026-12-05); every endpoint was also called live with our Analyst
key the same day (`scripts/api-probe.ts`, 21 of 21 answered).

| Plan | What Guardian can do with it |
|---|---|
| **Demo (free key)** | The radar itself: trending and new Solana pools, price, liquidity, volume, launchpad progress, the last hour's buyers vs sellers, 5m / 1h / 24h change, token logos, and the CoinGecko check (GT score, mint and freeze authority, developer holding, honeypot flag, socials). Pool trades and pool candles for outcome checks. The collector runs every 6 hours to stay inside the free credits. |
| **Analyst and up** | Who holds the token: top holders (concentration, a Safety input), the 7-day holder chart (holder growth, an Opportunity input), early trades by time range (early-buyer concentration), top traders, megafilter and onchain categories. With these, fewer tokens end at "Not enough data". |

Why it matters for a safety tool: one source covers discovery,
market data and holder data for the same pool, so a decision is
never stitched together from mismatched feeds (the same-pool rule).
CoinGecko states its data is aggregated across hundreds of
exchanges, with 10+ years of history (coingecko.com/en/api). The
Settings page shows, for today's radar, how many tokens each kind of
check actually ran on. Data by CoinGecko API.

## How Solana is used

- **Mainnet RPC reads (read-only, never a transaction).** The radar
  reads token mint accounts (mint authority, freeze authority) and DEX
  pool accounts (LP authority, vaults, LP supply) from mainnet via
  `SOLANA_MAINNET_RPC_URL` (default: the public mainnet endpoint).
  These feed the Safety score; missing data lowers confidence, never
  the score.
- **Bundle check (investigator `inv2`).** For tokens whose top 10 hold
  10% to 30%, `getSignaturesForAddress` and `getParsedTransaction` find the
  wallet that first sent SOL to each of the top 20 holders, so wallets run
  by one owner count as one holder. Read-only, cached per wallet.
- **Token-2022 trap scan `t22-v1`.** Every collector run reads every
  radar mint with `getMultipleAccounts` (jsonParsed, read-only). For a
  Token-2022 mint it reads the extensions: a permanent delegate,
  non-transferable, frozen-by-default accounts, a pause authority or a
  transfer hook program is a hard danger (Avoid in every preset); a
  transfer fee is flagged with its rate and the wallet that can change
  it. An unreadable mint or extension list is "not checked", never a
  danger. Locked on devnet before it applies; the same read over the
  flag log is the backtest comparison (`snapshot/token2022.json`). The
  Scoreboard's recorded flags keep the locked radar rules until a later
  radar version adopts this scan.
- **Exit check `xc1`: can you get out?** For the tokens Guardian shows
  first, every collector run asks Jupiter for taker-less, quote-only
  sells of the token into SOL at $100, $1,000 and $10,000
  (`config/exit-check.json`). No route for $100 is a honeypot-style
  danger; losing more than 25% at $1,000 is a thin exit. The rules were
  locked on devnet before the first result. Test mode: the result is
  shown beside the verdict and fills the "honeypot flag" gap, but does
  not change any preset verdict yet.
- **Jupiter quote-only at decision time.** Each decision takes one
  taker-less `GET /swap/v2/order` (SOL → token, preset size) and
  validates it with the quote-only validator (router in
  `{metis, dflow, okx}`, `gasless === false`, `outAmount` a
  non-negative integer string). The response carries
  `transaction: null`; the code never calls `/execute`, never builds
  a swap, never signs one. Preset sizes and price-impact limits:

  | Preset | Size | Price-impact limit |
  |---|---|---|
  | Safe | 0.25 SOL | 1% |
  | Balanced | 0.5 SOL | 2% |
  | Degen | 1 SOL | 5% |

  A decision is **allow** only if the token passes its preset, has no
  danger signal, has both scores, has a live Jupiter quote, and the
  quote's |price impact| is below the preset's limit. Anything else
  is **block**, with every reason spelled out. Jupiter is mainnet-only
  (no devnet support), but the quote is read-only — no funds move.
- **Devnet memo (Proof of Decision).** Every decision record is
  hashed with SHA-256 over its canonical JSON and the hash is written
  to Solana devnet as a single Memo instruction:
  `guardian-decision <sha256>`. Memo program:
  `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`. One instruction,
  ~5,000 lamports, no transfer. The record is `pending` until its
  memo is confirmed on devnet, then `anchored`.
- **Hourly flag-log anchor.** Once an hour the head of the flag log's
  hash chain is anchored the same way:
  `guardian-flag-anchor <tipHash>`. Anyone can verify the log was not
  rewritten: recompute the chain from `state/flags/` and compare its
  head with the memo on Explorer.
- **How anyone can verify a decision.** Take the record from
  `state/decision-records/<UTC date>.jsonl`, recompute
  `sha256(canonical JSON)` of the record (without the `recordHash`,
  `proofStatus`, and `memoTx` fields), and compare it with the memo
  text of the transaction linked from the decision card. If they match,
  the decision on chain is exactly the decision the Guardian computed.
- **Our public devnet wallet:**
  `J7Nu5SMCzGKG1FaqswKpxQ1DNzjWqQCXnhyXpq8YMuBG`
  (devnet-only, funded by the owner via faucet.solana.com, 5 SOL on
  2026-12-05). Verified proofs from the live run:

  | Proof | Transaction (devnet) |
  |---|---|
  | BB84, Balanced, **allow** | [3dnHtJSk…](https://explorer.solana.com/tx/3dnHtJSkL4DHCPHjKRvtjGXmR6N2nswCVevNT4JRp114P3WRPaE4ebLDPwNHVwaA4BhcT1NSFjXSwgFxs7jN12Sc?cluster=devnet) |
  | BB84, Safe, **block** (Safety 80 < 85) | [2PJbmMD7…](https://explorer.solana.com/tx/2PJbmMD7SA4B9yzJhfgPLM1CoJX3GFHj9EftKYcxF4sA3X6KStipWdkptkoMuqNt8ZhmECFwHoaZjkbvRAriT8MB?cluster=devnet) |
  | Flag-log anchor, tip `551c97d1…` | [4GVmjgGh…](https://explorer.solana.com/tx/4GVmjgGh4QcBjASEdMFSexAZmaKmZ8q9qwAznkyuh2vbS9A2tAxyLEVMZGLuL58KmaDESAhYuK4BfpVXKVrV15AN?cluster=devnet) |

## How we measure

The radar and the measurement rules are locked (`config/radar.json`,
version `p3-v1`: the `p2-v2` thresholds below plus a Safety screen
that only caps or lowers Safety, see its changelog; `d1-v2` for the
decision limits). A rule changes only as a new version with a
changelog and a backtest comparison; flags keep the version they were
written under.

| Preset | Opportunity ≥ | Safety ≥ | Simulated size | Take profit | Stop loss | Timeout |
|---|---|---|---|---|---|---|
| Safe | 70 | 85 | 0.25 SOL | +60% | −20% | 24h |
| Balanced | 60 | 70 | 0.5 SOL | +100% | −30% | 24h |
| Degen | 50 | 50 | 1 SOL | +200% | −50% | 24h |

- **RUN**: price reaches **2×** the flag price within **24h**, with
  pool liquidity staying ≥ **$10,000**.
- **LEAD TIME**: time from the flag to the first price ≥ **1.5×** the
  flag price. A flag only counts as "caught early" if it fired before
  the run.
- **late**: the token already rose ≥ **50%** in the **1 hour before**
  the flag — a late flag, not an early catch.
- **RUG**: within **6h** after a flag (or a block), price falls ≥
  **80%** OR liquidity falls ≥ **70%**. A block that later rugs is a
  "rug avoided"; a block that later runs is a "false block".
- **Outcome checks**: each flag is checked at **+1/+3/+6/+12/+24h**
  (not every 15 minutes — one 15-min OHLCV call already covers 25h).
  A confirmed RUG stops further checks; a RUN keeps being checked
  until +24h so the peak is final.
- **Baselines**: every metric is compared against a random baseline
  and a CoinGecko-trending baseline, so a score is never reported
  without knowing what "doing nothing" would have scored.
- **Confidence**: Safety and Opportunity are always shown with their
  confidence. Below 50% the token is labelled **"Low confidence ·
  not enough data"**. Metrics are split per confidence group
  (<50% vs ≥50%), and per scoring depth (full vs light).
- **Same-pool price rule**: price, liquidity and volume are always read
  from ONE pool — the primary pool (largest reserve among live pools;
  a graduated bonding curve with $0 reserve is never primary). The
  token-endpoint price is kept only for audit; if the two prices differ
  by more than 2× the row is flagged "price source mismatch" and
  confidence is lowered (never Safety).
- **Low-confidence guard (d1-v2)**: when Safety or Opportunity
  confidence is below 50%, the decision is **Not enough data** —
  never an allow — and the card lists what was not checked. A
  measured danger still blocks.
- **Demo key**: with a Demo key every decision shows Not enough data
  (holder data missing). The full allow/block flow needs an Analyst key.
- **Small samples**: when N < 30 the UI shows **"Collecting data ·
  N=…"** and no percentage. No number is typed by hand.
- **Radar p4 (in test, now `p4-v2`)**: a new versioned config from our own radar
  audit runs beside the locked one and changes none of its flags. It
  takes candidates from Guardian's own list, never flags below 50%
  confidence, adds holder, developer and launch (sniper and bundle)
  checks, and gives each preset its own kind of token. A 4-stage
  new-pair filter (alive, safe, organic, ranked) feeds it pairs under
  24h old and logs the pairs each stage drops next to the ones it keeps,
  so each stage has to show it catches more rugs. Its rules hash
  is anchored on devnet before it writes a flag, and it is compared
  with GeckoTerminal trending after costs. The audit also found an
  ordering regression in the locked flag step, recorded in the
  changelog. `p4-v2` drops the filter's holder-growth gate: the funnel's
  own log showed it could only measure older pools, so it dropped those
  and waved young ones through as "not checked" (side-by-side table in
  the doc). The New pairs tab groups pairs as **New**, **Near-bond**
  (70%+ along the launchpad curve) and **Migrated**, and each row says
  what the filter did with it in its latest cycle. Method:
  [docs/radar-p4.md](docs/radar-p4.md).

### Scoreboard (rules `sb2`)

The landing page answers one question: if you had put **$100** in each
token at the price Guardian saw, and sold **6 hours** later on the same
pool with **3%** trading cost, what would you have now? Rules live in
`config/scoreboard.json` and are anchored on devnet before their
numbers are shown (memo `guardian-scoreboard-rules|<version>:<sha256>`).

| Group | Who is in it | Entry |
|---|---|---|
| Guardian allowed | first radar flag with Safety **and** Opportunity confidence both ≥ 50 (a missing confidence never passes) | that flag |
| Not enough data | flagged, but every flag was under 50% confidence, so Guardian answered Not enough data | first flag |
| Guardian refused | scored, never flagged by that preset within 24h | first scored row |
| Buy everything | every token Guardian scored | first full sighting |
| Random picks | 1,000 seeded draws of the same size as "allowed" | first full sighting |
| CoinGecko trending | every GeckoTerminal trending token | first sighting |

- **RUG** on the Scoreboard: the pool's low reaches 20% of the entry
  within 6h. Rug rates carry a Wilson 95% interval, returns a bootstrap
  95% interval.
- Under **30** finished trades the verdict reads **"Too early to call: k
  of 30"**. Guardian claims to beat a baseline only when the intervals
  do not overlap.
- **Each call, at the flag and after**: up to 8 cards per preset show the
  scores Guardian saw at the flag, the 6h result after costs and the
  latest 15-min close we hold, for allowed and Not enough data flags
  alike, so a judge can check calls one by one.
- **Changelog**: `sb1` (5 Dec) counted every first flag as allowed,
  including flags under 50% confidence that d1-v2 answers Not enough
  data. `sb2` splits them; trade, cost, rug and baseline rules are
  unchanged. The sb1 group is still computed on the same trades and
  shown under the table, and `config/scoreboard-sb1.json` keeps the
  sb1 rules byte for byte so its devnet memo still verifies.
  Side-by-side on the same trades: [docs/scoreboard-sb2.md](docs/scoreboard-sb2.md).

### Backtest results

Measured 2026-12-05 ~14:35 WIB with `npm run backtest` (reproducible:
it reads `state/flags`, `state/outcomes`, `state/universe` and
verifies the flag hash chain first — chain PASS, 98 flag rows).
Window 01:25–14:10 WIB, 6,347 universe rows, 472 outcome rows.
Latest outcomes: RUN 3 · RUG 13 · PENDING 76 · EXPIRED 0.
Outcome checker **v3** on all 92 rows used (the v2 rows are
archived in `state/outcomes-archive-v2/`).
N < 30 shows "Collecting data" and no percentage, per the locked
rule. Light scoring: 0 flags in the live log (Analyst = full).

| Preset | N flags | N resolved | Precision (RUN rate) | Median lead | Late | RUGs avoided | False blocks |
|---|---|---|---|---|---|---|---|
| Safe | 10 | 3 | Collecting data · N=10 | 95 min (1 RUN) | 0 | 0 | 0 |
| Balanced | 23 | 3 | Collecting data · N=23 | 95 min (1 RUN) | 0 | 0 | 0 |
| Degen | 64 | 10 | 10.0% | 95 min (1 RUN) | 0 | 0 | 0 |

Recall: 36 universe RUNs (2x in 24h), 2 flagged before the
crossing — 5.6%. Random baseline 1.0% (n=98,
seeded); CoinGecko trending baseline Collecting data · N=29.

**RUG audit (2026-12-05, checker v1 → v2):** the v1 backtest
reported 12 RUGs and 20.0% Degen precision. Auditing each RUG
against re-fetched pool data showed 5 were artifacts — the checker
had followed a migration to a different pool and compared prices
across the switch (Jesus, Organic ×2), or followed to a $0.68
dust pool while the flag pool still held $16k at the flag price
(P=NIS ×2) — and QEPE's RUG was real but mis-timestamped (+5 min
instead of +125 min, when the price actually fell; its liquidity
had already been confirmed low at the +3h check). After the fix
and re-computation (`npm run recompute-outcomes`, v1 rows archived):
8 RUGs, Degen precision 25.0%.

**RUN audit (2026-12-05, checker v2 → v3):** the v2 backtest
reported 5 RUNs and 25.0% Degen precision, with a 4611.4x peak on
VIDA (lead 5 min). Auditing each RUN against re-fetched pool data
showed VIDA was an artifact — the flag paired a bonding-curve
price ($0.00000606) with the post-migration Raydium pool ($0.0272
before the flag); the token is +2.6% on that pool since the flag,
it never ran. The v2 continuity guard only fired on a pool switch
+ a drop, never on a jump, never when the checker used the flag's
pool directly. v3 verifies the flag price against the pool's traded
range in the bucket containing the flag (more than 2x outside it
means a different pool), and on a switch also refuses a first
candle opening far above the flag price. After the fix and
re-computation (v2 rows archived): 3 RUNs (SQI only, peak 2.2x,
lead 95 min), Degen precision 10.0%. SQI's RUN is real — its flag
price is within 7% of its pool's price in the flag bucket, and it
rose gradually to 2.2x over 170 min. Caught early is now 3 rows
(SQI safe/balanced/degen), all-time, newest first in the Chat hero.

Low-confidence Degen flags that later RUGged: 9 — wind, FLOBSTR,
QEPE (+125 min), GTAVI, P=NIS (+5 min), ROSES (+5 min), CASSIE
(+5 min), bro (+5 min), VALUABLE (+20 min). All 9 had Safety or Opportunity confidence
below 50: under d1-v2 the chat refuses these as "Not enough data"
instead of allowing them. The claim holds on the verified real RUGs;
the 3 removed cases were artifacts of the same thin-data problem
the guard addresses.

BB84: flagged 01:25 WIB (Balanced + Degen; Safe blocked), Safety
80 (conf 50), Opportunity 70.8 (conf 75), outcome PENDING, peak
1.1x, late=false. "Caught early" not established — the +24h
window closes ~01:25 WIB 6 Dec.

Quota: 5,521 / 500,000 credits used this month (1.1%). Projected
monthly 47.3% at the measured flag rate (184.5/day) and 45.4% at
the 160/day design figure — both under the 70% cap.

## Guardian Watch (exit alerts before the rug)

Once you hold a token, Guardian Watch checks it every 15 minutes for
seven rug signs (liquidity pulled, developer selling, top holders
dumping, sell pressure, price crash, a safety flip, holders leaving),
all from the CoinGecko onchain API. When it's time to get out it sends
your own Telegram bot the reasons and a Jupiter quote-only exit price
(nothing is traded). It watches the radar's public demo bag, tokens you
hand over after a buy, and optionally a read-only wallet. The rules
are locked (w1, sha256 anchored on devnet with the log tip) and tested
on every token the radar flagged: caught rate, false alarms, Wilson 95%
intervals. Full method and setup: [docs/guardian-watch.md](docs/guardian-watch.md).

## Data collector (keeps the radar running without a laptop)

`.github/workflows/collect.yml` runs on GitHub Actions every 15
minutes (free for public repos). Each run restores the radar state
from the `guardian-data` branch, runs one radar cycle and the outcome
checker under the 70% CoinGecko quota guard, appends to the same
hash-chained flag log, exports the judge Snapshot, and commits both
back to `guardian-data` (never to `main`, never a force-push).

The repo owner adds the keys as repository secrets (Settings →
Secrets and variables → Actions); they never appear in the code or
the logs:

| Name | Kind | Needed |
|---|---|---|
| `COINGECKO_API_KEY` | secret | yes |
| `COINGECKO_API_TIER` | variable (`pro` or `demo`) | recommended |
| `DEVNET_KEYPAIR_JSON` | secret, devnet keypair only | optional (hourly devnet anchor) |
| `CHAT_API_KEY` | secret (Gemini key, free tier) | optional (short AI explanations on the public page; at most 8 new calls per run, each reused for an hour) |
| `SOLANA_MAINNET_RPC_URL` | secret | optional (read-only checks; a public RPC is used otherwise) |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | secrets | optional (Guardian Watch alerts to your own bot) |
| `WATCH_WALLET` | secret | optional (a wallet for Guardian Watch, read-only) |

Details and the one-time seed step: [docs/data-collector.md](docs/data-collector.md).

## Safety & keys

The public page never holds a key. Its optional live parts go through a
small Cloudflare Worker ([docs/public-demo-bridge.md](docs/public-demo-bridge.md))
that keeps `COINGECKO_API_KEY` and `CHAT_API_KEY` as Worker secrets, allows only
the Solana onchain endpoints Guardian uses, caches each answer 60 s, limits
each IP, and stops live CoinGecko reads at 80% of the monthly credit
(heavy endpoints at 70%). If the Worker is down, the page answers from the
saved snapshot. `scripts/check-no-secrets.sh` runs before every deploy.

- Keys live only in `.env` (gitignored) and are sent only as headers
  to their own service — CoinGecko as `x-cg-pro-api-key` (Analyst)
  or `x-cg-demo-api-key` (Demo), Gemini as `Authorization`, Jupiter
  as `x-api-key` when set. They are never in client code, never in
  the repo, never printed or logged, and never in a URL query string.
- The devnet keypair is a **file outside the repo**
  (`DEVNET_KEYPAIR_PATH`); it is never committed and its secret is
  never displayed. It is devnet-only and worthless on mainnet.
- A pre-push key check runs before every push
  (`scripts/check-no-secrets.sh`, wired into `scripts/pre-commit.sh`):
  it scans the working tree for secret patterns (keys, tokens, PEM
  headers) and refuses any `.env` file in the tree at all — the live
  `.env` is never committed and lives only on the operator's machine.
- No mainnet transactions, ever. Jupiter is quote-only. The only
  transactions the Guardian makes are devnet memos (~5,000 lamports,
  no transfer).
- The model never scores, authorizes, or signs anything. Decisions
  are engine-computed; the chat only explains them.

## Disclaimer

Simulation only. Guardian AI is a hackathon demo: it scores tokens,
explains them, and anchors its decisions on devnet. It is **not
financial advice**, it never trades with real funds, and past flags
are not a promise of future results. Do your own research before
buying any token.

## Screenshots

These show the previous dashboard (5 Dec 2026, real data). They will be replaced with the rebuilt dashboard once the collector has fresh data. Desktop 1280×800, phone 375×800.

### Chat — decision card

![Chat with a Guardian decision card (desktop)](docs/screenshots/chat-desktop.png)

![Chat with a Guardian decision card (phone)](docs/screenshots/chat-phone.png)

### Radar — trending + new pools

![Token Radar (desktop)](docs/screenshots/radar-desktop.png)

![Token Radar (phone)](docs/screenshots/radar-phone.png)

### Strategy — presets + backtest + 24h replay

![Strategy (desktop)](docs/screenshots/strategy-desktop.png)

![Strategy (phone)](docs/screenshots/strategy-phone.png)

---

Built for the **Long Tail hackathon** (CoinGecko API × Superteam),
**AI Agents track**. Submission deadline: 16 Dec 2026 06:59 WIB.
Price and on-chain data by [CoinGecko API](https://docs.coingecko.com/)
— shown as "Data by CoinGecko API" in the product. Swaps quoted by
[Jupiter](https://jup.ag/). Chain: Solana (mainnet reads, devnet proof).
