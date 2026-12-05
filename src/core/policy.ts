// What the agent sees, what it decides, and how a decision becomes a sheet.
// The clamp in toSheet() makes each decision obey the guard rules before publication.

import {
  HBAR,
  HBAR_DEC,
  RULES,
  effLine,
  navPerShare,
  poolValue,
  units,
  whole,
  type Balances,
  type Line,
  type Market,
  type Sheet,
  type Token,
} from "./desk.ts";
import type { Used } from "./guard.ts";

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
  boughtByUsersPct: number; // part of the buy limit that users took
  soldByUsersPct: number;
};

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

/** The decision. Fractions are parts of the inventory that one sheet offers. */
export type Decision = {
  lines: Record<string, { bidBps: number; askBps: number; buyFrac: number; sellFrac: number }>;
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

export function snapshot(a: { tokens: Token[]; bal: Balances; market: Market; samples: Sample[]; sheet: Sheet | null; used: Used; now: number; defaultTargets: Record<string, number> }): Snapshot {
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
      const line = a.sheet?.lines[t.symbol];
      const live = a.sheet && a.used.seq === a.sheet.seq;
      const part = (u: bigint | undefined, max: number | undefined) => (live && max && max > 0 ? pct(whole(u ?? 0n, t.decimals) / max) : 0);
      return {
        symbol: t.symbol,
        price,
        priceChangePct: a.sheet?.ref[t.symbol] ? pct(price / a.sheet.ref[t.symbol] - 1) : 0,
        signalVolBps: Math.round(hourlyVolBps(series)),
        signalTrendPct: series.length > 1 ? pct(series[series.length - 1].p / series[0].p - 1) : 0,
        inventory,
        weight: value > 0 ? (inventory * price) / value : 0,
        target: targets[t.symbol] ?? 0,
        boughtByUsersPct: part(a.used.buy[t.symbol], line?.maxBuy),
        soldByUsersPct: part(a.used.sell[t.symbol], line?.maxSell),
      };
    }),
  };
}

/** The fixed rule. The agent uses it when the model is not available. It is also the baseline in the prompt. */
export function rulePolicy(s: Snapshot, defaultTargets: Record<string, number>): Decision {
  const lines: Decision["lines"] = {};
  for (const t of s.tokens) {
    const half = 25 + 0.4 * t.signalVolBps; // wider when the real market moves more
    const skew = Math.max(-0.5, Math.min(0.5, (t.weight - t.target) * 4)); // too much inventory: sell cheaper, buy lower
    const calm = 1 / (1 + t.signalVolBps / 150); // smaller limits when the real market moves more
    lines[t.symbol] = {
      bidBps: half * (1 + skew),
      askBps: half * (1 - skew),
      buyFrac: RULES.maxLineFrac * calm,
      sellFrac: RULES.maxLineFrac * calm,
    };
  }
  return { lines, targets: defaultTargets, why: "Fixed rule: spread and limits follow mainnet volatility, quotes lean against inventory." };
}

/** Makes a valid sheet from a decision. Each value gets the guard bounds. */
export function toSheet(d: Decision, a: { tokens: Token[]; bal: Balances; market: Market; seq: number; now: number; ttl: number; by: Sheet["by"]; defaultTargets: Record<string, number> }): Sheet {
  const value = poolValue(a.bal, a.market, a.tokens);
  const frac = (x: number) => Math.min(RULES.maxLineFrac, Math.max(0, Number.isFinite(x) ? x : 0));
  const round = (x: number, dp: number) => Math.round(x * 10 ** dp) / 10 ** dp;
  const spareHbar = Math.max(0, whole(a.bal[HBAR] ?? 0n, HBAR_DEC) - RULES.minHbarFrac * value);

  const lines: Record<string, Line> = {};
  const ref: Record<string, number> = {};
  for (const t of a.tokens) {
    const price = a.market[t.symbol];
    const want = d.lines[t.symbol];
    if (!(price > 0) || !want) continue;
    const l = effLine({ bidBps: want.bidBps, askBps: want.askBps, maxBuy: 0, maxSell: 0 });
    lines[t.symbol] = {
      bidBps: round(l.bidBps, 1),
      askBps: round(l.askBps, 1),
      maxBuy: round(frac(want.buyFrac) * whole(a.bal[t.symbol] ?? 0n, t.decimals), 4),
      maxSell: round((frac(want.sellFrac) * spareHbar) / price, 4),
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
