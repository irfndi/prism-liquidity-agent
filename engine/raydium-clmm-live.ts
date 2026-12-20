/**
 * Raydium CLMM live execution adapter (milestone M4 seam; design in
 * docs/raydium-live-clmm.md). NOT wired into the scan loop: live venue
 * execution stays disabled by default (`RAYDIUM_LIVE_ENABLED=false`) and
 * every action is refused by `evaluateVenueLiveGate` until an operator
 * explicitly enables it with all preconditions met.
 *
 * Execution goes through an injected {@link RaydiumClmmSdkPort} whose
 * method names mirror the official `@raydium-io/raydium-sdk-v2` CLMM
 * surface verified against the SDK docs on 2026-12-15:
 * `getPoolInfoFromRpc`, `getRpcClmmPoolInfo`, `openPositionFromBase`,
 * `increasePositionFromBase`, `decreaseLiquidity`, `closePosition`, and
 * owner-position reads (`getOwnerPositionInfo`). The SDK is pre-1.0
 * alpha, so it is deliberately NOT a dependency of this slice: the
 * production port factory ({@link createUnavailableRaydiumClmmSdkPort})
 * fails closed until a follow-up pins the SDK exact-version and wraps it
 * (pin + simulation/preflight + program-id allowlist + signing ownership
 * are checklist items in docs/raydium-live-clmm.md). Tests inject a fake
 * port — no network, no wallet, no signing.
 *
 * Raydium CLMM semantics honoured here (no DLMM bin concepts anywhere):
 * - Position identity is the position NFT: `personalPosition` PDA is the
 *   stable key, `nftMint` + `positionNftAccount` (its ATA) identify the
 *   NFT; two positions on one pool stay distinct refs.
 * - Fees/rewards are owed counters on the position with NO standalone
 *   collect: collecting is `decreaseLiquidity` with liquidity 0
 *   (principal untouched), which is exactly what `claimFees` does.
 * - Close is two-step: decrease ALL liquidity, then `closePosition`
 *   burns the NFT and refunds rent. A close failure after a landed
 *   decrease surfaces as a partial-close error (position remains open
 *   with zero liquidity; reconcile resolves it from chain).
 * - There is no atomic rebalance (`atomicRebalance=false` in
 *   engine/venue.ts): this adapter does not implement REBALANCE.
 * - Principal token amounts come from the SDK-side liquidity math
 *   (`computePositionAmounts` port method) at the pool's current
 *   sqrtPriceX64 — never from fabricated bin reserves.
 * - Withdrawn atomics at exit = principal amounts + swept pending fees;
 *   both legs price all-or-nothing and realized stays NULL unless the
 *   entry overhead was like-measured (venue-execution.ts invariants).
 */
import type { AppConfig } from "./config-service.js";
import { createLogger } from "./logger.js";
import type { VenueId } from "./venue.js";
import { venueById, venueByProgramId } from "./venue.js";
import type {
  VenueLiquidityState,
  VenuePoolSnapshot,
  VenuePositionRead,
  VenuePositionRef,
} from "./venue-model.js";
import { finiteNonNegativeOrNull, parseAtomicOrNull } from "./venue-model.js";
import { validatePositionRef, validateVenueRange } from "./venue-guards.js";
import { isTickInRange } from "./venue-math.js";
import {
  cappedOtherAmountMaxAtomic,
  composeDirectLegProceedsUsd,
  computeVenueRealizedUsd,
  evaluateVenueLiveGate,
  measureEntryOverheadUsd,
  netWithdrawnAfterOverheadUsd,
  priceAtomicLegUsd,
  priceWithdrawnUsd,
  requireAtomicString,
  type VenueClaimResult,
  type VenueClaimedReward,
  type VenueDecreaseRequest,
  type VenueEnterRequest,
  type VenueEnterResult,
  type VenueExecutionAdapter,
  type VenueExitRequest,
  type VenueExitResult,
  type VenueIncreaseRequest,
  type VenueLiveGateInput,
  type VenueLiveGateResult,
  type VenueSideEffectResult,
} from "./venue-execution.js";

const logger = createLogger("venues/raydium-clmm-live");
const RAYDIUM_CLMM_VENUE_ID: VenueId = "raydium-clmm";
export const SOL_MINT = "So11111111111111111111111111111111111111112";

// ─── SDK port (structural mirror of @raydium-io/raydium-sdk-v2 CLMM) ─────────

export interface RaydiumClmmPoolTokenLike {
  readonly address: string;
  readonly symbol: string | null | undefined;
  readonly decimals: number;
  readonly priceUsd?: number | null | undefined;
}

export interface RaydiumClmmPoolInfoLike {
  readonly id: string;
  readonly programId: string;
  readonly mintA: RaydiumClmmPoolTokenLike;
  readonly mintB: RaydiumClmmPoolTokenLike;
  readonly tvlUsd?: number | null | undefined;
  readonly volume24hUsd?: number | null | undefined;
  readonly fees24hUsd?: number | null | undefined;
  readonly feeRatePpm?: number | null | undefined;
  readonly tickSpacing?: number | null | undefined;
}

export interface RaydiumClmmRpcPoolInfo {
  readonly currentTick: number;
  /** Q64.64 sqrt price as a decimal string (SDK `sqrtPriceX64`). */
  readonly sqrtPriceX64: string;
  readonly tickSpacing: number;
  readonly liquidityAtomic: string;
  readonly feeRatePpm: number | null | undefined;
}

