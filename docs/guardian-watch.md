# Guardian Watch: get out before the rug

Guardian's radar tells you why a token is dangerous **before** you buy.
Guardian Watch is the other half: once you hold a token, it checks it
every 15 minutes and messages you on Telegram when it is time to get
out, with the reasons and a real exit quote.

It is the **Exit** step of the Find → Enter → Exit flow:
Radar finds the token, Strategy picks the entry, Watch guards the exit.

## What it watches

| List | Where it comes from | Public? |
|---|---|---|
| Demo bag | The newest tokens the radar flagged (last 24 h, up to 6). This is what a trader following Guardian would hold. | Yes: `snapshot/watch.json` and the Wallet screen |
| Bought | Tokens you hand over after a buy: the Strategy screen's **Watch after buying** link, `/watch <token>` to your bot, or `npm run watch -- --add <token> --usd 250` locally | No |
| Wallet | The SPL tokens in `WATCH_WALLET` (read-only; up to 6, worth at least $1) | No |
| Your list | Tokens you add with **Watch** on the Radar (up to 20). Kept in your browser only (`localStorage` key `guardian.watch.v1`, shared with the Radar) and checked against Guardian's 15-min radar data with the w1 price and liquidity rules while Guardian is open. **Send to my bot** moves one to the full 24/7 watch. | No (browser only) |

The private lists never go to the data branch, the snapshot or the
Actions log (the log prints counts only). In GitHub Actions they are
kept in the Actions cache, encrypted (AES-256, key derived from your
`TELEGRAM_BOT_TOKEN`).

## The seven signals (rules w1)

All numbers come from the CoinGecko onchain API (Analyst plan) on the
token's primary pool, the one with the largest live reserve.

| Signal | WARN | EXIT | Source |
|---|---|---|---|
| Liquidity pulled | price-adjusted liquidity < 0.85 of its 6 h peak | < 0.70 | `/tokens/{mint}/pools` |
| Developer selling | dev wallet sold ≥ $100 since the last check | ≥ $1,000, or dev holding −2 points | `/pools/{pool}/trades` + `/tokens/{mint}/info` |
| Top holders dumping | one top-10 holder sold ≥ $1,000, or top-10 share −5 points while price falls | two or more top-10 holders sold ≥ $1,000 each | `/pools/{pool}/trades` + `/tokens/{mint}/top_holders` |
| Sell pressure | sells ≥ 3× buys and ≥ $2,000 in 15 min | — | `/pools/{pool}/trades` |
| Price crash | −15% in 15 min | −25% in 5 min, or −45% in 1 h | `/tokens/{mint}/pools` |
| Safety flip | — | honeypot, or a freeze/mint authority set after the watch started | `/tokens/{mint}/info` |
| Holders leaving | holder count −5% in about an hour | — | `/tokens/{mint}/info` |

Two different warnings at once count as EXIT. "Price-adjusted" means
liquidity is compared with what the price move alone explains (in a
constant-product pool, liquidity in USD moves with √price), so a normal
dip is not mistaken for liquidity being pulled.

You get a message only when the level goes **up** (HOLD → WARN → EXIT),
or at EXIT when a new reason appears. No "all clear" spam. Each alert
carries a Jupiter **quote-only** exit price for your position (selling
to USDC): nothing is ever traded.

