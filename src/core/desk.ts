// Pure desk logic: units, prices, quotes and the share value. No network code.

export type Token = { symbol: string; id: string; decimals: number };

/**
 * One curve of the sheet. Amounts are whole tokens.
 * center = reference x (1 + skewBps/1e4). Near the center the price is flat (constant sum) for `flat` tokens on each side.
 * Past the flat zone the price follows constant product with a depth of tAsk tokens (users buy) or tBid tokens (users sell).
 * bidBps and askBps are fees on top of the curve. bandBps: the flat zone is off when the reference left this band around sheet.ref, and the agent writes a new sheet.
 */
export type Line = { bidBps: number; askBps: number; skewBps: number; flat: number; tAsk: number; tBid: number; bandBps: number };

/** The quote sheet that the agent publishes on HCS. Amounts are whole tokens. */
export type Sheet = {
  k: "sheet";
  v: 2;
  seq: number;
  ts: number; // ms
  ttl: number; // s
  lines: Record<string, Line>;
  ref: Record<string, number>; // HBAR for one token when the agent wrote the sheet
  nav: number; // HBAR for one share when the agent wrote the sheet
  feeBps: number; // fee on deposits and redemptions
  targets: Record<string, number>; // weights of the pool value, HBAR included
  by: "llm" | "rule";
  why: string;
};

export type Market = Record<string, number>; // HBAR for one whole token
export type Balances = Record<string, bigint>; // smallest units, by symbol
export type Leg = { sell: string; buy: string; amountIn: bigint };

export const HBAR = "HBAR";
export const SHARE = "SHARE";
export const HBAR_DEC = 8;
export const SHARE_DEC = 6;
export const SHARE_SUPPLY = 1_000_000_000n * 10n ** BigInt(SHARE_DEC); // fixed, no mint key

/** Limits that the guard applies. The agent cannot change them. */
export const RULES = {
  minSideBps: 10, // each side is at least this far from the reference price
  minRoundTripBps: 40, // bid distance + ask distance
  maxSideBps: 1000,
  maxSkewBps: 100, // the curve center is at most this far from the reference price
  minDepthFrac: 0.05, // curve depth, as a part of the inventory (buy side) or of the spare HBAR (sell side)
  maxDepthFrac: 1,
  maxFlatFrac: 0.25, // flat zone, as a part of the inventory
  minBandBps: 25, // the band also wakes the agent: a price that leaves it calls the model
  maxBandBps: 500,
  fallbackSideBps: 100, // fee of each side when no live sheet exists
  minHbarFrac: 0.1, // token purchases from users must leave this part of the pool value in HBAR
  feeBps: 30,
  priceTolBps: 15, // permitted price move between the quote and the signature
  maxSheetAgeS: 4500,
  maxJumpBps: 300, // no token trades if the reference price moved more than this since the last sample
  maxRebalanceFrac: 0.15, // one hedge trade, as a part of the pool value
  maxSlippageBps: 150,
  feeBufferTinybar: 200_000_000n, // 2 HBAR stay in the pool for network fees
} as const;

export const decimalsOf = (symbol: string, tokens: Token[]): number => {
  if (symbol === HBAR) return HBAR_DEC;
  if (symbol === SHARE) return SHARE_DEC;
  const t = tokens.find((t) => t.symbol === symbol);
  if (!t) throw new Error(`unknown asset ${symbol}`);
  return t.decimals;
};

/** Whole amount to smallest units. Rounds down. */
export const units = (x: number, dec: number): bigint => BigInt(Math.floor(x * 10 ** dec + 1e-9));
export const whole = (u: bigint, dec: number): number => Number(u) / 10 ** dec;

/** Pool value in HBAR. The pool's own shares are not an asset. */
export function poolValue(bal: Balances, market: Market, tokens: Token[]): number {
  let v = whole(bal[HBAR] ?? 0n, HBAR_DEC);
  for (const t of tokens) v += whole(bal[t.symbol] ?? 0n, t.decimals) * (market[t.symbol] ?? 0);
  return v;
}

/** HBAR for one share. Shares that the pool holds are not in circulation. */
export function navPerShare(bal: Balances, market: Market, tokens: Token[]): number {
  const circulating = whole(SHARE_SUPPLY - (bal[SHARE] ?? SHARE_SUPPLY), SHARE_DEC);
  return circulating <= 0 ? 1 : poolValue(bal, market, tokens) / circulating;
}

/**
 * Share price for a deposit or a redemption. anchor = the reference prices of the last sample.
 * If the prices moved since then, the pool uses the value that is safer for the investors who stay.
 * A short push of the reference price thus cannot buy shares cheap or redeem them dear.
 */
export function shareNav(side: "deposit" | "redeem", bal: Balances, market: Market, tokens: Token[], anchor?: Market): number {
  const now = navPerShare(bal, market, tokens);
  if (!anchor) return now;
  const before = navPerShare(bal, { ...market, ...anchor }, tokens);
  return side === "deposit" ? Math.max(now, before) : Math.min(now, before);
}

