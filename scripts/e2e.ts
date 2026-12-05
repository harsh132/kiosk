// End-to-end check against a running desk:  npm run e2e [desk URL]
// A new wallet buys a token, sells some back, invests, redeems. Then it tries two swaps that the guard must refuse.

import { Client, Hbar, PrivateKey, Transaction, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";

const base = process.argv[2] ?? "http://localhost:5173";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(path: string, body?: unknown): Promise<Record<string, any>> {
  const r = await fetch(base + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const j = (await r.json()) as Record<string, any>;
  if (!r.ok) throw new Error(j.error);
  return j;
}
const b64 = (tx: Transaction) => Buffer.from(tx.toBytes()).toString("base64");

const desk = await call("/api/state");
const key = PrivateKey.generateED25519();
const { account } = await call("/api/faucet", { publicKey: key.publicKey.toStringDer() });
console.log(`wallet ${account}`);

async function trade(sell: string, buy: string, amount: number) {
  for (let i = 0; ; i++) {
    try {
      const q = await call("/api/quote", { account, sell, buy, amount });
      const tx = await Transaction.fromBytes(Buffer.from(q.tx, "base64")).sign(key);
      const done = await call("/api/swap", { tx: b64(tx) });
      return console.log(`ok   ${q.amountIn} ${sell} for ${q.amountOut} ${buy}  ${done.url}`);
    } catch (e) {
      // The mirror node shows a new account or a new balance some seconds late.
      if (i < 8 && /cannot read the account|too little/.test((e as Error).message)) await sleep(2500);
      else throw e;
    }
  }
}

async function mustRefuse(what: string, payer: string, poolGivesUsdc: number) {
  const usdc = desk.tokens.find((t: { symbol: string }) => t.symbol === "USDC").id;
  const tx = new TransferTransaction()
    .addHbarTransfer(account, new Hbar(-1))
    .addHbarTransfer(desk.pool, new Hbar(1))
    .addTokenTransfer(usdc, desk.pool, -poolGivesUsdc * 1e6)
    .addTokenTransfer(usdc, account, poolGivesUsdc * 1e6)
    .setTransactionId(TransactionId.generate(payer))
    .freezeWith(Client.forTestnet());
  try {
    await call("/api/swap", { tx: b64(await tx.sign(key)) });
  } catch (e) {
    return console.log(`ok   guard refused (${what}): ${(e as Error).message}`);
  }
  throw new Error(`the guard signed a bad swap: ${what}`);
}

await trade("HBAR", "USDC", 4);
await trade("USDC", "HBAR", 1);
await trade("HBAR", "SHARE", 3);
await trade("SHARE", "HBAR", 1);
await mustRefuse("1 HBAR for 50 USDC", account, 50);
await mustRefuse("the pool pays the fee", desk.pool, 0.5);
console.log("all checks passed");
process.exit(0);
