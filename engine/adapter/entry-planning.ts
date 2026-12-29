import type { StrategyType } from "@meteora-ag/dlmm";
import { BN } from "@coral-xyz/anchor";
import * as Effect from "effect/Effect";
import { failOpenPromise } from "../promise-seam.js";
import { GAS_RESERVE_LAMPORTS, SOL_MINT } from "../constants.js";
import { dlmmNamed } from "../lazy-dlmm.js";
import { splitTwoSidedEntryLegsUsd } from "../entry-sizing.js";
import {
  entrySlippagePercentForBins,
  resolveEntryRangeSupportKernel,
  resolveFundedBinBounds,
  type EntryRangeSupportInput,
} from "../entry-range-guard.js";
import { computeRequiredAtomic } from "../entry-prep-service.js";
import { AdapterError } from "../errors.js";
import { isStableOrSol } from "../market-gate.js";
import type { EntryDepositMode, EntrySingleSidedSide, EntryStrategySpec } from "../types.js";
import type { WashTradeRow } from "../wash-forensics.js";
import {
  formatTokenAmount,
  isNumberValue,
  isObject,
  isStringValue,
  REBALANCE_WITHDRAW_BPS,
  type AtomicRebalancePlan,
  type JsonValue,
  type MeteoraDlmmPositionData,
} from "./types-and-constants.js";

/** Entry deposit planning, holdings/wash parsing, and entry leg caps. */

/** Map the engine's entry strategy shape to the Meteora SDK StrategyType. */
export function toSdkStrategyType(strategySpec: EntryStrategySpec): StrategyType {
  const StrategyType = dlmmNamed("StrategyType");
  switch (strategySpec) {
    case "spot":
      return StrategyType.Spot;
    case "curve":
      return StrategyType.Curve;
    case "bidask":
      return StrategyType.BidAsk;
  }
}

/**
 * Build the withdraw-everything + redeposit-into-target-range parameters for
 * `simulateRebalancePosition`/`rebalancePosition`. Deposit amounts come from
 * the position's real on-chain token amounts plus any explicit top-up
 * (auto-compound redeposits just-claimed fees) — never from paper config.
 */
export function buildAtomicRebalancePlan(args: {
  activeBinId: number;
  binStep: number;
  positionData: Pick<
    MeteoraDlmmPositionData,
    "totalXAmount" | "totalYAmount" | "lowerBinId" | "upperBinId"
  >;
  newLowerBinId: number;
  newUpperBinId: number;
  topUp?: { amountXAtomic: bigint; amountYAtomic: bigint };
  /** Deposit distribution for the redeposit. Defaults to Spot (legacy
   *  behavior); callers pass the position's preserved entry shape so a
   *  curve/bidask entry keeps its shape across rebalances/reshapes. */
  strategySpec?: EntryStrategySpec | undefined;
}): AtomicRebalancePlan | null {
  const activeId = new BN(args.activeBinId);
  const minDeltaId = new BN(args.newLowerBinId - args.activeBinId);
  const maxDeltaId = new BN(args.newUpperBinId - args.activeBinId);
  const depositX = new BN(args.positionData.totalXAmount).add(
    new BN((args.topUp?.amountXAtomic ?? 0n).toString()),
  );
  const depositY = new BN(args.positionData.totalYAmount).add(
    new BN((args.topUp?.amountYAtomic ?? 0n).toString()),
  );
  if (depositX.isNeg() || depositY.isNeg() || (depositX.isZero() && depositY.isZero())) {
    return null;
  }
  const strategyParameters = dlmmNamed("buildLiquidityStrategyParameters")(
    depositX,
    depositY,
    minDeltaId,
    maxDeltaId,
    new BN(args.binStep),
    false,
    activeId,
    dlmmNamed("getLiquidityStrategyParameterBuilder")(
      toSdkStrategyType(args.strategySpec ?? "spot"),
    ),
  );
  return {
    deposits: [
      {
        minDeltaId,
        maxDeltaId,
        x0: strategyParameters.x0,
        y0: strategyParameters.y0,
        deltaX: strategyParameters.deltaX,
        deltaY: strategyParameters.deltaY,
        favorXInActiveBin: false,
      },
    ],
    withdraws: [
      {
        minBinId: new BN(args.positionData.lowerBinId),
        maxBinId: new BN(args.positionData.upperBinId),
        bps: new BN(REBALANCE_WITHDRAW_BPS),
      },
    ],
  };
}

