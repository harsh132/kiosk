// The Topiary site: Swap, Invest, Pool and Agent views.
// It reads the quote sheet from the HCS topic (through the mirror node), not from the desk server.
// The desk server gives balances, the log, and builds the swap that the wallet signs.

import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { PrivateKey, Transaction } from "@hiero-ledger/sdk";
import { HBAR, SHARE, decimalsOf, effLine, quoteOut, saucerOut, units, whole, type Line, type Sheet, type Token } from "../core/desk.ts";
import "./style.css";

type Event = { t: number; kind: string; text: string; tx?: string };
type Desk = {
  pool: string;
  topic: string;
  share: string;
  mirror: string;
  hashscan: string;
  tokens: Token[];
  rules: Record<string, number>;
  timing: { sampleS: number; requoteS: number; sheetTtlS: number };
  model: "on" | "off";
  curves: { live: boolean; seq: number; lines: Record<string, Line>; pos: Record<string, number>; flatOff: string[] };
  pools: Record<string, { hbar: number; token: number }>;
  market: Record<string, number>;
  balances: Record<string, number>;
  valueHbar: number;
  nav: number;
  sharesOut: number;
  history: [number, number][];
  events: Event[];
  stats: { sheets: number; byLlm: number; swaps: number; volumeHbar: number; earnedHbar: number; hedges: number; refused: number };
};
type HcsSheet = Sheet & { at: number; hcsSeq: number };
type Wallet = { key: string; account: string };
type Trade = { kind: "idle" | "busy" | "done" | "error"; text?: string; url?: string };
/** What each view gets. left = seconds that the last sheet stays in force. */
type P = {
  desk: Desk;
  sheets: HcsSheet[];
  sheet?: HcsSheet;
  left: number;
  now: number;
  wallet: Wallet | null;
  bal?: Record<string, number>;
  making: boolean;
  connect: () => void;
  done: () => void;
};

const VIEWS = ["swap", "invest", "pool", "agent"] as const;
type View = (typeof VIEWS)[number];
const WALLET_NOTE = "A new testnet account with test HBAR. The key stays in this browser.";

