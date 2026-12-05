// The guard rules. Fixed code decides if the guard key signs a transaction.
// The language model has no access to this file's inputs except through the sheet.

import {
  HBAR,
  HBAR_DEC,
  RULES,
  SHARE,
  fallbackLine,
  poolValue,
  quoteOut,
  shareNav,
  whole,
  type Balances,
  type Leg,
  type Line,
  type Market,
  type Sheet,
  type Token,
} from "./desk.ts";

/** One line of a transfer transaction. asset is "HBAR" or a token ID. */
export type Transfer = { account: string; asset: string; amount: bigint };

/** Amounts traded on the curves of one sheet, in smallest token units. seq 0 = the fallback curves. */
export type Used = { seq: number; buy: Record<string, bigint>; sell: Record<string, bigint> };

export type GuardCtx = {
  pool: string;
  shareId: string;
  tokens: Token[];
  market: Market;
  bal: Balances;
  sheet: Sheet | null;
  used: Used;
  now: number; // ms
  anchor?: Market; // the last sampled reference prices, for the jump check
};

export type SwapVerdict =
  | { ok: true; user: string; leg: Leg; out: bigint; token: string | null; side: "buy" | "sell" | "deposit" | "redeem"; seq: number }
  | { ok: false; reason: string };

const no = (reason: string): SwapVerdict => ({ ok: false, reason });

/**
 * The curves that price token trades now. A live sheet gives its own curves. Without one, each token gets
 * a wide fallback curve from the balances, so the desk keeps trading at worse prices instead of refusing.
 */
export function activeCurves(c: Pick<GuardCtx, "sheet" | "now" | "tokens" | "market" | "bal" | "used">) {
  const s = c.sheet;
  const live = !!s && s.v === 2 && c.now - s.ts <= Math.min(s.ttl, RULES.maxSheetAgeS) * 1000;
  const seq = live ? s!.seq : 0;
  const lines: Record<string, Line> = {};
  const pos: Record<string, number> = {};
  const flatOff: string[] = [];
  const value = poolValue(c.bal, c.market, c.tokens);
  const spareHbar = Math.max(0, whole(c.bal[HBAR] ?? 0n, HBAR_DEC) - RULES.minHbarFrac * value);
  for (const t of c.tokens) {
    const ref = c.market[t.symbol];
    if (!(ref > 0)) continue;
    const l = live ? s!.lines[t.symbol] : fallbackLine(whole(c.bal[t.symbol] ?? 0n, t.decimals), spareHbar, ref);
    if (!l) continue;
    lines[t.symbol] = l;
    const was = live ? s!.ref[t.symbol] : 0;
    if (!was || Math.abs(ref / was - 1) * 1e4 > (l.bandBps || 0)) flatOff.push(t.symbol);
    pos[t.symbol] = c.used.seq === seq ? whole((c.used.buy[t.symbol] ?? 0n) - (c.used.sell[t.symbol] ?? 0n), t.decimals) : 0;
  }
  return { live, seq, lines, pos, flatOff };
}

