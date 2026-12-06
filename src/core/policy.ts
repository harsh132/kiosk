// What the agent sees, what it decides, and how a decision becomes a sheet.
// The clamp in toSheet() makes each decision obey the guard rules before publication.

import {
  HBAR,
  HBAR_DEC,
  RULES,
  effLine,
  navPerShare,
  poolValue,
  quoteOut,
  saucerOut,
  units,
  whole,
  type Balances,
  type Line,
  type Market,
  type Pools,
  type Sheet,
  type Token,
} from "./desk.ts";

/** One price sample. test = SaucerSwap testnet (the reference), main = SaucerSwap mainnet (the risk signal). */
export type Sample = { t: number; test: Market; main: Market };

export type TokenView = {
  symbol: string;
  price: number; // HBAR for one token, testnet reference
  priceChangePct: number; // since the last sheet
  signalVolBps: number; // mainnet volatility, bps for one hour
  signalTrendPct: number; // mainnet price change in the sample window
  inventory: number; // whole tokens
  weight: number; // part of the pool value
  target: number;
  position: number; // tokens that users bought net on the current curve (negative: sold)
  positionPctOfDepth: number; // position as a part of flat zone + depth on that side
  /** Cost to a user in bps against the reference price: buy = pays HBAR, sell = gets HBAR, for trades of 10 and 100 HBAR. */
  costBps: { saucer: Costs; topiary: Costs };
  saucerReserves: { hbar: number; token: number } | null;
};
export type Costs = { buy10: number; buy100: number; sell10: number; sell100: number };
export type Curves = { lines: Record<string, Line>; pos: Record<string, number>; flatOff: string[] };

/** The market snapshot that the agent decides on. */
export type Snapshot = {
  poolValueHbar: number;
  navPerShare: number;
  hbarWeight: number;
  hbarTarget: number;
  sheetAgeS: number | null;
  samples: number;
  tokens: TokenView[];
};

/**
 * The decision for each token. flatFrac: flat zone, as a part of the inventory.
 * depthBuyFrac: curve depth where users buy, as a part of the inventory that is left after the flat zone.
 * depthSellFrac: depth where users sell, as a part of the spare HBAR (in tokens) that is left after the flat zone.
 */
export type CurveChoice = { bidBps: number; askBps: number; skewBps: number; depthBuyFrac: number; depthSellFrac: number; flatFrac: number; bandBps: number };
export type Decision = {
  lines: Record<string, CurveChoice>;
  targets: Record<string, number>;
  why: string;
};

const stdev = (xs: number[]) => {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};

/** Volatility of a price series, in bps for one hour. */
export function hourlyVolBps(samples: { t: number; p: number }[]): number {
  const s = samples.filter((x) => x.p > 0);
  if (s.length < 3) return 0;
  const rets = s.slice(1).map((x, i) => Math.log(x.p / s[i].p));
  const stepS = (s[s.length - 1].t - s[0].t) / 1000 / (s.length - 1);
  return stdev(rets) * Math.sqrt(3600 / Math.max(stepS, 1)) * 1e4;
}

/** Cost in bps against the reference price for the four sample trades. */
function costs(ref: number, out: (userPaysHbar: boolean, amountIn: number) => number): Costs {
  const bps = (x: number) => (Number.isFinite(x) ? Math.round(x * 1e4) : 10_000);
  const buy = (h: number) => bps(1 - (out(true, h) * ref) / h);
  const sell = (h: number) => bps(1 - out(false, h / ref) / h);
  return { buy10: buy(10), buy100: buy(100), sell10: sell(10), sell100: sell(100) };
}

