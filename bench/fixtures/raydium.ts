/**
 * Captured live Raydium API v3 / DexScreener fixtures (2026-12-15).
 * Trimmed to the fields consumed by engine/raydium-market-service.ts; the
 * shapes and values are real responses, not synthetic simplifications.
 */

import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";

export const RBLX_SOL_CLMM_POOL = {
  id: "7DF8soLq55dX77YJEbr2tAzHqNZ745Fo94zCtqfeYoRJ",
  type: "Concentrated",
  programId: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
  pooltype: ["RWA", "Clmm"],
  price: 1.262121604770368,
  feeRate: 0.0015,
  openTime: "0",
  tvl: 20831.87,
  day: {
    volume: 213202.05033261311,
    volumeQuote: 3797.6028288718685,
    volumeFee: 503.3241920564201,
    apr: 881.89,
    feeApr: 881.89,
    priceMin: 1.2206004218342152,
    priceMax: 1.7301007316157444,
    rewardApr: [],
  },
  config: {
    id: "J8u7HvA1g1p2CdhBFdsnTxDzGkekRpdw4GrL9MKU2D3U",
    index: 11,
    protocolFeeRate: 120000,
    tradeFeeRate: 1500,
    tickSpacing: 10,
    fundFeeRate: 40000,
  },
  hasDynamicFee: true,
  feeOn: "TokenB",
  marketId: null,
  mintA: {
    address: "RBLXDGRD64AtRamHMFVcjqne3Ar7NLWtFtYNtsrf1cE",
    programId: TOKEN_2022_PROGRAM_ID.toBase58(),
    symbol: "RBLX",
    name: "Roblox - Backpack Securities",
    decimals: 6,
    tags: ["hasFreeze"],
  },
  mintB: {
    address: "So11111111111111111111111111111111111111112",
    programId: TOKEN_PROGRAM_ID.toBase58(),
    symbol: "WSOL",
    name: "Wrapped SOL",
    decimals: 9,
    tags: [],
  },
} as const;

export const SOL_USDC_AMM_V4_POOL = {
  id: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2",
  type: "Standard",
  programId: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
  pooltype: ["Amm", "OpenBookMarket"],
  price: 54.918906249049265,
  feeRate: 0.0025,
  openTime: "0",
  tvl: 9201506.09,
  day: {
    volume: 2439870.8090997348,
    volumeQuote: 2453540.8358675954,
    volumeFee: 6099.677022749338,
    apr: 24.2,
    feeApr: 24.2,
    rewardApr: [0, 0],
  },
  config: null,
  hasDynamicFee: false,
  feeOn: "Both",
  marketId: "8BnEgHoWFysVcuFFX7QztDmzuH8r5ZFvyP3sYwn1XTh6",
  mintA: {
    address: "So11111111111111111111111111111111111111112",
    programId: TOKEN_PROGRAM_ID.toBase58(),
    symbol: "WSOL",
    name: "Wrapped SOL",
    decimals: 9,
    tags: [],
  },
  mintB: {
    address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    programId: TOKEN_PROGRAM_ID.toBase58(),
    symbol: "USDC",
    name: "USD Coin",
    decimals: 6,
    tags: ["hasFreeze"],
  },
} as const;

export const ANTHROPIC_SKYNET_CPMM_POOL = {
  id: "FVGTd1d9B14Pru6siQvPaHtAp1qmDKjthZgK6aBoU5r9",
  type: "Standard",
  programId: "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
  pooltype: ["RWA", "Cpmm"],
  price: 675204.0870924065,
  feeRate: 0.0125,
  openTime: "1788967719",
  tvl: 119525.77,
  day: {
    volume: 749193.4556482413,
    volumeQuote: 1271758331.5029724,
    volumeFee: 1872.9836391206054,
    apr: 571.96,
    feeApr: 571.96,
    rewardApr: [],
  },
  config: {
    id: "CRRS5ieQmBrZjWhcj99JuGrT5tyuWDaGAXLXLFjbAtjQ",
    index: 11,
    protocolFeeRate: 120000,
    tradeFeeRate: 2500,
    fundFeeRate: 40000,
    creatorFeeRate: 10000,
  },
  hasDynamicFee: false,
  feeOn: "Both",
  marketId: null,
  mintA: {
    address: "Pren1FvFX6J3E4kXhJuCiAD5aDmGEb7qJRncwA8Lkhw",
    programId: TOKEN_2022_PROGRAM_ID.toBase58(),
    symbol: "ANTHROPIC",
    name: "Anthropic PreStocks",
    decimals: 9,
    tags: ["hasFreeze", "hasTransferFee"],
  },
  mintB: {
    address: "2s9ycNwMgVCB4SWtXmTu14w1ospd88MVYZdHLVEHLdVC",
    programId: TOKEN_2022_PROGRAM_ID.toBase58(),
    symbol: "SKYNET",
    name: "Skynet",
    decimals: 6,
    tags: ["hasTransferFee"],
  },
} as const;

export const RBLX_SOL_DEX_PAIR = {
  chainId: "solana",
  dexId: "raydium",
  pairAddress: "7DF8soLq55dX77YJEbr2tAzHqNZ745Fo94zCtqfeYoRJ",
  labels: ["CLMM"],
  baseToken: {
    address: "RBLXDGRD64AtRamHMFVcjqne3Ar7NLWtFtYNtsrf1cE",
    name: "Roblox - Backpack Securities",
    symbol: "RBLX",
  },
  quoteToken: {
    address: "So11111111111111111111111111111111111111112",
    name: "Wrapped SOL",
    symbol: "SOL",
  },
  priceNative: "1.2629",
  priceUsd: "69.91",
  volume: { h24: 173675.58, h6: 29694.14, h1: 964.61, m5: 51.6 },
  liquidity: { base: 103.4109, quote: 245.1657, usd: 20802.43 },
  pairCreatedAt: 1788982442000,
} as const;

export const SOL_USDC_DEX_PAIR = {
  chainId: "solana",
  dexId: "raydium",
  pairAddress: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2",
  labels: [],
  baseToken: {
    address: "So11111111111111111111111111111111111111112",
    name: "Wrapped SOL",
    symbol: "SOL",
  },
  quoteToken: {
    address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    name: "USD Coin",
    symbol: "USDC",
  },
  priceNative: "54.9189",
  priceUsd: "54.9189",
  pairCreatedAt: 1669602450000,
} as const;

export function raydiumIdsEnvelope(pools: ReadonlyArray<object>) {
  return { id: "fixture", success: true, data: pools };
}

export function raydiumListEnvelope(pools: ReadonlyArray<object>) {
  return {
    id: "fixture",
    success: true,
    data: { count: pools.length, hasNextPage: false, data: pools },
  };
}

export function dexPairsEnvelope(pairs: ReadonlyArray<object>) {
  return { schemaVersion: "1.0.0", pairs };
}