interface EntryDepositPlan {
  readonly depositXAtomic: bigint;
  readonly depositYAtomic: bigint;
  readonly depositMode: EntryDepositMode;
  readonly singleSidedX?: boolean;
  readonly amountXUsd: number;
  readonly amountYUsd: number;
}

interface EntryDepositInput {
  readonly poolAddress: string;
  readonly tokenX: string;
  readonly tokenY: string;
  readonly positionSizeUsd: number;
  readonly priceX: number;
  readonly priceY: number;
  readonly tokenXDecimals: number;
  readonly tokenYDecimals: number;
  readonly requestedXAmount: bigint;
  readonly requestedYAmount: bigint;
  readonly maxX: bigint;
  readonly maxY: bigint;
  readonly xShort: boolean;
  readonly yShort: boolean;
  readonly shortageX: string;
  readonly shortageY: string;
  readonly forceSingleSided?: EntrySingleSidedSide | undefined;
  /** Configured stablecoin allowlist (major = SOL or in this set). */
  readonly stablecoinMints: ReadonlySet<string>;
}

function failSingleSidedImpossible(
  poolAddress: string,
  heldMint: string,
  heldAvailable: bigint,
  heldDecimals: number,
  fullSizeAtomic: bigint,
  positionSizeUsd: number,
  missingShortage: string,
): Effect.Effect<never, AdapterError> {
  return Effect.fail(
    new AdapterError({
      message: `Single-sided entry impossible for ${heldMint}: available ${formatTokenAmount(heldAvailable, heldDecimals)} is below the full-size requirement ${formatTokenAmount(fullSizeAtomic, heldDecimals)} for a $${positionSizeUsd} single-sided deposit (${missingShortage}). Fund the held token up to the full position size or enable AUTO_SWAP_ENTRY.`,
      poolAddress,
    }),
  );
}

/**
 * AX-X single-sided meme guard (adapter backstop): a BALANCE-DRIVEN
 * single-sided deposit whose held leg is non-major (neither SOL nor an
 * allowlisted stablecoin) concentrates the full position in the volatile
 * token with no quote leg. Entry-prep falls through to auto-swap funding
 * first when it runs; this fail-closed backstop covers prep-skipped
 * entries. The FORCED single-sided shapes are lane-gated (below-market dip
 * bands deposit quote Y; above-market sell bands deposit X).
 */
function failSingleSidedMeme(
  poolAddress: string,
  heldMint: string,
): Effect.Effect<never, AdapterError> {
  return Effect.fail(
    new AdapterError({
      message: `[single-sided-meme] single-sided deposit into non-major token ${heldMint} blocked — fund a two-sided entry (enable AUTO_SWAP_ENTRY) or deposit into the SOL/stable leg`,
      poolAddress,
    }),
  );
}

function resolveForcedSingleSidedX(
  input: EntryDepositInput,
): Effect.Effect<EntryDepositPlan, AdapterError> {
  const fullSizeXAtomic = computeRequiredAtomic(
    input.positionSizeUsd,
    input.priceX,
    input.tokenXDecimals,
  );
  if (fullSizeXAtomic === 0n || fullSizeXAtomic > input.maxX) {
    return Effect.fail(
      new AdapterError({
        message: `Forced single-sided-X entry impossible: available ${formatTokenAmount(input.maxX, input.tokenXDecimals)} is below the full-size requirement ${formatTokenAmount(fullSizeXAtomic, input.tokenXDecimals)} for a $${input.positionSizeUsd} deposit in ${input.tokenX}. Fund the quote leg up to the full position size.`,
        poolAddress: input.poolAddress,
      }),
    );
  }
  return Effect.succeed({
    depositXAtomic: fullSizeXAtomic,
    depositYAtomic: 0n,
    singleSidedX: true,
    depositMode: "single-sided-x",
    amountXUsd: input.positionSizeUsd,
    amountYUsd: 0,
  });
}

