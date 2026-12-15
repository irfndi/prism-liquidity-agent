/**
 * Deterministic fake Raydium CLMM SDK port for tests: an in-memory wallet +
 * position book behind the exact port seam the live adapter consumes.
 * No network, no wallet key, no signing — `txId`s are synthetic counters.
 */
import type {
  RaydiumClmmPoolInfoLike,
  RaydiumClmmRawPosition,
  RaydiumClmmRpcPoolInfo,
  RaydiumClmmSdkPort,
} from "../engine/raydium-clmm-live.js";

export const FAKE_POOL_ID = "FakeRaydiumClmmPool1111111111111111111111111";
export const FAKE_MINT_A = "FakeMintA111111111111111111111111111111111111";
export const FAKE_MINT_B = "FakeMintB111111111111111111111111111111111111";
export const FAKE_OWNER = "FakeOwner1111111111111111111111111111111111";
export const FAKE_PROGRAM_ID = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK";

export interface FakePortCall {
  readonly method: string;
  readonly input: unknown;
}

export interface FakeRaydiumClmmPortOptions {
  readonly programId?: string;
  readonly tickSpacing?: number;
  readonly currentTick?: number;
  readonly sqrtPriceX64?: string;
  readonly amountsAAtomic?: string;
  readonly amountsBAtomic?: string;
  readonly entrySolFeeLamports?: bigint;
  readonly txFeeLamports?: bigint;
  readonly closeRentLamports?: bigint;
  readonly failCompute?: boolean;
  readonly failClosePosition?: boolean;
  readonly failPoolInfo?: boolean;
}

export interface FakeRaydiumClmmPort {
  readonly port: RaydiumClmmSdkPort;
  readonly calls: FakePortCall[];
  readonly poolInfo: RaydiumClmmPoolInfoLike;
  readonly rpcInfo: RaydiumClmmRpcPoolInfo;
  /** Mutable on-chain position book (tests seed/advance it directly). */
  readonly positions: RaydiumClmmRawPosition[];
  readonly solLamports: { current: bigint };
  readonly tokenAtomic: Map<string, bigint>;
  callsTo: (method: string) => FakePortCall[];
}

export function seedRawPosition(
  overrides: Partial<RaydiumClmmRawPosition> = {},
): RaydiumClmmRawPosition {
  return {
    nftMint: "FakeNftMint11111111111111111111111111111111111",
    positionNftAccount: "FakeNftTokenAcct1111111111111111111111111111",
    personalPosition: "FakePersonalPos11111111111111111111111111111",
    poolId: FAKE_POOL_ID,
    tickLower: -1000,
    tickUpper: 1000,
    liquidityAtomic: "1000000",
    tokenFeeOwedAAtomic: "100000000",
    tokenFeeOwedBAtomic: "2000000",
    rewardOwed: [],
    ...overrides,
  };
}

