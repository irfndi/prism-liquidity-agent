/**
 * Synchronous replay oracle for the wallet-reserve integer comparisons.
 *
 * The live path is Blood-primary (`engine/blood-policy-kernels.ts` dispatches
 * the `wallet-reserve` kernel family unconditionally) and never imports this
 * module. The pure synchronous `decidePool` replay core / offline backtest
 * cannot await the persistent worker, so it keeps the frozen integer-exact
 * comparison copy here; the committed fixture table
 * (`native/blood/fixtures/wallet-reserve-cases.json`) and
 * `scripts/blood/parity-wallet-reserve.ts` pin this copy against Blood.
 */
import {
  compareUsdMicroTimes,
  microUsdToUsd,
  usdToMicroUsd,
  usdToMicroUsdScaledFloor,
} from "../../../engine/fixed-usd.js";
import {
  MIN_SOL_FOR_ENTRY_LAMPORTS,
  SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS,
} from "../../../engine/constants.js";
import type { Position } from "../../../engine/types.js";

function quantizedMinUsd(a: number, b: number): number {
  const aMicro = usdToMicroUsd(a);
  const bMicro = usdToMicroUsd(b);
  if (aMicro !== null && bMicro !== null) {
    return microUsdToUsd(aMicro < bMicro ? aMicro : bMicro);
  }
  return Math.min(a, b);
}

function perPoolCapReason(
  poolPositions: ReadonlyArray<Pick<Position, "id">>,
  maxPositionsPerPool: number,
  poolAddress: string,
): string {
  const held = poolPositions.map((position) => position.id).join(", ");
  return (
    `[pool-held] Per-pool position cap reached (${poolPositions.length}/${maxPositionsPerPool}) ` +
    `for pool ${poolAddress} — holding ${held}`
  );
}

export function replayAllocationCapUsd(
  portfolioValueUsd: number,
  maxAllocationPct: number,
): number {
  const capMicro = usdToMicroUsdScaledFloor(portfolioValueUsd, maxAllocationPct);
  if (capMicro === null) return portfolioValueUsd * maxAllocationPct;
  return microUsdToUsd(capMicro);
}

export function replayAllocationHeadroomUsd(
  portfolioValueUsd: number,
  maxAllocationPct: number,
  existingExposureUsd: number,
): number {
  const capMicro = usdToMicroUsdScaledFloor(portfolioValueUsd, maxAllocationPct);
  const exposureMicro = usdToMicroUsd(existingExposureUsd);
  if (capMicro === null || exposureMicro === null) {
    return Math.max(portfolioValueUsd * maxAllocationPct - existingExposureUsd, 0);
  }
  const headroom = capMicro - exposureMicro;
  return microUsdToUsd(headroom > 0n ? headroom : 0n);
}

export function replayWithinAllocationCap(
  sizeUsd: number,
  portfolioValueUsd: number,
  maxAllocationPct: number,
  existingExposureUsd: number,
): boolean {
  const sizeMicro = usdToMicroUsd(sizeUsd);
  const portfolioMicro = usdToMicroUsd(portfolioValueUsd);
  const exposureMicro = usdToMicroUsd(existingExposureUsd);
  if (sizeMicro !== null && portfolioMicro !== null && exposureMicro !== null) {
    const cmp = compareUsdMicroTimes(portfolioMicro, maxAllocationPct, sizeMicro + exposureMicro);
    if (cmp !== null) {
      if (
        sizeMicro + exposureMicro === 0n &&
        portfolioMicro === 0n &&
        (sizeUsd > 0 || existingExposureUsd > 0 || portfolioValueUsd > 0)
      ) {
        return sizeUsd <= Math.max(portfolioValueUsd * maxAllocationPct - existingExposureUsd, 0);
      }
      return cmp !== -1;
    }
  }
  return sizeUsd <= Math.max(portfolioValueUsd * maxAllocationPct - existingExposureUsd, 0);
}