export function snapshot(a: { tokens: Token[]; bal: Balances; market: Market; samples: Sample[]; sheet: Sheet | null; curves: Curves; pools: Pools; now: number; defaultTargets: Record<string, number> }): Snapshot {
  const value = poolValue(a.bal, a.market, a.tokens);
  const targets = a.sheet?.targets ?? a.defaultTargets;
  const pct = (x: number) => Math.round(x * 1e4) / 100;
  return {
    poolValueHbar: value,
    navPerShare: navPerShare(a.bal, a.market, a.tokens),
    hbarWeight: value > 0 ? whole(a.bal[HBAR] ?? 0n, HBAR_DEC) / value : 1,
    hbarTarget: targets[HBAR] ?? 0,
    sheetAgeS: a.sheet ? Math.round((a.now - a.sheet.ts) / 1000) : null,
    samples: a.samples.length,
    tokens: a.tokens.map((t) => {
      const series = a.samples.map((s) => ({ t: s.t, p: s.main[t.symbol] ?? 0 })).filter((x) => x.p > 0);
      const price = a.market[t.symbol] ?? 0;
      const inventory = whole(a.bal[t.symbol] ?? 0n, t.decimals);
      const pool = a.pools[t.symbol] ?? null;
      const line = a.curves.lines[t.symbol];
      const x = a.curves.pos[t.symbol] ?? 0;
      const room = line ? line.flat + (x >= 0 ? line.tAsk : line.tBid) : 0;
      const topiary = (userPaysHbar: boolean, amountIn: number) => {
        if (!line) return 0;
        const sell = userPaysHbar ? HBAR : t.symbol;
        const buy = userPaysHbar ? t.symbol : HBAR;
        const dec = userPaysHbar ? HBAR_DEC : t.decimals;
        const out = quoteOut({ sell, buy, amountIn: units(amountIn, dec) }, { ...a.curves, market: a.market, nav: 1, tokens: a.tokens });
        return whole(out, userPaysHbar ? t.decimals : HBAR_DEC);
      };
      return {
        symbol: t.symbol,
        price,
        priceChangePct: a.sheet?.ref[t.symbol] ? pct(price / a.sheet.ref[t.symbol] - 1) : 0,
        signalVolBps: Math.round(hourlyVolBps(series)),
        signalTrendPct: series.length > 1 ? pct(series[series.length - 1].p / series[0].p - 1) : 0,
        inventory,
        weight: value > 0 ? (inventory * price) / value : 0,
        target: targets[t.symbol] ?? 0,
        position: Number(x.toPrecision(6)),
        positionPctOfDepth: room > 0 ? pct(Math.abs(x) / room) : 0,
        costBps: { saucer: pool && price > 0 ? costs(price, (p, n) => saucerOut(pool, p, n)) : costs(1, () => 0), topiary: price > 0 ? costs(price, topiary) : costs(1, () => 0) },
        saucerReserves: pool,
      };
    }),
  };
}

/** The fixed rule. The agent uses it when the model is not available. It is also the baseline in the prompt. */
export function rulePolicy(s: Snapshot, defaultTargets: Record<string, number>): Decision {
  const lines: Decision["lines"] = {};
  for (const t of s.tokens) {
    const half = 25 + 0.4 * t.signalVolBps; // wider when the real market moves more
    const calm = 1 / (1 + t.signalVolBps / 150); // shallower curves when the real market moves more
    // Undercut the SaucerSwap cost of a small trade, but never below the guard floor (effLine adds it).
    const under = (saucerBps: number) => Math.max(RULES.minSideBps, Math.min(half, saucerBps - 5));
    lines[t.symbol] = {
      bidBps: under(t.costBps.saucer.sell10),
      askBps: under(t.costBps.saucer.buy10),
      skewBps: Math.max(-RULES.maxSkewBps, Math.min(RULES.maxSkewBps, -(t.weight - t.target) * 1000)), // too much inventory: lower center
      depthBuyFrac: 0.9,
      depthSellFrac: 0.9,
      flatFrac: 0.2 * calm, // the flat zone makes small trades cheap; it shrinks when the market moves more
      bandBps: 100, // the fixed rule wakes the agent on a 1% move
    };
  }
  return { lines, targets: defaultTargets, why: "Fixed rule: fees undercut SaucerSwap within the floor, curve depth follows mainnet volatility, center leans against inventory." };
}

/** After a news search the decision can only take less risk than the fixed rule: higher fees, shallower curves. */
export function cautious(d: Decision, base: Decision): Decision {
  const lines: Decision["lines"] = {};
  for (const [sym, b] of Object.entries(base.lines)) {
    const l = d.lines[sym] ?? b;
    lines[sym] = {
      bidBps: Math.max(l.bidBps, b.bidBps),
      askBps: Math.max(l.askBps, b.askBps),
      skewBps: l.skewBps,
      depthBuyFrac: Math.min(l.depthBuyFrac, b.depthBuyFrac),
      depthSellFrac: Math.min(l.depthSellFrac, b.depthSellFrac),
      flatFrac: Math.min(l.flatFrac, b.flatFrac),
      bandBps: Math.min(l.bandBps, b.bandBps),
    };
  }
  return { ...d, lines };
}