export function createFakeRaydiumClmmPort(
  options: FakeRaydiumClmmPortOptions = {},
): FakeRaydiumClmmPort {
  const calls: FakePortCall[] = [];
  const positions: RaydiumClmmRawPosition[] = [];
  const solLamports = { current: 10_000_000_000n };
  const tokenAtomic = new Map<string, bigint>([
    [FAKE_MINT_A, 100_000_000_000n],
    [FAKE_MINT_B, 100_000_000_000n],
  ]);
  let txCounter = 0;
  const nextTx = (): string => `fake-tx-${++txCounter}`;
  const entrySolFee = options.entrySolFeeLamports ?? 5_000_000n;
  const txFee = options.txFeeLamports ?? 1_000_000n;
  const closeRent = options.closeRentLamports ?? 3_000_000n;

  const poolInfo: RaydiumClmmPoolInfoLike = {
    id: FAKE_POOL_ID,
    programId: options.programId ?? FAKE_PROGRAM_ID,
    mintA: { address: FAKE_MINT_A, symbol: "FAKEA", decimals: 9, priceUsd: 100 },
    mintB: { address: FAKE_MINT_B, symbol: "FAKEB", decimals: 6, priceUsd: 1 },
    tvlUsd: 1_000_000,
    volume24hUsd: 50_000,
    fees24hUsd: 500,
    feeRatePpm: 2500,
    tickSpacing: options.tickSpacing ?? 10,
  };
  const rpcInfo: RaydiumClmmRpcPoolInfo = {
    currentTick: options.currentTick ?? 0,
    sqrtPriceX64: options.sqrtPriceX64 ?? "18446744073709551616",
    tickSpacing: options.tickSpacing ?? 10,
    liquidityAtomic: "5000000",
    feeRatePpm: 2500,
  };

  function debit(mint: string, atomic: string): void {
    tokenAtomic.set(mint, (tokenAtomic.get(mint) ?? 0n) - BigInt(atomic));
  }
  function credit(mint: string, atomic: string): void {
    tokenAtomic.set(mint, (tokenAtomic.get(mint) ?? 0n) + BigInt(atomic));
  }
  function findPosition(personalPosition: string): RaydiumClmmRawPosition {
    const found = positions.find((p) => p.personalPosition === personalPosition);
    if (found === undefined) throw new Error(`fake port: unknown position ${personalPosition}`);
    return found;
  }

  const port: RaydiumClmmSdkPort = {
    async getPoolInfoFromRpc(poolId) {
      calls.push({ method: "getPoolInfoFromRpc", input: poolId });
      if (options.failPoolInfo === true) throw new Error("fake port: pool info unavailable");
      return poolInfo;
    },
    async getRpcClmmPoolInfo(poolId) {
      calls.push({ method: "getRpcClmmPoolInfo", input: poolId });
      return rpcInfo;
    },
    async fetchOwnerPositions(owner) {
      calls.push({ method: "fetchOwnerPositions", input: owner });
      return [...positions];
    },
    async computePositionAmounts(input) {
      calls.push({ method: "computePositionAmounts", input });
      if (options.failCompute === true) return null;
      return {
        amountAAtomic: options.amountsAAtomic ?? "1000000000",
        amountBAtomic: options.amountsBAtomic ?? "50000000",
      };
    },
    async openPositionFromBase(input) {
      calls.push({ method: "openPositionFromBase", input });
      const baseMint = input.base === "MintA" ? FAKE_MINT_A : FAKE_MINT_B;
      const otherMint = input.base === "MintA" ? FAKE_MINT_B : FAKE_MINT_A;
      debit(baseMint, input.baseAmountAtomic);
      // The fake fills the other leg at the request's stated amounts via the
      // seed book: debit exactly the otherAmountMax the adapter capped when
      // the test did not seed a distinct fill. Tests seed positions directly
      // for lifecycle states; entry overhead asserts use symmetric debits.
      debit(otherMint, input.otherAmountMaxAtomic);
      solLamports.current -= entrySolFee;
      const raw = seedRawPosition({
        personalPosition: `FakePersonalPos${positions.length + 1}1111111111111111111111`,
        nftMint: `FakeNftMint${positions.length + 1}1111111111111111111111111`,
        positionNftAccount: `FakeNftTokenAcct${positions.length + 1}1111111111111111111`,
        poolId: input.poolId,
        tickLower: input.tickLower,
        tickUpper: input.tickUpper,
      });
      positions.push(raw);
      return {
        txId: nextTx(),
        nftMint: raw.nftMint,
        personalPosition: raw.personalPosition,
        positionNftAccount: raw.positionNftAccount,
      };
    },
    async increasePositionFromBase(input) {
      calls.push({ method: "increasePositionFromBase", input });
      const position = findPosition(input.personalPosition);
      const baseMint = input.base === "MintA" ? FAKE_MINT_A : FAKE_MINT_B;
      const otherMint = input.base === "MintA" ? FAKE_MINT_B : FAKE_MINT_A;
      debit(baseMint, input.baseAmountAtomic);
      debit(otherMint, input.otherAmountMaxAtomic);
      solLamports.current -= txFee;
      const idx = positions.indexOf(position);
      positions[idx] = {
        ...position,
        liquidityAtomic: (BigInt(position.liquidityAtomic) + 1000n).toString(),
      };
      return { txId: nextTx() };
    },
    async decreaseLiquidity(input) {
      calls.push({ method: "decreaseLiquidity", input });
      const position = findPosition(input.personalPosition);
      solLamports.current -= txFee;
      const liquidity = BigInt(input.liquidityAtomic);
      let next: RaydiumClmmRawPosition = position;
      if (liquidity > 0n) {
        credit(FAKE_MINT_A, options.amountsAAtomic ?? "1000000000");
        credit(FAKE_MINT_B, options.amountsBAtomic ?? "50000000");
        next = {
          ...position,
          liquidityAtomic: (BigInt(position.liquidityAtomic) - liquidity).toString(),
        };
      }
      // Collect semantics: any decrease also sweeps owed fees/rewards.
      credit(FAKE_MINT_A, position.tokenFeeOwedAAtomic);
      credit(FAKE_MINT_B, position.tokenFeeOwedBAtomic);
      next = { ...next, tokenFeeOwedAAtomic: "0", tokenFeeOwedBAtomic: "0", rewardOwed: [] };
      positions[positions.indexOf(position)] = next;
      return { txId: nextTx() };
    },
    async closePosition(input) {
      calls.push({ method: "closePosition", input });
      if (options.failClosePosition === true) throw new Error("fake port: closePosition failed");
      const position = findPosition(input.personalPosition);
      solLamports.current += closeRent - txFee;
      positions.splice(positions.indexOf(position), 1);
      return { txId: nextTx() };
    },
    async getNativeSolLamports() {
      calls.push({ method: "getNativeSolLamports", input: null });
      return solLamports.current;
    },
    async getTokenAtomic(mint) {
      calls.push({ method: "getTokenAtomic", input: mint });
      return tokenAtomic.get(mint) ?? 0n;
    },
  };

  return {
    port,
    calls,
    poolInfo,
    rpcInfo,
    positions,
    solLamports,
    tokenAtomic,
    callsTo: (method) => calls.filter((c) => c.method === method),
  };
}
