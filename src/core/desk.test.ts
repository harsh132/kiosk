import { test } from "node:test";
import assert from "node:assert/strict";
import { HBAR, RULES, SHARE, SHARE_SUPPLY, curveG, curveGinv, effLine, navPerShare, poolValue, quoteOut, saucerOut, units, whole, type Balances, type Line, type Sheet, type Token } from "./desk.ts";
import { activeCurves, checkHedge, checkSwap, decodeRouterCall, evmAddress, reserve, SEL_HBAR_FOR_TOKENS, SEL_TOKENS_FOR_HBAR, type GuardCtx, type Transfer } from "./guard.ts";
import { cautious, hourlyVolBps, planHedge, rulePolicy, snapshot, toSheet } from "./policy.ts";

const tokens: Token[] = [
  { symbol: "USDC", id: "0.0.5449", decimals: 6 },
  { symbol: "SAUCE", id: "0.0.1183558", decimals: 6 },
];
const market = { USDC: 0.4, SAUCE: 0.018 }; // HBAR for one token
const POOL = "0.0.900", USER = "0.0.777", SHARE_ID = "0.0.901";
const bal: Balances = { HBAR: units(500, 8), USDC: units(500, 6), SAUCE: units(10_000, 6), SHARE: SHARE_SUPPLY - units(880, 6) };
const targets = { HBAR: 0.4, USDC: 0.3, SAUCE: 0.3 };
const usdc: Line = { bidBps: 30, askBps: 30, skewBps: 0, flat: 100, tAsk: 300, tBid: 300, bandBps: 50 };
const sheet: Sheet = {
  k: "sheet", v: 2, seq: 7, ts: 1_000_000, ttl: 600, feeBps: 30, nav: 1, by: "rule", why: "", ref: market, targets,
  lines: { USDC: usdc, SAUCE: { bidBps: 50, askBps: 50, skewBps: 0, flat: 0, tAsk: 5000, tBid: 5000, bandBps: 0 } },
};
const fresh = { seq: 7, buy: {}, sell: {} };
const ctx = (over: Partial<GuardCtx> = {}): GuardCtx => ({ pool: POOL, shareId: SHARE_ID, tokens, market, bal, sheet, used: fresh, now: 1_000_000 + 60_000, ...over });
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

test("curve: the inverse matches, the flat zone is constant sum, past it the price rises", () => {
  const l = effLine(usdc);
  for (const x of [-500, -150, -100, -3, 0, 7, 100, 180, 399]) assert.ok(Math.abs(curveGinv(curveG(x, 0.4, l), 0.4, l) - x) < 1e-9, `x=${x}`);
  assert.equal(curveG(50, 0.4, l), 20); // flat: 0.4 HBAR for each token
  assert.equal(curveG(-50, 0.4, l), -20);
  assert.equal(curveG(400, 0.4, l), Infinity); // the ask side cannot pass flat + depth
  assert.ok(curveG(-1e12, 0.4, l) > -0.4 * (100 + 300)); // the bid side pays out at most c x (flat + depth)
});

test("a round trip in the flat zone costs the user the two fees", () => {
  const got = quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(39, 8) }, q);
  assert.equal(got, units(39 / (0.4 * 1.003), 6));
  const back = quoteOut({ sell: "USDC", buy: HBAR, amountIn: got }, q);
  assert.ok(back < units(39, 8) && back > units(38.7, 8));
});

test("no size limit: a larger order gets a worse price, never a refusal", () => {
  const price = (h: number, pos = 0) => h / whole(quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(h, 8) }, { ...q, pos: { USDC: pos } }), 6);
  assert.ok(price(20) < price(80) && price(80) < price(150) && price(150) < price(1000));
  assert.ok(whole(quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(1e6, 8) }, q), 6) < 400); // never more than flat + depth
  assert.ok(price(20, 150) > price(20, 0)); // users already bought 150: the next buyer pays more
  // The flat zone is off when the reference left the band.
  assert.ok(whole(quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(20, 8) }, { ...q, flatOff: ["USDC"] }), 6) < whole(quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(20, 8) }, q), 6));
});