/** A line with the guard bounds applied. The guard prices with this, not with the raw line. */
export function effLine(l: Line): Line {
  const num = (x: number, lo: number, hi: number, dflt: number) => Math.min(hi, Math.max(lo, Number.isFinite(x) ? x : dflt));
  let bidBps = num(l.bidBps, RULES.minSideBps, RULES.maxSideBps, RULES.maxSideBps);
  let askBps = num(l.askBps, RULES.minSideBps, RULES.maxSideBps, RULES.maxSideBps);
  const short = RULES.minRoundTripBps - (bidBps + askBps);
  if (short > 0) {
    bidBps += short / 2;
    askBps += short / 2;
  }
  return {
    bidBps,
    askBps,
    skewBps: num(l.skewBps, -RULES.maxSkewBps, RULES.maxSkewBps, 0),
    flat: num(l.flat, 0, Infinity, 0),
    tAsk: num(l.tAsk, 1e-9, Infinity, 1e-9),
    tBid: num(l.tBid, 1e-9, Infinity, 1e-9),
    bandBps: num(l.bandBps, RULES.minBandBps, RULES.maxBandBps, RULES.minBandBps),
  };
}

/** A wide curve from the balances, for the time when no live sheet exists. Trades go on, at worse prices. */
export function fallbackLine(inventory: number, spareHbar: number, ref: number): Line {
  const s = RULES.fallbackSideBps;
  return { bidBps: s, askBps: s, skewBps: 0, flat: 0, tAsk: Math.max(1e-9, inventory), tBid: Math.max(1e-9, spareHbar / ref), bandBps: 0 };
}

/**
 * HBAR that the desk took in on the curve when its position is x tokens (x > 0: users bought x tokens net).
 * c = center price. Flat zone: c per token. Past it: constant product with depth T.
 */
export function curveG(x: number, c: number, l: Line): number {
  const F = l.flat;
  if (Math.abs(x) <= F) return c * x;
  if (x > 0) {
    const q = x - F;
    return q >= l.tAsk ? Infinity : c * F + (c * l.tAsk * q) / (l.tAsk - q);
  }
  const q = -x - F;
  return -c * F - (c * l.tBid * q) / (l.tBid + q);
}

/** The inverse of curveG: the position at which the desk took in g HBAR. */
export function curveGinv(g: number, c: number, l: Line): number {
  const F = l.flat;
  if (Math.abs(g) <= c * F) return g / c;
  if (g > 0) {
    const r = g - c * F;
    return F + (r * l.tAsk) / (c * l.tAsk + r);
  }
  const r = -g - c * F;
  return r >= c * l.tBid ? -Infinity : -F - (r * l.tBid) / (c * l.tBid - r);
}

/**
 * lines: the curves to price with. pos: the desk position on each curve, whole tokens.
 * flatOff: tokens whose reference left the band, so the flat zone is off.
 */
export type QuoteCtx = { market: Market; lines: Record<string, Line>; nav: number; tokens: Token[]; pos?: Record<string, number>; flatOff?: string[] };

/** Amount that the user gets. Rounds down, in favour of the pool. */
export function quoteOut(leg: Leg, q: QuoteCtx): bigint {
  if ((leg.sell === HBAR) === (leg.buy === HBAR)) throw new Error("one side must be HBAR");
  const userPaysHbar = leg.sell === HBAR;
  const other = userPaysHbar ? leg.buy : leg.sell;
  const amountIn = whole(leg.amountIn, decimalsOf(leg.sell, q.tokens));
  const dec = decimalsOf(leg.buy, q.tokens);
  if (other === SHARE) {
    const price = q.nav * (1 + ((userPaysHbar ? 1 : -1) * RULES.feeBps) / 1e4);
    return units(userPaysHbar ? amountIn / price : amountIn * price, dec);
  }
  const line = q.lines[other];
  const ref = q.market[other];
  if (!line || !(ref > 0)) throw new Error(`no quote for ${other}`);
  const l = effLine(line);
  if (q.flatOff?.includes(other)) l.flat = 0;
  const c = ref * (1 + l.skewBps / 1e4);
  const x = q.pos?.[other] ?? 0;
  const out = userPaysHbar
    ? curveGinv(curveG(x, c, l) + amountIn / (1 + l.askBps / 1e4), c, l) - x
    : (curveG(x, c, l) - curveG(x - amountIn, c, l)) * (1 - l.bidBps / 1e4);
  return Number.isFinite(out) && out > 0 ? units(out, dec) : 0n;
}

/** SaucerSwap V1 pool reserves, whole units. */
export type Pools = Record<string, { hbar: number; token: number }>;

/** What SaucerSwap V1 gives for amountIn whole units (fee 0.3%). */
export function saucerOut(p: { hbar: number; token: number }, userPaysHbar: boolean, amountIn: number): number {
  const a = amountIn * 0.997;
  return userPaysHbar ? (p.token * a) / (p.hbar + a) : (p.hbar * a) / (p.token + a);
}