function resolveForcedSingleSidedY(
  input: EntryDepositInput,
): Effect.Effect<EntryDepositPlan, AdapterError> {
  const fullSizeYAtomic = computeRequiredAtomic(
    input.positionSizeUsd,
    input.priceY,
    input.tokenYDecimals,
  );
  if (fullSizeYAtomic === 0n || fullSizeYAtomic > input.maxY) {
    return Effect.fail(
      new AdapterError({
        message: `Forced single-sided-Y entry impossible: available ${formatTokenAmount(input.maxY, input.tokenYDecimals)} is below the full-size requirement ${formatTokenAmount(fullSizeYAtomic, input.tokenYDecimals)} for a $${input.positionSizeUsd} deposit in ${input.tokenY}. Fund the quote leg up to the full position size.`,
        poolAddress: input.poolAddress,
      }),
    );
  }
  return Effect.succeed({
    depositXAtomic: 0n,
    depositYAtomic: fullSizeYAtomic,
    singleSidedX: false,
    depositMode: "single-sided-y",
    amountXUsd: 0,
    amountYUsd: input.positionSizeUsd,
  });
}

function resolveHeldLegSingleSided(
  input: EntryDepositInput,
  heldIsX: boolean,
): Effect.Effect<EntryDepositPlan, AdapterError> {
  const heldMint = heldIsX ? input.tokenX : input.tokenY;
  if (!isStableOrSol(heldMint, input.stablecoinMints)) {
    return failSingleSidedMeme(input.poolAddress, heldMint);
  }
  const heldDecimals = heldIsX ? input.tokenXDecimals : input.tokenYDecimals;
  const heldPrice = heldIsX ? input.priceX : input.priceY;
  const heldAvailable = heldIsX ? input.maxX : input.maxY;
  const missingShortage = heldIsX ? input.shortageY : input.shortageX;
  const fullSizeAtomic = computeRequiredAtomic(input.positionSizeUsd, heldPrice, heldDecimals);
  if (fullSizeAtomic === 0n || fullSizeAtomic > heldAvailable) {
    return failSingleSidedImpossible(
      input.poolAddress,
      heldMint,
      heldAvailable,
      heldDecimals,
      fullSizeAtomic,
      input.positionSizeUsd,
      missingShortage,
    );
  }
  if (heldIsX) {
    return Effect.succeed({
      depositXAtomic: fullSizeAtomic,
      depositYAtomic: 0n,
      singleSidedX: true,
      depositMode: "single-sided-x",
      amountXUsd: input.positionSizeUsd,
      amountYUsd: 0,
    });
  }
  return Effect.succeed({
    depositXAtomic: 0n,
    depositYAtomic: fullSizeAtomic,
    singleSidedX: false,
    depositMode: "single-sided-y",
    amountXUsd: 0,
    amountYUsd: input.positionSizeUsd,
  });
}

export function resolveEntryDeposit(
  input: EntryDepositInput,
): Effect.Effect<EntryDepositPlan, AdapterError> {
  if (input.forceSingleSided === "x") return resolveForcedSingleSidedX(input);
  if (input.forceSingleSided === "y") return resolveForcedSingleSidedY(input);
  if (input.xShort && input.yShort) {
    return Effect.fail(
      new AdapterError({
        message: `Insufficient token balance: ${input.shortageX}; ${input.shortageY}. Neither pool token can fund the entry — fund one pool token up to the full position size for a single-sided deposit, or enable AUTO_SWAP_ENTRY with a USDC balance.`,
        poolAddress: input.poolAddress,
      }),
    );
  }
  if (input.xShort || input.yShort) return resolveHeldLegSingleSided(input, input.yShort);
  const split = splitTwoSidedEntryLegsUsd(input.positionSizeUsd);
  return Effect.succeed({
    depositXAtomic: input.requestedXAmount,
    depositYAtomic: input.requestedYAmount,
    depositMode: "two-sided",
    amountXUsd: split.xUsd,
    amountYUsd: split.yUsd,
  });
}