export function replayPortfolioDrawdownExceeded(
  portfolioValueUsd: number,
  recentPnlUsd: number,
  maxDrawdownPct = 0.1,
): boolean {
  if (
    !Number.isFinite(portfolioValueUsd) ||
    !Number.isFinite(recentPnlUsd) ||
    !Number.isFinite(maxDrawdownPct)
  ) {
    return false;
  }
  if (portfolioValueUsd <= 0 || recentPnlUsd >= 0 || maxDrawdownPct <= 0) return false;
  const portfolioMicro = usdToMicroUsd(portfolioValueUsd);
  const lossMicro = usdToMicroUsd(Math.abs(recentPnlUsd));
  if (portfolioMicro === null || lossMicro === null) return false;
  return compareUsdMicroTimes(portfolioMicro, maxDrawdownPct, lossMicro) === -1;
}

interface ReplayProposalPositionSizeInput {
  readonly proposedDepositUsd: number;
  readonly portfolioValueUsd: number;
  readonly openPositions: ReadonlyArray<Position>;
  readonly maxPerPoolAllocationPct: number;
  readonly maxOpenPositions: number;
  readonly poolAddress: string;
  readonly maxPositionsPerPool: number;
}

export interface ReplayPerPoolAllocationResult {
  readonly approved: boolean;
  readonly reason: string;
  readonly adjustedDepositUsd: number;
}

function usdStrictlyBelow(valueUsd: number, thresholdUsd: number): boolean {
  const valueMicro = usdToMicroUsd(valueUsd);
  const thresholdMicro = usdToMicroUsd(thresholdUsd);
  if (valueMicro !== null && thresholdMicro !== null) {
    if (valueMicro === 0n && thresholdMicro === 0n && valueUsd !== thresholdUsd) {
      return valueUsd < thresholdUsd;
    }
    return valueMicro < thresholdMicro;
  }
  return valueUsd < thresholdUsd;
}

export function replayEvaluatePerPoolAllocation(
  input: ReplayProposalPositionSizeInput,
): ReplayPerPoolAllocationResult {
  const poolPositions = input.openPositions.filter((p) => p.poolAddress === input.poolAddress);
  if (poolPositions.length >= input.maxPositionsPerPool) {
    return {
      approved: false,
      reason: perPoolCapReason(poolPositions, input.maxPositionsPerPool, input.poolAddress),
      adjustedDepositUsd: 0,
    };
  }

  if (input.openPositions.length >= input.maxOpenPositions) {
    return {
      approved: false,
      reason: `Max open positions reached (${input.openPositions.length}/${input.maxOpenPositions}) — split across ${input.maxOpenPositions} pools max`,
      adjustedDepositUsd: 0,
    };
  }

  const existingPoolExposureUsd = poolPositions.reduce((sum, p) => sum + p.currentValueUsd, 0);
  if (
    !Number.isFinite(input.proposedDepositUsd) ||
    !Number.isFinite(input.portfolioValueUsd) ||
    !Number.isFinite(input.maxPerPoolAllocationPct) ||
    !Number.isFinite(existingPoolExposureUsd)
  ) {
    return {
      approved: false,
      reason: "Per-pool allocation inputs are not finite — refusing entry",
      adjustedDepositUsd: 0,
    };
  }

  const perPoolCapUsd = Math.max(
    replayAllocationCapUsd(input.portfolioValueUsd, input.maxPerPoolAllocationPct),
    0,
  );
  const headroomUsd = replayAllocationHeadroomUsd(
    input.portfolioValueUsd,
    input.maxPerPoolAllocationPct,
    existingPoolExposureUsd,
  );
  const adjusted = quantizedMinUsd(input.proposedDepositUsd, headroomUsd);

  if (adjusted <= 0) {
    return {
      approved: false,
      reason:
        `Per-pool cap $${perPoolCapUsd.toFixed(2)} is already filled by the pool's existing ` +
        `$${existingPoolExposureUsd.toFixed(2)} exposure — proposed $${input.proposedDepositUsd.toFixed(2)} deposit rounds to zero`,
      adjustedDepositUsd: 0,
    };
  }

  return {
    approved: true,
    reason:
      adjusted < input.proposedDepositUsd
        ? `Capped to ${(input.maxPerPoolAllocationPct * 100).toFixed(0)}% of portfolio ($${adjusted.toFixed(0)})`
        : "Within per-pool allocation cap",
    adjustedDepositUsd: adjusted,
  };
}

export interface ReplaySizeGateInput {
  readonly applies: boolean;
  readonly finiteOk: boolean;
  readonly sizeUsd: number;
  readonly floorUsd: number;
  readonly portfolioValueUsd: number;
  readonly maxAllocationPct: number;
  readonly existingExposureUsd: number;
}

