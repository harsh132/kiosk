// The desk agent. One Durable Object runs the loop: sample prices, decide, publish the sheet on HCS, hedge.
// The Worker below gives it a small HTTP API for the swap page and for other agents.

import { Agent, getAgentByName } from "agents";
import { AccountCreateTransaction, Client, Hbar, PrivateKey, PublicKey, TopicMessageSubmitTransaction, Transaction, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { DEFAULT_TARGETS, NET, TIMING, TOKENS } from "./config.ts";
import { GuardError, accountView, buildHedge, buildSwap, guardCheck, hashscanTx, makeGuard, poolClient, refPools, send, signalPrices, tokenList, type GuardInput } from "./chain.ts";
import { HBAR, HBAR_DEC, RULES, SHARE, SHARE_DEC, SHARE_SUPPLY, decimalsOf, navPerShare, poolValue, quoteOut, shareNav, units, whole, type Balances, type Leg, type Market, type Pools, type Sheet } from "./core/desk.ts";
import { activeCurves, reserve, type Used } from "./core/guard.ts";
import { cautious, planHedge, rulePolicy, snapshot, toSheet, type Sample } from "./core/policy.ts";
import { llmDecide, searchNews } from "./llm.ts";

const FAUCET = { hbar: 15, perDay: 12 }; // demo wallets
const MIN_HEDGE_HBAR = 5; // a smaller hedge costs more gas than it is worth
const HEDGE_PAUSE_S = 1800; // after a failed hedge, so that a revert cannot spend gas each minute
const NEWS = { movePct: 2, trendPct: 5, everyS: 1800 }; // a web search only after a large move, at most this often

type Event = { t: number; kind: "sheet" | "swap" | "hedge" | "refused" | "error" | "news"; text: string; tx?: string };
type Fresh = { market: Market; bal: Balances; pools: Pools };
type DeskState = {
  sheet: Sheet | null;
  sheetTx: string | null;
  used: { seq: number; buy: Record<string, string>; sell: Record<string, string> }; // bigint as text
  samples: (Sample & { nav?: number })[];
  events: Event[];
  stats: { sheets: number; byLlm: number; swaps: number; volumeHbar: number; earnedHbar: number; hedges: number; refused: number };
  faucet: { day: string; n: number };
  inv?: Record<string, string>; // pool stock at the last sheet, bigint as text
};
export type Result = { ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string };

const ok = (data: Record<string, unknown>): Result => ({ ok: true, data });
const fail = (status: number, error: string): Result => ({ ok: false, status, error });
const mapValues = <A, B>(r: Record<string, A>, f: (a: A) => B) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, f(v)]));
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export class Desk extends Agent<Env, DeskState> {
  initialState: DeskState = {
    sheet: null,
    sheetTx: null,
    used: { seq: 0, buy: {}, sell: {} },
    samples: [],
    events: [],
    stats: { sheets: 0, byLlm: 0, swaps: 0, volumeHbar: 0, earnedHbar: 0, hedges: 0, refused: 0 },
    faucet: { day: "", n: 0 },
  };

  #busy = false;
  #client?: Client;
  #guard?: ReturnType<typeof makeGuard>;
  #view?: { t: number; data: Record<string, unknown> };
  #newsAt = 0;
  #hedgeAfter = 0;

  async onStart() {
    await this.scheduleEvery(TIMING.sampleS, "tick"); // safe to call again: the same schedule is not added twice
  }

  // ---- helpers ----

  get #pool(): Client {
    return (this.#client ??= poolClient(this.env.POOL_ID, PrivateKey.fromStringDer(this.env.AGENT_KEY)));
  }
  get #guardSign() {
    return (this.#guard ??= makeGuard(PrivateKey.fromStringDer(this.env.GUARD_KEY)));
  }
  get #used(): Used {
    const u = this.state.used;
    return { seq: u.seq, buy: mapValues(u.buy, BigInt), sell: mapValues(u.sell, BigInt) };
  }
  #patch(p: Partial<DeskState>) {
    this.setState({ ...this.state, ...p });
  }
  #log(kind: Event["kind"], text: string, tx?: string) {
    this.#patch({ events: [{ t: Date.now(), kind, text, tx }, ...this.state.events].slice(0, 40) });
  }
  #count(p: Partial<DeskState["stats"]>) {
    const s = { ...this.state.stats };
    for (const [k, v] of Object.entries(p)) s[k as keyof typeof s] += v;
    this.#patch({ stats: s });
  }

  /** Reference prices and pool balances, read now. Each guard decision uses fresh data. */
  async #fresh(): Promise<Fresh> {
    const [ref, pool] = await Promise.all([refPools(), accountView(this.env.POOL_ID, this.env.SHARE_ID)]);
    return { ...ref, bal: pool.bal };
  }
  #guardInput(f: Fresh): GuardInput {
    return {
      topicId: this.env.TOPIC_ID,
      swap: {
        pool: this.env.POOL_ID,
        shareId: this.env.SHARE_ID,
        tokens: tokenList(),
        market: f.market,
        bal: f.bal,
        sheet: this.state.sheet,
        used: this.#used,
        now: Date.now(),
        anchor: this.state.samples.at(-1)?.test,
      },
    };
  }

  // ---- the agent loop ----

  /** Runs each minute: one price sample, then a new sheet if something changed, else one hedge trade. */
  async tick() {
    if (this.#busy) return;
    this.#busy = true;
    try {
      const [main, f] = await Promise.all([signalPrices(), this.#fresh()]);
      const now = Date.now();
      const trigger = this.#trigger(f, now);
      const nav = navPerShare(f.bal, f.market, tokenList());
      this.#patch({ samples: [...this.state.samples, { t: now, test: f.market, main, nav }].slice(-TIMING.maxSamples) });
      if (trigger) await this.requote(trigger, f);
      else if (now > this.#hedgeAfter) await this.#hedge(f);
    } catch (e) {
      this.#log("error", message(e));
    } finally {
      this.#busy = false;
    }
  }

  /** Why the agent must write a new sheet now, or null. */
  #trigger(f: Fresh, now: number): string | null {
    const s = this.state.sheet;
    if (!s || s.v !== 2) return "first sheet";
    // A stock change of more than 20% makes the curve depths of the sheet wrong.
    for (const [k, was] of Object.entries(this.state.inv ?? {})) {
      const a = BigInt(was), b = f.bal[k] ?? 0n;
      if ((b > a ? b - a : a - b) * 5n > a) return `the pool ${k} stock changed more than 20% since the last sheet`;
    }
    const c = activeCurves(this.#guardInput(f).swap);
    if (!c.live) return "the last sheet expired"; // for example after a restart, or a sheet with a shorter life
    for (const t of TOKENS) {
      const line = s.lines[t.symbol];
      if (!line) continue;
      // The model chose this band. A price inside it does not call the model.
      const move = f.market[t.symbol] / s.ref[t.symbol] - 1;
      if (Math.abs(move) * 1e4 > line.bandBps) return `${t.symbol} reference price moved ${(move * 100).toFixed(2)}%, out of the ±${(line.bandBps / 100).toFixed(2)}% band of the last sheet`;
      const x = c.pos[t.symbol] ?? 0;
      const room = line.flat + (x >= 0 ? line.tAsk : line.tBid);
      if (c.live && room > 0 && Math.abs(x) > 0.5 * room) return `users pushed the ${t.symbol} curve past half its depth`;
    }
    return now - s.ts >= TIMING.requoteS * 1000 ? "timer" : null;
  }

  /** The decision: snapshot, model (or the fixed rule), clamp, publish on HCS, then use the sheet. */
  async requote(trigger: string, f?: Fresh): Promise<Result> {
    const tokens = tokenList();
    f ??= await this.#fresh();
    const curves = activeCurves(this.#guardInput(f).swap);
    const snap = snapshot({ tokens, bal: f.bal, market: f.market, samples: this.state.samples, sheet: this.state.sheet, curves, pools: f.pools, now: Date.now(), defaultTargets: DEFAULT_TARGETS });
    const baseline = rulePolicy(snap, DEFAULT_TARGETS);

    let decision = baseline;
    let by: Sheet["by"] = "rule";
    const key = this.env.ANTHROPIC_API_KEY;
    if (key) {
      const ask = { apiKey: key, model: (this.env as { LLM_MODEL?: string }).LLM_MODEL };
      // A web search only when a price moved a lot. News can only make the desk more careful (see cautious()).
      let news: string | undefined;
      const moves = snap.tokens.flatMap((t) =>
        Math.abs(t.priceChangePct) >= NEWS.movePct || Math.abs(t.signalTrendPct) >= NEWS.trendPct ? [`${t.symbol} price in HBAR ${t.priceChangePct}% on testnet since the last sheet, ${t.signalTrendPct}% on mainnet in the last ${Math.round(snap.samples * TIMING.sampleS / 60)} min`] : [],
      );
      if (moves.length && Date.now() - this.#newsAt > NEWS.everyS * 1000) {
        this.#newsAt = Date.now();
        try {
          news = await searchNews({ ...ask, moves });
          this.#log("news", `searched the web after a price move (${moves.join("; ")}): ${news.slice(0, 300)}`);
        } catch (e) {
          this.#log("error", `news search failed: ${message(e)}`);
        }
      }
      try {
        decision = await llmDecide({ ...ask, snap, baseline, trigger, news });
        if (news) decision = cautious(decision, baseline);
        by = "llm";
      } catch (e) {
        this.#log("error", `model not available, the fixed rule decides: ${message(e)}`);
      }
    }

    const sheet = toSheet(decision, { tokens, bal: f.bal, market: f.market, seq: (this.state.sheet?.seq ?? 0) + 1, now: Date.now(), ttl: TIMING.sheetTtlS, by, defaultTargets: DEFAULT_TARGETS });
    // One HCS message holds 1024 bytes. The reason is the only part that can be too long.
    const size = () => new TextEncoder().encode(JSON.stringify(sheet)).length;
    while (size() > 1000 && sheet.why.length > 0) sheet.why = sheet.why.slice(0, -20);

    const tx = new TopicMessageSubmitTransaction().setTopicId(this.env.TOPIC_ID).setMessage(JSON.stringify(sheet)).setTransactionId(TransactionId.generate(this.env.POOL_ID)).freezeWith(this.#pool);
    await this.#guardSign(tx, this.#guardInput(f));
    const { txId } = await send(this.#pool, tx);

    // The sheet is in force only after HCS has it. New sheet, new limits.
    const inv = Object.fromEntries([HBAR, ...TOKENS.map((t) => t.symbol)].map((k) => [k, String(f.bal[k] ?? 0n)]));
    this.#patch({ sheet, sheetTx: txId, used: { seq: sheet.seq, buy: {}, sell: {} }, inv });
    this.#count({ sheets: 1, byLlm: by === "llm" ? 1 : 0 });
    this.#log("sheet", `published sheet #${sheet.seq} on HCS. Cause: ${trigger}.`, txId);
    return ok({ sheet, txId });
  }

  /** One trade on SaucerSwap toward the target weights of the sheet. */
  async #hedge(f: Fresh) {
    const sheet = this.state.sheet;
    if (!sheet) return;
    const h = planHedge({ tokens: tokenList(), bal: f.bal, market: f.market, targets: sheet.targets });
    if (!h || h.valueHbar < MIN_HEDGE_HBAR) return;
    const tx = buildHedge(this.env.POOL_ID, h, Math.floor(Date.now() / 1000) + 120).setTransactionId(TransactionId.generate(this.env.POOL_ID)).freezeWith(this.#pool);
    try {
      await this.#guardSign(tx, this.#guardInput(f));
      const { txId } = await send(this.#pool, tx);
      this.#count({ hedges: 1 });
      this.#log("hedge", `${h.kind === "buy" ? "bought" : "sold"} ${h.token.symbol} for about ${h.valueHbar.toFixed(1)} HBAR on SaucerSwap, toward target ${(sheet.targets[h.token.symbol] * 100).toFixed(0)}%`, txId);
    } catch (e) {
      this.#hedgeAfter = Date.now() + HEDGE_PAUSE_S * 1000;
      throw new Error(`hedge failed, hedges pause for ${HEDGE_PAUSE_S / 60} min: ${message(e)}`);
    }
  }

  // ---- the API ----

  /** Builds a swap for the user to sign. The amounts are final: the user signs exactly what they get. */
  async quote(q: { account?: unknown; sell?: unknown; buy?: unknown; amount?: unknown }): Promise<Result> {
    const tokens = tokenList();
    const symbols = [HBAR, SHARE, ...tokens.map((t) => t.symbol)];
    const account = String(q.account ?? "");
    const sell = String(q.sell ?? "");
    const buy = String(q.buy ?? "");
    const amount = Number(q.amount);
    if (!/^0\.0\.[1-9]\d{0,12}$/.test(account) || account === this.env.POOL_ID) return fail(400, "account must be a Hedera account ID such as 0.0.1234");
    if (!symbols.includes(sell) || !symbols.includes(buy) || (sell === HBAR) === (buy === HBAR)) return fail(400, `one side must be HBAR, the other one of ${symbols.slice(1).join(", ")}`);
    if (!(amount > 0) || amount > 1e12) return fail(400, "amount must be a positive number");
    const leg: Leg = { sell, buy, amountIn: units(amount, decimalsOf(sell, tokens)) };
    if (leg.amountIn <= 0n) return fail(400, "the amount is too small");

    let f, user;
    try {
      [f, user] = await Promise.all([this.#fresh(), accountView(account, this.env.SHARE_ID)]);
    } catch {
      return fail(502, "cannot read the account now. A new account needs some seconds before the mirror node shows it.");
    }
    if ((user.bal[sell] ?? 0n) < leg.amountIn) return fail(409, `the account has too little ${sell}`);
    if (!user.canReceive(buy)) return fail(409, `the account must associate ${buy} first`);

    let out: bigint;
    try {
      const nav = shareNav(sell === HBAR ? "deposit" : "redeem", f.bal, f.market, tokens, this.state.samples.at(-1)?.test);
      out = quoteOut(leg, { ...activeCurves(this.#guardInput(f).swap), market: f.market, nav, tokens });
    } catch (e) {
      return fail(409, message(e));
    }
    if (out <= 0n) return fail(409, "the amount is too small");

    const bytes = buildSwap(this.#pool, this.env.POOL_ID, user.id, leg, out, this.env.SHARE_ID);
    const v = guardCheck(Transaction.fromBytes(bytes), this.#guardInput(f)); // the same check that the guard does before it signs
    if (!v.ok) return fail(409, v.reason);
    const amountIn = whole(leg.amountIn, decimalsOf(sell, tokens));
    const amountOut = whole(out, decimalsOf(buy, tokens));
    return ok({ tx: b64(bytes), sell, buy, amountIn, amountOut, price: sell === HBAR ? amountIn / amountOut : amountOut / amountIn, sheet: this.state.sheet?.seq ?? null, validForS: 100 });
  }

  /** Takes the swap that the user signed. The guard checks it against fresh data, then both pool keys sign. */
  async swap(q: { tx?: unknown }): Promise<Result> {
    let tx: Transaction;
    try {
      tx = Transaction.fromBytes(unb64(String(q.tx ?? "")));
    } catch {
      return fail(400, "tx must be the signed transaction from /api/quote, in base64");
    }
    if (!(tx instanceof TransferTransaction)) return fail(400, "not a swap");

    let f;
    try {
      f = await this.#fresh();
    } catch {
      return fail(502, "cannot read prices now");
    }
    const g = this.#guardInput(f);
    const v = guardCheck(tx, g);
    if (!v.ok || !v.swap) {
      this.#count({ refused: 1 });
      this.#log("refused", v.ok ? "not a swap" : v.reason);
      return fail(409, v.ok ? "not a swap" : v.reason);
    }
    const s = v.swap;
    // Move the curve position now, before the first await, so the next quote already pays the new price.
    this.#patch({ used: this.#freeze(reserve(this.#used, s)) });

    try {
      await this.#guardSign(tx, g);
      const { txId } = await send(this.#pool, tx); // the client adds the agent signature
      const tokens = tokenList();
      const hbarSide = whole(s.leg.sell === HBAR ? s.leg.amountIn : s.out, HBAR_DEC);
      const otherSide = s.leg.sell === HBAR ? s.leg.buy : s.leg.sell;
      const otherAmount = whole(s.leg.sell === HBAR ? s.out : s.leg.amountIn, decimalsOf(otherSide, tokens));
      const mid = otherSide === SHARE ? navPerShare(f.bal, f.market, tokens) : f.market[otherSide];
      this.#count({ swaps: 1, volumeHbar: hbarSide, earnedHbar: Math.abs(hbarSide - otherAmount * mid) });
      const verb = { buy: "bought", sell: "sold", deposit: "deposited for", redeem: "redeemed" }[s.side];
      this.#log("swap", `${s.user} ${verb} ${otherAmount} ${otherSide} (${hbarSide} HBAR)`, txId);
      this.#view = undefined;
      return ok({ txId, url: hashscanTx(txId), side: s.side });
    } catch (e) {
      this.#patch({ used: this.#freeze(reserve(this.#used, s, -1n)) });
      if (e instanceof GuardError) return fail(409, e.message);
      return fail(502, `the network refused the swap: ${message(e)}`);
    }
  }
  #freeze(u: Used): DeskState["used"] {
    return { seq: u.seq, buy: mapValues(u.buy, String), sell: mapValues(u.sell, String) };
  }

  /** Makes a demo account with some test HBAR. It can receive each token without an association step. */
  async faucet(q: { publicKey?: unknown }): Promise<Result> {
    let key: PublicKey;
    try {
      key = PublicKey.fromString(String(q.publicKey ?? ""));
    } catch {
      return fail(400, "publicKey must be a public key in DER or hex");
    }
    const day = new Date().toISOString().slice(0, 10);
    const n = this.state.faucet.day === day ? this.state.faucet.n : 0;
    if (n >= FAUCET.perDay) return fail(429, "the demo faucet is empty for today. Use your own testnet account.");
    this.#patch({ faucet: { day, n: n + 1 } });
    const client = Client.forTestnet({ scheduleNetworkUpdate: false }).setOperator(this.env.FAUCET_ID, PrivateKey.fromStringDer(this.env.FAUCET_KEY));
    try {
      const res = await new AccountCreateTransaction().setKeyWithoutAlias(key).setInitialBalance(new Hbar(FAUCET.hbar)).setMaxAutomaticTokenAssociations(-1).execute(client);
      return ok({ account: (await res.getReceipt(client)).accountId!.toString(), hbar: FAUCET.hbar });
    } catch (e) {
      return fail(502, `the faucet failed: ${message(e)}`);
    } finally {
      client.close();
    }
  }

  /** All that the page shows. The page reads the sheet itself from HCS; this adds balances and the log. */
  async view(): Promise<Result> {
    if (this.#view && Date.now() - this.#view.t < 3000) return ok(this.#view.data);
    const tokens = tokenList();
    const last = this.state.samples.at(-1);
    let f;
    try {
      f = await this.#fresh();
    } catch {
      return fail(502, "cannot read the pool now");
    }
    const value = poolValue(f.bal, f.market, tokens);
    const data = {
      network: "testnet",
      pool: this.env.POOL_ID,
      topic: this.env.TOPIC_ID,
      share: this.env.SHARE_ID,
      mirror: NET.mirror,
      hashscan: NET.hashscan,
      tokens,
      rules: { ...RULES, feeBufferTinybar: undefined },
      timing: TIMING,
      model: this.env.ANTHROPIC_API_KEY ? "on" : "off",
      sheet: this.state.sheet,
      sheetTx: this.state.sheetTx,
      curves: activeCurves(this.#guardInput(f).swap), // what prices a trade now: lines, position, flat zones off
      pools: f.pools, // SaucerSwap testnet reserves, for "SaucerSwap would give"
      market: f.market,
      signal: last?.main ?? {},
      balances: { [HBAR]: whole(f.bal[HBAR], HBAR_DEC), ...Object.fromEntries(tokens.map((t) => [t.symbol, whole(f.bal[t.symbol], t.decimals)])) },
      valueHbar: value,
      nav: navPerShare(f.bal, f.market, tokens),
      sharesOut: whole(SHARE_SUPPLY - f.bal[SHARE], SHARE_DEC),
      history: this.state.samples.filter((s) => s.nav).map((s) => [s.t, s.nav]),
      events: this.state.events,
      stats: this.state.stats,
    };
    this.#view = { t: Date.now(), data };
    return ok(data);
  }
}

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, authorization", "access-control-allow-methods": "GET, POST, OPTIONS" };

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const route = `${req.method} ${url.pathname}`;
    const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {};
    const desk = await getAgentByName(env.Desk, "main");

    let r: Result;
    if (route === "GET /api/state") r = (await desk.view()) as Result;
    else if (route === "POST /api/quote") r = (await desk.quote(body)) as Result;
    else if (route === "POST /api/swap") r = (await desk.swap(body)) as Result;
    else if (route === "POST /api/faucet") r = (await desk.faucet(body)) as Result;
    else if (route === "POST /api/requote") {
      // The operator can ask for a new sheet. The guard rules still apply to it.
      if (req.headers.get("authorization") !== `Bearer ${env.ADMIN_TOKEN}`) r = fail(401, "not permitted");
      else r = (await desk.requote("operator request").catch((e) => fail(502, message(e)))) as Result;
    } else r = fail(404, "not found");

    return Response.json(r.ok ? r.data : { error: r.error }, { status: r.ok ? 200 : r.status, headers: CORS });
  },
} satisfies ExportedHandler<Env>;