/** Checks a swap between one user and the pool. All rules are here. */
export function checkSwap(transfers: Transfer[], c: GuardCtx): SwapVerdict {
  const symbolOf = (asset: string) =>
    asset === HBAR ? HBAR : asset === c.shareId ? SHARE : c.tokens.find((t) => t.id === asset)?.symbol;

  // Shape: two assets, each moves between the pool and the same single user.
  if (transfers.length !== 4) return no("a swap has exactly four transfer lines");
  const byAsset = new Map<string, Transfer[]>();
  for (const t of transfers) byAsset.set(t.asset, [...(byAsset.get(t.asset) ?? []), t]);
  if (byAsset.size !== 2) return no("a swap has exactly two assets");

  let user: string | undefined;
  let poolGets: { symbol: string; amount: bigint } | undefined;
  let poolGives: { symbol: string; amount: bigint } | undefined;
  for (const [asset, lines] of byAsset) {
    const symbol = symbolOf(asset);
    if (!symbol) return no(`asset ${asset} is not on the sheet`);
    const mine = lines.find((l) => l.account === c.pool);
    const theirs = lines.find((l) => l.account !== c.pool);
    if (lines.length !== 2 || !mine || !theirs) return no("each asset moves between the pool and one user");
    if (mine.amount + theirs.amount !== 0n || mine.amount === 0n) return no("the two lines of an asset must cancel");
    if (user && user !== theirs.account) return no("a swap has one user");
    user = theirs.account;
    if (mine.amount > 0n) poolGets = { symbol, amount: mine.amount };
    else poolGives = { symbol, amount: -mine.amount };
  }
  if (!user || !poolGets || !poolGives) return no("the pool must get one asset and give the other");
  if ((poolGets.symbol === HBAR) === (poolGives.symbol === HBAR)) return no("one side must be HBAR");

  const leg: Leg = { sell: poolGets.symbol, buy: poolGives.symbol, amountIn: poolGets.amount };
  const other = leg.sell === HBAR ? leg.buy : leg.sell;
  const isShare = other === SHARE;

  // A sudden move of the reference pool can be an attack on its price. Wait for the next sample.
  // There is no size limit: a large order moves along the curve and gets a worse price.
  const curves = activeCurves(c);
  if (!isShare) {
    if (!curves.lines[other]) return no(`${other} is not on the sheet`);
    const was = c.anchor?.[other];
    if (was && Math.abs(c.market[other] / was - 1) * 1e4 > RULES.maxJumpBps) return no(`the ${other} reference price jumped, the desk waits`);
  }

  // Price: the pool gives at most the fresh fair amount, plus a small tolerance.
  let fair: bigint;
  try {
    const nav = shareNav(leg.sell === HBAR ? "deposit" : "redeem", c.bal, c.market, c.tokens, c.anchor);
    fair = quoteOut(leg, { market: c.market, lines: curves.lines, pos: curves.pos, flatOff: curves.flatOff, nav, tokens: c.tokens });
  } catch (e) {
    return no((e as Error).message);
  }
  if (fair <= 0n || poolGives.amount * 10_000n > fair * BigInt(10_000 + RULES.priceTolBps)) return no("the price moved, get a new quote");

  const have = c.bal[poolGives.symbol] ?? 0n;
  const hbarAfter = (c.bal[HBAR] ?? 0n) + (leg.sell === HBAR ? leg.amountIn : -poolGives.amount);

  if (isShare) {
    if (leg.buy === SHARE) return poolGives.amount <= have ? { ok: true, user, leg, out: poolGives.amount, token: null, side: "deposit", seq: curves.seq } : no("no shares remain");
    if (hbarAfter < RULES.feeBufferTinybar) return no("the pool has too little HBAR now, try a smaller amount");
    return { ok: true, user, leg, out: poolGives.amount, token: null, side: "redeem", seq: curves.seq };
  }

  if (leg.buy === other) {
    // The user buys the token from the pool.
    if (poolGives.amount > have) return no(`the pool has too little ${other}`);
    return { ok: true, user, leg, out: poolGives.amount, token: other, side: "buy", seq: curves.seq };
  }

  // The user sells the token to the pool. The pool pays HBAR.
  const value = poolValue(c.bal, c.market, c.tokens);
  if (whole(hbarAfter, HBAR_DEC) < RULES.minHbarFrac * value) return no("the pool must keep an HBAR reserve, try a smaller amount");
  return { ok: true, user, leg, out: poolGives.amount, token: other, side: "sell", seq: curves.seq };
}

/** Moves the desk position on the curve after a passed swap. Call it before any await. sign -1n takes it back. */
export function reserve(used: Used, v: Extract<SwapVerdict, { ok: true }>, sign: 1n | -1n = 1n): Used {
  if (!v.token || (v.side !== "buy" && v.side !== "sell")) return used;
  if (sign < 0n && used.seq !== v.seq) return used; // a new sheet already reset the position
  const u: Used = used.seq === v.seq ? { seq: used.seq, buy: { ...used.buy }, sell: { ...used.sell } } : { seq: v.seq, buy: {}, sell: {} };
  if (v.side === "buy") u.buy[v.token] = (u.buy[v.token] ?? 0n) + sign * v.out;
  else u.sell[v.token] = (u.sell[v.token] ?? 0n) + sign * v.leg.amountIn;
  return u;
}