export interface ReplaySizeGateVerdict {
  readonly code: 0 | 1 | 2;
  readonly adjustedMicro: bigint;
}

const REPLAY_SIZE_GATE_REJECT: ReplaySizeGateVerdict = { code: 2, adjustedMicro: 0n };

// oxlint-disable-next-line complexity -- frozen copy of the retired size-gate branch order.
export function replaySizeGateVerdict(input: ReplaySizeGateInput): ReplaySizeGateVerdict {
  const sizeMicro = usdToMicroUsd(input.sizeUsd);
  if (!input.applies) return { code: 0, adjustedMicro: sizeMicro ?? 0n };
  if (sizeMicro === null || sizeMicro === 0n) return REPLAY_SIZE_GATE_REJECT;
  if (usdStrictlyBelow(input.sizeUsd, input.floorUsd) || !input.finiteOk) {
    return REPLAY_SIZE_GATE_REJECT;
  }
  if (
    replayWithinAllocationCap(
      input.sizeUsd,
      input.portfolioValueUsd,
      input.maxAllocationPct,
      input.existingExposureUsd,
    )
  ) {
    return { code: 0, adjustedMicro: sizeMicro };
  }
  const headroomUsd = replayAllocationHeadroomUsd(
    input.portfolioValueUsd,
    input.maxAllocationPct,
    input.existingExposureUsd,
  );
  if (usdStrictlyBelow(headroomUsd, input.floorUsd)) return REPLAY_SIZE_GATE_REJECT;
  const headroomMicro = usdToMicroUsd(headroomUsd);
  if (headroomMicro === null || headroomMicro <= 0n) return REPLAY_SIZE_GATE_REJECT;
  return { code: 1, adjustedMicro: headroomMicro };
}

export function replayUsdToLamports(usd: number, solPriceUsd: number): bigint {
  if (!Number.isFinite(usd) || usd <= 0) return 0n;
  if (!Number.isFinite(solPriceUsd) || solPriceUsd <= 0) return 0n;
  const usdMicro = usdToMicroUsd(usd);
  if (usdMicro === null || usdMicro <= 0n) return 0n;
  return replayUsdMicroToLamports(usdMicro, solPriceUsd);
}

function replayUsdMicroToLamports(usdMicro: bigint, solPriceUsd: number): bigint {
  if (usdMicro <= 0n) return 0n;
  if (!Number.isFinite(solPriceUsd) || solPriceUsd <= 0) return 0n;
  const solMicro = usdToMicroUsd(solPriceUsd);
  if (solMicro === null || solMicro <= 0n) return 0n;
  const scaled = usdMicro * 1_000_000_000n;
  return (scaled + solMicro - 1n) / solMicro;
}

function replaySolLegMicros(
  positionSizeUsd: number,
  solFunded: boolean,
  poolHasSolLeg: boolean,
): bigint {
  if (!Number.isFinite(positionSizeUsd) || positionSizeUsd <= 0) return 0n;
  const sizeMicro = usdToMicroUsd(positionSizeUsd);
  if (sizeMicro === null || sizeMicro <= 0n) return 0n;
  if (solFunded) return (sizeMicro * 101n + 50n) / 100n;
  if (poolHasSolLeg) return (sizeMicro * 505n + 500n) / 1000n;
  return 0n;
}

export function replayEstimateEntrySolLamports(input: {
  readonly positionSizeUsd: number;
  readonly solPriceUsd: number;
  readonly poolHasSolLeg: boolean;
  readonly solFunded: boolean;
  readonly minEntryLamports?: bigint | undefined;
  readonly wrapBufferLamports?: bigint | undefined;
}): bigint {
  const legMicro = replaySolLegMicros(input.positionSizeUsd, input.solFunded, input.poolHasSolLeg);
  const legLamports = replayUsdMicroToLamports(legMicro, input.solPriceUsd);
  const wrapBuffer = input.poolHasSolLeg
    ? (input.wrapBufferLamports ?? SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS)
    : 0n;
  return (input.minEntryLamports ?? MIN_SOL_FOR_ENTRY_LAMPORTS) + legLamports + wrapBuffer;
}
