import { test } from "node:test";
import assert from "node:assert/strict";
import { HBAR, RULES, SHARE, SHARE_SUPPLY, navPerShare, poolValue, quoteOut, units, type Balances, type Sheet, type Token } from "./desk.ts";
import { checkHedge, checkSwap, decodeRouterCall, evmAddress, reserve, SEL_HBAR_FOR_TOKENS, SEL_TOKENS_FOR_HBAR, type GuardCtx, type Transfer } from "./guard.ts";
import { hourlyVolBps, planHedge, rulePolicy, snapshot, toSheet } from "./policy.ts";

const tokens: Token[] = [
  { symbol: "USDC", id: "0.0.5449", decimals: 6 },
  { symbol: "SAUCE", id: "0.0.1183558", decimals: 6 },
];
const market = { USDC: 0.4, SAUCE: 0.018 }; // HBAR for one token
const POOL = "0.0.900", USER = "0.0.777", SHARE_ID = "0.0.901";
const bal: Balances = { HBAR: units(500, 8), USDC: units(500, 6), SAUCE: units(10_000, 6), SHARE: SHARE_SUPPLY - units(880, 6) };
const targets = { HBAR: 0.4, USDC: 0.3, SAUCE: 0.3 };
const sheet: Sheet = {
  k: "sheet", seq: 7, ts: 1_000_000, ttl: 600, feeBps: 30, nav: 1, by: "rule", why: "", ref: market, targets,
  lines: { USDC: { bidBps: 30, askBps: 30, maxBuy: 100, maxSell: 100 }, SAUCE: { bidBps: 50, askBps: 50, maxBuy: 2000, maxSell: 2000 } },
};
const ctx = (over: Partial<GuardCtx> = {}): GuardCtx => ({ pool: POOL, shareId: SHARE_ID, tokens, market, bal, sheet, used: { seq: 7, buy: {}, sell: {} }, now: 1_000_000 + 60_000, ...over });
const q = { market, lines: sheet.lines, nav: navPerShare(bal, market, tokens), tokens };

/** The four transfer lines of a swap: the user gives `inAmt` of `inAsset` and gets `outAmt` of `outAsset`. */
const swap = (inAsset: string, inAmt: bigint, outAsset: string, outAmt: bigint): Transfer[] => [
  { account: USER, asset: inAsset, amount: -inAmt },
  { account: POOL, asset: inAsset, amount: inAmt },
  { account: POOL, asset: outAsset, amount: -outAmt },
  { account: USER, asset: outAsset, amount: outAmt },
];

test("value and share price", () => {
  assert.equal(poolValue(bal, market, tokens), 500 + 200 + 180);
  assert.equal(navPerShare(bal, market, tokens), 1); // 880 HBAR of value, 880 shares in circulation
  assert.equal(navPerShare({ ...bal, SHARE: SHARE_SUPPLY }, market, tokens), 1); // no shares yet
});

test("a round trip costs the user the spread", () => {
  const got = quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(40, 8) }, q);
  assert.equal(got, units(40 / (0.4 * 1.003), 6));
  const back = quoteOut({ sell: "USDC", buy: HBAR, amountIn: got }, q);
  assert.ok(back < units(40, 8) && back > units(39.7, 8));
});

test("the guard prices with its own minimum spread, not with the sheet", () => {
  const zero = { ...q, lines: { USDC: { bidBps: 0, askBps: 0, maxBuy: 100, maxSell: 100 } } };
  const out = quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(40, 8) }, zero);
  assert.equal(out, units(40 / (0.4 * (1 + RULES.minRoundTripBps / 2 / 1e4)), 6));
});

test("guard: fair swap passes and is counted against the limit", () => {
  const out = quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(20, 8) }, q);
  const v = checkSwap(swap(HBAR, units(20, 8), "0.0.5449", out), ctx());
  assert.ok(v.ok && v.side === "buy" && v.user === USER);
  const used = reserve({ seq: 7, buy: {}, sell: {} }, sheet, v);
  assert.equal(used.buy.USDC, out);
  // A second swap of the same size passes, a third does not (limit 100 USDC).
  assert.ok(checkSwap(swap(HBAR, units(20, 8), "0.0.5449", out), ctx({ used })).ok);
  const used2 = { ...used, buy: { USDC: out * 2n } };
  const third = checkSwap(swap(HBAR, units(20, 8), "0.0.5449", out), ctx({ used: used2 }));
  assert.ok(!third.ok && /buy limit/.test(third.reason));
});