/** Makes a valid sheet from a decision. Each value gets the guard bounds. */
export function toSheet(d: Decision, a: { tokens: Token[]; bal: Balances; market: Market; seq: number; now: number; ttl: number; by: Sheet["by"]; defaultTargets: Record<string, number> }): Sheet {
  const value = poolValue(a.bal, a.market, a.tokens);
  const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(x) ? x : lo));
  const round = (x: number, dp: number) => Math.round(x * 10 ** dp) / 10 ** dp;
  const spareHbar = Math.max(0, whole(a.bal[HBAR] ?? 0n, HBAR_DEC) - RULES.minHbarFrac * value);

  const lines: Record<string, Line> = {};
  const ref: Record<string, number> = {};
  for (const t of a.tokens) {
    const price = a.market[t.symbol];
    const want = d.lines[t.symbol];
    if (!(price > 0) || !want) continue;
    const inv = whole(a.bal[t.symbol] ?? 0n, t.decimals);
    const l = effLine({ bidBps: want.bidBps, askBps: want.askBps, skewBps: want.skewBps, flat: 0, tAsk: 1, tBid: 1, bandBps: want.bandBps });
    const flat = round(clamp(want.flatFrac, 0, RULES.maxFlatFrac) * inv, 4);
    lines[t.symbol] = {
      bidBps: round(l.bidBps, 1),
      askBps: round(l.askBps, 1),
      skewBps: round(l.skewBps, 1),
      flat,
      // Depth is a part of what is left after the flat zone, so the curve is infinitely steep where the stock ends.
      tAsk: round(clamp(want.depthBuyFrac, RULES.minDepthFrac, RULES.maxDepthFrac) * Math.max(0, inv - flat), 4),
      tBid: round(clamp(want.depthSellFrac, RULES.minDepthFrac, RULES.maxDepthFrac) * Math.max(0, spareHbar / price - flat), 4),
      bandBps: round(l.bandBps, 0),
    };
    ref[t.symbol] = Number(price.toPrecision(8));
  }

  // Targets: positive weights that sum to 1, with the HBAR reserve.
  const symbols = [HBAR, ...a.tokens.map((t) => t.symbol)];
  let targets: Record<string, number> = {};
  for (const s of symbols) targets[s] = Math.max(0, Number(d.targets?.[s]) || 0);
  let sum = symbols.reduce((x, s) => x + targets[s], 0);
  if (!(sum > 0) || targets[HBAR] / sum < RULES.minHbarFrac * 2) {
    targets = { ...a.defaultTargets };
    sum = symbols.reduce((x, s) => x + (targets[s] ?? 0), 0);
  }
  for (const s of symbols) targets[s] = round((targets[s] ?? 0) / sum, 3);

  return {
    k: "sheet",
    v: 2,
    seq: a.seq,
    ts: a.now,
    ttl: a.ttl,
    lines,
    ref,
    nav: Number(navPerShare(a.bal, a.market, a.tokens).toPrecision(8)),
    feeBps: RULES.feeBps,
    targets,
    by: a.by,
    why: String(d.why ?? "").replace(/\s+/g, " ").trim().slice(0, 300),
  };
}

export type Hedge = { token: Token; kind: "buy" | "sell"; amountIn: bigint; minOut: bigint; valueHbar: number };

/** One hedge trade toward the target weights, or null if the pool is near its targets. */
export function planHedge(a: { tokens: Token[]; bal: Balances; market: Market; targets: Record<string, number>; minDriftFrac?: number }): Hedge | null {
  const value = poolValue(a.bal, a.market, a.tokens);
  if (!(value > 0)) return null;
  let best: { token: Token; drift: number } | null = null;
  for (const t of a.tokens) {
    const price = a.market[t.symbol];
    if (!(price > 0)) continue;
    const drift = (whole(a.bal[t.symbol] ?? 0n, t.decimals) * price) / value - (a.targets[t.symbol] ?? 0);
    if (!best || Math.abs(drift) > Math.abs(best.drift)) best = { token: t, drift };
  }
  if (!best || Math.abs(best.drift) < (a.minDriftFrac ?? 0.03)) return null;

  const { token, drift } = best;
  const price = a.market[token.symbol];
  let valueHbar = Math.min(Math.abs(drift), RULES.maxRebalanceFrac * 0.95) * value;
  const keep = 1 - RULES.maxSlippageBps / 1e4 + 0.002; // a little above the guard minimum
  if (drift < 0) {
    // Too little of the token: buy it with HBAR, but keep the HBAR reserve.
    const spare = whole(a.bal[HBAR] ?? 0n, HBAR_DEC) - RULES.minHbarFrac * value - 1;
    valueHbar = Math.min(valueHbar, spare);
    if (valueHbar < 1) return null;
    return { token, kind: "buy", amountIn: units(valueHbar, HBAR_DEC), minOut: units((valueHbar / price) * keep, token.decimals), valueHbar };
  }
  if (valueHbar < 1) return null;
  return { token, kind: "sell", amountIn: units(valueHbar / price, token.decimals), minOut: units(valueHbar * keep, HBAR_DEC), valueHbar };
}