test("the guard prices with its own minimum fees, not with the sheet", () => {
  const zero = { ...q, lines: { USDC: { ...usdc, bidBps: 0, askBps: 0 } } };
  const out = quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(20, 8) }, zero);
  assert.equal(out, units(20 / (0.4 * (1 + RULES.minRoundTripBps / 2 / 1e4)), 6));
});

test("guard: fair swaps pass, each moves the position, a large one passes too", () => {
  const amt = units(30, 8);
  const out = quoteOut({ sell: HBAR, buy: "USDC", amountIn: amt }, q);
  const v = checkSwap(swap(HBAR, amt, "0.0.5449", out), ctx());
  assert.ok(v.ok && v.side === "buy" && v.user === USER && v.seq === 7);
  let used = reserve(fresh, v);
  assert.equal(used.buy.USDC, out);
  // The same swap again gives fewer tokens: the old amount fails, the new quote passes.
  const c2 = ctx({ used });
  const out2 = quoteOut({ sell: HBAR, buy: "USDC", amountIn: amt }, { ...q, pos: activeCurves(c2).pos });
  assert.ok(out2 <= out);
  assert.ok(checkSwap(swap(HBAR, amt, "0.0.5449", out2), c2).ok);
  used = reserve(used, checkSwap(swap(HBAR, amt, "0.0.5449", out2), c2) as Extract<ReturnType<typeof checkSwap>, { ok: true }>);
  assert.equal(activeCurves(ctx({ used })).pos.USDC, whole(out + out2, 6));
  // 100 HBAR: more than the old per-sheet limit, it passes at the curve price.
  const big = quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(100, 8) }, q);
  assert.ok(checkSwap(swap(HBAR, units(100, 8), "0.0.5449", big), ctx()).ok);
});

test("guard: refuses bad price, bad shape, unknown asset; an old sheet falls back to a wide curve", () => {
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
  // Old sheet: the sheet price fails, the wider fallback price passes.
  const late = ctx({ now: sheet.ts + 601_000 });
  const cv = activeCurves(late);
  assert.ok(!cv.live && cv.seq === 0);
  assert.ok(!checkSwap(swap(HBAR, units(20, 8), "0.0.5449", out), late).ok);
  const wide = quoteOut({ sell: HBAR, buy: "USDC", amountIn: units(20, 8) }, { ...q, ...cv });
  assert.ok(wide < out && checkSwap(swap(HBAR, units(20, 8), "0.0.5449", wide), late).ok);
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
  // The flat zone is off when the reference left the band of the sheet.
  assert.deepEqual(activeCurves(ctx({ market: { ...market, USDC: 0.403 } })).flatOff, ["USDC"]);
});