test("guard: refuses bad price, old sheet, bad shape, unknown asset", () => {
  const out = quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(20, 8) }, q);
  const greedy = checkSwap(swap(HBAR, units(20, 8), "0.0.5449", (out * 101n) / 100n), ctx());
  assert.ok(!greedy.ok && /price moved/.test(greedy.reason));
  // The market moved 1% against the pool after the quote.
  const moved = checkSwap(swap(HBAR, units(20, 8), "0.0.5449", out), ctx({ market: { ...market, USDC: 0.404 } }));
  assert.ok(!moved.ok && /price moved/.test(moved.reason));
  // The reference pool jumped 5% since the last sample: possible price attack.
  const cheap = { ...market, USDC: 0.38 };
  const jump = checkSwap(swap(HBAR, units(20, 8), "0.0.5449", quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(20, 8) }, { ...q, market: cheap })), ctx({ market: cheap, anchor: market }));
  assert.ok(!jump.ok && /jumped/.test(jump.reason));
  const old = checkSwap(swap(HBAR, units(20, 8), "0.0.5449", out), ctx({ now: sheet.ts + 601_000 }));
  assert.ok(!old.ok && /too old/.test(old.reason));
  const stranger = checkSwap(swap(HBAR, units(20, 8), "0.0.9999", 1n), ctx());
  assert.ok(!stranger.ok && /not on the sheet/.test(stranger.reason));
  // A third party in the transfer list.
  const lines = swap(HBAR, units(20, 8), "0.0.5449", out);
  lines[3] = { ...lines[3], account: "0.0.555" };
  assert.ok(!checkSwap(lines, ctx()).ok);
  // The pool gives both assets.
  assert.ok(!checkSwap(swap(HBAR, -units(20, 8), "0.0.5449", out), ctx()).ok);
  // Token for token is not permitted.
  assert.ok(!checkSwap(swap("0.0.1183558", units(100, 6), "0.0.5449", 1n), ctx()).ok);
});

test("guard: a token sale to the pool keeps the HBAR reserve", () => {
  const rich = { ...sheet, lines: { ...sheet.lines, USDC: { ...sheet.lines.USDC, maxSell: 1e9 } } };
  const lowHbar = { ...bal, HBAR: units(100, 8) }; // value 480, the reserve is 48 HBAR
  const tokensIn = units(140, 6); // pays about 55.8 HBAR, 44.2 HBAR remain
  const out = quoteOut({ sell: "USDC", buy: HBAR, amountIn: tokensIn }, { ...q, nav: 1 });
  const v = checkSwap(swap("0.0.5449", tokensIn, HBAR, out), ctx({ sheet: rich, bal: lowHbar }));
  assert.ok(!v.ok && /reserve/.test(v.reason));
});

test("guard: deposits and redemptions work with no live sheet", () => {
  const shares = quoteOut({ sell: HBAR, buy: SHARE, amountIn: units(100, 8) }, q);
  assert.equal(shares, units(100 / 1.003, 6));
  const dep = checkSwap(swap(HBAR, units(100, 8), SHARE_ID, shares), ctx({ sheet: null }));
  assert.ok(dep.ok && dep.side === "deposit");
  const hbar = quoteOut({ sell: SHARE, buy: HBAR, amountIn: units(100, 6) }, q);
  const red = checkSwap(swap(SHARE_ID, units(100, 6), HBAR, hbar), ctx({ sheet: null, now: 9e12 }));
  assert.ok(red.ok && red.side === "redeem");
  // A redemption cannot take the last HBAR.
  const big = checkSwap(swap(SHARE_ID, units(499.9, 6), HBAR, quoteOut({ sell: SHARE, buy: HBAR, amountIn: units(499.9, 6) }, q)), ctx());
  assert.ok(!big.ok && /too little HBAR/.test(big.reason));
  // A pushed reference price does not raise the redemption value before the next sample.
  const pumped = { ...market, USDC: 0.8 };
  const rich = quoteOut({ sell: SHARE, buy: HBAR, amountIn: units(100, 6) }, { ...q, market: pumped, nav: navPerShare(bal, pumped, tokens) });
  const pump = checkSwap(swap(SHARE_ID, units(100, 6), HBAR, rich), ctx({ market: pumped, anchor: market }));
  assert.ok(!pump.ok && /price moved/.test(pump.reason));
  assert.ok(checkSwap(swap(SHARE_ID, units(100, 6), HBAR, hbar), ctx({ market: pumped, anchor: market })).ok);
});