const name = (symbol: string) => (symbol === SHARE ? "KSHARE" : symbol);
const num = (x: number, dp = 4) => x.toLocaleString("en-US", { maximumFractionDigits: dp });
const fix = (x: number, dp = 2) => x.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
const ago = (ms: number) => (ms < 90_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : ms < 5_400_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`);
const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-GB");
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function api<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const j = (await r.json()) as T & { error?: string };
  if (!r.ok) throw new Error(j.error ?? `request failed (${r.status})`);
  return j;
}

/** Loads a value now and then again at an interval. bump() loads it immediately. */
function usePoll<T>(load: () => Promise<T>, ms: number, key: string): [T | undefined, () => void] {
  const [value, setValue] = useState<T>();
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    const run = () => load().then((v) => live && setValue(v), () => {});
    run();
    const id = setInterval(run, ms);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [key, n]);
  return [value, () => setN((x) => x + 1)];
}

function useNow() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** The view is in the URL hash, so the back button and a shared link work. */
const viewNow = (): View => VIEWS.find((v) => location.hash === `#/${v}`) ?? "swap";
function useView() {
  const [view, setView] = useState(viewNow);
  useEffect(() => {
    const on = () => {
      setView(viewNow());
      scrollTo(0, 0);
    };
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return view;
}

/** The last quote sheets, read from the HCS topic. */
async function loadSheets(desk: Desk): Promise<HcsSheet[]> {
  const r = await fetch(`${desk.mirror}/topics/${desk.topic}/messages?order=desc&limit=8`);
  const { messages } = (await r.json()) as { messages: { message: string; consensus_timestamp: string; sequence_number: number }[] };
  const out: HcsSheet[] = [];
  for (const m of messages) {
    try {
      const sheet = JSON.parse(new TextDecoder().decode(unb64(m.message))) as Sheet;
      if (sheet.k === "sheet") out.push({ ...sheet, at: Number(m.consensus_timestamp) * 1000, hcsSeq: m.sequence_number });
    } catch {}
  }
  return out;
}

async function loadBalances(desk: Desk, account: string): Promise<Record<string, number>> {
  const r = await fetch(`${desk.mirror}/accounts/${account}`);
  if (!r.ok) throw new Error("account not ready");
  const a = (await r.json()) as { balance: { balance: number; tokens: { token_id: string; balance: number }[] } };
  const held = new Map(a.balance.tokens.map((t) => [t.token_id, t.balance]));
  const bal: Record<string, number> = { [HBAR]: a.balance.balance / 1e8, [SHARE]: (held.get(desk.share) ?? 0) / 1e6 };
  for (const t of desk.tokens) bal[t.symbol] = (held.get(t.id) ?? 0) / 10 ** t.decimals;
  return bal;
}

function storedWallet(): Wallet | null {
  try {
    return JSON.parse(localStorage.getItem("topiary.wallet") ?? "null");
  } catch {
    return null;
  }
}

/** The estimate uses the same function and the same curves as the desk. The desk gives the final amount in the quote. */
function estimate(desk: Desk, sell: string, buy: string, amount: number): number {
  if (!(amount > 0)) return 0;
  try {
    return whole(quoteOut({ sell, buy, amountIn: units(amount, decimalsOf(sell, desk.tokens)) }, { ...desk.curves, market: desk.market, nav: desk.nav, tokens: desk.tokens }), decimalsOf(buy, desk.tokens));
  } catch {
    return 0;
  }
}

/** The curve that prices one token now. bid and ask: the price of a small trade (1 ℏ) at the current position. */
function lineOf(desk: Desk, t: Token) {
  const raw = desk.curves.lines[t.symbol];
  const ref = desk.market[t.symbol];
  if (!raw || !(ref > 0)) return null;
  const l = effLine(raw);
  const got = estimate(desk, HBAR, t.symbol, 1);
  const paid = estimate(desk, t.symbol, HBAR, 1 / ref);
  return {
    ref,
    center: ref * (1 + l.skewBps / 1e4),
    l,
    flatOn: !desk.curves.flatOff.includes(t.symbol) && l.flat > 0,
    pos: desk.curves.pos[t.symbol] ?? 0,
    ask: got > 0 ? 1 / got : 0,
    bid: paid * ref,
  };
}

/** Quote, sign in the browser, send. The same path for token swaps and for shares. */
function useTrade(p: P) {
  const [state, setState] = useState<Trade>({ kind: "idle" });
  const run = async (sell: string, buy: string, amount: string): Promise<boolean> => {
    if (!p.wallet) return false;
    setState({ kind: "busy", text: "The desk makes the quote…" });
    try {
      const q = await api<{ tx: string; amountOut: number }>("/api/quote", { account: p.wallet.account, sell, buy, amount });
      const deal = `${amount} ${name(sell)} for ${num(q.amountOut, 6)} ${name(buy)}`;
      setState({ kind: "busy", text: `Signing: ${deal}…` });
      const tx = await Transaction.fromBytes(unb64(q.tx)).sign(PrivateKey.fromStringDer(p.wallet.key));
      const r = await api<{ url: string }>("/api/swap", { tx: b64(tx.toBytes()) });
      setState({ kind: "done", text: `Done: ${deal}.`, url: r.url });
      pulse();
      p.done();
      return true;
    } catch (e) {
      setState({ kind: "error", text: (e as Error).message });
      return false;
    }
  };
  return { state, run, reset: () => setState((s) => (s.kind === "busy" ? s : { kind: "idle" })) };
}

// ---- dither: the one texture of the site ----

const B4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const B8 = [0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21];
const ACCENT = [201, 242, 77];
const CELL = 3;
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
let ringAt = -1e9;
/** One ring goes out from the card when a trade is done. */
const pulse = () => {
  if (!reduce) ringAt = performance.now();
};

{
  // The avatar: a small tile of the same grain.
  const c = document.createElement("canvas");
  c.width = c.height = 8;
  const x = c.getContext("2d")!;
  x.fillStyle = `rgb(${ACCENT})`;
  B4.forEach((v, i) => v < 8 && x.fillRect((i % 4) * 2, (i >> 2) * 2, 2, 2));
  document.documentElement.style.setProperty("--dith", `url(${c.toDataURL()})`);
}

/** The glow behind the card: a soft halo, made 1-bit with an 8x8 Bayer matrix. It breathes slowly. */
function Glow() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current!;
    const cx = cv.getContext("2d")!;
    let w = 1, h = 1, img = cx.createImageData(1, 1), t = 20, last = 0, raf = 0;
    const size = () => {
      w = Math.max(1, Math.ceil(cv.clientWidth / CELL));
      h = Math.max(1, Math.ceil(cv.clientHeight / CELL));
      cv.width = w;
      cv.height = h;
      img = cx.createImageData(w, h);
    };
    const frame = (now = performance.now()) => {
      // A wide, flat ellipse: the light goes out at the sides of the card, where no text is.
      const d = img.data, mx = w / 2, my = 465 / CELL, ax = Math.min(w * 0.5, 210), ay = 60, gain = w < 200 ? 0.6 : 1;
      const age = (now - ringAt) / 1000, ring = age < 1.3 ? age * 170 : -1;
      let i = 0;
      for (let y = 0; y < h; y++) {
        const row = (y & 7) << 3, dy = (y - my) / ay, edge = Math.min(1, y / 16, (h - y) / 50), wy = Math.sin(y * 0.045 + t * 0.7);
        for (let x = 0; x < w; x++, i += 4) {
          const dx = (x - mx) / ax, r2 = dx * dx + dy * dy;
          let v = r2 > 4 ? 0 : Math.exp(-r2 * 1.15) * gain * (0.55 + 0.2 * Math.sin(x * 0.04 - t) * wy + 0.2 * Math.sin((x + y) * 0.022 + t * 0.6));
          if (v < 0.06) v = 0; // no loose dots far from the card or behind the text
          if (ring > 0) v += Math.max(0, 0.3 - Math.abs(Math.sqrt((x - mx) ** 2 + (y - my) ** 2) - ring) * 0.03) * (1 - age / 1.3);
          d[i] = ACCENT[0];
          d[i + 1] = ACCENT[1];
          d[i + 2] = ACCENT[2];
          d[i + 3] = v * edge * 64 > B8[row | (x & 7)] ? 255 : 0;
        }
      }
      cx.putImageData(img, 0, 0);
    };
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (document.hidden || now - last < 80) return; // about 12 frames each second
      last = now;
      t += 0.02;
      frame(now);
    };
    const onResize = () => {
      size();
      frame();
    };
    addEventListener("resize", onResize);
    onResize();
    if (!reduce) raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      removeEventListener("resize", onResize);
    };
  }, []);
  return <canvas className="glow" ref={ref} aria-hidden="true" />;
}