// ---- Hedge trades on SaucerSwap ----

export const SEL_HBAR_FOR_TOKENS = "7ff36ab5"; // swapExactETHForTokens(uint256,address[],address,uint256)
export const SEL_TOKENS_FOR_HBAR = "18cbafe5"; // swapExactTokensForETH(uint256,uint256,address[],address,uint256)

export const evmAddress = (id: string): string => BigInt(id.split(".")[2]).toString(16).padStart(40, "0");
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export type RouterCall = { kind: "buy" | "sell"; amountIn: bigint; minOut: bigint; path: string[]; to: string; deadline: bigint };

/** Decodes the two router calls that the guard permits. Returns null for all other data. */
export function decodeRouterCall(data: Uint8Array, payableTinybar: bigint): RouterCall | null {
  const h = hex(data);
  const sel = h.slice(0, 8);
  const word = (i: number) => h.slice(8 + i * 64, 8 + (i + 1) * 64);
  const num = (i: number) => BigInt("0x" + word(i));
  const addr = (i: number) => word(i).slice(24);
  try {
    if (sel === SEL_HBAR_FOR_TOKENS) {
      if (num(1) !== 0x80n || num(4) !== 2n || h.length !== 8 + 7 * 64) return null;
      return { kind: "buy", amountIn: payableTinybar, minOut: num(0), to: addr(2), deadline: num(3), path: [addr(5), addr(6)] };
    }
    if (sel === SEL_TOKENS_FOR_HBAR) {
      if (num(2) !== 0xa0n || num(5) !== 2n || h.length !== 8 + 8 * 64 || payableTinybar !== 0n) return null;
      return { kind: "sell", amountIn: num(0), minOut: num(1), to: addr(3), deadline: num(4), path: [addr(6), addr(7)] };
    }
  } catch {
    return null;
  }
  return null;
}

export type HedgeCtx = { pool: string; router: string; whbar: string; tokens: Token[]; market: Market; bal: Balances };

/** Checks a hedge trade: permitted router, permitted token, size limit and a minimum price. */
export function checkHedge(contractId: string, call: RouterCall | null, c: HedgeCtx): { ok: true; token: string } | { ok: false; reason: string } {
  const bad = (reason: string) => ({ ok: false as const, reason });
  if (contractId !== c.router) return bad("the contract is not the permitted router");
  if (!call) return bad("the call is not a permitted swap");
  if (call.to !== evmAddress(c.pool)) return bad("the output must go to the pool");
  const [from, to] = call.path;
  const tokenAddr = call.kind === "buy" ? to : from;
  if ((call.kind === "buy" ? from : to) !== evmAddress(c.whbar)) return bad("the path must start or end at WHBAR");
  const token = c.tokens.find((t) => evmAddress(t.id) === tokenAddr);
  if (!token) return bad("the token is not on the list");
  const ref = c.market[token.symbol];
  if (!(ref > 0)) return bad("no reference price");

  const value = poolValue(c.bal, c.market, c.tokens);
  const inHbar = call.kind === "buy" ? whole(call.amountIn, HBAR_DEC) : whole(call.amountIn, token.decimals) * ref;
  if (inHbar > RULES.maxRebalanceFrac * value) return bad("the hedge trade is too large");
  if (call.kind === "buy" && whole((c.bal[HBAR] ?? 0n) - call.amountIn, HBAR_DEC) < RULES.minHbarFrac * value) return bad("the pool must keep an HBAR reserve");

  const fairOut = call.kind === "buy" ? whole(call.amountIn, HBAR_DEC) / ref : inHbar;
  const minOut = whole(call.minOut, call.kind === "buy" ? token.decimals : HBAR_DEC);
  if (minOut < fairOut * (1 - RULES.maxSlippageBps / 1e4)) return bad("the minimum output is too low");
  return { ok: true, token: token.symbol };
}