test("policy: a decision outside the bounds becomes a valid sheet", () => {
  const wild = { lines: { USDC: { bidBps: -5, askBps: 99_999, buyFrac: 3, sellFrac: -1 }, SAUCE: { bidBps: 1, askBps: 1, buyFrac: 0.1, sellFrac: 0.1 } }, targets: { HBAR: 0, USDC: 1 }, why: "x".repeat(900) };
  const s = toSheet(wild, { tokens, bal, market, seq: 1, now: 5, ttl: 600, by: "llm", defaultTargets: targets });
  assert.deepEqual(s.lines.USDC, { bidBps: RULES.minSideBps, askBps: RULES.maxSideBps, maxBuy: 125, maxSell: 0 });
  assert.equal(s.lines.SAUCE.bidBps + s.lines.SAUCE.askBps, RULES.minRoundTripBps);
  assert.deepEqual(s.targets, targets); // no HBAR reserve in the decision: defaults
  assert.equal(s.why.length, 300);
  assert.ok(JSON.stringify(s).length < 1024, "the sheet must fit in one HCS message");
});

test("policy: more volatility gives wider quotes and smaller limits", () => {
  const mk = (amp: number) => Array.from({ length: 30 }, (_, i) => ({ t: i * 60_000, test: market, main: { USDC: 0.4 * (1 + amp * Math.sin(i)), SAUCE: 0.018 } }));
  const view = (amp: number) => snapshot({ tokens, bal, market, samples: mk(amp), sheet, used: { seq: 7, buy: {}, sell: {} }, now: sheet.ts, defaultTargets: targets });
  const calm = rulePolicy(view(0.0001), targets), wild = rulePolicy(view(0.01), targets);
  assert.ok(wild.lines.USDC.askBps + wild.lines.USDC.bidBps > calm.lines.USDC.askBps + calm.lines.USDC.bidBps);
  assert.ok(wild.lines.USDC.buyFrac < calm.lines.USDC.buyFrac);
  assert.equal(hourlyVolBps([{ t: 0, p: 1 }, { t: 60_000, p: 1 }, { t: 120_000, p: 1 }]), 0);
});

test("hedge: plan moves toward the targets and passes the guard", () => {
  const allHbar: Balances = { HBAR: units(1000, 8), USDC: 0n, SAUCE: 0n, SHARE: SHARE_SUPPLY - units(1000, 6) };
  const h = planHedge({ tokens, bal: allHbar, market, targets })!;
  assert.equal(h.kind, "buy");
  assert.ok(h.valueHbar <= RULES.maxRebalanceFrac * 1000);

  const word = (x: bigint | string) => (typeof x === "bigint" ? x.toString(16) : x).padStart(64, "0");
  const hexToBytes = (s: string) => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)));
  const buyData = hexToBytes(SEL_HBAR_FOR_TOKENS + word(h.minOut) + word(0x80n) + word(evmAddress(POOL)) + word(1_999_999_999n) + word(2n) + word(evmAddress("0.0.15058")) + word(evmAddress(h.token.id)));
  const hc = { pool: POOL, router: "0.0.19264", whbar: "0.0.15058", tokens, market, bal: allHbar };
  const call = decodeRouterCall(buyData, h.amountIn);
  assert.deepEqual(checkHedge("0.0.19264", call, hc), { ok: true, token: h.token.symbol });
  assert.ok(!checkHedge("0.0.666", call, hc).ok); // other contract
  assert.ok(!checkHedge("0.0.19264", { ...call!, to: evmAddress(USER) }, hc).ok); // output to a stranger
  assert.ok(!checkHedge("0.0.19264", { ...call!, minOut: call!.minOut / 2n }, hc).ok); // bad price
  assert.ok(!checkHedge("0.0.19264", { ...call!, amountIn: units(400, 8) }, hc).ok); // too large
  assert.equal(decodeRouterCall(hexToBytes("a9059cbb" + word(1n) + word(2n)), 0n), null); // a token transfer is not a swap

  const sellData = hexToBytes(SEL_TOKENS_FOR_HBAR + word(units(100, 6)) + word(units(39.5, 8)) + word(0xa0n) + word(evmAddress(POOL)) + word(1_999_999_999n) + word(2n) + word(evmAddress("0.0.5449")) + word(evmAddress("0.0.15058")));
  assert.deepEqual(checkHedge("0.0.19264", decodeRouterCall(sellData, 0n), { ...hc, bal }), { ok: true, token: "USDC" });
  assert.equal(planHedge({ tokens, bal, market, targets: { HBAR: 0.57, USDC: 0.23, SAUCE: 0.2 } }), null); // near the targets
});