export interface RaydiumClmmRawPosition {
  readonly nftMint: string;
  readonly positionNftAccount: string;
  readonly personalPosition: string;
  readonly poolId: string;
  readonly tickLower: number;
  readonly tickUpper: number;
  readonly liquidityAtomic: string;
  readonly tokenFeeOwedAAtomic: string;
  readonly tokenFeeOwedBAtomic: string;
  readonly rewardOwed: ReadonlyArray<{ readonly mint: string; readonly amountAtomic: string }>;
}

export interface RaydiumClmmSdkPort {
  getPoolInfoFromRpc: (poolId: string) => Promise<RaydiumClmmPoolInfoLike>;
  getRpcClmmPoolInfo: (poolId: string) => Promise<RaydiumClmmRpcPoolInfo>;
  fetchOwnerPositions: (owner: string) => Promise<ReadonlyArray<RaydiumClmmRawPosition>>;
  /**
   * SDK liquidity→token-amounts math at (sqrtPriceX64, tickLower, tickUpper).
   * Returns null when the inputs cannot produce amounts (fail-closed).
   */
  computePositionAmounts: (input: {
    readonly liquidityAtomic: string;
    readonly sqrtPriceX64: string;
    readonly tickLower: number;
    readonly tickUpper: number;
  }) => Promise<{ readonly amountAAtomic: string; readonly amountBAtomic: string } | null>;
  openPositionFromBase: (input: {
    readonly poolId: string;
    readonly tickLower: number;
    readonly tickUpper: number;
    readonly base: "MintA" | "MintB";
    readonly baseAmountAtomic: string;
    readonly otherAmountMaxAtomic: string;
  }) => Promise<{
    readonly txId: string;
    readonly nftMint: string;
    readonly personalPosition: string;
    readonly positionNftAccount: string;
  }>;
  increasePositionFromBase: (input: {
    readonly poolId: string;
    readonly personalPosition: string;
    readonly nftMint: string;
    readonly base: "MintA" | "MintB";
    readonly baseAmountAtomic: string;
    readonly otherAmountMaxAtomic: string;
  }) => Promise<{ readonly txId: string }>;
  decreaseLiquidity: (input: {
    readonly poolId: string;
    readonly personalPosition: string;
    readonly nftMint: string;
    readonly liquidityAtomic: string;
    readonly amountMinAAtomic: string;
    readonly amountMinBAtomic: string;
  }) => Promise<{ readonly txId: string }>;
  closePosition: (input: {
    readonly poolId: string;
    readonly personalPosition: string;
    readonly nftMint: string;
    readonly positionNftAccount: string;
  }) => Promise<{ readonly txId: string }>;
  getNativeSolLamports: () => Promise<bigint>;
  getTokenAtomic: (mint: string) => Promise<bigint>;
}

const UNAVAILABLE_REASON =
  "Raydium CLMM SDK port unavailable: @raydium-io/raydium-sdk-v2 is not pinned in this build; " +
  "pin the SDK and inject a production port before enabling RAYDIUM_LIVE_ENABLED (see docs/raydium-live-clmm.md)";

function unavailable(): never {
  throw new Error(`[raydium-live] ${UNAVAILABLE_REASON}`);
}

/**
 * Production-default port: fails closed on every call. Replaced only by a
 * future SDK-pinning change that wraps the official SDK behind this seam.
 */
export function createUnavailableRaydiumClmmSdkPort(): RaydiumClmmSdkPort {
  return {
    getPoolInfoFromRpc: async () => unavailable(),
    getRpcClmmPoolInfo: async () => unavailable(),
    fetchOwnerPositions: async () => unavailable(),
    computePositionAmounts: async () => unavailable(),
    openPositionFromBase: async () => unavailable(),
    increasePositionFromBase: async () => unavailable(),
    decreaseLiquidity: async () => unavailable(),
    closePosition: async () => unavailable(),
    getNativeSolLamports: async () => unavailable(),
    getTokenAtomic: async () => unavailable(),
  };
}

// ─── Gate wiring ─────────────────────────────────────────────────────────────

/** Live gate from resolved config + whether a real SDK port is injected. */
export function raydiumLiveGateFromConfig(
  config: Pick<AppConfig, "raydiumLiveEnabled" | "paperTrading" | "walletPrivateKey">,
  executionPortAvailable: boolean,
): VenueLiveGateResult {
  return evaluateVenueLiveGate(RAYDIUM_CLMM_VENUE_ID, {
    enabled: config.raydiumLiveEnabled === true,
    paperTrading: config.paperTrading === true,
    hasWallet: config.walletPrivateKey.trim().length > 0,
    executionPortAvailable,
  });
}

// ─── Adapter ─────────────────────────────────────────────────────────────────

export interface RaydiumClmmLiveDeps {
  readonly port: RaydiumClmmSdkPort;
  /** Gate input evaluated on every action (never cached as a bare boolean). */
  readonly gate: VenueLiveGateInput;
  readonly ownerAddress: string;
  /** Injected USD pricer; null = unpriceable (fail-closed pricing). */
  readonly priceUsd: (mint: string) => Promise<number | null>;
  readonly solPriceUsd: () => Promise<number | null>;
  /**
   * Optional mint-decimals source for pricing swept rewards. Without it,
   * reward USD stays null (claimed on-chain, recorded unpriced) — never
   * guessed.
   */
  readonly decimalsOf?: ((mint: string) => Promise<number | null>) | undefined;
  /** Allowlisted stablecoin mints whose withdrawn legs are direct proceeds. */
  readonly stablecoinMints: ReadonlySet<string>;
}