test("guard: a token sale to the pool keeps the HBAR reserve", () => {
  const lowHbar = { ...bal, HBAR: units(100, 8) }; // value 480, the reserve is 48 HBAR
  const tokensIn = units(200, 6); // pays about 66 HBAR, 34 HBAR remain
  const out = quoteOut({ sell: "USDC", buy: HBAR, amountIn: tokensIn }, q);
  const v = checkSwap(swap("0.0.5449", tokensIn, HBAR, out), ctx({ bal: lowHbar }));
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

const choice = (o: Partial<Parameters<typeof cautious>[0]["lines"][string]> = {}) => ({ bidBps: 30, askBps: 30, skewBps: 0, depthBuyFrac: 0.5, depthSellFrac: 0.5, flatFrac: 0.05, bandBps: 100, ...o });

test("policy: a decision outside the bounds becomes a valid sheet", () => {
  const wild = { lines: { USDC: choice({ bidBps: -5, askBps: 99_999, skewBps: 900, depthBuyFrac: 3, depthSellFrac: -1, flatFrac: 9, bandBps: 1e6 }), SAUCE: choice({ bidBps: 1, askBps: 1 }) }, targets: { HBAR: 0, USDC: 1 }, why: "x".repeat(900) };
  const s = toSheet(wild, { tokens, bal, market, seq: 1, now: 5, ttl: 600, by: "llm", defaultTargets: targets });
  // Flat 25% of 500 = 125. Buy depth: all of the 375 left. Sell depth: 5% of (412 spare HBAR / 0.4 - 125) = 45.25.
  assert.deepEqual(s.lines.USDC, { bidBps: RULES.minSideBps, askBps: RULES.maxSideBps, skewBps: RULES.maxSkewBps, flat: 125, tAsk: 375, tBid: 45.25, bandBps: RULES.maxBandBps });
  assert.equal(s.lines.SAUCE.bidBps + s.lines.SAUCE.askBps, RULES.minRoundTripBps);
  // A zero band would call the model each minute: the band has a floor.
  const still = toSheet({ ...wild, lines: { USDC: choice({ bandBps: 0 }) } }, { tokens, bal, market, seq: 1, now: 5, ttl: 600, by: "llm", defaultTargets: targets });
  assert.equal(still.lines.USDC.bandBps, RULES.minBandBps);
  assert.equal(s.v, 2);
  assert.deepEqual(s.targets, targets); // no HBAR reserve in the decision: defaults
  assert.equal(s.why.length, 300);
  assert.ok(JSON.stringify(s).length < 1024, "the sheet must fit in one HCS message");
});

test("policy: more volatility gives wider fees and shallower curves; fees undercut SaucerSwap", () => {
  const mk = (amp: number) => Array.from({ length: 30 }, (_, i) => ({ t: i * 60_000, test: market, main: { USDC: 0.4 * (1 + amp * Math.sin(i)), SAUCE: 0.018 } }));
  const curves = activeCurves(ctx());
  const view = (amp: number, pools = {}) => snapshot({ tokens, bal, market, samples: mk(amp), sheet, curves, pools, now: sheet.ts, defaultTargets: targets });
  const calm = rulePolicy(view(0.0001), targets), wild = rulePolicy(view(0.01), targets);
  assert.ok(wild.lines.USDC.askBps + wild.lines.USDC.bidBps > calm.lines.USDC.askBps + calm.lines.USDC.bidBps);
  assert.ok(wild.lines.USDC.flatFrac < calm.lines.USDC.flatFrac);
  assert.equal(hourlyVolBps([{ t: 0, p: 1 }, { t: 60_000, p: 1 }, { t: 120_000, p: 1 }]), 0);
  // A deep SaucerSwap pool costs about 30 bps for 10 HBAR: the fixed rule asks 5 bps less.
  const deep = view(0.0001, { USDC: { hbar: 1e6, token: 2.5e6 }, SAUCE: { hbar: 1e6, token: 1e6 / 0.018 } });
  const u = deep.tokens.find((t) => t.symbol === "USDC")!;
  assert.ok(Math.abs(u.costBps.saucer.buy10 - 30) <= 1);
  assert.equal(rulePolicy(deep, targets).lines.USDC.askBps, u.costBps.saucer.buy10 - 5);
  assert.ok(Math.abs(u.costBps.topiary.buy10 - 30) <= 1); // this sheet: 10 HBAR is in the flat zone, so the cost is the 30 bps fee
  assert.ok(Math.abs(saucerOut({ hbar: 100, token: 250 }, true, 10) - (250 * 9.97) / 109.97) < 1e-12);
});

test("policy: after news the decision can only take less risk", () => {
  const base = { lines: { USDC: choice() }, targets, why: "" };
  const bold = { lines: { USDC: choice({ bidBps: 10, askBps: 10, depthBuyFrac: 1, depthSellFrac: 1, flatFrac: 0.25, bandBps: 200 }) }, targets, why: "" };
  const shy = { lines: { USDC: choice({ bidBps: 90, askBps: 80, depthBuyFrac: 0.1, depthSellFrac: 0.2, flatFrac: 0, bandBps: 10 }) }, targets, why: "" };
  assert.deepEqual(cautious(bold, base).lines.USDC, base.lines.USDC);
  assert.deepEqual(cautious(shy, base).lines.USDC, shy.lines.USDC);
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