interface EntryMaxBalances {
  readonly maxX: bigint;
  readonly maxY: bigint;
}

interface HoldingRow {
  readonly mint: string;
  readonly amountAtomic: bigint;
  readonly decimals: number;
}

interface ParsedTokenAccountData {
  readonly program: string;
  readonly parsed: unknown;
  readonly space: number;
}

function parseHoldingAmount(tokenAmount: JsonValue | undefined): Omit<HoldingRow, "mint"> | null {
  if (!isObject(tokenAmount)) return null;
  const amountRaw = tokenAmount["amount"];
  const decimals = tokenAmount["decimals"];
  if (!isStringValue(amountRaw) || !isNumberValue(decimals)) return null;
  if (!/^\d+$/.test(amountRaw)) return null;
  const amountAtomic = BigInt(amountRaw);
  if (amountAtomic <= 0n) return null; // skip empty / rent-only ATAs
  return { amountAtomic, decimals };
}

export function parseHoldingRow(data: ParsedTokenAccountData): HoldingRow | null {
  const parsed = data.parsed;
  if (!isObject(parsed)) return null;
  const info = parsed["info"];
  if (!isObject(info)) return null;
  const mint = info["mint"];
  if (!isStringValue(mint)) return null;
  const amounts = parseHoldingAmount(info["tokenAmount"]);
  if (amounts === null) return null;
  return { mint, amountAtomic: amounts.amountAtomic, decimals: amounts.decimals };
}

export function accumulateHoldingRow(
  held: Map<string, { amountAtomic: bigint; decimals: number }>,
  row: HoldingRow,
): void {
  const existing = held.get(row.mint);
  if (existing) {
    existing.amountAtomic += row.amountAtomic;
    return;
  }
  held.set(row.mint, { amountAtomic: row.amountAtomic, decimals: row.decimals });
}

function parseWashRow(tx: JsonValue): WashTradeRow | null {
  if (!isObject(tx)) return null;
  // Only successful METEORA instructions count as volume: failed
  // txs (err set) and system transfers are not swap activity, and a
  // single active LP's maintenance txs must not satisfy the
  // concentration thresholds. DLMM swaps and LP ops are both
  // type UNKNOWN — the residual noise is bounded by the
  // extreme-tail thresholds.
  if (tx["err"] != null) return null;
  if (tx["type"] === "TRANSFER") return null;
  if (tx["source"] !== "METEORA") return null;
  const payer = tx["feePayer"];
  const timestamp = tx["timestamp"];
  const fee = tx["fee"];
  if (!isStringValue(payer) || !isNumberValue(timestamp) || !isNumberValue(fee)) return null;
  return { payer, timestamp, feeLamports: fee };
}

export function collectWashRows(parsed: ReadonlyArray<JsonValue>): WashTradeRow[] {
  const rows: WashTradeRow[] = [];
  for (const tx of parsed) {
    const row = parseWashRow(tx);
    if (row !== null) rows.push(row);
  }
  return rows;
}

/** Cap a SOL leg at the spendable balance (anything at/below the gas reserve is unfundable). */
function capSolLegForGas(
  balance: bigint,
  isSolLeg: boolean,
  nativeSolBalance: bigint | undefined,
): bigint {
  if (!isSolLeg) return balance;
  if (nativeSolBalance !== undefined && nativeSolBalance > GAS_RESERVE_LAMPORTS) {
    return nativeSolBalance - GAS_RESERVE_LAMPORTS;
  }
  return 0n;
}

