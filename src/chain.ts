// Hedera access: mirror node reads, transaction construction, and the guard signature.

import {
  Client,
  ContractExecuteTransaction,
  ContractFunctionParameters,
  Hbar,
  Long,
  PrivateKey,
  TopicMessageSubmitTransaction,
  Transaction,
  TransactionId,
  TransferTransaction,
} from "@hiero-ledger/sdk";
import { NET, TOKENS } from "./config.ts";
import { HBAR, SHARE, type Balances, type Leg, type Market, type Pools, type Token } from "./core/desk.ts";
import { checkHedge, checkSwap, decodeRouterCall, evmAddress, type GuardCtx, type HedgeCtx, type SwapVerdict, type Transfer } from "./core/guard.ts";
import type { Hedge } from "./core/policy.ts";

// ---- Mirror node ----

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(`mirror node ${r.status} for ${url}`);
  return r.json() as Promise<T>;
}

async function reserves(mirror: string, pair: string): Promise<[bigint, bigint]> {
  const { result } = await getJson<{ result: string }>(`${mirror}/contracts/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ to: pair, data: "0x0902f1ac", block: "latest" }), // getReserves()
  });
  return [BigInt("0x" + result.slice(2, 66)), BigInt("0x" + result.slice(66, 130))];
}

const price = (hbar: bigint, token: bigint, dec: number) => Number(hbar) / 1e8 / (Number(token) / 10 ** dec);

/** Reference prices (HBAR for one token) and pool reserves on SaucerSwap testnet. */
export async function refPools(): Promise<{ market: Market; pools: Pools }> {
  const market: Market = {};
  const pools: Pools = {};
  await Promise.all(TOKENS.map(async (t) => {
    const [r0, r1] = await reserves(NET.mirror, t.pair);
    const [h, k] = t.hbarIsToken0 ? [r0, r1] : [r1, r0];
    market[t.symbol] = price(h, k, t.decimals);
    pools[t.symbol] = { hbar: Number(h) / 1e8, token: Number(k) / 10 ** t.decimals };
  }));
  return { market, pools };
}

/** Risk signal: HBAR for one token on SaucerSwap mainnet. A failure returns an empty object. */
export async function signalPrices(): Promise<Market> {
  const out: Market = {};
  await Promise.all(TOKENS.map(async (t) => {
    try {
      const [r0, r1] = await reserves(NET.signalMirror, t.signalPair); // token0 = token, token1 = WHBAR
      out[t.symbol] = price(r1, r0, t.signalDecimals);
    } catch {}
  }));
  return out;
}

type MirrorAccount = { account: string; max_automatic_token_associations: number; balance: { balance: number; tokens: { token_id: string; balance: number }[] } };

/** Balances by symbol. Also reports which of the given tokens the account can receive. */
export async function accountView(account: string, shareId: string): Promise<{ id: string; bal: Balances; canReceive: (symbol: string) => boolean }> {
  const a = await getJson<MirrorAccount>(`${NET.mirror}/accounts/${account}`);
  const held = new Map(a.balance.tokens.map((t) => [t.token_id, BigInt(t.balance)]));
  const bal: Balances = { [HBAR]: BigInt(a.balance.balance), [SHARE]: held.get(shareId) ?? 0n };
  for (const t of TOKENS) bal[t.symbol] = held.get(t.id) ?? 0n;
  const idOf = (symbol: string) => (symbol === SHARE ? shareId : TOKENS.find((t) => t.symbol === symbol)?.id);
  // ponytail: reads the first page of token balances only. Add paging if a user holds more than 100 tokens.
  const canReceive = (symbol: string) => symbol === HBAR || held.has(idOf(symbol) ?? "") || a.max_automatic_token_associations !== 0;
  return { id: a.account, bal, canReceive };
}

// ---- Transactions ----

/** A client that pays from the pool account and signs with the agent key. The guard key signs separately. */
export function poolClient(pool: string, agentKey: PrivateKey): Client {
  return Client.forTestnet({ scheduleNetworkUpdate: false }).setOperator(pool, agentKey).setDefaultMaxTransactionFee(new Hbar(5));
}

const assetId = (symbol: string, shareId: string) => (symbol === HBAR ? HBAR : symbol === SHARE ? shareId : TOKENS.find((t) => t.symbol === symbol)!.id);

/** Builds the atomic swap. The user pays the network fee, so a swap never costs the pool HBAR. Nobody signed it yet. */
export function buildSwap(client: Client, pool: string, user: string, leg: Leg, out: bigint, shareId: string): Uint8Array {
  const tx = new TransferTransaction().setTransactionMemo("topiary swap").setMaxTransactionFee(new Hbar(3));
  const add = (symbol: string, account: string, amount: bigint) =>
    symbol === HBAR ? tx.addHbarTransfer(account, Hbar.fromTinybars(Long.fromString(amount.toString()))) : tx.addTokenTransfer(assetId(symbol, shareId), account, amount);
  add(leg.sell, user, -leg.amountIn);
  add(leg.sell, pool, leg.amountIn);
  add(leg.buy, pool, -out);
  add(leg.buy, user, out);
  return tx.setTransactionId(TransactionId.generate(user)).freezeWith(client).toBytes();
}

/** Reads the transfer lines of a transaction. Returns null if it is not a plain two-party transfer. */
export function readTransfers(tx: Transaction): Transfer[] | null {
  if (!(tx instanceof TransferTransaction)) return null;
  if (tx.nftTransfers.size > 0) return null;
  const lines: Transfer[] = [];
  for (const t of tx.hbarTransfersList) {
    if (t.isApproved) return null;
    lines.push({ account: t.accountId.toString(), asset: HBAR, amount: BigInt(t.amount.toTinybars().toString()) });
  }
  // The public token map drops the approval flag, so read the private list.
  for (const t of (tx as unknown as { _tokenTransfers: { tokenId: object; accountId: object; amount: object; isApproved: boolean }[] })._tokenTransfers) {
    if (t.isApproved) return null;
    lines.push({ account: t.accountId.toString(), asset: t.tokenId.toString(), amount: BigInt(t.amount.toString()) });
  }
  return lines;
}

const long = (x: bigint) => Long.fromString(x.toString());

/** Builds a hedge trade on SaucerSwap V1. */
export function buildHedge(pool: string, h: Hedge, deadlineS: number): ContractExecuteTransaction {
  const path = h.kind === "buy" ? [evmAddress(NET.whbar), evmAddress(h.token.id)] : [evmAddress(h.token.id), evmAddress(NET.whbar)];
  // A sell uses about 873k gas (transfer, swap, approve, unwrap). With too little gas the approve fails: "Safe approve failed!".
  const tx = new ContractExecuteTransaction().setContractId(NET.router).setGas(h.kind === "buy" ? 400_000 : 1_200_000).setTransactionMemo("topiary hedge");
  const p = new ContractFunctionParameters();
  if (h.kind === "buy") {
    p.addUint256(long(h.minOut)).addAddressArray(path).addAddress(evmAddress(pool)).addUint256(deadlineS);
    return tx.setPayableAmount(Hbar.fromTinybars(long(h.amountIn))).setFunction("swapExactETHForTokens", p);
  }
  p.addUint256(long(h.amountIn)).addUint256(long(h.minOut)).addAddressArray(path).addAddress(evmAddress(pool)).addUint256(deadlineS);
  return tx.setFunction("swapExactTokensForETH", p);
}

// ---- The guard ----

export type GuardInput = { swap: GuardCtx; topicId: string };
export type GuardVerdict = { ok: true; swap?: Extract<SwapVerdict, { ok: true }> } | { ok: false; reason: string };

/** Decides if the guard key can sign. It reads the real transaction, not what the agent says about it. */
export function guardCheck(tx: Transaction, g: GuardInput): GuardVerdict {
  if (tx instanceof TransferTransaction) {
    const lines = readTransfers(tx);
    if (!lines) return { ok: false, reason: "not a plain transfer" };
    const v = checkSwap(lines, g.swap);
    if (!v.ok) return v;
    // The pool signature would also permit the pool as fee payer. Refuse that: users pay for their swaps.
    if (tx.transactionId?.accountId?.toString() !== v.user) return { ok: false, reason: "the user must pay the network fee" };
    return { ok: true, swap: v };
  }
  if (tx instanceof ContractExecuteTransaction) {
    const hc: HedgeCtx = { pool: g.swap.pool, router: NET.router, whbar: NET.whbar, tokens: g.swap.tokens, market: g.swap.market, bal: g.swap.bal };
    const payable = BigInt(tx.payableAmount?.toTinybars().toString() ?? "0");
    const v = checkHedge(tx.contractId?.toString() ?? "", decodeRouterCall(tx.functionParameters ?? new Uint8Array(), payable), hc);
    return v.ok ? { ok: true } : v;
  }
  if (tx instanceof TopicMessageSubmitTransaction) {
    return tx.topicId?.toString() === g.topicId ? { ok: true } : { ok: false, reason: "not the desk topic" };
  }
  return { ok: false, reason: "the guard does not sign this transaction type" };
}

export class GuardError extends Error {}

/**
 * The only place that uses the guard key. It checks the transaction again and then signs.
 * ponytail: the guard runs in the same Worker as the agent. Move it to its own Worker to separate the keys.
 */
export function makeGuard(guardKey: PrivateKey) {
  return async function guardSign(tx: Transaction, g: GuardInput): Promise<void> {
    const v = guardCheck(tx, g);
    if (!v.ok) throw new GuardError(v.reason);
    await tx.sign(guardKey);
  };
}

/** Sends a frozen pool transaction. The client adds the agent signature. Throws if the network refuses it. */
export async function send(client: Client, tx: Transaction): Promise<{ txId: string; status: string }> {
  const res = await tx.execute(client);
  const receipt = await res.getReceipt(client);
  return { txId: res.transactionId.toString(), status: receipt.status.toString() };
}

export const tokenList = (): Token[] => TOKENS.map(({ symbol, id, decimals }) => ({ symbol, id, decimals }));
export const hashscanTx = (txId: string) => `${NET.hashscan}/transaction/${txId}`;
