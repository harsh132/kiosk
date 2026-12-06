// Fixed network data. Account IDs of the pool come from the environment (see scripts/setup.ts).

export const NET = {
  mirror: "https://testnet.mirrornode.hedera.com/api/v1",
  signalMirror: "https://mainnet.mirrornode.hedera.com/api/v1",
  hashscan: "https://hashscan.io/testnet",
  router: "0.0.19264", // SaucerSwapV1RouterV3, testnet
  whbar: "0.0.15058", // WHBAR token, testnet
} as const;

/**
 * Tokens that the desk trades.
 * pair = SaucerSwap V1 pool with WHBAR on testnet. This is the reference price and the hedge venue.
 * signalPair = the same market on mainnet. The agent reads it for volatility only.
 */
export const TOKENS = [
  { symbol: "USDC", id: "0.0.5449", decimals: 6, pair: "0x87664e55d9606657f049139ff654390a72657667", hbarIsToken0: false, signalPair: "0xdb34c1ef944883f0e5a2fc18b6c1978b088bd31d", signalDecimals: 6 },
  { symbol: "SAUCE", id: "0.0.1183558", decimals: 6, pair: "0xfe7cc3ceb7b1128bfc3889184e2d5561bf74bfb3", hbarIsToken0: true, signalPair: "0x4a46705176fac8fd5c8061f94a2c44416e7b20e6", signalDecimals: 6 },
  { symbol: "HBARX", id: "0.0.2231533", decimals: 8, pair: "0xb0d84d87b45b99ed1c5f04bc84a9b5eb310dee16", hbarIsToken0: true, signalPair: "0xb6d4c5a61a0c104b6c9222630fac403178725f7f", signalDecimals: 8 },
] as const;

/** Weights of the pool value that the agent starts from. */
export const DEFAULT_TARGETS: Record<string, number> = { HBAR: 0.4, USDC: 0.25, SAUCE: 0.2, HBARX: 0.15 };

export const TIMING = {
  sampleS: 60, // price sample interval
  requoteS: 3600, // a new sheet at least this often, also in a quiet market
  sheetTtlS: 4500, // a sheet stops after this time, so a dead agent stops the desk
  maxSamples: 240,
} as const;