/** Share price: a line with a dithered fall-off below it. Needs two points or more. */
function Chart({ points, label }: { points: number[]; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const draw = () => {
      const cv = ref.current!;
      const w = Math.max(2, Math.ceil(cv.clientWidth / CELL)), h = Math.ceil(84 / CELL), n = points.length - 1, pad = 3;
      cv.width = w;
      cv.height = h;
      const cx = cv.getContext("2d")!, img = cx.createImageData(w, h), d = img.data;
      const lo = Math.min(...points), hi = Math.max(...points);
      const yAt = (x: number) => {
        const p = (x / (w - 1)) * n, k = Math.min(n - 1, Math.floor(p)), v = points[k] + (points[k + 1] - points[k]) * (p - k);
        return Math.round(pad + (hi > lo ? 1 - (v - lo) / (hi - lo) : 0.5) * (h - 2 * pad - 1));
      };
      for (let x = 0; x < w; x++) {
        const y0 = yAt(x), prev = x ? yAt(x - 1) : y0;
        for (let y = 0; y < h; y++) {
          const line = y === y0 || (y > Math.min(prev, y0) && y < Math.max(prev, y0));
          const fill = y > y0 && (1 - (y - y0) / (h - y0)) * 0.34 * 64 > B8[((y & 7) << 3) | (x & 7)];
          const i = (y * w + x) * 4, c = line ? ACCENT : [241, 242, 236];
          d[i] = c[0];
          d[i + 1] = c[1];
          d[i + 2] = c[2];
          d[i + 3] = line ? 255 : fill ? 110 : 0;
        }
      }
      cx.putImageData(img, 0, 0);
    };
    draw();
    addEventListener("resize", draw);
    return () => removeEventListener("resize", draw);
  }, [points.join()]);
  return <canvas className="chart" ref={ref} role="img" aria-label={label} />;
}

// ---- small parts ----

const GLYPH: Record<string, string> = { HBAR: "ℏ", USDC: "$", SAUCE: "S", HBARX: "X", KSHARE: "K" };
const Coin = ({ s }: { s: string }) => (
  <i className="coin" data-t={name(s)} aria-hidden="true">
    {GLYPH[name(s)] ?? s[0]}
  </i>
);
const Tok = ({ s }: { s: string }) => (
  <span className="tok">
    <Coin s={s} />
    {name(s)}
  </span>
);
const Chev = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m2.5 4.5 3.5 3.5 3.5-3.5" />
  </svg>
);
const Ring = ({ p }: { p: P }) => <i className="ring" style={{ "--p": p.sheet ? (p.left / p.sheet.ttl) * 100 : 0 } as CSSProperties} />;
const Out = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} target="_blank" rel="noreferrer">
    {children}
  </a>
);

function Field({ label, bal, onMax, children }: { label: ReactNode; bal?: number; onMax?: () => void; children: ReactNode }) {
  return (
    <div className="field">
      <div className="field-top">
        {label}
        <span>
          {bal !== undefined && `Balance ${num(bal, 6)}`}{" "}
          {bal !== undefined && onMax && (
            <button className="link sm" type="button" onClick={onMax}>
              Max
            </button>
          )}
        </span>
      </div>
      <div className="field-main">{children}</div>
    </div>
  );
}

/** The line under the button: the trade status, then a warning, then a hint. */
function Note({ trade, warn, hint }: { trade: Trade; warn?: string; hint?: string }) {
  const bad = trade.kind === "error" || (trade.kind === "idle" && Boolean(warn));
  return (
    <p className={`note${bad ? " bad" : ""}`} role="status">
      {trade.text || warn || hint}{" "}
      {trade.url && <Out href={trade.url}>See it on HashScan</Out>}
    </p>
  );
}

const FULL: Record<string, string> = { USDC: "USD Coin", SAUCE: "SaucerSwap", HBARX: "Stader staked HBAR" };
type PickRow = { symbol: string; price?: number; note?: string; bal?: number };

