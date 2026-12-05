// A complete client of the desk in three calls: quote, sign, swap. An agent of another team can copy it.
//   node --env-file=.env scripts/trade.ts <sell> <buy> <amount> [desk URL]
//   node --env-file=.env scripts/trade.ts HBAR SHARE 300      deposit 300 HBAR for pool shares
//   node --env-file=.env scripts/trade.ts HBAR USDC 20        buy USDC with 20 HBAR
//   node --env-file=.env scripts/trade.ts SHARE HBAR 50       redeem 50 shares

import { PrivateKey, Transaction } from "@hiero-ledger/sdk";

const [sell, buy, amount, base = "http://localhost:5173"] = process.argv.slice(2);
const { OPERATOR_ID, OPERATOR_KEY } = process.env;
if (!sell || !buy || !amount || !OPERATOR_ID || !OPERATOR_KEY) throw new Error("usage: node --env-file=.env scripts/trade.ts <sell> <buy> <amount> [desk URL]");

// A raw hex key is read as ECDSA. Give an ED25519 key in DER.
const hex = OPERATOR_KEY.trim().replace(/^0x/, "");
const key = hex.length > 64 ? PrivateKey.fromStringDer(hex) : PrivateKey.fromStringECDSA(hex);

async function post(path: string, body: unknown) {
  const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = (await r.json()) as Record<string, any>;
  if (!r.ok) throw new Error(`${path}: ${j.error}`);
  return j;
}

const q = await post("/api/quote", { account: OPERATOR_ID, sell, buy, amount });
console.log(`quote: ${q.amountIn} ${sell} for ${q.amountOut} ${buy} (price ${q.price})`);

// ponytail: this signs what the desk built. A client with real funds must read the transfers in the transaction first.
const tx = await Transaction.fromBytes(Buffer.from(q.tx, "base64")).sign(key);
const done = await post("/api/swap", { tx: Buffer.from(tx.toBytes()).toString("base64") });
console.log(`${done.side} done: ${done.url}`);
