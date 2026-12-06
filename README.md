# Topiary

A token dealer on Hedera that an AI agent runs.

One pool account holds HBAR and a few tokens. Each few minutes the agent reads the market, decides its spreads, its limits and its target inventory, and publishes that decision as a **quote sheet** on a Hedera Consensus Service topic. Anybody (a person on the swap page, or another agent through three HTTP calls) can then swap against the pool at those prices, in one atomic Hedera transfer. Other people can invest: they deposit HBAR and get shares of the pool, and they redeem shares for HBAR at the pool value of that moment. The agent hedges its inventory on SaucerSwap.

The model never signs anything. The pool account has two keys. The agent holds one. Fixed code (the guard) holds the other, and it signs only what a short list of rules permits.

Built for ETHGlobal Agentic Markets. Hedera testnet only.

## Live on testnet

| What | ID |
| --- | --- |
| Pool account (key list: agent key + guard key) | [0.0.11749279](https://hashscan.io/testnet/account/0.0.11749279) |
| Quote sheet topic (HCS) | [0.0.11749281](https://hashscan.io/testnet/topic/0.0.11749281) |
| Pool share token `KSHARE` (fixed supply, no admin key, no supply key) | [0.0.11749283](https://hashscan.io/testnet/token/0.0.11749283) |

## How it works

```mermaid
flowchart LR
  subgraph Agent["Desk agent (Cloudflare Durable Object)"]
    L[Loop, each minute] --> S[Market snapshot]
    S --> M[Model decides spreads, limits, targets]
    M --> C[Clamp to the guard bounds]
  end
  C -- quote sheet --> HCS[(HCS topic)]
  HCS -- mirror node --> UI[Swap page / other agents]
  UI -- quote, then signed swap --> G{Guard: fixed rules}
  G -- both pool keys sign --> H[Atomic transfer on Hedera]
  L -- hedge toward targets --> G
  G --> SS[SaucerSwap router]
```

**The loop** (`src/server.ts`, `tick`). Each minute the agent samples the reference prices (SaucerSwap testnet pools) and a risk signal (the same markets on SaucerSwap mainnet, for volatility). It writes a new sheet when something changed: 5 minutes passed, a reference price moved 1%, users took 80% of a limit, or the inventory changed. If nothing changed, it does one hedge trade toward its target weights.

**The decision** (`src/llm.ts`, `src/core/policy.ts`). The model gets a snapshot: prices, mainnet volatility and trend, inventory against targets, and how much of the last limits users took. It returns a bid and an ask distance, a buy and a sell limit for each token, target weights, and one or two sentences of reason. `toSheet()` clamps each value to the guard bounds. If the model is not available, a fixed rule decides and the sheet says so (`by: "rule"`).

**The sheet** is one JSON message on the HCS topic, under 1024 bytes. The swap page reads it from the mirror node, not from the desk server. A sheet stops after 10 minutes, so a dead agent stops token trading.

**A swap** is one `TransferTransaction` with four lines: the user pays one asset, the pool pays the other. The executable price is the reference price, read again at that moment, moved by the spread of the sheet. The user signs the exact amounts and pays the network fee. Then the guard checks the real transaction and both pool keys sign.

**Shares.** `KSHARE` has a fixed supply that the pool holds. Shares in circulation = supply − pool balance. For each deposit and each redemption the desk values the pool again (HBAR + tokens at the reference prices), so the share price is always fresh. Deposits and redemptions are in HBAR, with a 0.3% fee that stays in the pool. They need no live sheet: investors can leave when the agent is down.

**Hedging.** The pool gets HBAR from deposits. The agent buys and sells tokens on SaucerSwap V1 to reach the target weights of its sheet, one trade for each minute, each one checked by the guard.

## What the agent cannot do

The guard (`src/core/guard.ts`, about 200 lines, no network code) reads the transaction itself, not what the agent says about it. It signs only these:

| Transaction | Rules |
| --- | --- |
| Swap with a user | Exactly four transfer lines, two assets, one user, one side HBAR. The pool gives at most the fair amount at a fresh reference price. Each price is at least 10 bps from the reference, and a round trip costs at least 40 bps, whatever the sheet says. One sheet offers at most 25% of an inventory. The pool keeps 10% of its value in HBAR. The sheet must be live. If a reference price jumped more than 3% since the last sample, token trades wait. The user pays the fee. |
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

`scripts/trade.ts` is this client in 30 lines. `GET /api/state` gives prices, balances, limits and the log. The sheet itself is public on the HCS topic.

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
npx wrangler secret bulk .dev.vars
npm run deploy
```

Open the page one time after the deployment. That starts the agent's schedule; after that it runs alone.

## Files

| File | What |
| --- | --- |
| `src/core/desk.ts` | Units, prices, quotes, pool value, share price. Pure. |
| `src/core/guard.ts` | The guard rules. Pure. |
| `src/core/policy.ts` | Snapshot, the fixed rule, the clamp from decision to sheet, the hedge plan. Pure. |
| `src/core/desk.test.ts` | Tests of the three files above. |
| `src/llm.ts` | The model call (Claude, structured output). |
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
