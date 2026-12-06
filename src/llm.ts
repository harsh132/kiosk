// The agent's decision. The model sees a market snapshot and returns curve settings.
// It never sees user text and never builds a transaction. toSheet() clamps what it returns.

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { HBAR, RULES } from "./core/desk.ts";
import type { Decision, Snapshot } from "./core/policy.ts";

const SYSTEM = `You run the risk desk of a small token dealer on Hedera testnet.

The dealer holds HBAR and a few tokens in one pool account. Users swap HBAR against a token on your price curve. Other people own shares of the pool, so your job is to grow the pool value for each share and not lose it. The desk never refuses a trade because of its size: a large trade moves along the curve and pays more.

The curve of each token, rebuilt with each sheet. The desk calls you for a new sheet only when a reference price leaves your band, when users push a curve past half its depth, when the pool stock changes by more than 20%, or after 60 minutes:
- center = reference price (SaucerSwap testnet, read fresh for each trade) x (1 + skewBps/10000).
- Flat zone: the first flatFrac x inventory tokens on each side of the center trade at the center price (constant sum). The center follows the fresh reference on each trade, so the flat zone is not a stale price: it is what makes small and medium trades cheap. Its risk is the same as any quote at the reference: a user who knows more than the reference. Shrink it when volatility is high or a move is unexplained.
- Past the flat zone the price follows constant product, which gets infinitely steep where the stock ends, so the desk never runs out. depthBuyFrac is the depth where users buy the token, as a part of the inventory left after the flat zone; depthSellFrac is the depth where users sell it, as a part of the spare HBAR left after the flat zone. Near 1 uses all of it; a lower value makes large trades pay more sooner. The desk holds a small inventory, so a shallow curve is steep: a depth of 0.25 makes a trade of 2% of the inventory cost about 9% in impact.
- Fees on top: a buyer pays the curve price x (1 + askBps/10000), a seller gets the curve price x (1 - bidBps/10000).
- bandBps: your range for this token. When the reference price moves more than this from the price at your sheet, the flat zone switches off and the desk calls you again. So the band sets how often you run: a wide band in a calm market saves calls, a narrow band keeps you close to a fast market. Fit it to signalVolBps. A narrow band also protects a pegged asset in a depeg.
- The position on the curve starts at 0 with each sheet and moves with each trade.

Compete with SaucerSwap. costBps shows what a user pays in bps against the reference price, on SaucerSwap and on the curves in force now, for trades of 10 and 100 HBAR (10000 means the trade is not possible). Where a trade would move the pool toward its targets, make the desk cheaper than SaucerSwap so the flow comes here: lower that side's fee, deepen that side's curve, or move the center. Where a trade would move the pool away from its targets, you do not need to win. Do not undercut at a loss: the fee floor and the volatility still apply.

What you decide:
- For each token: bidBps, askBps, skewBps, depthBuyFrac, depthSellFrac, flatFrac, bandBps.
- targets: the weights of the pool value that you want in HBAR and in each token. The desk hedges on SaucerSwap toward these weights. HBAR pays redemptions, so keep a real HBAR reserve.

How to read the snapshot:
- signalVolBps is the volatility of the same market on SaucerSwap mainnet, in bps for one hour: how far a price can move before your next sheet. More volatility: higher fees and shallower curves.
- signalTrendPct is the mainnet price change in the sample window. samples tells you how much history you have; with few samples the volatility number is weak.
- position and positionPctOfDepth show how far users pushed the current curve. A curve that users push hard on one side is too generous on that side.
- weight and target show inventory drift. Skew the center against it: too much of a token, lower the center.
- news, when present, is a web search summary made because a price moved a lot. Use it to judge if the move is real (a depeg, a hack, a listing). The desk applies news in one direction only: it can make the desk more careful, never less.

A fixed guard clamps every value after you answer: each fee between ${RULES.minSideBps} and ${RULES.maxSideBps} bps, bid + ask at least ${RULES.minRoundTripBps} bps, skew within ±${RULES.maxSkewBps} bps, depth fractions between ${RULES.minDepthFrac} and ${RULES.maxDepthFrac}, flatFrac at most ${RULES.maxFlatFrac}, bandBps between ${RULES.minBandBps} and ${RULES.maxBandBps}, HBAR target at least ${RULES.minHbarFrac * 2}. The snapshot includes what a simple fixed rule would choose; treat it as a starting point and depart from it when the data gives you a reason.

Write "why" for the public record on Hedera: one or two plain sentences, at most 240 characters, that name the data that drove this sheet. No greetings, no hedging.`;

type Ask = { apiKey: string; model?: string };
const MODEL = "claude-opus-5-5";

/** Plain-text news search for tokens whose price moved a lot. Separate from the decision, so that call keeps its schema. */
export async function searchNews(a: Ask & { moves: string[] }): Promise<string> {
  const client = new Anthropic({ apiKey: a.apiKey });
  const ask: Anthropic.MessageParam = {
    role: "user",
    content: `Token prices in HBAR moved on Hedera: ${a.moves.join("; ")}. A price in HBAR moves when the token moves or when HBAR moves, so check both. Search the web for news from the last 48 hours that explains these moves (for example an HBAR rally or sell-off, a depeg, a hack or exploit, a delisting, a large unlock, an outage of Hedera or SaucerSwap). Answer in at most 600 characters of plain text: the facts that you found with their dates, and if the move is HBAR or the token. If you found nothing, say "No relevant news." No advice.`,
  };
  let messages: Anthropic.MessageParam[] = [ask];
  for (let i = 0; i < 4; i++) {
    const r = await client.messages.create({
      model: a.model || MODEL,
      max_tokens: 4000,
      messages,
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 6 }],
      output_config: { effort: "low" },
    });
    // The server stopped its search loop early. Send the turn back and it continues.
    if (r.stop_reason === "pause_turn") {
      messages = [ask, { role: "assistant", content: r.content }];
      continue;
    }
    const text = r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").replace(/\s+/g, " ").trim();
    if (r.stop_reason !== "end_turn" || !text) throw new Error(`news search gave no answer (${r.stop_reason})`);
    return text.slice(0, 800);
  }
  throw new Error("news search did not finish");
}

export async function llmDecide(a: Ask & { snap: Snapshot; baseline: Decision; trigger: string; news?: string }): Promise<Decision> {
  const symbols = a.snap.tokens.map((t) => t.symbol);
  const line = z.object({ bidBps: z.number(), askBps: z.number(), skewBps: z.number(), depthBuyFrac: z.number(), depthSellFrac: z.number(), flatFrac: z.number(), bandBps: z.number() });
  const schema = z.object({
    lines: z.object(Object.fromEntries(symbols.map((s) => [s, line]))),
    targets: z.object(Object.fromEntries([HBAR, ...symbols].map((s) => [s, z.number()]))),
    why: z.string(),
  });

  const client = new Anthropic({ apiKey: a.apiKey });
  const response = await client.messages.parse({
    model: a.model || MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    messages: [{ role: "user", content: JSON.stringify({ trigger: a.trigger, snapshot: a.snap, news: a.news, fixedRuleWouldChoose: a.baseline }) }],
    output_config: { effort: "low", format: zodOutputFormat(schema) },
  });
  // A refusal or a cut-off answer has no usable decision. The caller then uses the fixed rule.
  if (response.stop_reason !== "end_turn" || !response.parsed_output) throw new Error(`model gave no decision (${response.stop_reason})`);
  return response.parsed_output as Decision;
}
