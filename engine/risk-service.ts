import * as Effect from "effect/Effect";
import type { RiskWalletReserveOverrides } from "./contracts/strategy-and-risk.js";
import * as Layer from "effect/Layer";
import { RiskService, type RiskApi, type RiskContext, type RiskResult } from "./services.js";
import { ConfigService, type AppConfig } from "./config-service.js";
import type {
  ActionType,
  AgentDecision,
  AgentProposal,
  ProposalValidationResult,
  RebalanceParams,
} from "./types.js";
import { shouldHoldForRecovery } from "./strategy-service.js";
import { stopLossBreached } from "./capital-exit-guards.js";
import { ENTRY_SIZE_FLOOR_USD } from "./entry-sizing.js";
import { isScaleInRebalance } from "./launch-position.js";
import { assertFinitePositive } from "./invariants.js";
import { checkPerTokenPositionCap } from "./per-token-position-cap.js";
import {
  compareUsdMicroTimes,
  microUsdToUsd,
  usdMicroLessThan,
  usdToMicroUsd,
  usdToMicroUsdScaledFloor,
} from "./fixed-usd.js";

/** Finite guard for gate 6 inputs (size/portfolio/exposure/cap/floor). */
function positionSizeDataFinite(
  sizeUsd: number,
  portfolioValueUsd: number,
  existingPoolExposureUsd: number,
  capPct: number,
  entryFloorUsd: number,
): boolean {
  return (
    Number.isFinite(sizeUsd) &&
    Number.isFinite(portfolioValueUsd) &&
    Number.isFinite(existingPoolExposureUsd) &&
    Number.isFinite(capPct) &&
    Number.isFinite(entryFloorUsd)
  );
}

/** Effective entry-size dust floor for a risk config (micro profiles may lower it). */
function entryFloorFor(riskConfig: RiskConfig): number {
  return riskConfig.entrySizeFloorUsd ?? ENTRY_SIZE_FLOOR_USD;
}

/** Strict USD "below" compare over micro-USD; fallback to the float compare
 *  when either operand is non-finite. */
function usdStrictlyBelow(valueUsd: number, thresholdUsd: number): boolean {
  const valueMicro = usdToMicroUsd(valueUsd);
  const thresholdMicro = usdToMicroUsd(thresholdUsd);
  if (valueMicro !== null && thresholdMicro !== null) {
    // Sub-micro positive values collapse to 0 micro-USD; keep their float
    // ordering instead of reading two distinct amounts as equal.
    if (valueMicro === 0n && thresholdMicro === 0n && valueUsd !== thresholdUsd) {
      return valueUsd < thresholdUsd;
    }
    return usdMicroLessThan(valueMicro, thresholdMicro);
  }
  return valueUsd < thresholdUsd;
}

/** Smaller of two USD amounts on the micro-USD grid; float fallback when
 *  non-finite. */
function quantizedMinUsd(a: number, b: number): number {
  const aMicro = usdToMicroUsd(a);
  const bMicro = usdToMicroUsd(b);
  if (aMicro !== null && bMicro !== null) {
    return microUsdToUsd(aMicro < bMicro ? aMicro : bMicro);
  }
  return Math.min(a, b);
}

/** Quantized `portfolioValueUsd × maxAllocationPct` cap in USD (floored once
 *  on the micro-USD grid so it never exceeds the exact cross-multiplied
 *  boundary; float product only when non-finite). */
export function allocationCapUsd(portfolioValueUsd: number, maxAllocationPct: number): number {
  const capMicro = usdToMicroUsdScaledFloor(portfolioValueUsd, maxAllocationPct);
  if (capMicro === null) return portfolioValueUsd * maxAllocationPct;
  return microUsdToUsd(capMicro);
}

/** Remaining per-pool allocation headroom in USD, `max(cap − exposure, 0)`,
 *  computed in exact micro-USD with the floored cap so a clamped adjusted
 *  size shares `withinAllocationCap`'s exact boundary. */