When a source has no data the check says so ("Not checked: dev,
holders"), and with no price and no liquidity the level is NO_DATA,
never HOLD.

## Methodology (how we know it works)

1. **Rules first, test second.** `config/watch.json` (w1) was committed
   before any replay ran. Its sha256 is stored on every log row and
   anchored on Solana devnet with the log tip, so a rule can't be changed
   after the fact without it showing. A change ships as w2 with a
   changelog line.
2. **Ground truth.** A price rug = the pool's low reaches 20% of the buy
   price within 6 h of the radar flag (the price leg of the radar's own
   RUG rule).
3. **Metrics.**
   - Caught = EXIT fired at a check before that point.
   - False alarm = EXIT fired on a token that never rugged.
   - Both carry a Wilson 95% interval and the real N. With fewer than 30
     rugs a check could warn on, the result reads "too early to call".
   - Also reported: median lead time, when the rugs happened (minutes
     after the flag), and how many exits cost a later 2×.
4. **Money, with costs.** $100 per token, bought at the first minute
   after the flag. Each way: price impact size/(liquidity/2 + size) from
   the flag's liquidity (constant-product estimate at later prices), a
   0.25% pool fee and a 0.1% network allowance. Compared with the same
   costs: sell on Watch's EXIT, hold 24 h, and a plain −30% stop-loss.
   This is the same cost model and reporting standard as Find and Entry.
5. **Stability.** The same rates are shown for the earlier half and the
   later half of the flags (by flag time). No parameter was tuned on
   either half; w1 was fixed before the first replay.
6. **Out of sample.** The live alerts logged from the day the rules hash
   is anchored on devnet are the true out-of-sample test.
7. **Honest limits.**
   - The replay can only test the price rules. The past has minute
     prices but no liquidity, holder or developer history, so the live
     watch has six more signals than the replay.
   - Rugs that are over before the first check are counted apart: no
     agent that checks every 15 min (or every 1 min locally) can warn
     on those.

Run it: `npm run watch:replay` (needs `COINGECKO_API_KEY`), or the
**Watch replay** workflow in GitHub Actions. It writes
`state/watch/replay.json`.

## Set up the Telegram alerts (you, once)

1. In Telegram, open **@BotFather**, send `/newbot` and pick a name. It
   gives you a bot token. Keep it to yourself: never paste it in a chat.
2. Send any message to your new bot, then open
   `https://api.telegram.org/bot<token>/getUpdates` in your browser and
   copy `chat.id`.
3. In GitHub: Settings → Secrets and variables → Actions → New
   repository secret:
   - `TELEGRAM_BOT_TOKEN`: the token
   - `TELEGRAM_CHAT_ID`: the chat id (the bot only obeys this chat)
   - `WATCH_WALLET` (optional): a wallet address to watch, read-only
4. Optional, for the hand-over link on the Wallet and Strategy screens:
   Variables → `GUARDIAN_BOT_USERNAME`, your bot's name without the `@`.
   It is public (it goes into `snapshot/watch.json`); the bot still
   obeys only your chat.

Bot commands: `/watch <token> [usd]`, `/unwatch <token>`, `/list`,
`/help`. The Strategy link is `https://t.me/<bot>?start=watch_<token>`
(or `watch_<token>_<usd>`).

## The Wallet screen

`src/dashboard/site/wallet.js` draws the Wallet tab from
`snapshot/watch.json`: the demo bag with each token's level, reasons,
"Not checked" list and quote-only exit price; recent alerts; the replay
with its real N, 95% intervals and "too early to call" label; and the
devnet proof. The dashboard mounts it with
`window.GuardianWallet.mount(rootEl, get)`. Your bought tokens and your
wallet never appear there.

**Watch from the Radar.** The Radar's Watch button calls
`window.GuardianWallet.add({ mint, pool, symbol, preset, entryPrice, sizeUsd, addedAt })`
and `remove(mint)` (`isWatched(mint)` for the button state). Those tokens
are checked from Guardian's latest data, freshest first: the token
page's pool (`pages[mint].pool`, about every 10 min), the radar row and
its market windows (every 15 min), then the trending lists. Rules: the
w1 price rules (5-min and 1-hour windows from that data, else the
15-min drop between updates) and the price-adjusted liquidity rule. Developer, top-holder, sell-pressure, safety-flip and holder
signals need the collector, so the screen lists them as not checked and
offers the optional hand-over to your Telegram bot.

**Pop-up alerts.** When a watched token goes to WARN or EXIT, a small
alert pops up in the corner of any Guardian screen (above the bottom
menu on a phone): the token, the main reason, an **Exit quote** button
(Jupiter, quote only) and **Open Wallet**. EXIT stays until you close
it; WARN fades after 12 seconds. It checks `watch.json` every minute
(`window.GuardianWallet.startAlerts(get)`). In judge Snapshot mode,
where nothing new arrives, it shows the newest logged alert once per
visit, labelled "Logged alert", or, before any alert exists, a rug the
replay caught, labelled "From the replay (past data)". Telegram is
optional.

## Run it locally

```
npm run build
npm run watch -- --dry                 # one check, nothing sent
npm run watch -- --loop 60             # check every minute
npm run watch -- --add <token> --usd 250
npm run watch:export                   # writes snapshot/watch.json
```

Rules w1 · a screening signal, not a guarantee · Data by CoinGecko API.