export function resolveEntryMaxBalances(
  balanceX: bigint,
  balanceY: bigint,
  nativeSolBalance: bigint | undefined,
  tokenX: string,
  tokenY: string,
  forceSingleSided?: EntrySingleSidedSide,
): EntryMaxBalances {
  const maxX = capSolLegForGas(balanceX, tokenX === SOL_MINT, nativeSolBalance);
  const maxY = capSolLegForGas(balanceY, tokenY === SOL_MINT, nativeSolBalance);
  if (forceSingleSided === "x") return { maxX, maxY: 0n };
  if (forceSingleSided === "y") return { maxX: 0n, maxY };
  return { maxX, maxY };
}

export function requireNonZeroEntryLegs(
  requestedXAmount: bigint,
  requestedYAmount: bigint,
  forceSingleSided: EntrySingleSidedSide | undefined,
  poolAddress: string,
): Effect.Effect<void, AdapterError> {
  if (forceSingleSided !== undefined || (requestedXAmount !== 0n && requestedYAmount !== 0n)) {
    return Effect.void;
  }
  return Effect.fail(
    new AdapterError({
      message: "Cannot enter a position with a zero-sized token leg",
      poolAddress,
    }),
  );
}

/** Validate the optional forced single-sided leg from `enterPosition` options. */
export function forcedSideFromEntryOptions(options?: {
  readonly forceSingleSided?: EntrySingleSidedSide;
}): EntrySingleSidedSide | undefined {
  return options?.forceSingleSided === "x" || options?.forceSingleSided === "y"
    ? options.forceSingleSided
    : undefined;
}

interface RequestedEntryLegAmounts {
  readonly requestedXAmount: bigint;
  readonly requestedYAmount: bigint;
}

/** Half-size requested amounts for two-sided entries; unused leg is zero when forced. */
export function requestedEntryLegAmounts(input: {
  readonly forceSingleSided: EntrySingleSidedSide | undefined;
  readonly positionSizeUsd: number;
  readonly priceX: number;
  readonly priceY: number;
  readonly tokenXDecimals: number;
  readonly tokenYDecimals: number;
}): RequestedEntryLegAmounts {
  const split = splitTwoSidedEntryLegsUsd(input.positionSizeUsd);
  return {
    requestedXAmount:
      input.forceSingleSided === "y"
        ? 0n
        : computeRequiredAtomic(split.xUsd, input.priceX, input.tokenXDecimals),
    requestedYAmount:
      input.forceSingleSided === "x"
        ? 0n
        : computeRequiredAtomic(split.yUsd, input.priceY, input.tokenYDecimals),
  };
}

/**
 * Effective funded bounds for the resolved deposit mode: single-sided-Y stops
 * at the active bin (nothing above it can accept Y), single-sided-X starts at
 * the active bin (nothing below it can accept X). A balance-driven single-sided
 * entry keeps its requested total width on the funded side (capped at one
 * Meteora position account) instead of throwing half the paid-for range away.
 * A forced single-sided entry clamps with the range guard's one-empty-bin
 * margin instead (strictly below / above the active bin). Fails closed when
 * the band has no bin the deposit can fill so the adapter never opens an
 * unfunded band.
 */
export function resolveEntryFundedBounds(input: {
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly depositMode: EntryDepositMode;
  readonly forcedSide?: EntrySingleSidedSide | undefined;
  readonly poolAddress: string;
}): Effect.Effect<{ readonly lowerBinId: number; readonly upperBinId: number }, AdapterError> {
  return Effect.gen(function* () {
    const funded = yield* failOpenPromise(
      "adapter.entry-funded-bounds",
      () =>
        resolveFundedBinBounds(
          input.lowerBinId,
          input.upperBinId,
          input.activeBinId,
          input.depositMode,
          input.forcedSide,
        ),
      () => ({ ok: false as const, reason: "Blood funded_bounds unavailable" }),
    );
    if (!funded.ok) {
      return yield* Effect.fail(
        new AdapterError({
          message: `[entry-range-guard] ${funded.reason} — refusing to open an unfunded ${input.depositMode} band for pool ${input.poolAddress}`,
          poolAddress: input.poolAddress,
        }),
      );
    }
    return { lowerBinId: funded.lowerBinId, upperBinId: funded.upperBinId };
  });
}

