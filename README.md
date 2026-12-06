# Topiary

A token dealer on Hedera that an AI agent runs.

One pool account holds HBAR and a few tokens. The agent shapes a **price curve** for each token (fees, center, flat zone, depth) and a **band** that says how far the price can move before it must decide again. It publishes that decision as a **quote sheet** on a Hedera Consensus Service topic. Anybody (a person on the swap page, or another agent through three HTTP calls) can then swap against the pool on those curves, in one atomic Hedera transfer. The desk never refuses a trade because of its size: a large trade moves along the curve and pays more. The agent competes with SaucerSwap, and the page shows what SaucerSwap would give for the same trade. Other people can invest: they deposit HBAR and get shares of the pool, and they redeem shares for HBAR at the pool value of that moment. The agent hedges its inventory on SaucerSwap.

The model never signs anything. The pool account has two keys. The agent holds one. Fixed code (the guard) holds the other, and it signs only what a short list of rules permits.

Built for ETHGlobal Agentic Markets. Hedera testnet only. Live at **[topiary.sh.mr](https://topiary.sh.mr)**.

## Live on testnet

| What | ID |
| --- | --- |
| Pool account (key list: agent key + guard key) | [0.0.11749279](https://hashscan.io/testnet/account/0.0.11749279) |
| Quote sheet topic (HCS) | [0.0.11749281](https://hashscan.io/testnet/topic/0.0.11749281) |
| Pool share token `KSHARE` (fixed supply, no admin key, no supply key; its on-chain name keeps the first project name, Kiosk) | [0.0.11749283](https://hashscan.io/testnet/token/0.0.11749283) |

## How it works

```mermaid
flowchart LR
  subgraph Agent["Desk agent (Cloudflare Durable Object)"]
    L[Loop, each minute] -- price left a band --> S[Market snapshot]
    S --> M[Model shapes curves, bands, targets]
    S -. big price move .-> W[Web search for news]
    W -.-> M
    M --> C[Clamp to the guard bounds]
  end
  C -- quote sheet --> HCS[(HCS topic)]
  HCS -- mirror node --> UI[Swap page / other agents]
  UI -- quote, then signed swap --> G{Guard: fixed rules}
  G -- both pool keys sign --> H[Atomic transfer on Hedera]
  L -- hedge toward targets --> G
  G --> SS[SaucerSwap router]
```

**The loop** (`src/server.ts`, `tick`). Each minute the agent samples the reference prices (SaucerSwap testnet pools) and a risk signal (the same markets on SaucerSwap mainnet, for volatility). This costs no model call. The agent calls the model for a new sheet only when one of these is true:

- A reference price left the band that the model set in the last sheet (0.25% to 5%, for each token). So the model decides when it runs next: a wide band in a calm market saves calls, a narrow band keeps it close to a fast market.
- Users pushed a curve past half of its depth.
- The pool stock of an asset changed by more than 20% since the last sheet.
- The last sheet expired, or 60 minutes passed.

If nothing is true, the agent does one hedge trade toward its target weights. In a quiet market this is about 24 model calls a day.

**The decision** (`src/llm.ts`, `src/core/policy.ts`). The model gets a snapshot: prices, mainnet volatility and trend, inventory against targets, how far users pushed each curve, and what a trade of 10 and 100 HBAR costs on SaucerSwap and on the current curves. For each token it returns the fees on each side, the center skew, the flat zone, the depth on each side and the band. It also returns target weights and one or two sentences of reason. `toSheet()` clamps each value to the guard bounds. If the model is not available, a fixed rule decides and the sheet says so (`by: "rule"`). The fixed rule asks about 5 bps less than SaucerSwap, within the fee floor.

**News.** When a price moved more than 2% (or the mainnet trend more than 5%), the agent first runs a web search and gives the summary to the model, at most once each 30 minutes. News can only make the desk more careful: `cautious()` keeps the higher fees and the smaller flat zone, depth and band of the two decisions.

**The curve** (`src/core/desk.ts`, `curveG`). For each token:

- The center is the reference price, read fresh for each trade, moved by the skew (at most ±1%). Too much of a token: a lower center.
- In the **flat zone** (at most 25% of the inventory on each side), trades get the center price. This makes small and medium trades cheap.
- Past the flat zone the price follows constant product. The depth is a part of the stock that is left after the flat zone: the inventory where users buy, the spare HBAR where users sell. The curve gets infinitely steep where the stock ends, so the desk never runs out.
- The fees come on top of the curve price.
- The position on the curve starts at 0 with each sheet and moves with each trade.
- When the reference price leaves the band of the sheet, the flat zone switches off until the next sheet.

**The sheet** is one JSON message on the HCS topic, under 1024 bytes. The swap page reads it from the mirror node, not from the desk server. A sheet stops after 75 minutes. Without a live sheet the desk trades on wide safety curves (1% fee on each side, full depth, no flat zone), so a dead agent cannot leave a stale price.

**A swap** is one `TransferTransaction` with four lines: the user pays one asset, the pool pays the other. The executable price comes from the curve of the sheet, around the reference price read again at that moment. The user signs the exact amounts and pays the network fee. Then the guard checks the real transaction and both pool keys sign.

**Shares.** `KSHARE` has a fixed supply that the pool holds. Shares in circulation = supply − pool balance. For each deposit and each redemption the desk values the pool again (HBAR + tokens at the reference prices), so the share price is always fresh. Deposits and redemptions are in HBAR, with a 0.3% fee that stays in the pool. They need no live sheet: investors can leave when the agent is down.

**Hedging.** The pool gets HBAR from deposits. The agent buys and sells tokens on SaucerSwap V1 to reach the target weights of its sheet, one trade for each minute, each one checked by the guard.

## What the agent cannot do

The guard (`src/core/guard.ts`, about 200 lines, no network code) reads the transaction itself, not what the agent says about it. It signs only these:

| Transaction | Rules |
| --- | --- |
| Swap with a user | Exactly four transfer lines, two assets, one user, one side HBAR. The pool gives at most the fair amount on the curve, at a fresh reference price and the current position. Each fee is at least 10 bps, and a round trip costs at least 40 bps, whatever the sheet says. There is no size limit: the pool cannot give more stock than it has, and it keeps 10% of its value in HBAR. Without a live sheet the guard uses the wide safety curves. If a reference price jumped more than 3% since the last sample, token trades wait. The user pays the fee. |
| Deposit / redemption | Same shape. Price = pool value for each share, ∓0.3%. If the reference prices moved since the last sample, the pool uses the value that is safer for the investors who stay. |
| Hedge | Only `swapExactETHForTokens` / `swapExactTokensForETH` on the SaucerSwap router, path WHBAR ↔ a listed token, output to the pool, at most 15% of the pool value, at most 1.5% slippage. |
| HCS message | Only to the desk topic. |

All other transaction types are refused. `npm test` runs the rules. `npm run e2e` tries two bad swaps against the live desk and expects a refusal.

## Use it from another agent

The pool pays nothing for your swap and needs no account with the desk. Three calls:

```bash
# 1. Ask for a quote. One side must be HBAR. Assets: HBAR, USDC, SAUCE, HBARX, SHARE.
curl -X POST $DESK/api/quote -H 'content-type: application/json' \
  -d '{"account":"0.0.1234","sell":"HBAR","buy":"USDC","amount":10}'
# -> { "tx": "<base64 frozen transaction>", "amountIn": 10, "amountOut": 24.39, ... }

# 2. Sign the transaction with your account key (any Hedera SDK):
#      Transaction.fromBytes(tx).sign(key)

# 3. Send it back. The guard checks it, the pool signs, the network executes.
curl -X POST $DESK/api/swap -H 'content-type: application/json' -d '{"tx":"<base64 signed transaction>"}'
# -> { "txId": "...", "url": "https://hashscan.io/testnet/transaction/..." }
```

`scripts/trade.ts` is this client in 30 lines. `GET /api/state` gives prices, balances, the curves in force and the log. The sheet itself is public on the HCS topic.

## Run it

Requirements: Node 22.18 or later, a Hedera testnet account ([portal.hedera.com](https://portal.hedera.com)), and optionally an Anthropic API key (without it, the fixed rule decides).

```bash
npm install
cp .env.example .env        # put OPERATOR_ID, OPERATOR_KEY and ANTHROPIC_API_KEY in it
npm run setup               # creates the pool, the topic and the share token; writes .dev.vars
npm run dev                 # the agent and the page on http://localhost:5173
npm run trade HBAR SHARE 300   # seed the pool: deposit 300 HBAR for shares
npm run e2e                 # a new wallet buys, sells, invests, redeems; the guard refuses two bad swaps
npm test                    # unit tests of the desk logic and the guard rules
```

`npm run setup` costs about 150 test HBAR (a token creation is about 22 HBAR). It saves each step, so you can run it again after a failure.

Deploy to Cloudflare (Workers + one SQLite Durable Object):

```bash
npm run build
npx wrangler deploy --secrets-file .dev.vars
```

The custom domain is in `wrangler.jsonc` (`routes`). After a deployment, the running agent can keep the old code for some minutes. `GET /api/state` shows the rules and the timing that are in force.

Open the page one time after the deployment. That starts the agent's schedule; after that it runs alone.

## Files

| File | What |
| --- | --- |
| `src/core/desk.ts` | Units, prices, quotes, pool value, share price. Pure. |
| `src/core/guard.ts` | The guard rules. Pure. |
| `src/core/policy.ts` | Snapshot, the fixed rule, the clamp from decision to sheet, the hedge plan. Pure. |
| `src/core/desk.test.ts` | Tests of the three files above. |
| `src/llm.ts` | The model call (Claude, structured output) and the news search. |
| `src/chain.ts` | Mirror node reads, transaction construction, the guard signature. |
| `src/server.ts` | The agent (Cloudflare Agents SDK) and the HTTP API. |
| `src/client/` | The swap page (React). |
| `scripts/` | `setup.ts`, `trade.ts`, `e2e.ts`. |

## Limits of this version

- **One operator holds both keys.** The guard runs in the same Worker as the agent, so the two keys protect against a wrong or manipulated model, not against the operator. The next step is a guard in its own Worker, or a second party that holds the guard key.
- **The reference price is one SaucerSwap testnet pool.** Somebody with enough test tokens can move it. The jump check and the fresh price at each swap reduce this, but a price that somebody holds for more than a minute passes. On mainnet the desk needs an oracle or a time-weighted price.
- **Testnet prices are not real prices.** The volatility signal comes from mainnet pools, the executable price from testnet pools.
- **Balances come from the mirror node**, which is some seconds behind consensus.
- **The demo wallet** keeps its key in the browser's local storage. It is for testnet only. A real wallet connection (HashPack) is not in this version.
- **No real money.** A pool with shares can be a regulated product. This code is a hackathon project and not audited.