export function allocationHeadroomUsd(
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

/** Exact `size + exposure ≤ portfolio × pct` over micro-USD, cross-multiplied
 *  in integer arithmetic (`portfolioMicro × pct ? (size + exposure)Micro`) so
 *  no float quotient or product rounding sits before the compare. */
export function withinAllocationCap(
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

export interface SizeGateVerdict {
  /** 0 approve unchanged, 1 approve adjusted to headroom, 2 reject. */
  readonly code: 0 | 1 | 2;
  /** Effective size in micro-USD (size for code 0, headroom for code 1, 0 on reject). */
  readonly adjustedMicro: bigint;
}

/** Gate-6 verdict over the shared micro-USD helpers, mirroring the kernel's
 *  `size_gate` branch order: zero size, floor, finite data, exact headroom
 *  fit, filled-cap rejection, dust clamp. */
interface SizeGateInput {
  readonly applies: boolean;
  readonly finiteOk: boolean;
  readonly sizeUsd: number;
  readonly floorUsd: number;
  readonly portfolioValueUsd: number;
  readonly maxAllocationPct: number;
  readonly existingExposureUsd: number;
}

const SIZE_GATE_REJECT: SizeGateVerdict = { code: 2, adjustedMicro: 0n };

function sizeGateHeadroomMicro(input: SizeGateInput): bigint | null {
  const headroomUsd = allocationHeadroomUsd(
    input.portfolioValueUsd,
    input.maxAllocationPct,
    input.existingExposureUsd,
  );
  if (usdStrictlyBelow(headroomUsd, input.floorUsd)) return null;
  const headroomMicro = usdToMicroUsd(headroomUsd);
  return headroomMicro !== null && headroomMicro > 0n ? headroomMicro : null;
}

export function sizeGateVerdict(input: SizeGateInput): SizeGateVerdict {
  const sizeMicro = usdToMicroUsd(input.sizeUsd);
  if (!input.applies) return { code: 0, adjustedMicro: sizeMicro ?? 0n };
  if (sizeMicro === null || sizeMicro === 0n) return SIZE_GATE_REJECT;
  if (usdStrictlyBelow(input.sizeUsd, input.floorUsd) || !input.finiteOk) {
    return SIZE_GATE_REJECT;
  }
  if (
    withinAllocationCap(
      input.sizeUsd,
      input.portfolioValueUsd,
      input.maxAllocationPct,
      input.existingExposureUsd,
    )
  ) {
    return { code: 0, adjustedMicro: sizeMicro };
  }
  const headroomMicro = sizeGateHeadroomMicro(input);
  return headroomMicro === null ? SIZE_GATE_REJECT : { code: 1, adjustedMicro: headroomMicro };
}

/** Integer-exact portfolio drawdown gate predicate (money-float audit F11):
 *  strictly more than `maxDrawdownPct` of portfolio value lost. Both operands
 *  are quantized once to integer micro-USD and cross-multiplied
 *  (`portfolioMicro × pct ? lossMicro`), with no float quotient before the
 *  compare. Non-finite / non-positive inputs never breach (the caller's
 *  finite-data guard owns the fail-closed rejection). */
export function portfolioDrawdownExceeded(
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

export interface RiskConfig {
  readonly confidenceThreshold: number;
  readonly maxRebalanceRangeBins: number;
  readonly stopLossPct: number;
  readonly maxPerPoolAllocationPct: number;
  readonly maxPositionsPerPool: number;
  /**
   * Opt-in per-token open-position cap across DIFFERENT pools
   * (`MAX_POSITIONS_PER_TOKEN`). 0/unset disables the gate; only non-major
   * legs (SOL and `stablecoinMints` are exempt) are counted.
   */
  readonly maxPositionsPerToken?: number | undefined;
  /** `STABLECOIN_MINTS` allowlist; never counted toward the per-token cap. */
  readonly stablecoinMints?: ReadonlySet<string> | undefined;
  /** Entry-size dust floor in USD; absent = ENTRY_SIZE_FLOOR_USD ($10). */
  readonly entrySizeFloorUsd?: number | undefined;
}

// oxlint-disable-next-line complexity -- ordered risk gate chain with kernel overrides.
export function evaluateRisk(
  riskConfig: RiskConfig,
  decision: AgentDecision,
  ctx: RiskContext,
  walletReserve?: RiskWalletReserveOverrides,
): RiskResult {
  // 1. EXIT always approved — capital protection must not be gated on
  // confidence: a high CONFIDENCE_THRESHOLD would otherwise block
  // capital-protection exits.
  if (decision.action === "EXIT") {
    return { approved: true, reason: "EXIT approved: capital protection" };
  }

  // 2-7. Numbered gates run in order; the first rejection wins. Each gate
  // lives in its own checkXxxGate helper returning the rejection or null.
  const confidenceRejection = checkConfidenceGate(riskConfig, decision);
  if (confidenceRejection !== null) return confidenceRejection;

  const haltRejection = checkRollingPnlHaltGate(decision, ctx);
  if (haltRejection !== null) return haltRejection;

  const poolCapRejection = checkPerPoolPositionCapGate(riskConfig, decision, ctx);
  if (poolCapRejection !== null) return poolCapRejection;

  const tokenCapRejection = checkPerTokenPositionCapGate(riskConfig, decision, ctx);
  if (tokenCapRejection !== null) return tokenCapRejection;

  const drawdownRejection = checkDrawdownGate(decision, ctx, walletReserve?.drawdownExceeded);
  if (drawdownRejection !== null) return drawdownRejection;

  const stopLossRejection = checkStopLossGate(riskConfig, decision, ctx);
  if (stopLossRejection !== null) return stopLossRejection;

  const sizeRejection = checkPositionSizeGate(riskConfig, decision, ctx, walletReserve);
  if (sizeRejection !== null) return assertApprovedEnterSize(decision, sizeRejection);

  const rangeRejection = checkRebalanceRangeGate(riskConfig, decision, ctx);
  if (rangeRejection !== null) return rangeRejection;

  return assertApprovedEnterSize(decision, { approved: true, reason: "All risk checks passed" });
}

/** Any approved ENTER must carry a positive finite executable size. */
function assertApprovedEnterSize(decision: AgentDecision, result: RiskResult): RiskResult {
  if (result.approved && decision.action === "ENTER") {
    assertFinitePositive(
      result.adjustedSizeUsd ?? decision.positionSizeUsd,
      "risk.approvedEntrySizeUsd",
      { poolAddress: decision.poolAddress },
    );
  }
  return result;
}

// ─── Numbered risk gates (evaluateRisk) ─────────────────────────────────────
// Each helper returns the gate's rejection, or null when the gate passes.
// Rejection order in evaluateRisk must stay: 2 → 2a → 3a → 3b → 4 → 5 → 6 → 7.

// 2. Confidence gate — a non-finite confidence (NaN/Infinity) must not pass
// the comparison (NaN < x is false), so reject it explicitly first.
function checkConfidenceGate(riskConfig: RiskConfig, decision: AgentDecision): RiskResult | null {
  if (!Number.isFinite(decision.confidence)) {
    return {
      approved: false,
      reason: "Decision confidence is not finite — rejecting",
    };
  }
  if (decision.confidence < riskConfig.confidenceThreshold) {
    return {
      approved: false,
      reason: `Confidence ${decision.confidence.toFixed(2)} below threshold ${riskConfig.confidenceThreshold}`,
    };
  }
  return null;
}

/** True when a decision deploys fresh wallet capital: ENTER, or a REBALANCE
 *  carrying a top-up (runner scale-in). Plain REBALANCE reshapes existing
 *  liquidity without new exposure. */
function deploysFreshCapital(decision: AgentDecision): boolean {
  return (
    decision.action === "ENTER" ||
    (decision.action === "REBALANCE" && decision.rebalanceParams?.topUp !== undefined)
  );
}

// 2a. Rolling realized-PnL loss halt — REALIZED_PNL_HALT_*. When the engine's
// trailing realized PnL over the last N closed positions nets below the
// configured threshold (computed once per cycle; REALIZED_PNL_HALT_ENABLED),
// stop DEPLOYING NEW CAPITAL everywhere: every new-capital ENTER and every
// fresh-capital REBALANCE top-up across every lane funnels through
// risk.evaluate, so this single gate covers them all. It is the anti-bleed
// breaker for high-frequency churn lanes that burn swap/spread cost + IL
// faster than fee capture (live: 50% win rate at -2.7% ROI on a pool churned
// hundreds of times/day). EXIT already returned at gate 1, and plain
// REBALANCE (position management, no new exposure) is left free, so capital
// protection and position reshaping are never blocked. The boolean is
// recomputed each cycle from the DB and auto-lifts when the strategy recovers.
// Fail-open: absent/false (env disabled or legacy backtest callers) never
// halts.
function checkRollingPnlHaltGate(decision: AgentDecision, ctx: RiskContext): RiskResult | null {
  if (deploysFreshCapital(decision) && ctx.rollingRealizedPnlHalted === true) {
    return {
      approved: false,
      reason:
        "[rolling-pnl-halt] trailing realized PnL below REALIZED_PNL_HALT_THRESHOLD_USD — pausing new entries until the strategy nets back up",
    };
  }
  return null;
}

// 3. Concurrent positions cap is enforced upstream by evaluatePerPoolAllocation.

// 3a. Per-pool position cap (Wave 10): DLMM natively supports multiple
// positions per pool (tight+wide pairs), so the old duplicate-pool guard is
// now a count cap. Aggregate exposure stays bounded by gate 6.
//
// MAX_POSITIONS_PER_POOL defaults to 1, so a second ENTER on a held pool is
// refused: the cap-10 A/B (2026-12-22) showed the extra slots went to duplicate
// positions on pools already held — 3 distinct pools at cap 3, 4 at cap 10, with
// the second tranche earning 21% of the first tranche's fee rate and the third
// nothing. The multi-position capability stays intact and reachable by raising
// the knob (ladder tight+wide legs need it at 2).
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

function checkPerPoolPositionCapGate(
  riskConfig: RiskConfig,
  decision: AgentDecision,
  ctx: RiskContext,
): RiskResult | null {
  const poolAddress = decision.poolAddress;
  if (decision.action !== "ENTER" || !poolAddress) {
    return null;
  }
  const poolPositions = ctx.openPositions.filter((p) => p.poolAddress === poolAddress);
  if (poolPositions.length >= riskConfig.maxPositionsPerPool) {
    return {
      approved: false,
      reason: perPoolCapReason(poolPositions, riskConfig.maxPositionsPerPool, poolAddress),
    };
  }
  return null;
}

// 3b. Per-token position cap (opt-in MAX_POSITIONS_PER_TOKEN): a non-major
// base/meme token may back at most N open positions, so the same token cannot
// be stacked through different pools (TOKEN/SOL at another bin step, or
// TOKEN/USDC beside TOKEN/SOL). Every ENTER lane funnels through this risk
// evaluation, so no lane can bypass it; EXIT and REBALANCE never reach the
// gate (ENTER-only), keeping capital protection and position management free.
// SOL and the configured STABLECOIN_MINTS are majors and are never counted.
// Unknown external exposure (unhydrated after restart or an unreadable
// persisted book) cannot prove the cap is respected: refuse ENTER fail-closed
// while the external lane is enabled. A disabled lane
// (`externalTokenExposureRequired !== true`) is zero-impact; EXIT never reaches
// this gate (ENTER-only).
function checkExternalTokenExposureKnownGate(ctx: RiskContext): RiskResult | null {
  if (ctx.externalTokenExposureRequired !== true) {
    return null;
  }
  if (ctx.externalTokenExposure !== null && ctx.externalTokenExposure !== undefined) {
    return null;
  }
  return {
    approved: false,
    reason:
      "[token-position-cap] live DLMM Pro exposure is unreadable or not yet hydrated — " +
      "refusing ENTER while the per-token cap cannot be verified",
  };
}

function checkPerTokenPositionCapGate(
  riskConfig: RiskConfig,
  decision: AgentDecision,
  ctx: RiskContext,
): RiskResult | null {
  if (decision.action !== "ENTER") {
    return null;
  }
  const maxPositionsPerToken = riskConfig.maxPositionsPerToken ?? 0;
  if (!Number.isFinite(maxPositionsPerToken) || maxPositionsPerToken <= 0) {
    return null;
  }
  const exposureKnownRejection = checkExternalTokenExposureKnownGate(ctx);
  if (exposureKnownRejection !== null) {
    return exposureKnownRejection;
  }
  const verdict = checkPerTokenPositionCap({
    candidateTokenMints: ctx.candidateTokenMints ?? [],
    openPositions: [...ctx.openPositions, ...(ctx.externalTokenExposure ?? [])],
    maxPositionsPerToken,
    stablecoinMints: riskConfig.stablecoinMints,
  });
  return verdict.allowed ? null : { approved: false, reason: verdict.reason };
}

// 4. Drawdown check
function checkDrawdownGate(
  decision: AgentDecision,
  ctx: RiskContext,
  drawdownExceededOverride?: boolean,
): RiskResult | null {
  if (!deploysFreshCapital(decision)) {
    return null;
  }
  if (!Number.isFinite(ctx.portfolioValueUsd) || !Number.isFinite(ctx.recentPnlUsd)) {
    return {
      approved: false,
      reason: "Portfolio drawdown data is not finite — pausing new entries",
    };
  }
  if (
    drawdownExceededOverride ??
    portfolioDrawdownExceeded(ctx.portfolioValueUsd, ctx.recentPnlUsd)
  ) {
    const drawdownPct = Math.abs(ctx.recentPnlUsd) / ctx.portfolioValueUsd;
    return {
      approved: false,
      reason: `Portfolio drawdown ${(drawdownPct * 100).toFixed(1)}% exceeds 10% — pausing new entries`,
    };
  }
  return null;
}

// 5. Stop-loss check — targets the decision's own position when identified
// (a pool may hold several positions with independent PnL). The decision's
// positionId is authoritative (deterministic decisions and agent proposals
// both carry it); ctx.positionId is only the legacy alias callers set.
function checkStopLossGate(
  riskConfig: RiskConfig,
  decision: AgentDecision,
  ctx: RiskContext,
): RiskResult | null {
  if (decision.action !== "HOLD" && decision.action !== "REBALANCE") {
    return null;
  }
  const targetId = decision.positionId ?? ctx.positionId;
  const pos =
    targetId !== undefined
      ? ctx.openPositions.find((p) => p.id === targetId)
      : ctx.openPositions.find((p) => p.poolAddress === decision.poolAddress);
  if (!pos || pos.depositedUsd <= 0) {
    return null;
  }
  if (
    stopLossBreached({
      currentValueUsd: pos.currentValueUsd,
      depositedUsd: pos.depositedUsd,
      stopLossPct: riskConfig.stopLossPct,
    })
  ) {
    const lossPct = (pos.currentValueUsd - pos.depositedUsd) / pos.depositedUsd;
    return {
      approved: false,
      reason: `Stop-loss triggered: position loss ${(Math.abs(lossPct) * 100).toFixed(1)}% exceeds ${(riskConfig.stopLossPct * 100).toFixed(0)}%`,
    };
  }
  return null;
}

// 6. Position size validation — the cap is the configured per-pool
// allocation (single source of truth: MAX_PER_POOL_ALLOCATION_PCT) minus
// the pool's existing aggregate exposure across all its positions.
// oxlint-disable-next-line complexity -- ordered size-gate rejection branches.
function checkPositionSizeGate(
  riskConfig: RiskConfig,
  decision: AgentDecision,
  ctx: RiskContext,
  walletReserve?: RiskWalletReserveOverrides,
): RiskResult | null {
  if (decision.action !== "ENTER") {
    return null;
  }
  // A missing size has no numeric comparison and would bypass the floor,
  // finite, and headroom checks: fail closed before them.
  if (decision.positionSizeUsd === undefined) {
    return {
      approved: false,
      reason: "ENTER requires a positive finite positionSizeUsd",
    };
  }
  const entryFloorUsd = entryFloorFor(riskConfig);
  // Absolute floor first: any ENTER below the minimum entry size is dust
  // (covers agent proposals and any future sizing path, not just the
  // headroom clamp below). Keeping this BEFORE the finite/non-positive guards
  // also preserves the AX-P branch order: dust and -Infinity sizes reject here
  // with "is below the", matching the Lean size_gate_c kernel.
  if (usdStrictlyBelow(decision.positionSizeUsd, entryFloorUsd)) {
    return {
      approved: false,
      reason:
        `Entry size $${decision.positionSizeUsd.toFixed(2)} is below the ` +
        `$${entryFloorUsd.toFixed(0)} minimum entry size`,
    };
  }
  // A non-positive size at a zero floor is still not an entry: the dust branch
  // above cannot catch exactly 0 when the floor is 0. NaN/+Infinity fall
  // through to the existing finite check below (their own branch).
  if (decision.positionSizeUsd <= 0) {
    return {
      approved: false,
      reason: "ENTER requires a positive finite positionSizeUsd",
    };
  }
  const capPct = riskConfig.maxPerPoolAllocationPct;
  const existingPoolExposureUsd = ctx.openPositions
    .filter((p) => p.poolAddress === decision.poolAddress)
    .reduce((sum, p) => sum + p.currentValueUsd, 0);
  // capPct/entryFloorUsd included: NaN comparisons are all false, so a
  // NaN cap would otherwise fall through every branch and approve with a
  // NaN adjusted size (AX-Q gate-6 parity fix — fail closed instead).
  if (
    !positionSizeDataFinite(
      decision.positionSizeUsd,
      ctx.portfolioValueUsd,
      existingPoolExposureUsd,
      capPct,
      entryFloorUsd,
    )
  ) {
    return {
      approved: false,
      reason: "Position size or portfolio data is not finite — refusing entry",
    };
  }
  if (
    walletReserve?.withinAllocationCap ??
    withinAllocationCap(
      decision.positionSizeUsd,
      ctx.portfolioValueUsd,
      capPct,
      existingPoolExposureUsd,
    )
  ) {
    return null;
  }
  const adjustedSizeUsd =
    walletReserve?.allocationHeadroomUsd ??
    allocationHeadroomUsd(ctx.portfolioValueUsd, capPct, existingPoolExposureUsd);
  if (adjustedSizeUsd <= 0) {
    return {
      approved: false,
      reason:
        `Pool exposure $${existingPoolExposureUsd.toFixed(0)} already fills the ` +
        `${(capPct * 100).toFixed(0)}% per-pool allocation cap`,
    };
  }
  // A clamped-to-headroom size below the entry floor is dust, not an
  // entry: approving it creates a position that can never pay its way
  // (and previously produced $0.26 residual positions that churned the
  // trailing stop and occupied per-pool slots). Reject instead of
  // approving a sub-floor clamp.
  if (usdStrictlyBelow(adjustedSizeUsd, entryFloorUsd)) {
    return {
      approved: false,
      reason:
        `Remaining per-pool headroom $${adjustedSizeUsd.toFixed(2)} is below the ` +
        `$${entryFloorUsd.toFixed(0)} minimum entry size — skipping dust entry`,
    };
  }
  return {
    approved: true,
    reason: `Size capped to ${(capPct * 100).toFixed(0)}% of portfolio ($${adjustedSizeUsd.toFixed(0)})`,
    adjustedSizeUsd,
  };
}

/** Dip-ladder rebalances (scale-in topUp, chase/relist flag) are exempt from
 *  active-bin containment by design; ordinary rebalances are not. */
function rebalanceRangeExemptFromContainment(
  params: NonNullable<AgentDecision["rebalanceParams"]>,
): boolean {
  return isScaleInRebalance(params) || params.allowOutsideActiveBin === true;
}

// 7. REBALANCE: validate bin range
// oxlint-disable-next-line complexity -- explicit finite/integer, ordering, width and containment branches.
function checkRebalanceRangeGate(
  riskConfig: RiskConfig,
  decision: AgentDecision,
  ctx: RiskContext,
): RiskResult | null {
  if (decision.action !== "REBALANCE" || decision.rebalanceParams === undefined) {
    return null;
  }
  const { newLowerBinId, newUpperBinId } = decision.rebalanceParams;
  if (!Number.isInteger(newLowerBinId) || !Number.isInteger(newUpperBinId)) {
    return {
      approved: false,
      reason: "Invalid rebalance range: bin IDs must be finite integers",
    };
  }
  if (newUpperBinId <= newLowerBinId) {
    return {
      approved: false,
      reason: "Invalid rebalance range: upperBinId must be > lowerBinId",
    };
  }
  const rangeWidth = newUpperBinId - newLowerBinId;
  if (rangeWidth > riskConfig.maxRebalanceRangeBins) {
    return {
      approved: false,
      reason: `Rebalance range ${rangeWidth} bins exceeds max ${riskConfig.maxRebalanceRangeBins}`,
    };
  }
  // A runner scale-in (topUp present) re-anchors the band BELOW the active
  // bin by design — the below-market dip ladder is the point. Runner
  // chase-up / paper relist carry the explicit `allowOutsideActiveBin` flag
  // for the same reason. The containment check applies only to ordinary
  // rebalances. (Agent proposals never get either exemption — gate 8.)
  if (
    !rebalanceRangeExemptFromContainment(decision.rebalanceParams) &&
    ctx.activeBinId !== undefined &&
    Number.isFinite(ctx.activeBinId) &&
    (ctx.activeBinId < newLowerBinId || ctx.activeBinId > newUpperBinId)
  ) {
    return {
      approved: false,
      reason:
        `Rebalance range [${newLowerBinId}, ${newUpperBinId}] does not contain ` +
        `active bin ${ctx.activeBinId}`,
    };
  }
  return null;
}

const VALID_ACTIONS: ReadonlyArray<ActionType> = ["HOLD", "REBALANCE", "EXIT", "ENTER"];

/** Aggressiveness order for agent-proposal downgrade semantics: a proposal is
 *  a DEFENSIVE downgrade when it moves the action strictly toward HOLD/EXIT
 *  (less capital-at-risk) than the deterministic original. ENTER is the most
 *  aggressive; HOLD the least. EXIT is capital-PROTECTIVE and ranks below
 *  REBALANCE (which keeps liquidity deployed). A downgrade never requires the
 *  confidence floor — it is the harness's conservative veto. */
const ACTION_AGGRESSION = {
  HOLD: 0,
  EXIT: 1,
  REBALANCE: 2,
  ENTER: 3,
} satisfies Record<ActionType, number>;

function isDefensiveProposalAction(
  originalAction: ActionType,
  proposedAction: ActionType,
): boolean {
  return ACTION_AGGRESSION[proposedAction] < ACTION_AGGRESSION[originalAction];
}

// Slippage is intentionally excluded: the proposal schema does not accept it
// (buildProposal hardcodes 0 while deterministic decisions use 50), and it is
// never read during execution. Capital/containment flags ARE risk-relevant.
function topUpEqual(a: RebalanceParams, b: RebalanceParams): boolean {
  if (a.topUp === undefined && b.topUp === undefined) return true;
  if (a.topUp === undefined || b.topUp === undefined) return false;
  return (
    a.topUp.amountXAtomic === b.topUp.amountXAtomic &&
    a.topUp.amountYAtomic === b.topUp.amountYAtomic
  );
}

export const rebalanceParamsEqual = (
  a: RebalanceParams | undefined,
  b: RebalanceParams | undefined,
): boolean => {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.newLowerBinId === b.newLowerBinId &&
    a.newUpperBinId === b.newUpperBinId &&
    a.allowOutsideActiveBin === b.allowOutsideActiveBin &&
    a.topUpUsd === b.topUpUsd &&
    // Scale-in provenance is risk-relevant on its own: a scale-in whose top-up
    // the capital policy dropped carries no funding but is NOT a plain rebalance.
    a.launchScaleIn === b.launchScaleIn &&
    topUpEqual(a, b)
  );
};

function buildAgentValidatedDecision(
  proposal: AgentProposal,
  ctx: RiskContext,
  size: number | undefined,
  positionId: string | undefined,
): AgentDecision {
  const originalStrategySpec = ctx.originalDecision?.rebalanceParams?.strategySpec;
  return {
    action: proposal.action,
    poolAddress: proposal.poolAddress,
    // A preserve-original waiver keeps the trusted original confidence so a
    // rounded prompt echo cannot promote a sub-threshold decision into an
    // execution-approved one.
    confidence:
      preservesOriginalDecision(proposal, ctx.originalDecision) &&
      ctx.originalDecision !== undefined
        ? ctx.originalDecision.confidence
        : proposal.confidence,
    reasoning: proposal.reasoning,
    ...(size !== undefined && { positionSizeUsd: size }),
    ...(proposal.rebalanceParams !== undefined && {
      rebalanceParams:
        proposal.rebalanceParams.strategySpec === undefined && originalStrategySpec !== undefined
          ? { ...proposal.rebalanceParams, strategySpec: originalStrategySpec }
          : proposal.rebalanceParams,
    }),
    ...(positionId !== undefined && { positionId }),
  };
}

export function evaluateAgentProposal(
  proposal: AgentProposal,
  ctx: RiskContext,
  config: AppConfig,
): ProposalValidationResult {
  // Gates run in order; the first rejection wins.
  const structural = checkProposalStructuralGates(proposal, ctx);
  if (structural !== null) return { valid: false, reason: structural };

  const confidence = checkProposalConfidenceGate(proposal, ctx, config);
  if (confidence !== null) return { valid: false, reason: confidence };

  const sizing = resolveProposalPositionSize(proposal, ctx, config);
  if (!sizing.approved) return { valid: false, reason: sizing.reason };

  const rebalance = checkProposalRebalanceRangeGate(proposal, ctx, config);
  if (rebalance !== null) return { valid: false, reason: rebalance };

  const target = resolveProposalPositionTarget(proposal, ctx);
  if (target.rejection !== undefined) return { valid: false, reason: target.rejection };
  return {
    valid: true,
    reason: "Agent proposal validated",
    adjustedDecision: buildAgentValidatedDecision(proposal, ctx, sizing.size, target.positionId),
  };
}

// ─── Agent-proposal validation gates (evaluateAgentProposal) ─────────────────
// Each gate helper returns its rejection reason (string) or null when it
// passes; value-producing helpers return the value or the rejection reason.
// Rejection order must stay: 1-4 → 5 → 7 → 8 → targeting.

// The claimed originalAction is harness-supplied; the trusted original
// decision is authoritative when present. Either can identify a safety EXIT
// being downgraded or a non-ENTER decision being promoted.
function canonicalProposalOriginalAction(
  proposal: AgentProposal,
  ctx: RiskContext,
): ActionType | undefined {
  const claimed = proposal.originalAction;
  const trusted = ctx.originalDecision?.action;
  if (claimed === "EXIT" || trusted === "EXIT") return "EXIT";
  return trusted ?? claimed;
}

// 1-4. Structural gates: known action, evaluated pool, EXIT downgrade and
// ENTER promotion bans.
function checkProposalStructuralGates(proposal: AgentProposal, ctx: RiskContext): string | null {
  if (!VALID_ACTIONS.includes(proposal.action)) {
    return `Invalid action: ${proposal.action}`;
  }
  if (proposal.poolAddress !== ctx.poolAddress) {
    return `Proposal poolAddress ${proposal.poolAddress} does not match evaluated pool ${ctx.poolAddress}`;
  }
  const originalAction = canonicalProposalOriginalAction(proposal, ctx);
  if (originalAction === "EXIT" && proposal.action !== "EXIT") {
    return "Cannot downgrade a safety EXIT to a non-EXIT action";
  }
  // Non-ENTER actions may not be promoted to ENTER. HOLD→REBALANCE and
  // HOLD→EXIT are intentionally allowed when a position exists (checked below).
  // Callers in `full`/`supervised` must still re-run capital-protection gates
  // (min interval, gas, recovery) before applying agent-originated REBALANCE —
  // see evaluateAgentRebalanceCapitalGates.
  if (originalAction !== undefined && originalAction !== "ENTER" && proposal.action === "ENTER") {
    return `Cannot promote ${originalAction} to ENTER`;
  }
  return null;
}

// True when the proposal preserves the original low-confidence decision
// unchanged — verified against the trusted original decision (same action,
// same confidence, same executable parameters). Without one, the waiver does
// not apply.
function preservesOriginalDecision(
  proposal: AgentProposal,
  original: AgentDecision | undefined,
): boolean {
  return (
    original !== undefined &&
    proposal.action === original.action &&
    Math.abs(proposal.confidence - original.confidence) < 0.005 &&
    (proposal.positionSizeUsd === undefined ||
      proposal.positionSizeUsd === original.positionSizeUsd) &&
    (proposal.rebalanceParams === undefined ||
      (original.rebalanceParams !== undefined &&
        rebalanceParamsEqual(proposal.rebalanceParams, original.rebalanceParams)))
  );
}

function isDefensiveDowngrade(
  proposal: AgentProposal,
  original: AgentDecision | undefined,
): boolean {
  return (
    original !== undefined &&
    isDefensiveProposalAction(original.action, proposal.action) &&
    // The harness's own claimed originalAction must match the trusted
    // original — a spoofed originalAction cannot manufacture a downgrade waiver.
    (proposal.originalAction === undefined || proposal.originalAction === original.action)
  );
}

// 5. Confidence must be finite and within [minConfidence, 1], unless the
//    proposal preserves the original low-confidence decision unchanged or is a
//    DEFENSIVE downgrade. A downgrade never requires the floor — vetoing at
//    low confidence is the harness's legitimate conservative signal (observed
//    in the field: the OpenClaw harness voted HOLD @ 0.55 on a falling pool
//    and was rejected with "must be between 0.65 and 1", so the ENTER was not
//    vetoed). An AGGRESSIVE proposal still requires the floor.
function checkProposalConfidenceGate(
  proposal: AgentProposal,
  ctx: RiskContext,
  config: AppConfig,
): string | null {
  const original = ctx.originalDecision;
  const needsFloor =
    !preservesOriginalDecision(proposal, original) && !isDefensiveDowngrade(proposal, original);
  // Finiteness and [0, 1] bounds are enforced for every proposal; the waiver
  // only relaxes the minimum-confidence floor for defensive downgrades.
  if (!Number.isFinite(proposal.confidence) || proposal.confidence < 0 || proposal.confidence > 1) {
    return `Confidence ${proposal.confidence} must be finite and between 0 and 1`;
  }
  if (needsFloor && proposal.confidence < config.agentProposalMinConfidence) {
    return (
      `Confidence ${proposal.confidence} must be finite and between ` +
      `${config.agentProposalMinConfidence} and 1`
    );
  }
  return null;
}

// Sizing verdict: either a rejection reason or the (possibly capped) size.
// `size` stays undefined for actions that carry no position size.
type ProposalSizeResult =
  | { readonly approved: false; readonly reason: string }
  | { readonly approved: true; readonly size?: number };

function hasOpenPoolPosition(
  openPositions: RiskContext["openPositions"],
  poolAddress: string,
): boolean {
  return openPositions.some((p) => p.poolAddress === poolAddress);
}

function checkEnterProposalSizeGate(proposal: AgentProposal): string | null {
  if (proposal.action !== "ENTER") return null;
  if (proposal.positionSizeUsd === undefined) {
    return "ENTER proposals must include positionSizeUsd";
  }
  if (!Number.isFinite(proposal.positionSizeUsd) || proposal.positionSizeUsd <= 0) {
    return "positionSizeUsd must be a positive finite number for ENTER";
  }
  return null;
}

function checkRebalanceProposalPositionGate(
  proposal: AgentProposal,
  ctx: RiskContext,
): string | null {
  if (proposal.action !== "REBALANCE") return null;
  if (proposal.rebalanceParams === undefined) {
    return "REBALANCE proposals must include rebalanceParams";
  }
  if (!hasOpenPoolPosition(ctx.openPositions, proposal.poolAddress)) {
    return `Cannot REBALANCE pool ${proposal.poolAddress} — no open position`;
  }
  return null;
}

function checkExitProposalPositionGate(proposal: AgentProposal, ctx: RiskContext): string | null {
  if (proposal.action !== "EXIT") return null;
  if (hasOpenPoolPosition(ctx.openPositions, proposal.poolAddress)) return null;
  // An echoed deterministic EXIT on an unheld pool is a no-op, not a bad
  // proposal — only reject advisor-initiated exits with no position. The
  // trusted original decision governs, not a spoofable originalAction field.
  const originalAction = ctx.originalDecision?.action ?? proposal.originalAction;
  if (originalAction === "EXIT") return null;
  return `Cannot EXIT pool ${proposal.poolAddress} — no open position`;
}

// 7. Position size must be non-negative and capped to the stricter of the
//    agent proposal limit and the existing per-pool allocation cap.
function resolveProposalPositionSize(
  proposal: AgentProposal,
  ctx: RiskContext,
  config: AppConfig,
): ProposalSizeResult {
  const enterReason = checkEnterProposalSizeGate(proposal);
  if (enterReason !== null) return { approved: false, reason: enterReason };
  const rebalanceReason = checkRebalanceProposalPositionGate(proposal, ctx);
  if (rebalanceReason !== null) return { approved: false, reason: rebalanceReason };
  const exitReason = checkExitProposalPositionGate(proposal, ctx);
  if (exitReason !== null) return { approved: false, reason: exitReason };
  if (proposal.positionSizeUsd === undefined) return { approved: true };
  if (!Number.isFinite(proposal.positionSizeUsd) || proposal.positionSizeUsd < 0) {
    return { approved: false, reason: "positionSizeUsd must be a finite non-negative number" };
  }
  const agentMaxSizeUsd = allocationCapUsd(
    ctx.portfolioValueUsd,
    config.agentProposalMaxPositionSizePct,
  );
  const perPoolCapUsd = allocationCapUsd(ctx.portfolioValueUsd, config.maxPerPoolAllocationPct);
  const cappedSizeUsd = Math.min(proposal.positionSizeUsd, agentMaxSizeUsd, perPoolCapUsd);
  if (proposal.action === "ENTER") {
    const allocationResult = evaluatePerPoolAllocation({
      proposedDepositUsd: cappedSizeUsd,
      portfolioValueUsd: ctx.portfolioValueUsd,
      openPositions: ctx.openPositions,
      maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
      maxOpenPositions: ctx.maxOpenPositions ?? config.maxOpenPositions,
      poolAddress: proposal.poolAddress,
      maxPositionsPerPool: config.maxPositionsPerPool,
    });
    if (!allocationResult.approved) {
      return { approved: false, reason: allocationResult.reason };
    }
    return { approved: true, size: allocationResult.adjustedDepositUsd };
  }
  return { approved: true, size: cappedSizeUsd };
}

// 8. REBALANCE parameters must form a valid, bounded bin range with integer IDs
//    that contains the pool's current active bin when known — otherwise the
//    advisor can move liquidity completely out of range.
function checkProposalRebalanceRangeGate(
  proposal: AgentProposal,
  ctx: RiskContext,
  config: AppConfig,
): string | null {
  if (proposal.rebalanceParams === undefined) return null;
  const { newLowerBinId, newUpperBinId } = proposal.rebalanceParams;
  if (!Number.isInteger(newLowerBinId) || !Number.isInteger(newUpperBinId)) {
    return "Rebalance bin IDs must be integers";
  }
  if (newUpperBinId <= newLowerBinId) {
    return "Invalid rebalance range: upperBinId must be > lowerBinId";
  }
  const rangeWidth = newUpperBinId - newLowerBinId;
  if (rangeWidth > config.maxRebalanceRangeBins) {
    return `Rebalance range ${rangeWidth} bins exceeds max ${config.maxRebalanceRangeBins}`;
  }
  if (
    ctx.activeBinId !== undefined &&
    Number.isFinite(ctx.activeBinId) &&
    (ctx.activeBinId < newLowerBinId || ctx.activeBinId > newUpperBinId)
  ) {
    return (
      `Rebalance range [${newLowerBinId}, ${newUpperBinId}] does not contain ` +
      `active bin ${ctx.activeBinId}`
    );
  }
  return null;
}

// Position targeting (Wave 10): position-bound actions must land on a
// specific position row when a pool holds several. The advisor may name one
// explicitly; otherwise inherit the deterministic decision's target; a pool
// with exactly one open position resolves to it. Anything else stays
// untargeted and fails closed at execution.
interface ProposalPositionTarget {
  readonly positionId?: string;
  readonly rejection?: string;
}

function resolveProposalPositionTarget(
  proposal: AgentProposal,
  ctx: RiskContext,
): ProposalPositionTarget {
  const positionId = proposal.positionId ?? ctx.originalDecision?.positionId;
  if (positionId !== undefined) {
    // A named position must resolve to an open position on the proposal's pool
    // (gate 2 already pinned poolAddress to the evaluated pool) — an advisor
    // must not be able to route execution at a position on a different pool
    // than the proposal claims. Fail closed when the id is unknown or foreign.
    const target = ctx.openPositions.find((p) => p.id === positionId);
    if (target === undefined || target.poolAddress !== proposal.poolAddress) {
      return {
        rejection: `Position ${positionId} does not belong to pool ${proposal.poolAddress}`,
      };
    }
    return { positionId };
  }
  if (proposal.action === "EXIT" || proposal.action === "REBALANCE") {
    const poolPositions = ctx.openPositions.filter((p) => p.poolAddress === proposal.poolAddress);
    if (poolPositions.length === 1) {
      return { positionId: poolPositions[0]!.id };
    }
  }
  return {};
}

export const RiskLive = (riskConfig: RiskConfig) =>
  Layer.succeed(
    RiskService,
    RiskService.of({
      evaluate(
        decision: AgentDecision,
        ctx: RiskContext,
        walletReserve?: RiskWalletReserveOverrides,
      ): RiskResult {
        return evaluateRisk(riskConfig, decision, ctx, walletReserve);
      },
    } satisfies RiskApi),
  );

/**
 * Risk gates read these fields from the shared config object on every call, so
 * a SIGHUP hot reload updates them at a cycle boundary instead of requiring a
 * restart. Also the legacy constructor shape used by isolated test layers.
 */
export function riskConfigFromAppConfig(config: AppConfig): RiskConfig {
  return {
    confidenceThreshold: config.confidenceThreshold,
    maxRebalanceRangeBins: config.maxRebalanceRangeBins,
    stopLossPct: config.stopLossPct,
    maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
    maxPositionsPerPool: config.maxPositionsPerPool,
    maxPositionsPerToken: config.maxPositionsPerToken,
    stablecoinMints: config.stablecoinMints,
    entrySizeFloorUsd: config.entrySizeFloorUsd,
  };
}

/**
 * Production risk layer: projects the shared ConfigService object at evaluation
 * time (`applyConfigReload` mutates it in place), so hot-reloaded thresholds are
 * actually enforced rather than only reported.
 */
export const RiskLiveFromConfig: Layer.Layer<RiskService, never, ConfigService> = Layer.effect(
  RiskService,
  Effect.gen(function* () {
    const config = yield* ConfigService;
    return RiskService.of({
      evaluate(
        decision: AgentDecision,
        ctx: RiskContext,
        walletReserve?: RiskWalletReserveOverrides,
      ): RiskResult {
        return evaluateRisk(riskConfigFromAppConfig(config), decision, ctx, walletReserve);
      },
    } satisfies RiskApi);
  }),
);

// ─── Agent-originated REBALANCE capital-protection gates ─────────────────────

interface AgentRebalanceCapitalGateInput {
  readonly now: number;
  readonly lastRebalanceAt: number;
  readonly minRebalanceIntervalMs: number;
  /** When true (OOR grace expired), min-interval may be bypassed. */
  readonly oorGraceExpired: boolean;
  /** Hard floor (ms) the grace bypass may never cross; absent/0 = no floor. */
  readonly minIntervalFloorMs?: number | undefined;
  readonly rebalanceGasCostSol: number;
  readonly solPriceUsd: number;
  readonly positionDailyFeesUsd: number;
  readonly minDaysOfFeesPaidAhead: number;
  readonly recoveryProbability: number;
  readonly oorRecoveryHoldThreshold: number;
}

/** Owner contract for the agent-rebalance capital-gate verdict. */
interface AgentRebalanceGateResult {
  readonly approved: boolean;
  readonly reason: string;
}

/**
 * Re-apply the deterministic REBALANCE capital-protection gates to an
 * agent-originated REBALANCE so advisors cannot bypass min-interval, gas, or
 * OOR recovery holds that protect the deterministic path.
 */
export function evaluateAgentRebalanceCapitalGates(
  input: AgentRebalanceCapitalGateInput,
): AgentRebalanceGateResult {
  const timeSinceRebal = input.now - input.lastRebalanceAt;
  // The floor binds only the grace bypass (mirrors the deterministic path):
  // satisfying the configured interval on its own terms is never floored.
  const floorMs = input.oorGraceExpired ? (input.minIntervalFloorMs ?? 0) : 0;
  if (floorMs > 0 && timeSinceRebal < floorMs) {
    return {
      approved: false,
      reason:
        `Agent REBALANCE blocked by min-interval floor: ${timeSinceRebal}ms < ` +
        `${floorMs}ms (OOR grace cannot bypass the floor)`,
    };
  }
  if (timeSinceRebal < input.minRebalanceIntervalMs && !input.oorGraceExpired) {
    return {
      approved: false,
      reason:
        `Agent REBALANCE blocked by min-interval: ${timeSinceRebal}ms < ` +
        `${input.minRebalanceIntervalMs}ms`,
    };
  }

  const gasGate = evaluateGasGate({
    rebalanceGasCostSol: input.rebalanceGasCostSol,
    solPriceUsd: input.solPriceUsd,
    positionDailyFeesUsd: input.positionDailyFeesUsd,
    minDaysOfFeesPaidAhead: input.minDaysOfFeesPaidAhead,
  });
  if (!gasGate.approved) {
    return {
      approved: false,
      reason: `Agent REBALANCE blocked by gas-gate: ${gasGate.reason}`,
    };
  }

  if (shouldHoldForRecovery(input.recoveryProbability, input.oorRecoveryHoldThreshold)) {
    return {
      approved: false,
      reason:
        `Agent REBALANCE blocked by recovery-gate: probability ` +
        `${input.recoveryProbability.toFixed(2)} >= ${input.oorRecoveryHoldThreshold}`,
    };
  }

  return { approved: true, reason: "Agent REBALANCE capital gates passed" };
}

// ─── F1: Gas-aware rebalancing gate ──────────────────────────────────────────

interface GasGateInput {
  readonly rebalanceGasCostSol: number;
  readonly solPriceUsd: number;
  readonly positionDailyFeesUsd: number;
  readonly minDaysOfFeesPaidAhead: number;
}

interface GasGateResult {
  readonly approved: boolean;
  readonly reason: string;
  readonly gasCostUsd: number;
  readonly feesThresholdUsd: number;
}

/**
 * Gate REBALANCE on a cost-vs-benefit check: only rebalance if the on-chain
 * gas cost is recovered by N days of position fees. Zero-fee pools are always
 * rejected (let downstream risk gates handle those).
 */
export function evaluateGasGate(input: GasGateInput): GasGateResult {
  const gasCostUsd = input.rebalanceGasCostSol * input.solPriceUsd;
  const feesThresholdUsd = input.positionDailyFeesUsd * input.minDaysOfFeesPaidAhead;

  if (!Number.isFinite(gasCostUsd) || !Number.isFinite(feesThresholdUsd)) {
    return {
      approved: false,
      reason: "Gas-gate inputs are not finite — refusing rebalance",
      gasCostUsd,
      feesThresholdUsd,
    };
  }

  if (gasCostUsd <= 0) {
    return {
      approved: false,
      reason: `Gas cost must be positive (configured ${input.rebalanceGasCostSol} SOL) — refusing rebalance`,
      gasCostUsd,
      feesThresholdUsd,
    };
  }

  if (input.positionDailyFeesUsd <= 0) {
    return {
      approved: false,
      reason: `Position earns no fees ($${input.positionDailyFeesUsd.toFixed(4)}/day) — rebalance gas not justified`,
      gasCostUsd,
      feesThresholdUsd,
    };
  }

  if (gasCostUsd > feesThresholdUsd) {
    return {
      approved: false,
      reason:
        `Gas cost $${gasCostUsd.toFixed(2)} > ${input.minDaysOfFeesPaidAhead}d fees $${feesThresholdUsd.toFixed(2)} ` +
        `— wait for accrued fees before rebalancing`,
      gasCostUsd,
      feesThresholdUsd,
    };
  }

  return {
    approved: true,
    reason: `Gas $${gasCostUsd.toFixed(2)} <= ${input.minDaysOfFeesPaidAhead}d fees $${feesThresholdUsd.toFixed(2)}`,
    gasCostUsd,
    feesThresholdUsd,
  };
}

// ─── F3: Fee compounding gate ────────────────────────────────────────────────

interface CompoundGateInput {
  readonly netFeesUsd: number;
  readonly minCompoundFeesUsd: number;
  readonly compoundGasBufferUsd: number;
  readonly rebalanceGasCostUsd: number;
}

interface CompoundGateResult {
  readonly approved: boolean;
  readonly reason: string;
  readonly thresholdUsd: number;
  readonly savingsUsd: number;
}

/**
 * Decide whether the accrued fees are worth claiming + re-depositing into the
 * same position. Reject if fees don't clear the gas cost + buffer + minimum
 * threshold. Threshold = minCompound + buffer + rebalanceGas (compound tx costs
 * roughly a rebalance's worth of gas).
 */
export function evaluateCompoundGate(input: CompoundGateInput): CompoundGateResult {
  const thresholdUsd =
    input.minCompoundFeesUsd + input.compoundGasBufferUsd + input.rebalanceGasCostUsd;
  const savingsUsd = input.netFeesUsd - thresholdUsd;

  if (
    !Number.isFinite(input.netFeesUsd) ||
    !Number.isFinite(input.minCompoundFeesUsd) ||
    !Number.isFinite(input.compoundGasBufferUsd) ||
    !Number.isFinite(input.rebalanceGasCostUsd)
  ) {
    return {
      approved: false,
      reason: "Compound-gate inputs are not finite — nothing to compound",
      thresholdUsd,
      savingsUsd,
    };
  }

  if (input.netFeesUsd <= 0) {
    return {
      approved: false,
      reason: `Net fees $${input.netFeesUsd.toFixed(4)} — nothing to compound`,
      thresholdUsd,
      savingsUsd,
    };
  }

  if (savingsUsd <= 0) {
    return {
      approved: false,
      reason:
        `Net fees $${input.netFeesUsd.toFixed(2)} ≤ compound cost $${thresholdUsd.toFixed(2)} ` +
        `(min $${input.minCompoundFeesUsd.toFixed(2)} + buffer $${input.compoundGasBufferUsd.toFixed(2)} + gas $${input.rebalanceGasCostUsd.toFixed(2)})`,
      thresholdUsd,
      savingsUsd,
    };
  }

  return {
    approved: true,
    reason: `Net fees $${input.netFeesUsd.toFixed(2)} cover compound cost $${thresholdUsd.toFixed(2)} — savings $${savingsUsd.toFixed(2)}`,
    thresholdUsd,
    savingsUsd,
  };
}

// ─── F5: Multi-pool allocation gate ──────────────────────────────────────────

import type { Position } from "./types.js";

interface PerPoolAllocationInput {
  readonly proposedDepositUsd: number;
  readonly portfolioValueUsd: number;
  readonly openPositions: ReadonlyArray<Position>;
  readonly maxPerPoolAllocationPct: number;
  readonly maxOpenPositions: number;
  /** Pool the ENTER targets — per-pool count and exposure are measured against it. */
  readonly poolAddress: string;
  /** Max simultaneous positions allowed on the target pool. */
  readonly maxPositionsPerPool: number;
}

export interface PerPoolAllocationResult {
  readonly approved: boolean;
  readonly reason: string;
  readonly adjustedDepositUsd: number;
}

/**
 * Decide whether a proposed ENTER fits the per-pool position-count cap, the
 * hard cap on simultaneously open positions, and the per-pool allocation cap.
 * The allocation cap is measured against the pool's AGGREGATE exposure (the
 * sum of all its positions' current values), so a second position on the
 * same pool only gets the headroom its siblings leave. The deposit is
 * capped to the remaining headroom; ENTER is rejected when a count cap is
 * reached or the headroom rounds the deposit to zero.
 */
export function evaluatePerPoolAllocation(input: PerPoolAllocationInput): PerPoolAllocationResult {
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
    allocationCapUsd(input.portfolioValueUsd, input.maxPerPoolAllocationPct),
    0,
  );
  const headroomUsd = allocationHeadroomUsd(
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

// ─── F6: Paper-trading validation gate ───────────────────────────────────────

interface PaperValidationInput {
  readonly paperTrading: boolean;
  readonly paperDaysAccumulated: number;
  readonly minDays: number;
  readonly enforce: boolean;
}

interface PaperValidationResult {
  readonly approved: boolean;
  readonly reason: string;
  readonly warning?: string;
}

/**
 * Block live ENTER until the user has run the agent in paper mode for at
 * least `minDays` accumulated days. Skipped entirely in paper mode. When
 * enforce=false, the gate emits a warning instead of rejecting — useful for
 * opt-in enforcement during initial deployment.
 */
export function evaluatePaperValidation(input: PaperValidationInput): PaperValidationResult {
  if (input.paperTrading) {
    return {
      approved: true,
      reason: "Paper trading — validation does not apply",
    };
  }

  if (input.paperDaysAccumulated >= input.minDays) {
    return {
      approved: true,
      reason: `Paper validation passed (${input.paperDaysAccumulated}/${input.minDays} days)`,
    };
  }

  if (!input.enforce) {
    return {
      approved: true,
      reason: "Paper validation not enforced",
      warning:
        `Live trading with only ${input.paperDaysAccumulated} paper days — ` +
        `consider running paper for ${input.minDays} days before going live`,
    };
  }

  return {
    approved: false,
    reason:
      `Paper validation gate: only ${input.paperDaysAccumulated}/${input.minDays} paper days accumulated. ` +
      `Live ENTER requires at least ${input.minDays} days of paper trading. ` +
      `Set PAPER_VALIDATION_ENFORCE=false to override (not recommended).`,
  };
}