/** The token menu. A panel under the pill; a sheet at the bottom of the screen on a phone. */
function TokenPicker({ value, onPick, rows }: { value: string; onPick: (s: string) => void; rows: PickRow[] }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const opts = useRef<(HTMLLIElement | null)[]>([]);
  const at = Math.max(0, rows.findIndex((r) => r.symbol === value));
  useEffect(() => {
    if (open) opts.current[at]?.focus();
  }, [open]);
  const close = () => {
    setOpen(false);
    btn.current?.focus();
  };
  const choose = (s: string) => {
    onPick(s);
    close();
  };
  const onKey = (e: KeyboardEvent) => {
    const i = opts.current.findIndex((o) => o === document.activeElement);
    const go = (n: number) => opts.current[(n + rows.length) % rows.length]?.focus();
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(rows.length - 1);
    else if (e.key === "Enter" || e.key === " ") i >= 0 && choose(rows[i].symbol);
    else if (e.key === "Escape" || e.key === "Tab") close();
    else return;
    e.preventDefault();
  };
  return (
    <span className="picker">
      <button className="tok pick" type="button" ref={btn} aria-haspopup="listbox" aria-expanded={open} aria-label={`Token: ${value}. Change token`} onClick={() => setOpen(!open)}>
        <Coin s={value} />
        {value}
        <Chev />
      </button>
      {open && (
        <>
          <div className="scrim" onClick={close} />
          <div className="menu">
            <p className="menu-head" id="pickHead">
              Select a token
            </p>
            <ul role="listbox" aria-labelledby="pickHead" onKeyDown={onKey}>
              {rows.map((r, i) => (
                <li key={r.symbol} ref={(el) => void (opts.current[i] = el)} role="option" tabIndex={-1} aria-selected={r.symbol === value} onClick={() => choose(r.symbol)}>
                  <Coin s={r.symbol} />
                  <span className="opt-name">
                    <b>{r.symbol}</b>
                    <small className={r.note ? "shut" : undefined}>{r.note ?? FULL[r.symbol] ?? r.symbol}</small>
                  </span>
                  <span className="opt-num">
                    {r.price !== undefined && <span>{fix(r.price, 6)} ℏ</span>}
                    {r.bal !== undefined && <small>Balance {num(r.bal, 4)}</small>}
                  </span>
                  <svg className="tick" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m3.5 8.5 3 3 6-7" />
                  </svg>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </span>
  );
}

const onlyNumber = (s: string) => s.replace(/[^0-9.]/g, "");
/** All of a balance. 2 HBAR stay for network fees. */
const maxOf = (have: number, symbol: string) => String(Math.max(0, Math.floor((symbol === HBAR ? have - 2 : have) * 1e4) / 1e4));

// ---- views ----

function SwapView(p: P) {
  const { desk, wallet, bal } = p;
  const sheet = p.left > 0 ? p.sheet : undefined; // the sheet in force; without one the desk trades on a wide safety curve
  const [other, setOther] = useState(() => (desk.tokens.find((t) => t.symbol === "USDC") ?? desk.tokens[0]).symbol);
  const [payHbar, setPayHbar] = useState(true);
  const [amount, setAmount] = useState("2");
  const trade = useTrade(p);
  const input = useRef<HTMLInputElement>(null);

  const sell = payHbar ? HBAR : other;
  const buy = payHbar ? other : HBAR;
  const a = Number(amount);
  const line = lineOf(desk, desk.tokens.find((t) => t.symbol === other)!);
  const out = line ? estimate(desk, sell, buy, a) : 0;
  const pool = desk.pools[other];
  const saucer = pool && a > 0 ? saucerOut(pool, payHbar, a) : 0;
  const small = line ? (payHbar ? line.ask : line.bid) : 0; // ℏ for one token on a small trade
  const yours = out > 0 ? (payHbar ? a / out : out / a) : 0; // ℏ for one token on this trade
  const impact = small > 0 && yours > 0 ? Math.abs(yours / small - 1) * 100 : 0;

  let label = "Swap";
  let warn = "";
  if (!wallet) label = p.making ? "Making a wallet…" : "Get a demo wallet";
  else if (trade.state.kind === "busy") label = "Working…";
  else if (!line) {
    label = "No price now";
    warn = `The desk has no reference price for ${other} now.`;
  } else if (!(a > 0)) label = "Enter an amount";
  else if (bal && a > bal[sell]) label = `Not enough ${sell}`;
  else if (!(out > 0)) label = "Amount too small";
  else if (payHbar && out > desk.balances[other]) label = `The pool has too little ${other}`;
  if (label === "Swap" && !desk.curves.live) warn = "No sheet is in force. The desk trades on a wide safety curve until the agent publishes the next one.";
  const ready = label === "Swap";

  const edit = (f: () => void) => {
    f();
    trade.reset();
  };
  const pick = (
    <TokenPicker
      value={other}
      onPick={(s) => edit(() => setOther(s))}
      rows={desk.tokens.map((t) => {
        const l = lineOf(desk, t);
        return { symbol: t.symbol, price: l ? (payHbar ? l.ask : l.bid) : undefined, note: l ? undefined : "No price now", bal: bal?.[t.symbol] };
      })}
    />
  );

  return (
    <section className="page">
      <div className="intro">
        <h1>The token desk that an AI agent runs.</h1>
        <p>The agent sets the prices. Fixed code checks each trade.</p>
      </div>
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          if (!wallet) p.connect();
          else if (ready) trade.run(sell, buy, amount).then((ok) => ok && setAmount("")); // an empty field after a trade: no second trade by accident
        }}
      >
        <div className="card-top">
          <h2>Swap</h2>
          <a className="sheet" href="#/agent" title="See the agent's quote sheet">
            <Ring p={p} />
            <span>{p.sheet ? `Sheet #${p.sheet.seq} · ${sheet ? `${mmss(p.left)} left` : "expired"}` : "No sheet yet"}</span>
          </a>
        </div>
        <Field label={<label htmlFor="swapAmt">You pay</label>} bal={bal?.[sell]} onMax={() => edit(() => setAmount(maxOf(bal![sell], sell)))}>
          <input id="swapAmt" ref={input} inputMode="decimal" autoComplete="off" placeholder="0" value={amount} onChange={(e) => edit(() => setAmount(onlyNumber(e.target.value)))} />
          {payHbar ? <Tok s={HBAR} /> : pick}
        </Field>
        <button className="flip" type="button" onClick={() => edit(() => setPayHbar(!payHbar))} aria-label="Change direction">
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M9 3v12M4.5 10.5 9 15l4.5-4.5" />
          </svg>
        </button>
        <Field label={<span>You get</span>} bal={bal?.[buy]}>
          <output htmlFor="swapAmt">{out > 0 ? num(out, 6) : "0"}</output>
          {payHbar ? pick : <Tok s={HBAR} />}
        </Field>
        <button className="cta" type="submit" disabled={wallet ? !ready : p.making}>
          {label}
        </button>
        <Note trade={trade.state} warn={wallet ? warn : ""} hint={wallet ? "" : WALLET_NOTE} />
        {line && (
          <details className="more">
            <summary>
              <span>
                1 {other} = {fix(yours || small, 6)} ℏ
              </span>
              <span>
                Details <Chev />
              </span>
            </summary>
            <dl className="rows">
              <div>
                <dt>Reference price, SaucerSwap</dt>
                <dd>{fix(line.ref, 6)} ℏ</dd>
              </div>
              <div>
                <dt>The agent's fee</dt>
                <dd>{payHbar ? `+${num(line.l.askBps, 1)}` : `−${num(line.l.bidBps, 1)}`} bps</dd>
              </div>
              <div>
                <dt>Price impact</dt>
                <dd>{out > 0 ? `${fix(impact)}%` : "–"}</dd>
              </div>
              <div>
                <dt>SaucerSwap would give</dt>
                <dd>{saucer > 0 ? `${num(saucer, 6)} ${buy}${out > 0 ? ` · ${out >= saucer ? "+" : "−"}${fix(Math.abs(out / saucer - 1) * 100)}% here` : ""}` : "–"}</dd>
              </div>
              <div>
                <dt>Network fee</dt>
                <dd>You pay it</dd>
              </div>
              <div>
                <dt>Route</dt>
                <dd>You and the Topiary pool, one atomic transfer</dd>
              </div>
              <div>
                <dt>Check</dt>
                <dd>The guard signs only inside its rules</dd>
              </div>
            </dl>
          </details>
        )}
      </form>

      <aside className="said">
        <i className="ava" aria-hidden="true" />
        <div>
          <p className="who">{sheet ? `${sheet.by === "llm" ? "The agent" : "The agent's fixed rule"} set these curves ${ago(p.now - sheet.ts)} ago` : p.sheet ? `Sheet #${p.sheet.seq} expired` : "No quote sheet yet"}</p>
          <p>{sheet ? sheet.why : "Until the agent publishes its next sheet, the desk trades on a wide safety curve. Shares stay open."}</p>
          <a className="link" href="#/agent">
            See its decisions
          </a>
        </div>
      </aside>

      {Object.keys(desk.curves.lines).length > 0 && (
        <div className="list">
          <div className="list-head">
            <span>Prices in ℏ</span>
            <span>Desk sells at</span>
            <span>Desk buys at</span>
          </div>
          {desk.tokens.map((t) => {
            const l = lineOf(desk, t);
            return (
              l && (
                <button
                  className="row"
                  type="button"
                  key={t.symbol}
                  onClick={() => {
                    edit(() => setOther(t.symbol));
                    input.current?.focus();
                  }}
                >
                  <span className="name">
                    <Coin s={t.symbol} />
                    {t.symbol}
                  </span>
                  <span className="num">{fix(l.ask, 6)}</span>
                  <span className="num">{fix(l.bid, 6)}</span>
                </button>
              )
            );
          })}
        </div>
      )}
    </section>
  );
}

function InvestView(p: P) {
  const { desk, wallet, bal } = p;
  const [buying, setBuying] = useState(true);
  const [amount, setAmount] = useState("5");
  const trade = useTrade(p);

  const sell = buying ? HBAR : SHARE;
  const buy = buying ? SHARE : HBAR;
  const a = Number(amount);
  const out = estimate(desk, sell, buy, a);
  const fee = `${desk.rules.feeBps / 100}%`;
  const held = bal?.[SHARE] ?? 0;
  const assets = [HBAR, ...desk.tokens.map((t) => t.symbol)];

  const action = buying ? "Buy shares" : "Redeem shares";
  let label = action;
  if (!wallet) label = p.making ? "Making a wallet…" : "Get a demo wallet";
  else if (trade.state.kind === "busy") label = "Working…";
  else if (!(a > 0)) label = "Enter an amount";
  else if (bal && a > bal[sell]) label = `Not enough ${name(sell)}`;
  const ready = label === action;

  const edit = (f: () => void) => {
    f();
    trade.reset();
  };

  return (
    <section className="page">
      <div className="intro">
        <h1>Own a share of the desk.</h1>
        <p>Pay HBAR and get KSHARE. Redeem at the pool value of that moment.</p>
      </div>
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          if (!wallet) p.connect();
          else if (ready) trade.run(sell, buy, amount).then((ok) => ok && setAmount("")); // an empty field after a trade: no second trade by accident
        }}
      >
        <div className="seg" role="group" aria-label="Action">
          <button type="button" aria-pressed={buying} onClick={() => edit(() => setBuying(true))}>
            Buy shares
          </button>
          <button type="button" aria-pressed={!buying} onClick={() => edit(() => setBuying(false))}>
            Redeem
          </button>
        </div>
        <Field label={<label htmlFor="invAmt">You pay</label>} bal={bal?.[sell]} onMax={() => edit(() => setAmount(maxOf(bal![sell], sell)))}>
          <input id="invAmt" inputMode="decimal" autoComplete="off" placeholder="0" value={amount} onChange={(e) => edit(() => setAmount(onlyNumber(e.target.value)))} />
          <Tok s={sell} />
        </Field>
        <Field label={<span>You get</span>} bal={bal?.[buy]}>
          <output htmlFor="invAmt">{out > 0 ? num(out, 6) : "0"}</output>
          <Tok s={buy} />
        </Field>
        <button className="cta" type="submit" disabled={wallet ? !ready : p.making}>
          {label}
        </button>
        <Note trade={trade.state} hint={wallet ? `${buying ? "You pay" : "You get"} the share price ${buying ? "plus" : "minus"} a ${fee} fee.` : WALLET_NOTE} />
        <details className="more">
          <summary>
            <span>1 KSHARE = {fix(desk.nav, 5)} ℏ</span>
            <span>
              Details <Chev />
            </span>
          </summary>
          <dl className="rows">
            <div>
              <dt>Pool value</dt>
              <dd>{fix(desk.valueHbar)} ℏ</dd>
            </div>
            <div>
              <dt>Shares held by investors</dt>
              <dd>{fix(desk.sharesOut)}</dd>
            </div>
            <div>
              <dt>Fee</dt>
              <dd>{fee}, it stays in the pool</dd>
            </div>
            <div>
              <dt>Price check</dt>
              <dd>Valued again when you sign</dd>
            </div>
          </dl>
        </details>
      </form>

      <aside className="said">
        <div>
          <p className="who">Your shares</p>
          <p>
            {held > 0 && desk.sharesOut > 0
              ? `You hold ${num(held, 6)} KSHARE. They are worth ${fix(held * desk.nav, 4)} ℏ now, or ${fix((held / desk.sharesOut) * 100)}% of the pool.`
              : "You hold no shares. One share is a part of all that the pool holds."}
          </p>
        </div>
      </aside>

      <details className="card pad explain">
        <summary>
          How the share price is calculated <Chev />
        </summary>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Asset</th>
                <th>Amount</th>
                <th>Price in ℏ</th>
                <th>Value in ℏ</th>
              </tr>
            </thead>
            <tbody>
              {assets.map((s) => {
                const price = s === HBAR ? 1 : (desk.market[s] ?? 0);
                return (
                  <tr key={s}>
                    <td>{s}</td>
                    <td>{fix(desk.balances[s] ?? 0)}</td>
                    <td>{s === HBAR ? "1" : fix(price, 6)}</td>
                    <td>{fix((desk.balances[s] ?? 0) * price)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="formula">
          {fix(desk.valueHbar)} ℏ ÷ {fix(desk.sharesOut)} shares = {fix(desk.nav, 5)} ℏ
        </p>
        <p className="sub">The desk does this calculation again for each deposit and each redemption, with fresh prices. The {fee} fee goes to the investors who stay. Redemptions continue when the agent is stopped.</p>
      </details>
    </section>
  );
}

function PoolView(p: P) {
  const { desk, sheet } = p;
  const navs = desk.history.map((h) => h[1]);
  const first = desk.history[0];
  const last = desk.history[desk.history.length - 1];
  const span = navs.length > 1 ? ago(last[0] - first[0]) : "";
  const change = navs.length > 1 && first[1] > 0 ? (last[1] / first[1] - 1) * 100 : 0;

  return (
    <section className="page wide">
      <div className="intro">
        <h1>The pool</h1>
        <p>
          One account holds HBAR and {desk.tokens.length} tokens. The agent keeps it near its targets with hedge trades on SaucerSwap. Account{" "}
          <Out href={`${desk.hashscan}/account/${desk.pool}`}>{desk.pool}</Out>
        </p>
      </div>
      <div className="duo">
        <div className="card pad">
          <p className="lbl">Pool value</p>
          <p className="big">{fix(desk.valueHbar)} ℏ</p>
          <p className="sub">{fix(desk.sharesOut)} shares held by investors</p>
          <p className="sub push">
            Income from spreads and fees: <b>{fix(desk.stats.earnedHbar, 3)} ℏ</b>
          </p>
        </div>
        <div className="card pad">
          <p className="lbl">One share</p>
          <p className="big">{fix(desk.nav, 5)} ℏ</p>
          {navs.length > 1 ? (
            <>
              <Chart points={navs} label={`Share price over the last ${span}: from ${fix(first[1], 5)} to ${fix(last[1], 5)} ℏ.`} />
              <p className="sub">{change === 0 ? "No change" : `${change < 0 ? "−" : "+"}${fix(Math.abs(change))}%`} in the last {span}.</p>
            </>
          ) : (
            <p className="sub push">The chart starts after the first price samples.</p>
          )}
        </div>
      </div>
      <div className="card pad">
        <h2>Holdings</h2>
        <div className="hold">
          {[HBAR, ...desk.tokens.map((t) => t.symbol)].map((s) => {
            const weight = desk.valueHbar > 0 ? (((desk.balances[s] ?? 0) * (s === HBAR ? 1 : (desk.market[s] ?? 0))) / desk.valueHbar) * 100 : 0;
            const target = sheet?.targets[s];
            return (
              <div key={s}>
                <span className="name">
                  <Coin s={s} />
                  <span>
                    {s}
                    <small>{fix(desk.balances[s] ?? 0)}</small>
                  </span>
                </span>
                <span className="meter">
                  <i style={{ width: `${weight}%` }} />
                  {target !== undefined && <u style={{ left: `${target * 100}%` }} />}
                </span>
                <span className="pct">
                  {fix(weight, 1)}%{target !== undefined && <small>target {num(target * 100, 0)}%</small>}
                </span>
              </div>
            );
          })}
        </div>
        <p className="key">
          <span>
            <i />
            part of the pool value
          </span>
          {sheet && (
            <span>
              <i className="t" />
              the agent's target on sheet #{sheet.seq}
            </span>
          )}
        </p>
      </div>
      <dl className="stats">
        <div>
          <dt>Swaps</dt>
          <dd>
            {desk.stats.swaps} <small>{num(desk.stats.volumeHbar, 0)} ℏ</small>
          </dd>
        </div>
        <div>
          <dt>Hedge trades</dt>
          <dd>
            {desk.stats.hedges} <small>on SaucerSwap</small>
          </dd>
        </div>
        <div>
          <dt>Sheets</dt>
          <dd>
            {desk.stats.sheets} <small>{desk.stats.byLlm} by the model</small>
          </dd>
        </div>
        <div>
          <dt>Refused by the guard</dt>
          <dd>{desk.stats.refused}</dd>
        </div>
      </dl>
    </section>
  );
}

function AgentView(p: P) {
  const { desk, sheet, sheets } = p;
  const off = <span className="shut">off</span>;
  const act = (e: Event, i: number) => (
    <li key={i} className={`k-${e.kind}`}>
      <time>{clock(e.t)}</time>
      <div>
        <span className="kind">{e.kind}</span> · {e.text} {e.tx && <Out href={`${desk.hashscan}/transaction/${e.tx}`}>proof</Out>}
      </div>
    </li>
  );

  return (
    <section className="page wide">
      <div className="intro">
        <h1>The agent</h1>
        <p>
          Each minute it reads the market. It publishes a new quote sheet on <Out href={`${desk.hashscan}/topic/${desk.topic}`}>HCS topic {desk.topic}</Out> only when a price leaves the band that it set, when the stock changes, or after an hour. It shapes a price curve for each token: fees, center, flat zone, depth and band. It does not touch a transaction.
          {desk.model === "off" && " The model is off now, so a fixed rule writes the sheets."}
        </p>
      </div>
      <div className="card pad">
        {!sheet ? (
          <>
            <h2>Quote sheet</h2>
            <p className="sub">The agent has not published a sheet yet. It writes the first one in its first minute.</p>
          </>
        ) : (
          <>
            <div className="card-top">
              <h2>Quote sheet #{sheet.seq}</h2>
              <span className="sheet">
                <Ring p={p} />
                <span>{p.left > 0 ? `In force · ${mmss(p.left)} left` : "Expired"}</span>
              </span>
            </div>
            <p className="quote">{sheet.why}</p>
            <p className="sub">
              Decided by {sheet.by === "llm" ? "the model" : "the fixed rule"} at {clock(sheet.ts)}. HCS message {sheet.hcsSeq}.
            </p>
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th>Token</th>
                    <th>Desk buys at</th>
                    <th>Reference</th>
                    <th>Desk sells at</th>
                    <th>Flat zone</th>
                    <th>Depth, buy / sell</th>
                  </tr>
                </thead>
                <tbody>
                  {desk.tokens.map((t) => {
                    const l = lineOf(desk, t);
                    return (
                      l && (
                        <tr key={t.symbol}>
                          <td>
                            <span className="name">
                              <Coin s={t.symbol} />
                              <Out href={`${desk.hashscan}/token/${t.id}`}>{t.symbol}</Out>
                            </span>
                          </td>
                          <td>
                            {fix(l.bid, 6)}
                            <small>−{num(l.l.bidBps, 1)} bps</small>
                          </td>
                          <td>
                            {fix(l.ref, 6)}
                            <small>SaucerSwap</small>
                          </td>
                          <td>
                            {fix(l.ask, 6)}
                            <small>+{num(l.l.askBps, 1)} bps</small>
                          </td>
                          <td>
                            {l.flatOn ? fix(l.l.flat) : off}
                            <small>{l.l.skewBps ? `center ${l.l.skewBps > 0 ? "+" : "−"}${num(Math.abs(l.l.skewBps), 1)} bps` : "center at reference"}</small>
                          </td>
                          <td>
                            {fix(l.l.tAsk)} / {fix(l.l.tBid)}
                            <small>users {l.pos >= 0 ? "bought" : "sold"} {fix(Math.abs(l.pos))} net</small>
                          </td>
                        </tr>
                      )
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="sub">
              Prices are ℏ for one token on a small trade. The reference is the SaucerSwap testnet pool, read again for each swap. Amounts are tokens. A larger trade moves along the curve and pays more.
              {!desk.curves.live && " No sheet is in force now: these are the wide safety curves."}
            </p>
          </>
        )}
      </div>
      {sheets.length > 1 && (
        <div className="card pad">
          <h2>Earlier decisions</h2>
          <ol className="log">
            {sheets.slice(1).map((s) => (
              <li key={s.hcsSeq}>
                <time>{clock(s.at)}</time>
                <div>
                  <b>Sheet #{s.seq}</b> <span className="kind">{s.by === "llm" ? "by the model" : "by the fixed rule"}</span>
                  <p>{s.why}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="card pad">
        <h2>Activity</h2>
        {desk.events.length === 0 && <p className="sub">Nothing yet.</p>}
        <ol className="log acts">{desk.events.slice(0, 6).map(act)}</ol>
        {desk.events.length > 6 && (
          <details className="older">
            <summary>Show {desk.events.length - 6} older</summary>
            <ol className="log acts">{desk.events.slice(6).map(act)}</ol>
          </details>
        )}
      </div>
      <div className="card pad">
        <h2>What the agent cannot do</h2>
        <p className="sub">The pool account has two keys. The agent holds one. Fixed code holds the other and signs only what these rules permit.</p>
        <ul className="rules">
          <li>
            Each price is at least {desk.rules.minSideBps} bps away from the reference, and a round trip costs at least {desk.rules.minRoundTripBps} bps.
          </li>
          <li>
            The curve center stays within {desk.rules.maxSkewBps} bps of the reference. When the reference leaves the band of the sheet, the flat zone switches off and the agent writes a new sheet.
          </li>
          <li>News from a web search can only make the curves safer: higher fees, less depth, a smaller flat zone.</li>
          <li>The pool keeps at least {desk.rules.minHbarFrac * 100}% of its value in HBAR for redemptions.</li>
          <li>
            A hedge trade goes only to the SaucerSwap router, is at most {desk.rules.maxRebalanceFrac * 100}% of the pool, with at most {desk.rules.maxSlippageBps / 100}% slippage.
          </li>
          <li>A sheet stops after {desk.timing.sheetTtlS / 60} minutes. If the agent stops, the desk trades on wide safety curves ({desk.rules.fallbackSideBps} bps each side). Redemptions continue.</li>
          <li>
            Shares are bought and redeemed at the pool value of that moment, with a {desk.rules.feeBps / 100}% fee that stays in the pool.
          </li>
        </ul>
      </div>
    </section>
  );
}

function App() {
  const now = useNow();
  const view = useView();
  const [desk, reloadDesk] = usePoll(() => api<Desk>("/api/state"), 5000, "desk");
  const [sheets] = usePoll(() => (desk ? loadSheets(desk) : Promise.resolve([])), 5000, desk?.topic ?? "");
  const [wallet, setWallet] = useState(storedWallet);
  const [bal, reloadBal] = usePoll(() => (desk && wallet ? loadBalances(desk, wallet.account) : Promise.resolve(undefined)), 4000, `${desk?.share}/${wallet?.account}`);
  const [making, setMaking] = useState(false);
  const [walletError, setWalletError] = useState("");

  useEffect(() => {
    document.title = view === "swap" ? "Topiary" : `Topiary · ${view[0].toUpperCase()}${view.slice(1)}`;
  }, [view]);

  /** A new testnet account. The key is made here and stays in this browser. */
  const connect = async () => {
    if (making) return;
    setMaking(true);
    setWalletError("");
    try {
      const key = PrivateKey.generateED25519();
      const { account } = await api<{ account: string }>("/api/faucet", { publicKey: key.publicKey.toStringDer() });
      const w = { key: key.toStringDer(), account };
      localStorage.setItem("topiary.wallet", JSON.stringify(w));
      setWallet(w);
    } catch (e) {
      setWalletError(`The desk did not make a wallet: ${(e as Error).message}`);
    } finally {
      setMaking(false);
    }
  };

  const sheet = sheets?.[0];
  const p: P | undefined = desk && {
    desk,
    sheets: sheets ?? [],
    sheet,
    left: sheet ? Math.max(0, Math.ceil((sheet.ts + sheet.ttl * 1000 - now) / 1000)) : 0,
    now,
    wallet,
    bal,
    making,
    connect,
    done: () => (reloadDesk(), reloadBal()),
  };

  return (
    <div className="app">
      <Glow />
      <header className="bar">
        <a className="mark" href="#/swap" aria-label="Topiary, go to Swap">
          TOPIARY
        </a>
        <nav className="nav" aria-label="Views">
          {VIEWS.map((v) => (
            <a key={v} href={`#/${v}`} aria-current={v === view ? "page" : undefined}>
              {v[0].toUpperCase() + v.slice(1)}
            </a>
          ))}
        </nav>
        <span className="net">
          <i />
          Hedera testnet
        </span>
        {desk &&
          (wallet ? (
            <a className="acct" href={`${desk.hashscan}/account/${wallet.account}`} target="_blank" rel="noreferrer">
              <i className="ava" aria-hidden="true" />
              <span>
                <b>Demo wallet {wallet.account}</b>
                <small>
                  {bal
                    ? Object.entries(bal)
                        .filter(([s, v]) => v > 0 || s === HBAR)
                        .map(([s, v]) => `${num(v, 2)} ${name(s)}`)
                        .join(" · ")
                    : "The network makes the account…"}
                </small>
              </span>
            </a>
          ) : (
            <button className="pill" type="button" onClick={connect} disabled={making} title={WALLET_NOTE}>
              {making ? "Making a wallet…" : "Get a demo wallet"}
            </button>
          ))}
      </header>
      <main>
        {walletError && (
          <p className="alert" role="alert">
            {walletError}
          </p>
        )}
        {!p ? <p className="loading">The desk opens…</p> : view === "swap" ? <SwapView {...p} /> : view === "invest" ? <InvestView {...p} /> : view === "pool" ? <PoolView {...p} /> : <AgentView {...p} />}
      </main>
      <footer className="foot">Testnet only. No real money.</footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
