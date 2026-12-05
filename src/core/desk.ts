// Pure desk logic: units, prices, quotes and the share value. No network code.

export type Token = { symbol: string; id: string; decimals: number };

/** One line of the quote sheet. bid/ask are distances from the reference price. */
export type Line = { bidBps: number; askBps: number; maxBuy: number; maxSell: number };

/** The quote sheet that the agent publishes on HCS. Amounts are whole tokens. */
export type Sheet = {
  k: "sheet";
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
  maxLineFrac: 0.25, // one sheet offers at most this part of an inventory
  minHbarFrac: 0.1, // token purchases from users must leave this part of the pool value in HBAR
  feeBps: 30,
  priceTolBps: 15, // permitted price move between the quote and the signature
  maxSheetAgeS: 900,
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
  const clamp = (x: number) => Math.min(RULES.maxSideBps, Math.max(RULES.minSideBps, Number.isFinite(x) ? x : RULES.maxSideBps));
  let bidBps = clamp(l.bidBps);
  let askBps = clamp(l.askBps);
  const short = RULES.minRoundTripBps - (bidBps + askBps);
  if (short > 0) {
    bidBps += short / 2;
    askBps += short / 2;
  }
  return { bidBps, askBps, maxBuy: Math.max(0, l.maxBuy || 0), maxSell: Math.max(0, l.maxSell || 0) };
}

export type QuoteCtx = { market: Market; lines: Record<string, Line>; nav: number; tokens: Token[] };

/** HBAR for one unit of the other asset, on the side that the user gets. */
export function sidePrice(leg: Pick<Leg, "sell" | "buy">, q: QuoteCtx): number {
  if ((leg.sell === HBAR) === (leg.buy === HBAR)) throw new Error("one side must be HBAR");
  const userPaysHbar = leg.sell === HBAR;
  const other = userPaysHbar ? leg.buy : leg.sell;
  if (other === SHARE) return q.nav * (1 + ((userPaysHbar ? 1 : -1) * RULES.feeBps) / 1e4);
  const line = q.lines[other];
  const ref = q.market[other];
  if (!line || !(ref > 0)) throw new Error(`no quote for ${other}`);
  const l = effLine(line);
  return userPaysHbar ? ref * (1 + l.askBps / 1e4) : ref * (1 - l.bidBps / 1e4);
}

/** Amount that the user gets. Rounds down, in favour of the pool. */
export function quoteOut(leg: Leg, q: QuoteCtx): bigint {
  const price = sidePrice(leg, q);
  const amountIn = whole(leg.amountIn, decimalsOf(leg.sell, q.tokens));
  const out = leg.sell === HBAR ? amountIn / price : amountIn * price;
  return units(out, decimalsOf(leg.buy, q.tokens));
}