function refFromRaw(raw: RaydiumClmmRawPosition): VenuePositionRef {
  return {
    kind: "position-nft",
    venue: RAYDIUM_CLMM_VENUE_ID,
    poolAddress: raw.poolId,
    positionPubKey: raw.personalPosition,
    nftMint: raw.nftMint,
    nftTokenAccount: raw.positionNftAccount,
  };
}

function validAtomicOrNull(value: string): string | null {
  return parseAtomicOrNull(value) === null ? null : value;
}

export function createRaydiumClmmLiveAdapter(deps: RaydiumClmmLiveDeps): VenueExecutionAdapter {
  const { port } = deps;

  function assertActionAllowed(action: string): void {
    const result = evaluateVenueLiveGate(RAYDIUM_CLMM_VENUE_ID, deps.gate);
    if (!result.allowed) {
      throw new Error(`[raydium-live] ${action} refused: ${result.reasons.join("; ")}`);
    }
  }

  function assertRef(reference: VenuePositionRef): void {
    const guard = validatePositionRef(RAYDIUM_CLMM_VENUE_ID, reference);
    if (!guard.allowed) throw new Error(`[raydium-live] ${guard.reason}`);
    if (reference.kind !== "position-nft") {
      throw new Error("[raydium-live] Raydium CLMM positions are position NFTs");
    }
  }

  async function findRaw(reference: VenuePositionRef): Promise<RaydiumClmmRawPosition | null> {
    assertRef(reference);
    if (reference.kind !== "position-nft") return null;
    const positions = await port.fetchOwnerPositions(deps.ownerAddress);
    for (const raw of positions) {
      if (
        raw.personalPosition === reference.positionPubKey &&
        raw.poolId === reference.poolAddress &&
        (reference.nftMint === null || reference.nftMint === raw.nftMint)
      ) {
        return raw;
      }
    }
    return null;
  }

  async function priceUsdOrNull(mint: string): Promise<number | null> {
    try {
      return await deps.priceUsd(mint);
    } catch {
      return null;
    }
  }

  async function decimalsOrNull(mint: string): Promise<number | null> {
    if (deps.decimalsOf === undefined) return null;
    try {
      return await deps.decimalsOf(mint);
    } catch {
      return null;
    }
  }

  async function priceReward(reward: {
    readonly mint: string;
    readonly amountAtomic: string;
  }): Promise<VenueClaimedReward> {
    const atomic = parseAtomicOrNull(reward.amountAtomic);
    if (atomic === 0n) {
      return { mint: reward.mint, amountAtomic: reward.amountAtomic, amountUsd: 0 };
    }
    const decimals = await decimalsOrNull(reward.mint);
    const amountUsd =
      decimals === null
        ? null
        : priceAtomicLegUsd(reward.amountAtomic, decimals, await priceUsdOrNull(reward.mint));
    return { mint: reward.mint, amountAtomic: reward.amountAtomic, amountUsd };
  }

  function isClmmPoolInfo(info: RaydiumClmmPoolInfoLike, poolAddress: string): boolean {
    const venue = venueByProgramId(info.programId);
    return venue !== null && venue.id === RAYDIUM_CLMM_VENUE_ID && info.id === poolAddress;
  }

  async function fetchPoolInfoOrNull(poolAddress: string): Promise<RaydiumClmmPoolInfoLike | null> {
    try {
      const info = await port.getPoolInfoFromRpc(poolAddress);
      return isClmmPoolInfo(info, poolAddress) ? info : null;
    } catch {
      return null;
    }
  }

  async function priceLegsWithInfo(
    info: RaydiumClmmPoolInfoLike,
    amountXAtomic: string,
    amountYAtomic: string,
  ): Promise<number | null> {
    return priceWithdrawnUsd({
      amountXAtomic,
      amountYAtomic,
      decimalsX: info.mintA.decimals,
      decimalsY: info.mintB.decimals,
      priceXUsd: await priceUsdOrNull(info.mintA.address),
      priceYUsd: await priceUsdOrNull(info.mintB.address),
    });
  }

  async function readTicksLiquidity(poolAddress: string): Promise<VenueLiquidityState> {
    try {
      const rpc = await port.getRpcClmmPoolInfo(poolAddress);
      return {
        kind: "ticks",
        currentTick: rpc.currentTick,
        tickSpacing: rpc.tickSpacing,
        sqrtPriceX64: rpc.sqrtPriceX64,
        activeLiquidity: rpc.liquidityAtomic,
        feeTierPpm: rpc.feeRatePpm ?? null,
        adaptiveFee: null,
      };
    } catch {
      return {
        kind: "unknown",
        reason: "raydium-clmm rpc pool info unavailable; on-chain read required",
      };
    }
  }

  interface PrincipalAmounts {
    readonly amountXAtomic: string | null;
    readonly amountYAtomic: string | null;
    readonly inRange: boolean | null;
  }

  async function readPrincipalAmounts(raw: RaydiumClmmRawPosition): Promise<PrincipalAmounts> {
    const liquidity = parseAtomicOrNull(raw.liquidityAtomic);
    try {
      const rpc = await port.getRpcClmmPoolInfo(raw.poolId);
      const inRange = isTickInRange(rpc.currentTick, raw.tickLower, raw.tickUpper);
      if (liquidity !== null && liquidity === 0n) {
        return { amountXAtomic: "0", amountYAtomic: "0", inRange };
      }
      if (liquidity === null) return { amountXAtomic: null, amountYAtomic: null, inRange };
      const amounts = await port.computePositionAmounts({
        liquidityAtomic: raw.liquidityAtomic,
        sqrtPriceX64: rpc.sqrtPriceX64,
        tickLower: raw.tickLower,
        tickUpper: raw.tickUpper,
      });
      if (amounts === null) return { amountXAtomic: null, amountYAtomic: null, inRange };
      return {
        amountXAtomic: validAtomicOrNull(amounts.amountAAtomic),
        amountYAtomic: validAtomicOrNull(amounts.amountBAtomic),
        inRange,
      };
    } catch {
      return { amountXAtomic: null, amountYAtomic: null, inRange: null };
    }
  }

  async function sumPendingRewardsUsd(raw: RaydiumClmmRawPosition): Promise<number | null> {
    let total = 0;
    for (const reward of raw.rewardOwed) {
      const priced = await priceReward(reward);
      if (priced.amountUsd === null) return null;
      total += priced.amountUsd;
    }
    return Number.isFinite(total) ? total : null;
  }

  async function sweepRewardList(raw: RaydiumClmmRawPosition): Promise<VenueClaimedReward[]> {
    const rewards: VenueClaimedReward[] = [];
    for (const reward of raw.rewardOwed) {
      rewards.push(await priceReward(reward));
    }
    return rewards;
  }

  interface ValidatedEnterAmounts {
    readonly baseAmount: bigint;
    readonly otherAmountMaxAtomic: string;
    readonly tickLower: number;
    readonly tickUpper: number;
  }

  function validateEnterAmounts(request: VenueEnterRequest): ValidatedEnterAmounts {
    if (!Number.isFinite(request.sizeUsd) || request.sizeUsd <= 0) {
      throw new Error("[raydium-live] openPosition requires a positive sizeUsd");
    }
    if (request.range.kind !== "ticks") {
      throw new Error("[raydium-live] Raydium CLMM openPosition requires a tick range");
    }
    const baseAmount = requireAtomicString(
      request.base === "x" ? request.amountXAtomic : request.amountYAtomic,
      "baseAmountAtomic",
    );
    if (baseAmount <= 0n) {
      throw new Error("[raydium-live] openPosition base leg amount must be positive");
    }
    const otherAmount = request.base === "x" ? request.amountYAtomic : request.amountXAtomic;
    requireAtomicString(otherAmount, "otherAmountAtomic");
    return {
      baseAmount,
      otherAmountMaxAtomic: cappedOtherAmountMaxAtomic(otherAmount, request.slippageBps),
      tickLower: request.range.lowerTick,
      tickUpper: request.range.upperTick,
    };
  }

  async function fetchEnterPool(request: VenueEnterRequest): Promise<{
    readonly info: RaydiumClmmPoolInfoLike;
    readonly rpc: RaydiumClmmRpcPoolInfo;
  }> {
    let rpc: RaydiumClmmRpcPoolInfo;
    let info: RaydiumClmmPoolInfoLike;
    try {
      rpc = await port.getRpcClmmPoolInfo(request.poolAddress);
      info = await port.getPoolInfoFromRpc(request.poolAddress);
    } catch (error) {
      throw new Error(
        `[raydium-live] openPosition refused: pool state unreadable (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    if (!isClmmPoolInfo(info, request.poolAddress)) {
      throw new Error("[raydium-live] openPosition refused: pool is not a Raydium CLMM pool");
    }
    const rangeGuard = validateVenueRange(RAYDIUM_CLMM_VENUE_ID, request.range, rpc.tickSpacing);
    if (!rangeGuard.allowed) {
      throw new Error(`[raydium-live] openPosition refused: ${rangeGuard.reason}`);
    }
    return { info, rpc };
  }

  interface WalletSnapshot {
    readonly solLamports: bigint;
    readonly tokenXAtomic: bigint;
    readonly tokenYAtomic: bigint;
  }

  async function snapshotWallet(info: RaydiumClmmPoolInfoLike): Promise<WalletSnapshot> {
    return {
      solLamports: await port.getNativeSolLamports(),
      tokenXAtomic: await port.getTokenAtomic(info.mintA.address),
      tokenYAtomic: await port.getTokenAtomic(info.mintB.address),
    };
  }

  async function measureOpenOverhead(
    info: RaydiumClmmPoolInfoLike,
    request: VenueEnterRequest,
    before: WalletSnapshot,
  ): Promise<number | null> {
    try {
      const after = await snapshotWallet(info);
      return measureEntryOverheadUsd({
        solSpentLamports: before.solLamports - after.solLamports,
        tokenXSpentAtomic: before.tokenXAtomic - after.tokenXAtomic,
        tokenYSpentAtomic: before.tokenYAtomic - after.tokenYAtomic,
        depositXAtomic: request.amountXAtomic,
        depositYAtomic: request.amountYAtomic,
        decimalsX: info.mintA.decimals,
        decimalsY: info.mintB.decimals,
        priceXUsd: await deps.priceUsd(info.mintA.address),
        priceYUsd: await deps.priceUsd(info.mintB.address),
        solPriceUsd: await deps.solPriceUsd(),
      });
    } catch {
      return null;
    }
  }

  async function computePrincipalAtomics(
    raw: RaydiumClmmRawPosition,
    info: RaydiumClmmPoolInfoLike | null,
  ): Promise<{ readonly x: bigint | null; readonly y: bigint | null }> {
    const liquidity = parseAtomicOrNull(raw.liquidityAtomic);
    if (liquidity === 0n) return { x: 0n, y: 0n };
    if (info === null || liquidity === null) return { x: null, y: null };
    try {
      const rpc = await port.getRpcClmmPoolInfo(raw.poolId);
      const amounts = await port.computePositionAmounts({
        liquidityAtomic: raw.liquidityAtomic,
        sqrtPriceX64: rpc.sqrtPriceX64,
        tickLower: raw.tickLower,
        tickUpper: raw.tickUpper,
      });
      if (amounts === null) return { x: null, y: null };
      return {
        x: parseAtomicOrNull(amounts.amountAAtomic),
        y: parseAtomicOrNull(amounts.amountBAtomic),
      };
    } catch {
      return { x: null, y: null };
    }
  }

  function addPendingAtomic(principal: bigint | null, pending: bigint | null): string | null {
    if (principal === null || pending === null) return null;
    return (principal + pending).toString();
  }

  async function readNativeSolOrNull(): Promise<bigint | null> {
    try {
      return await port.getNativeSolLamports();
    } catch {
      return null;
    }
  }

  function hasOwedFeesOrRewards(raw: RaydiumClmmRawPosition): boolean {
    // Malformed (unparseable) counters are treated as possibly owed so the
    // zero-liquidity sweep still runs before burning the NFT.
    if (
      parseAtomicOrNull(raw.tokenFeeOwedAAtomic) !== 0n ||
      parseAtomicOrNull(raw.tokenFeeOwedBAtomic) !== 0n
    ) {
      return true;
    }
    return raw.rewardOwed.some((reward) => parseAtomicOrNull(reward.amountAtomic) !== 0n);
  }

  async function runCloseTransactions(
    raw: RaydiumClmmRawPosition,
    liquidity: bigint,
    amountMinX: string,
    amountMinY: string,
  ): Promise<string[]> {
    const txSignatures: string[] = [];
    const decreaseLiquidity = liquidity > 0n;
    const zeroLiquiditySweep = !decreaseLiquidity && hasOwedFeesOrRewards(raw);
    if (decreaseLiquidity || zeroLiquiditySweep) {
      const decreased = await port.decreaseLiquidity({
        poolId: raw.poolId,
        personalPosition: raw.personalPosition,
        nftMint: raw.nftMint,
        liquidityAtomic: decreaseLiquidity ? liquidity.toString() : "0",
        amountMinAAtomic: decreaseLiquidity ? amountMinX : "0",
        amountMinBAtomic: decreaseLiquidity ? amountMinY : "0",
      });
      txSignatures.push(decreased.txId);
    }
    try {
      const closed = await port.closePosition({
        poolId: raw.poolId,
        personalPosition: raw.personalPosition,
        nftMint: raw.nftMint,
        positionNftAccount: raw.positionNftAccount,
      });
      txSignatures.push(closed.txId);
    } catch (error) {
      const decreaseNote =
        txSignatures.length > 0
          ? ` decrease landed (${txSignatures.join(",")}) but the NFT close failed; the position remains open with zero liquidity — reconcile resolves it from chain`
          : "";
      throw new Error(
        `[raydium-live] closePosition failed:${decreaseNote} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    return txSignatures;
  }

  async function measureSolDeltaUsd(solBefore: bigint | null): Promise<number | null> {
    if (solBefore === null) return null;
    try {
      const solAfter = await port.getNativeSolLamports();
      const solPrice = await deps.solPriceUsd();
      if (solPrice === null || !Number.isFinite(solPrice) || solPrice <= 0) return null;
      const deltaUsd = (Number(solAfter - solBefore) / 1e9) * solPrice;
      return Number.isFinite(deltaUsd) ? deltaUsd : null;
    } catch {
      return null;
    }
  }

  function buildStableLegsUsd(
    info: RaydiumClmmPoolInfoLike | null,
    withdrawnX: string | null,
    withdrawnY: string | null,
    priceX: number | null,
    priceY: number | null,
  ): Array<number | null> {
    // Pool metadata missing means we cannot rule out a withdrawn stablecoin
    // leg; report an unknown component so direct proceeds resolve to null.
    if (info === null) return [null];
    const legs: Array<{
      mint: string;
      withdrawn: string | null;
      decimals: number;
      price: number | null;
    }> = [
      {
        mint: info.mintA.address,
        withdrawn: withdrawnX,
        decimals: info.mintA.decimals,
        price: priceX,
      },
      {
        mint: info.mintB.address,
        withdrawn: withdrawnY,
        decimals: info.mintB.decimals,
        price: priceY,
      },
    ];
    const stableLegs: Array<number | null> = [];
    for (const leg of legs) {
      if (!deps.stablecoinMints.has(leg.mint)) continue;
      stableLegs.push(
        leg.withdrawn === null ? null : priceAtomicLegUsd(leg.withdrawn, leg.decimals, leg.price),
      );
    }
    return stableLegs;
  }

  function pricePendingFeesUsd(
    raw: RaydiumClmmRawPosition,
    info: RaydiumClmmPoolInfoLike | null,
    priceX: number | null,
    priceY: number | null,
  ): number | null {
    const pendingX = parseAtomicOrNull(raw.tokenFeeOwedAAtomic);
    const pendingY = parseAtomicOrNull(raw.tokenFeeOwedBAtomic);
    if (pendingX === 0n && pendingY === 0n) return 0;
    if (info === null || pendingX === null || pendingY === null) return null;
    return priceWithdrawnUsd({
      amountXAtomic: raw.tokenFeeOwedAAtomic,
      amountYAtomic: raw.tokenFeeOwedBAtomic,
      decimalsX: info.mintA.decimals,
      decimalsY: info.mintB.decimals,
      priceXUsd: priceX,
      priceYUsd: priceY,
    });
  }

  function poolTokenView(token: RaydiumClmmPoolTokenLike) {
    return {
      mint: token.address,
      symbol: token.symbol ?? null,
      decimals: token.decimals,
      priceUsd: finiteNonNegativeOrNull(token.priceUsd ?? null),
    };
  }

  function poolSnapshotFromInfo(
    info: RaydiumClmmPoolInfoLike,
    poolAddress: string,
    liquidity: VenueLiquidityState,
  ): VenuePoolSnapshot {
    return {
      venue: RAYDIUM_CLMM_VENUE_ID,
      poolAddress,
      programId: venueById(RAYDIUM_CLMM_VENUE_ID).programId,
      tokenX: poolTokenView(info.mintA),
      tokenY: poolTokenView(info.mintB),
      tvlUsd: finiteNonNegativeOrNull(info.tvlUsd ?? null),
      volume24hUsd: finiteNonNegativeOrNull(info.volume24hUsd ?? null),
      fees24hUsd: finiteNonNegativeOrNull(info.fees24hUsd ?? null),
      aprPct: null,
      feeRatePpm: info.feeRatePpm ?? null,
      statsSource: "raydium-api-v3",
      safety: {
        blacklisted: null,
        verifiedX: null,
        verifiedY: null,
        freezeDisabledX: null,
        freezeDisabledY: null,
        hasWarning: null,
      },
      liquidity,
      warnings: [],
      observedAt: Date.now(),
      source: "raydium-clmm-live-read",
    };
  }

  interface CloseAmounts {
    readonly tokenXMint: string | null;
    readonly tokenYMint: string | null;
    readonly grossWithdrawnUsd: number | null;
    readonly withdrawnUsd: number | null;
    readonly directLegProceedsUsd: number | null;
    readonly pendingFeeUsd: number | null;
    readonly realizedPnlUsd: number | null;
  }

  async function resolveLegPrices(info: RaydiumClmmPoolInfoLike | null): Promise<{
    readonly tokenXMint: string | null;
    readonly tokenYMint: string | null;
    readonly priceX: number | null;
    readonly priceY: number | null;
  }> {
    const tokenXMint = info?.mintA.address ?? null;
    const tokenYMint = info?.mintB.address ?? null;
    return {
      tokenXMint,
      tokenYMint,
      priceX: tokenXMint === null ? null : await priceUsdOrNull(tokenXMint),
      priceY: tokenYMint === null ? null : await priceUsdOrNull(tokenYMint),
    };
  }

  async function grossWithdrawnOrNull(
    info: RaydiumClmmPoolInfoLike | null,
    withdrawnX: string | null,
    withdrawnY: string | null,
  ): Promise<number | null> {
    if (info === null || withdrawnX === null || withdrawnY === null) return null;
    return priceLegsWithInfo(info, withdrawnX, withdrawnY);
  }

  function realizedForClose(request: VenueExitRequest, withdrawnUsd: number | null): number | null {
    return computeVenueRealizedUsd({
      withdrawnNetUsd: withdrawnUsd,
      priorFeesUsd: request.priorFeesUsd,
      priorRewardsUsd: request.priorRewardsUsd ?? 0,
      depositedUsd: request.depositedUsd,
      closeCostsUsd: request.closeCostsUsd ?? 0,
    });
  }

  async function resolveCloseAmounts(
    request: VenueExitRequest,
    raw: RaydiumClmmRawPosition,
    info: RaydiumClmmPoolInfoLike | null,
    withdrawnX: string | null,
    withdrawnY: string | null,
    solDeltaUsd: number | null,
  ): Promise<CloseAmounts> {
    const legs = await resolveLegPrices(info);
    const grossWithdrawnUsd = await grossWithdrawnOrNull(info, withdrawnX, withdrawnY);
    const withdrawnUsd = netWithdrawnAfterOverheadUsd(grossWithdrawnUsd, request.entryOverheadUsd);
    return {
      tokenXMint: legs.tokenXMint,
      tokenYMint: legs.tokenYMint,
      grossWithdrawnUsd,
      withdrawnUsd,
      directLegProceedsUsd: composeDirectLegProceedsUsd(
        solDeltaUsd,
        buildStableLegsUsd(info, withdrawnX, withdrawnY, legs.priceX, legs.priceY),
      ),
      pendingFeeUsd: pricePendingFeesUsd(raw, info, legs.priceX, legs.priceY),
      realizedPnlUsd: realizedForClose(request, withdrawnUsd),
    };
  }

  const adapter: VenueExecutionAdapter = {
    venue: RAYDIUM_CLMM_VENUE_ID,

    async getPool(poolAddress: string): Promise<VenuePoolSnapshot | null> {
      let info: RaydiumClmmPoolInfoLike;
      try {
        info = await port.getPoolInfoFromRpc(poolAddress);
      } catch (error) {
        logger.warn("Raydium CLMM pool read failed", {
          pool: poolAddress,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
      if (!isClmmPoolInfo(info, poolAddress)) return null;
      return poolSnapshotFromInfo(info, poolAddress, await readTicksLiquidity(poolAddress));
    },

    async listWalletPositions(): Promise<ReadonlyArray<VenuePositionRef>> {
      const positions = await port.fetchOwnerPositions(deps.ownerAddress);
      return positions.map(refFromRaw);
    },

    async readPosition(reference: VenuePositionRef): Promise<VenuePositionRead | null> {
      const raw = await findRaw(reference);
      if (raw === null) return null;
      const principal = await readPrincipalAmounts(raw);
      return {
        venue: RAYDIUM_CLMM_VENUE_ID,
        poolAddress: raw.poolId,
        reference,
        range: { kind: "ticks", lowerTick: raw.tickLower, upperTick: raw.tickUpper },
        inRange: principal.inRange,
        amountXAtomic: principal.amountXAtomic,
        amountYAtomic: principal.amountYAtomic,
        pendingFeeXAtomic: validAtomicOrNull(raw.tokenFeeOwedAAtomic),
        pendingFeeYAtomic: validAtomicOrNull(raw.tokenFeeOwedBAtomic),
        pendingRewardsUsd: await sumPendingRewardsUsd(raw),
        // Registry: raydium-clmm carries no lock/vesting concept.
        exitBlocked: false,
        exitBlockReason: null,
      };
    },

    async getPositionValueUsd(reference: VenuePositionRef): Promise<number | null> {
      const read = await adapter.readPosition(reference);
      if (read === null || read.amountXAtomic === null || read.amountYAtomic === null) {
        return null;
      }
      const info = await fetchPoolInfoOrNull(read.poolAddress);
      if (info === null) return null;
      return priceLegsWithInfo(info, read.amountXAtomic, read.amountYAtomic);
    },

    async getClaimableFeesUsd(reference: VenuePositionRef): Promise<number | null> {
      const raw = await findRaw(reference);
      if (raw === null) return null;
      const feeX = parseAtomicOrNull(raw.tokenFeeOwedAAtomic);
      const feeY = parseAtomicOrNull(raw.tokenFeeOwedBAtomic);
      if (feeX === null || feeY === null) return null;
      if (feeX === 0n && feeY === 0n) return 0;
      const info = await fetchPoolInfoOrNull(raw.poolId);
      if (info === null) return null;
      return priceLegsWithInfo(info, raw.tokenFeeOwedAAtomic, raw.tokenFeeOwedBAtomic);
    },

    async openPosition(request: VenueEnterRequest): Promise<VenueEnterResult> {
      assertActionAllowed("openPosition");
      const amounts = validateEnterAmounts(request);
      const { info } = await fetchEnterPool(request);
      // Pre-entry wallet snapshot: a failure here aborts BEFORE any tx so
      // an unmeasurable entry never lands with a fabricated overhead.
      const before = await snapshotWallet(info);
      const result = await port.openPositionFromBase({
        poolId: request.poolAddress,
        tickLower: amounts.tickLower,
        tickUpper: amounts.tickUpper,
        base: request.base === "x" ? "MintA" : "MintB",
        baseAmountAtomic: amounts.baseAmount.toString(),
        otherAmountMaxAtomic: amounts.otherAmountMaxAtomic,
      });
      const entryOverheadUsd = await measureOpenOverhead(info, request, before);
      return {
        reference: {
          kind: "position-nft",
          venue: RAYDIUM_CLMM_VENUE_ID,
          poolAddress: request.poolAddress,
          positionPubKey: result.personalPosition,
          nftMint: result.nftMint,
          nftTokenAccount: result.positionNftAccount,
        },
        txSignatures: [result.txId],
        amountXAtomic: request.amountXAtomic,
        amountYAtomic: request.amountYAtomic,
        entryOverheadUsd,
      };
    },

    async increasePosition(request: VenueIncreaseRequest): Promise<VenueSideEffectResult> {
      assertActionAllowed("increasePosition");
      assertRef(request.reference);
      if (request.reference.kind !== "position-nft" || request.reference.nftMint === null) {
        throw new Error("[raydium-live] increasePosition requires an NFT position reference");
      }
      const baseAmount = requireAtomicString(
        request.base === "x" ? request.amountXAtomic : request.amountYAtomic,
        "baseAmountAtomic",
      );
      if (baseAmount <= 0n) {
        throw new Error("[raydium-live] increasePosition base leg amount must be positive");
      }
      const otherAmount = request.base === "x" ? request.amountYAtomic : request.amountXAtomic;
      const otherAmountMaxAtomic = cappedOtherAmountMaxAtomic(otherAmount, request.slippageBps);
      const raw = await findRaw(request.reference);
      if (raw === null) {
        throw new Error("[raydium-live] increasePosition refused: position not found on-chain");
      }
      const result = await port.increasePositionFromBase({
        poolId: raw.poolId,
        personalPosition: raw.personalPosition,
        nftMint: raw.nftMint,
        base: request.base === "x" ? "MintA" : "MintB",
        baseAmountAtomic: baseAmount.toString(),
        otherAmountMaxAtomic,
      });
      return { txSignatures: [result.txId] };
    },

    async decreasePosition(request: VenueDecreaseRequest): Promise<VenueSideEffectResult> {
      assertActionAllowed("decreasePosition");
      const liquidity = requireAtomicString(request.liquidityAtomic, "liquidityAtomic");
      requireAtomicString(request.amountMinXAtomic, "amountMinXAtomic");
      requireAtomicString(request.amountMinYAtomic, "amountMinYAtomic");
      if (liquidity <= 0n) {
        throw new Error(
          "[raydium-live] decreasePosition requires liquidity > 0 (use claimFees to collect at zero)",
        );
      }
      const raw = await findRaw(request.reference);
      if (raw === null) {
        throw new Error("[raydium-live] decreasePosition refused: position not found on-chain");
      }
      const available = parseAtomicOrNull(raw.liquidityAtomic);
      if (available === null || liquidity > available) {
        throw new Error("[raydium-live] decreasePosition refused: liquidity exceeds position");
      }
      const result = await port.decreaseLiquidity({
        poolId: raw.poolId,
        personalPosition: raw.personalPosition,
        nftMint: raw.nftMint,
        liquidityAtomic: liquidity.toString(),
        amountMinAAtomic: request.amountMinXAtomic,
        amountMinBAtomic: request.amountMinYAtomic,
      });
      return { txSignatures: [result.txId] };
    },

    async claimFees(reference: VenuePositionRef): Promise<VenueClaimResult> {
      assertActionAllowed("claimFees");
      const raw = await findRaw(reference);
      if (raw === null) {
        throw new Error("[raydium-live] claimFees refused: position not found on-chain");
      }
      const feeX = parseAtomicOrNull(raw.tokenFeeOwedAAtomic);
      const feeY = parseAtomicOrNull(raw.tokenFeeOwedBAtomic);
      if (feeX === null || feeY === null) {
        throw new Error("[raydium-live] claimFees refused: owed balances are unreadable");
      }
      let rewardTotal = 0n;
      for (const reward of raw.rewardOwed) {
        const amount = parseAtomicOrNull(reward.amountAtomic);
        if (amount === null) {
          throw new Error("[raydium-live] claimFees refused: owed balances are unreadable");
        }
        rewardTotal += amount;
      }
      if (feeX === 0n && feeY === 0n && rewardTotal === 0n) {
        // Idempotent no-op: collecting nothing owed must not burn a tx.
        return { txSignatures: [], feeXAtomic: "0", feeYAtomic: "0", feesUsd: 0, rewards: [] };
      }
      // Raydium CLMM has no standalone collect: decreaseLiquidity(0) sweeps
      // owed fees/rewards without touching principal liquidity.
      const result = await port.decreaseLiquidity({
        poolId: raw.poolId,
        personalPosition: raw.personalPosition,
        nftMint: raw.nftMint,
        liquidityAtomic: "0",
        amountMinAAtomic: "0",
        amountMinBAtomic: "0",
      });
      const info = await fetchPoolInfoOrNull(raw.poolId);
      const feesUsd =
        info === null
          ? null
          : await priceLegsWithInfo(info, raw.tokenFeeOwedAAtomic, raw.tokenFeeOwedBAtomic);
      return {
        txSignatures: [result.txId],
        feeXAtomic: raw.tokenFeeOwedAAtomic,
        feeYAtomic: raw.tokenFeeOwedBAtomic,
        feesUsd,
        rewards: await sweepRewardList(raw),
      };
    },

    async closePosition(request: VenueExitRequest): Promise<VenueExitResult> {
      assertActionAllowed("closePosition");
      const amountMinX = request.amountMinXAtomic ?? "0";
      const amountMinY = request.amountMinYAtomic ?? "0";
      requireAtomicString(amountMinX, "amountMinXAtomic");
      requireAtomicString(amountMinY, "amountMinYAtomic");
      const raw = await findRaw(request.reference);
      if (raw === null) {
        throw new Error("[raydium-live] closePosition refused: position not found on-chain");
      }
      const liquidity = parseAtomicOrNull(raw.liquidityAtomic);
      if (liquidity === null) {
        // Never treat an unreadable liquidity counter as zero: that would skip
        // the full-liquidity decrease and burn a live NFT position.
        throw new Error("[raydium-live] closePosition refused: position liquidity is unreadable");
      }
      const info = await fetchPoolInfoOrNull(raw.poolId);
      // Pre-close principal snapshot (the amounts the decrease will return).
      const principal = await computePrincipalAtomics(raw, info);
      const withdrawnX = addPendingAtomic(principal.x, parseAtomicOrNull(raw.tokenFeeOwedAAtomic));
      const withdrawnY = addPendingAtomic(principal.y, parseAtomicOrNull(raw.tokenFeeOwedBAtomic));
      const solBefore = await readNativeSolOrNull();
      const txSignatures = await runCloseTransactions(raw, liquidity, amountMinX, amountMinY);
      const solDeltaUsd = await measureSolDeltaUsd(solBefore);
      const amounts = await resolveCloseAmounts(
        request,
        raw,
        info,
        withdrawnX,
        withdrawnY,
        solDeltaUsd,
      );
      return {
        txSignatures,
        tokenXMint: amounts.tokenXMint,
        tokenYMint: amounts.tokenYMint,
        withdrawnXAtomic: withdrawnX,
        withdrawnYAtomic: withdrawnY,
        pendingFeeXAtomic: validAtomicOrNull(raw.tokenFeeOwedAAtomic),
        pendingFeeYAtomic: validAtomicOrNull(raw.tokenFeeOwedBAtomic),
        pendingFeeUsd: amounts.pendingFeeUsd,
        sweptRewards: await sweepRewardList(raw),
        grossWithdrawnUsd: amounts.grossWithdrawnUsd,
        withdrawnUsd: amounts.withdrawnUsd,
        directLegProceedsUsd: amounts.directLegProceedsUsd,
        realizedPnlUsd: amounts.realizedPnlUsd,
      };
    },
  };

  return adapter;
}

/** Capability truth for callers deciding whether REBALANCE may be offered. */
export function raydiumClmmCanRebalance(): boolean {
  return venueById(RAYDIUM_CLMM_VENUE_ID).atomicRebalance;
}