/**
 * Require a composable range/active-bin/deposit shape and return the SDK
 * slippage percent that enforces the derived active-bin tolerance.
 */
export function requireEntryRangeSlippage(
  input: EntryRangeSupportInput & { readonly poolAddress: string; readonly binStep: number },
): Effect.Effect<number, AdapterError> {
  return Effect.gen(function* () {
    const support = yield* failOpenPromise(
      "adapter.entry-range-support",
      () => resolveEntryRangeSupportKernel(input, { pool: input.poolAddress }),
      () => ({ ok: false as const, reason: "Blood entry_range_compatible unavailable" }),
    );
    if (!support.ok) {
      return yield* Effect.fail(
        new AdapterError({
          message: `[entry-range-guard] ${support.reason} — refusing to broadcast a zero-fill deposit for pool ${input.poolAddress}`,
          poolAddress: input.poolAddress,
        }),
      );
    }
    return entrySlippagePercentForBins(support.maxActiveBinSlippageBins, input.binStep);
  });
}

/**
 * Final quantified-amount guard at the `addLiquidityByStrategy` site: the
 * resolved deposit (after funding classification) must carry value on at
 * least one leg before broadcast. Field evidence: 14 on-chain positions
 * deposited 0 on BOTH legs — empty accounts that pay rent to create and can
 * only ever be reaped. Single-sided deposits legitimately zero ONE leg;
 * both-zero never does. Defense-in-depth behind the per-path zero checks in
 * `resolveEntryDeposit` (which key on the REQUESTED amounts, not the final
 * resolved deposit handed to the SDK).
 */
export function requirePositiveDepositAmounts(
  depositXAtomic: bigint,
  depositYAtomic: bigint,
  poolAddress: string,
): Effect.Effect<void, AdapterError> {
  if (depositXAtomic > 0n || depositYAtomic > 0n) return Effect.void;
  return Effect.fail(
    new AdapterError({
      message:
        "Refusing to broadcast a zero-liquidity entry: resolved deposit amounts are 0 on both legs",
      poolAddress,
    }),
  );
}

export interface FilledAmounts {
  readonly amountXAtomic: bigint;
  readonly amountYAtomic: bigint;
}

export type FillVerdict = "filled" | "zero-fill" | "top-up-missing" | "unverified";

/**
 * Classify a freshly read post-mutation position against what was requested.
 * Field incident (CGYimoYQUVTpcQ8bpsag2nyHdUHEJnxvr2XDtyRb5SBN): a prep swap
 * funded the wallet but the SDK deposit landed 0/0 on-chain while the ledger
 * booked the requested basis — a phantom position. A both-legs-zero read
 * against a positive request is therefore proven only across the caller's
 * bounded retries, then reaped and failed. A `topUp` that left both legs
 * exactly at their pre-rebalance amounts likewise never landed and must not
 * be booked as new basis. `null` (unreadable) is unverified: fail open.
 */
function amountsEqual(a: FilledAmounts, b: FilledAmounts): boolean {
  return a.amountXAtomic === b.amountXAtomic && a.amountYAtomic === b.amountYAtomic;
}

function hasPositiveLeg(amounts: FilledAmounts | undefined): boolean {
  return amounts !== undefined && (amounts.amountXAtomic > 0n || amounts.amountYAtomic > 0n);
}

export function classifyFilledAmounts(args: {
  readonly actual: FilledAmounts | null;
  readonly preAmounts?: FilledAmounts | undefined;
  readonly topUp?: FilledAmounts | undefined;
}): FillVerdict {
  if (args.actual === null) return "unverified";
  if (!hasPositiveLeg(args.actual)) return "zero-fill";
  if (
    hasPositiveLeg(args.topUp) &&
    args.preAmounts !== undefined &&
    amountsEqual(args.actual, args.preAmounts)
  ) {
    return "top-up-missing";
  }
  return "filled";
}
