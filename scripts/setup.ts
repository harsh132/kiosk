// Creates the desk on Hedera testnet:  npm run setup
// It reads OPERATOR_ID and OPERATOR_KEY from .env and writes each result to .dev.vars immediately.
// If a step fails, run it again: it continues from the last saved step and does not pay twice.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import {
  AccountAllowanceApproveTransaction,
  AccountCreateTransaction,
  Client,
  Hbar,
  KeyList,
  PrivateKey,
  TokenAssociateTransaction,
  TokenCreateTransaction,
  TokenSupplyType,
  TopicCreateTransaction,
  type Transaction,
} from "@hiero-ledger/sdk";
import { NET, TOKENS } from "../src/config.ts";
import { SHARE_DEC, SHARE_SUPPLY } from "../src/core/desk.ts";

const POOL_HBAR = 20; // for network fees until the first deposit
const FAUCET_HBAR = 100; // gives demo wallets their first HBAR
const OUT = ".dev.vars";

const { OPERATOR_ID, OPERATOR_KEY, ANTHROPIC_API_KEY } = process.env;
if (!OPERATOR_ID || !OPERATOR_KEY) throw new Error("Put OPERATOR_ID and OPERATOR_KEY in .env (see .env.example).");

const have: Record<string, string> = Object.fromEntries(
  (existsSync(OUT) ? readFileSync(OUT, "utf8").split(/\r?\n/) : []).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
if (have.READY) throw new Error(`${OUT} already has a complete desk. Move the file away to make a new one (it holds the keys of the old pool).`);

/** Returns the saved value of a step, or does the step and saves its value before the next step starts. */
async function keep(name: string, make: () => Promise<string> | string): Promise<string> {
  if (have[name]) return have[name];
  const value = await make();
  appendFileSync(OUT, `${name}=${value}\n`);
  have[name] = value;
  console.log(name.endsWith("_KEY") || name === "ADMIN_TOKEN" ? `- ${name} saved` : `- ${name} ${value}`);
  return value;
}

/** Reads a DER key, or a raw hex key of the type that the account has on the network. */
async function operatorKey(id: string, text: string): Promise<PrivateKey> {
  const s = text.trim().replace(/^0x/, "");
  if (s.length > 64) return PrivateKey.fromStringDer(s);
  const acct = (await (await fetch(`${NET.mirror}/accounts/${id}`)).json()) as { key?: { _type: string } };
  return acct.key?._type === "ED25519" ? PrivateKey.fromStringED25519(s) : PrivateKey.fromStringECDSA(s);
}

const client = Client.forTestnet().setOperator(OPERATOR_ID, await operatorKey(OPERATOR_ID, OPERATOR_KEY));
client.setDefaultMaxTransactionFee(new Hbar(60));

const newKey = () => PrivateKey.generateED25519().toStringDer();
const agentKey = PrivateKey.fromStringDer(await keep("AGENT_KEY", newKey));
const guardKey = PrivateKey.fromStringDer(await keep("GUARD_KEY", newKey));
const faucetKey = PrivateKey.fromStringDer(await keep("FAUCET_KEY", newKey));
await keep("ADMIN_TOKEN", () => PrivateKey.generateED25519().toStringRaw().slice(0, 32));

/** Sends a transaction that the pool must sign. Both pool keys sign it. */
async function poolSigned(tx: Transaction) {
  await tx.freezeWith(client).sign(agentKey);
  await tx.sign(guardKey);
  return (await tx.execute(client)).getReceipt(client);
}

// 1. The pool account. Its key is a list: the agent key AND the guard key must sign.
const pool = await keep("POOL_ID", async () =>
  (
    await (
      await new AccountCreateTransaction()
        .setKeyWithoutAlias(new KeyList([agentKey.publicKey, guardKey.publicKey]))
        .setInitialBalance(new Hbar(POOL_HBAR))
        .setMaxAutomaticTokenAssociations(-1)
        .setAccountMemo("topiary pool: agent key + guard key")
        .execute(client)
    ).getReceipt(client)
  ).accountId!.toString(),
);

// 2. The faucet account for demo wallets. It holds no pool funds.
await keep("FAUCET_ID", async () =>
  (
    await (await new AccountCreateTransaction().setKeyWithoutAlias(faucetKey.publicKey).setInitialBalance(new Hbar(FAUCET_HBAR)).setAccountMemo("topiary demo faucet").execute(client)).getReceipt(client)
  ).accountId!.toString(),
);

// 3. The HCS topic for quote sheets. Only the agent key can write. No admin key: nobody can change or delete it.
const topic = await keep("TOPIC_ID", async () =>
  (await (await new TopicCreateTransaction().setSubmitKey(agentKey.publicKey).setTopicMemo("topiary quote sheets").execute(client)).getReceipt(client)).topicId!.toString(),
);

// 4. The share token. Fixed supply, all in the pool. No supply key and no admin key: nobody can mint more.
const share = await keep("SHARE_ID", async () =>
  (
    await poolSigned(
      new TokenCreateTransaction()
        .setTokenName("Topiary Pool Share")
        .setTokenSymbol("KSHARE")
        .setDecimals(SHARE_DEC)
        .setInitialSupply(SHARE_SUPPLY)
        .setSupplyType(TokenSupplyType.Finite)
        .setMaxSupply(SHARE_SUPPLY)
        .setTreasuryAccountId(pool)
        .setTokenMemo("share of the topiary pool"),
    )
  ).tokenId!.toString(),
);

// 5. The pool can hold the desk tokens.
await keep("ASSOCIATED", async () => {
  await poolSigned(new TokenAssociateTransaction().setAccountId(pool).setTokenIds(TOKENS.map((t) => t.id)));
  return "1";
});

// 6. The SaucerSwap router can take the desk tokens when the pool sells them. The guard still checks each sale.
await keep("ALLOWED", async () => {
  const allow = new AccountAllowanceApproveTransaction();
  for (const t of TOKENS) {
    // The network refuses an allowance above the maximum supply of a token with a finite supply.
    const info = (await (await fetch(`${NET.mirror}/tokens/${t.id}`)).json()) as { supply_type: string; max_supply: string };
    allow.approveTokenAllowance(t.id, pool, NET.router, info.supply_type === "FINITE" ? BigInt(info.max_supply) : 9_000_000_000_000_000n);
  }
  await poolSigned(allow);
  return "1";
});

if (!("ANTHROPIC_API_KEY" in have)) appendFileSync(OUT, `ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY ?? ""}\n`);
appendFileSync(OUT, "READY=1\n");
console.log(`\n${OUT} is complete. Links:`);
for (const [kind, id] of [["account", pool], ["topic", topic], ["token", share]]) console.log(`  ${NET.hashscan}/${kind}/${id}`);
client.close();
