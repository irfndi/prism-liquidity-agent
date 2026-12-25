/**
 * Deterministic fee-realization A/B harness (#594).
 *
 * Compares fee disposition arms over fixed replay fixtures — no network, no
 * wallet, no clock. Every economic decision goes through the production pure
 * functions the live claim path uses:
 *
 *   - `evaluateHarvestGate` (claim floor / cost ceiling)
 *   - `measuredFeeRateUsdPerMs` + `deriveClaimIntervalMs` (derived cadence)
 *   - `evaluateCompoundYieldGate` (measured fee rate + exposure)
 *   - `evaluateCompoundGate` + `compoundAllocationHeadroomUsd` (cost/headroom)
 *   - `modelFeeConversionCost` + `modelEntryOverhead` (swap/entry costs)
 *   - `applyCompoundToCostBasis` (compounded fees become new basis)
 *
 * Arms:
 *   - `claim_to_wallet` — legacy pre-fix baseline: AUTO_COMPOUND_FEES=false +
 *     FEE_DESTINATION=compound left claimed tokens idle in the wallet.
 *   - `default` — shipped defaults after #810: AUTO_COMPOUND_FEES=false +
 *     FEE_DESTINATION=compound converts claimed fees to SOL via the fallback.
 *   - `auto_compound` — AUTO_COMPOUND_FEES=true: derived yield gate, headroom
 *     and OOR/stale/unmeasured gates; negative yield settles to SOL and any
 *     un-compounded remainder converts to SOL.
 *   - `accumulate_sol` — FEE_DESTINATION=accumulate-sol: every claim converts.
 *
 * Metrics are USD unless named `netSolPnl`; `netSolPnl` divides USD PnL by the
 * fixture SOL price. `netSolPnl` counts only SOL-denominated proceeds — idle
 * wallet tokens in the legacy arm are reported separately as
 * `idleFeeTokensUsd` (the arm never realizes them), which is the drag the
 * issue describes.
 */

import { evaluateCompoundYieldGate } from "./compound-yield-gate.js";
import {
  deriveClaimIntervalMs,
  harvestGateFloorUsd,
  measuredFeeRateUsdPerMs,
} from "./derived-money-path.js";
import { evaluateHarvestGate } from "./cycle/paper-economics.js";
import { evaluateCompoundGate } from "./risk-service.js";
import { compoundAllocationHeadroomUsd, resolveCompoundTargetUsd } from "./fee-capture.js";
import { applyCompoundToCostBasis } from "./pnl.js";
import { modelEntryOverhead, modelFeeConversionCost } from "./execution-reality.js";

const DAY_MS = 86_400_000;
const YEAR_MS = 365 * DAY_MS;

/** Shipped defaults the harness pins (no config file / env read). */
const FEE_REALIZATION_AB_CONFIG = {
  harvestMinNetUsd: 0.02,
  harvestMaxCostPct: 0.15,
  harvestTxCostUsdEst: 0.001,
  feeCaptureConversionCostPct: 0.05,
  feeCaptureHarvestCostUsd: 0.01,
  runnerSwapCostPct: 0.005,
  minCompoundFeesUsd: 0.05,
  compoundGasBufferUsd: 0.05,
  rebalanceGasCostSol: 0.00003,
  feeClaimIntervalMs: 86_400_000,
  maxPerPoolAllocationPct: 0.4,
} as const;

type FeeRealizationArmId = "claim_to_wallet" | "default" | "auto_compound" | "accumulate_sol";

type FeeRealizationLane = "normal" | "runner" | "hot";

export interface FeeRealizationArm {
  readonly id: FeeRealizationArmId;
  readonly label: string;
  readonly autoCompoundFees: boolean;
  readonly feeDestination: "compound" | "accumulate-sol";
  /** Legacy pre-fix control: claimed fees stay idle in the wallet. */
  readonly legacyIdleWallet: boolean;
}

const FEE_REALIZATION_ARMS: ReadonlyArray<FeeRealizationArm> = [
  {
    id: "claim_to_wallet",
    label: "legacy default claim-to-wallet (pre-fix baseline)",
    autoCompoundFees: false,
    feeDestination: "compound",
    legacyIdleWallet: true,
  },
  {
    id: "default",
    label: "current default (AUTO_COMPOUND_FEES=false, FEE_DESTINATION=compound -> SOL fallback)",
    autoCompoundFees: false,
    feeDestination: "compound",
    legacyIdleWallet: false,
  },
  {
    id: "auto_compound",
    label: "AUTO_COMPOUND_FEES=true (derived yield gate + headroom)",
    autoCompoundFees: true,
    feeDestination: "compound",
    legacyIdleWallet: false,
  },
  {
    id: "accumulate_sol",
    label: "FEE_DESTINATION=accumulate-sol",
    autoCompoundFees: false,
    feeDestination: "accumulate-sol",
    legacyIdleWallet: false,
  },
];

export interface FeeRealizationSnapshot {
  readonly offsetMs: number;
  /** Measured (datapi) pool fee APR, percent. */
  readonly feeAprPct: number;
  /** LP mark factor relative to entry (1 = flat). */
  readonly markPct: number;
  readonly inRange: boolean;
  readonly valueMarkKnown: boolean;
}

export interface FeeRealizationFixture {
  readonly id: string;
  readonly lane: FeeRealizationLane;
  readonly poolAddress: string;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
  /** Both pool legs are SOL/stablecoin (no fee-conversion swap cost). */
  readonly harvestedFeesMajorOnly: boolean;
  readonly solPriceUsd: number;
  readonly portfolioValueUsd: number;
  readonly sizeUsd: number;
  readonly snapshots: ReadonlyArray<FeeRealizationSnapshot>;
}

interface FeeRealizationFixtureResult {
  readonly fixtureId: string;
  readonly lane: FeeRealizationLane;
  readonly arm: FeeRealizationArmId;
  readonly grossFeesUsd: number;
  readonly compoundedFeesUsd: number;
  readonly convertedSolFeesUsd: number;
  readonly exitSweptFeesUsd: number;
  readonly idleFeeTokensUsd: number;
  readonly netPnlUsd: number;
  readonly netSolPnl: number;
  readonly feeRetentionPct: number | null;
  readonly feeEfficiencyPct: number | null;
  readonly claimCostsUsd: number;
  readonly conversionCostsUsd: number;
  readonly swapTxCostsUsd: number;
  readonly compoundCostsUsd: number;
  readonly entryCostsUsd: number;
  readonly exitCostsUsd: number;
  readonly totalCostsUsd: number;
  readonly drawdownPct: number;
  readonly turnoverPerDay: number;
  readonly claims: number;
  readonly compounds: number;
  readonly conversions: number;
  readonly skippedClaims: number;
  readonly negativeExposureCompounds: number;
}

interface FeeRealizationLaneMetrics {
  readonly lane: FeeRealizationLane | "overall";
  readonly fixtureCount: number;
  readonly grossFeesUsd: number;
  readonly compoundedFeesUsd: number;
  readonly convertedSolFeesUsd: number;
  readonly exitSweptFeesUsd: number;
  readonly idleFeeTokensUsd: number;
  readonly netPnlUsd: number;
  readonly netSolPnl: number;
  readonly feeRetentionPct: number | null;
  readonly feeEfficiencyPct: number | null;
  readonly claimCostsUsd: number;
  readonly conversionCostsUsd: number;
  readonly swapTxCostsUsd: number;
  readonly compoundCostsUsd: number;
  readonly entryCostsUsd: number;
  readonly exitCostsUsd: number;
  readonly totalCostsUsd: number;
  readonly drawdownPct: number;
  readonly turnoverPerDay: number;
  readonly claims: number;
  readonly compounds: number;
  readonly conversions: number;
  readonly skippedClaims: number;
  readonly negativeExposureCompounds: number;
}

interface FeeRealizationArmResult {
  readonly arm: FeeRealizationArm;
  readonly lanes: ReadonlyArray<FeeRealizationLaneMetrics>;
  readonly overall: FeeRealizationLaneMetrics;
}

interface FeeRealizationVerdictCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

interface FeeRealizationVerdict {
  readonly arm: FeeRealizationArmId;
  readonly lane: FeeRealizationLane;
  readonly verdict: "PASS" | "FAIL" | "REFERENCE";
  readonly checks: ReadonlyArray<FeeRealizationVerdictCheck>;
  readonly note: string;
}

export interface FeeRealizationAbResult {
  readonly schemaVersion: 1;
  readonly deterministic: true;
  readonly generatedAtMs: null;
  readonly fixtures: ReadonlyArray<{
    readonly id: string;
    readonly lane: FeeRealizationLane;
    readonly snapshots: number;
    readonly holdMs: number;
  }>;
  readonly arms: ReadonlyArray<FeeRealizationArmResult>;
  readonly verdicts: ReadonlyArray<FeeRealizationVerdict>;
  readonly thresholds: typeof FEE_REALIZATION_THRESHOLDS;
  readonly note: string;
}

/** Promotion thresholds evaluated by `evaluateFeeRealizationVerdicts`. */
const FEE_REALIZATION_THRESHOLDS = {
  accumulateSolVsLegacy: {
    minFeeEfficiencyGainPp: 10,
    minNetSolPnlDeltaUsd: 0,
    maxRealizationCostShareOfGrossFeesPct: 25,
    maxDrawdownWorseningPp: 2,
    maxTurnoverPerDay: 180,
  },
  autoCompoundVsAccumulateSol: {
    minNetSolPnlDeltaUsd: -0.01,
    maxDrawdownWorseningPp: 3,
    maxTurnoverPerDay: 180,
    maxNegativeExposureCompounds: 0,
  },
  defaultFallbackParity: {
    maxNetSolPnlDeltaUsd: 0.01,
    maxFeeEfficiencyDeltaPp: 0.1,
  },
} as const;

interface SimState {
  depositedUsd: number;
  currentValueUsd: number;
  peakEquityUsd: number;
  maxDrawdownPct: number;
  grossFeesUsd: number;
  pendingFeesUsd: number;
  lastFeeClaimAtMs: number;
  pollNextAtMs: number;
  realizedSolProceedsUsd: number;
  compoundedFeesUsd: number;
  convertedSolFeesUsd: number;
  exitSweptFeesUsd: number;
  idleFeeTokensUsd: number;
  claimCostsUsd: number;
  conversionCostsUsd: number;
  swapTxCostsUsd: number;
  compoundCostsUsd: number;
  entryCostsUsd: number;
  exitCostsUsd: number;
  claims: number;
  compounds: number;
  conversions: number;
  skippedClaims: number;
  negativeExposureCompounds: number;
}

function initialState(fixture: FeeRealizationFixture): SimState {
  const entry = modelEntryOverhead({
    positionSizeUsd: fixture.sizeUsd,
    swapCostPct: FEE_REALIZATION_AB_CONFIG.runnerSwapCostPct,
    txCostUsd: FEE_REALIZATION_AB_CONFIG.harvestTxCostUsdEst,
    priorityFeeUsd: 0,
    rentLockLamports: 0,
    solPriceUsd: fixture.solPriceUsd,
  });
  return {
    depositedUsd: fixture.sizeUsd,
    currentValueUsd: fixture.sizeUsd,
    peakEquityUsd: fixture.sizeUsd,
    maxDrawdownPct: 0,
    grossFeesUsd: 0,
    pendingFeesUsd: 0,
    lastFeeClaimAtMs: 0,
    pollNextAtMs: 0,
    realizedSolProceedsUsd: 0,
    compoundedFeesUsd: 0,
    convertedSolFeesUsd: 0,
    exitSweptFeesUsd: 0,
    idleFeeTokensUsd: 0,
    claimCostsUsd: 0,
    conversionCostsUsd: 0,
    swapTxCostsUsd: 0,
    compoundCostsUsd: 0,
    entryCostsUsd: entry.nonRefundableUsd,
    exitCostsUsd: 0,
    claims: 0,
    compounds: 0,
    conversions: 0,
    skippedClaims: 0,
    negativeExposureCompounds: 0,
  };
}

function harvestConfig() {
  return {
    harvestMinNetUsd: FEE_REALIZATION_AB_CONFIG.harvestMinNetUsd,
    harvestMaxCostPct: FEE_REALIZATION_AB_CONFIG.harvestMaxCostPct,
    harvestTxCostUsdEst: FEE_REALIZATION_AB_CONFIG.harvestTxCostUsdEst,
  };
}

function compoundGasUsd(fixture: FeeRealizationFixture): number {
  return FEE_REALIZATION_AB_CONFIG.rebalanceGasCostSol * fixture.solPriceUsd;
}

function feeRateForState(state: SimState, feeAprPct: number): number | null {
  return (
    measuredFeeRateUsdPerMs({
      pendingFeesUsd: null,
      pendingWindowMs: 0,
      feeAprPct,
      positionSizeUsd: state.depositedUsd,
    })?.rate ?? null
  );
}

function claimIntervalMsForState(state: SimState, feeAprPct: number): number {
  const floorUsd = harvestGateFloorUsd(harvestConfig());
  return deriveClaimIntervalMs({
    gateFloorUsd: floorUsd,
    feeRateUsdPerMs: feeRateForState(state, feeAprPct),
    configuredMs: FEE_REALIZATION_AB_CONFIG.feeClaimIntervalMs,
  }).value;
}

function pollDelayMs(intervalMs: number): number {
  return intervalMs > 0 ? Math.min(intervalMs, 3_600_000) : 3_600_000;
}

function updateEquity(state: SimState): void {
  const equity = state.currentValueUsd + state.realizedSolProceedsUsd + state.idleFeeTokensUsd;
  if (equity > state.peakEquityUsd) state.peakEquityUsd = equity;
  if (state.peakEquityUsd > 0) {
    const drawdown = ((state.peakEquityUsd - equity) / state.peakEquityUsd) * 100;
    if (drawdown > state.maxDrawdownPct) state.maxDrawdownPct = drawdown;
  }
}

function applyMark(
  state: SimState,
  previous: FeeRealizationSnapshot,
  current: FeeRealizationSnapshot,
): void {
  if (!(previous.markPct > 0) || !Number.isFinite(current.markPct)) return;
  const ratio = current.markPct / previous.markPct;
  if (Number.isFinite(ratio) && ratio > 0) state.currentValueUsd *= ratio;
}

function accrueFees(
  state: SimState,
  previous: FeeRealizationSnapshot,
  current: FeeRealizationSnapshot,
): void {
  const dtMs = current.offsetMs - previous.offsetMs;
  if (!(dtMs > 0) || !previous.inRange || !(previous.feeAprPct > 0)) return;
  const accrual = ((previous.feeAprPct / 100) * state.depositedUsd * dtMs) / YEAR_MS;
  if (!(accrual > 0) || !Number.isFinite(accrual)) return;
  state.pendingFeesUsd += accrual;
  state.grossFeesUsd += accrual;
}

function settleToSol(state: SimState, fixture: FeeRealizationFixture, amountUsd: number): void {
  if (!(amountUsd > 0)) return;
  const conversion = modelFeeConversionCost({
    grossFeesUsd: amountUsd,
    conversionCostPct: FEE_REALIZATION_AB_CONFIG.feeCaptureConversionCostPct,
    feeDestination: "accumulate-sol",
    harvestedFeesMajorOnly: fixture.harvestedFeesMajorOnly,
  });
  state.convertedSolFeesUsd += amountUsd;
  state.realizedSolProceedsUsd += amountUsd;
  state.conversions += 1;
  if (conversion.applied) {
    state.conversionCostsUsd += conversion.conversionCostUsd;
    state.swapTxCostsUsd += FEE_REALIZATION_AB_CONFIG.harvestTxCostUsdEst;
  }
}

function compoundFees(state: SimState, fixture: FeeRealizationFixture, amountUsd: number): void {
  const compounded = applyCompoundToCostBasis({
    depositedUsd: state.depositedUsd,
    currentValueUsd: state.currentValueUsd,
    highestValueUsd: state.peakEquityUsd,
    compoundedFeesUsd: amountUsd,
  });
  state.depositedUsd = compounded.depositedUsd;
  state.currentValueUsd = compounded.currentValueUsd;
  state.compoundedFeesUsd += amountUsd;
  state.compoundCostsUsd += compoundGasUsd(fixture);
  state.compounds += 1;
}

interface AutoCompoundDecision {
  readonly skip: boolean;
  readonly settleToSol: boolean;
  readonly headroomUsd: number;
  readonly yieldVerdict: "approved" | "negative" | "unmeasured" | null;
}

function autoCompoundPrecheck(
  state: SimState,
  fixture: FeeRealizationFixture,
  snapshot: FeeRealizationSnapshot,
): AutoCompoundDecision {
  if (!snapshot.inRange) {
    return { skip: true, settleToSol: false, headroomUsd: 0, yieldVerdict: null };
  }
  if (!snapshot.valueMarkKnown) {
    return { skip: true, settleToSol: false, headroomUsd: 0, yieldVerdict: null };
  }
  const headroomUsd = compoundAllocationHeadroomUsd({
    portfolioValueUsd: fixture.portfolioValueUsd,
    maxPerPoolAllocationPct: FEE_REALIZATION_AB_CONFIG.maxPerPoolAllocationPct,
    poolExposureUsd: state.currentValueUsd,
  });
  if (headroomUsd <= 0) {
    return { skip: false, settleToSol: true, headroomUsd: 0, yieldVerdict: null };
  }
  const yieldGate = evaluateCompoundYieldGate({
    feeRateUsdPerMs: feeRateForState(state, snapshot.feeAprPct),
    depositedUsd: state.depositedUsd,
    currentValueUsd: state.currentValueUsd,
    valueMarkKnown: snapshot.valueMarkKnown,
    ageMs: snapshot.offsetMs,
  });
  if (yieldGate.verdict === "negative") {
    return {
      skip: false,
      settleToSol: true,
      headroomUsd,
      yieldVerdict: "negative",
    };
  }
  if (yieldGate.verdict !== "approved") {
    return {
      skip: true,
      settleToSol: false,
      headroomUsd,
      yieldVerdict: "unmeasured",
    };
  }
  const targetUsd = resolveCompoundTargetUsd({
    netFeesUsd: state.pendingFeesUsd,
    headroomUsd,
  });
  const gate = evaluateCompoundGate({
    netFeesUsd: targetUsd,
    minCompoundFeesUsd: FEE_REALIZATION_AB_CONFIG.minCompoundFeesUsd,
    compoundGasBufferUsd: FEE_REALIZATION_AB_CONFIG.compoundGasBufferUsd,
    rebalanceGasCostUsd: compoundGasUsd(fixture),
  });
  if (!gate.approved) {
    return { skip: true, settleToSol: false, headroomUsd, yieldVerdict: "approved" };
  }
  return { skip: false, settleToSol: false, headroomUsd, yieldVerdict: "approved" };
}

function disposeClaimedFees(
  state: SimState,
  fixture: FeeRealizationFixture,
  arm: FeeRealizationArm,
  decision: AutoCompoundDecision | null,
  pendingUsd: number,
): void {
  state.claims += 1;
  state.claimCostsUsd += FEE_REALIZATION_AB_CONFIG.harvestTxCostUsdEst;
  if (arm.legacyIdleWallet) {
    state.idleFeeTokensUsd += pendingUsd;
    return;
  }
  if (arm.feeDestination === "accumulate-sol") {
    settleToSol(state, fixture, pendingUsd);
    return;
  }
  // Both `default` (auto-compound off -> SOL fallback) and `auto_compound`
  // share the disposition below; auto_compound's precheck was resolved by the
  // caller before the claim so the pending balance is the same one it sized.
  if (!arm.autoCompoundFees) {
    settleToSol(state, fixture, pendingUsd);
    return;
  }
  if (decision === null || decision.settleToSol) {
    settleToSol(state, fixture, pendingUsd);
    return;
  }
  const targetUsd = resolveCompoundTargetUsd({
    netFeesUsd: pendingUsd,
    headroomUsd: decision.headroomUsd,
  });
  if (decision.skip || !(targetUsd > 0)) {
    // Unreachable when called after an approved precheck; fall back to SOL so
    // no claimed fee can strand.
    settleToSol(state, fixture, pendingUsd);
    return;
  }
  compoundFees(state, fixture, targetUsd);
  const remainderUsd = Math.max(pendingUsd - targetUsd, 0);
  if (remainderUsd > 0) settleToSol(state, fixture, remainderUsd);
}

function maybeClaimAtSnapshot(
  state: SimState,
  fixture: FeeRealizationFixture,
  arm: FeeRealizationArm,
  snapshot: FeeRealizationSnapshot,
): void {
  const now = snapshot.offsetMs;
  const intervalMs = claimIntervalMsForState(state, snapshot.feeAprPct);
  if (now - state.lastFeeClaimAtMs < intervalMs || now < state.pollNextAtMs) return;
  const harvest = evaluateHarvestGate(state.pendingFeesUsd, harvestConfig());
  if (!harvest.approved) {
    state.pollNextAtMs = now + pollDelayMs(intervalMs);
    return;
  }
  let decision: AutoCompoundDecision | null = null;
  if (arm.autoCompoundFees) {
    decision = autoCompoundPrecheck(state, fixture, snapshot);
    if (decision.skip) {
      state.skippedClaims += 1;
      state.pollNextAtMs = now + pollDelayMs(intervalMs);
      return;
    }
  }
  const pendingUsd = state.pendingFeesUsd;
  state.pendingFeesUsd = 0;
  state.lastFeeClaimAtMs = now;
  state.pollNextAtMs = 0;
  disposeClaimedFees(state, fixture, arm, decision, pendingUsd);
}

function finalizeExit(state: SimState, lastSnapshot: FeeRealizationSnapshot): void {
  // Remaining pending fees are swept into the withdrawal at close (the exit
  // path credits them in every arm, so a long claim cadence cannot be scored
  // as if pending fees were lost).
  state.exitSweptFeesUsd += state.pendingFeesUsd;
  state.pendingFeesUsd = 0;
  const ageDays = lastSnapshot.offsetMs / DAY_MS;
  state.exitCostsUsd =
    FEE_REALIZATION_AB_CONFIG.runnerSwapCostPct * state.currentValueUsd +
    FEE_REALIZATION_AB_CONFIG.harvestTxCostUsdEst +
    FEE_REALIZATION_AB_CONFIG.feeCaptureHarvestCostUsd * ageDays;
  updateEquity(state);
}

function retentionPct(grossFeesUsd: number, costsUsd: number): number | null {
  if (!(grossFeesUsd > 0)) return null;
  return Math.min(Math.max(((grossFeesUsd - costsUsd) / grossFeesUsd) * 100, 0), 100);
}

function efficiencyPct(grossFeesUsd: number, productiveUsd: number): number | null {
  if (!(grossFeesUsd > 0)) return null;
  return Math.min(Math.max((productiveUsd / grossFeesUsd) * 100, 0), 100);
}

function simulateFeeRealizationFixture(
  fixture: FeeRealizationFixture,
  arm: FeeRealizationArm,
): FeeRealizationFixtureResult {
  const snapshots = fixture.snapshots;
  const first = snapshots[0];
  const last = snapshots.at(-1);
  if (first === undefined || last === undefined) {
    throw new Error(`fee-realization fixture ${fixture.id} has no snapshots`);
  }
  const state = initialState(fixture);
  let previous = first;
  updateEquity(state);
  for (let index = 1; index < snapshots.length; index += 1) {
    const current = snapshots[index]!;
    applyMark(state, previous, current);
    accrueFees(state, previous, current);
    maybeClaimAtSnapshot(state, fixture, arm, current);
    updateEquity(state);
    previous = current;
  }
  finalizeExit(state, last);
  const holdDays = Math.max(last.offsetMs / DAY_MS, 1 / 1440);
  const totalCostsUsd =
    state.claimCostsUsd +
    state.conversionCostsUsd +
    state.swapTxCostsUsd +
    state.compoundCostsUsd +
    state.entryCostsUsd +
    state.exitCostsUsd;
  const netPnlUsd =
    state.currentValueUsd +
    state.realizedSolProceedsUsd +
    state.exitSweptFeesUsd -
    fixture.sizeUsd -
    totalCostsUsd;
  const netSolPnl = netPnlUsd / fixture.solPriceUsd;
  const realizationCostsUsd = state.claimCostsUsd + state.conversionCostsUsd + state.swapTxCostsUsd;
  const productiveFeesUsd =
    state.compoundedFeesUsd + state.convertedSolFeesUsd + state.exitSweptFeesUsd;
  return {
    fixtureId: fixture.id,
    lane: fixture.lane,
    arm: arm.id,
    grossFeesUsd: state.grossFeesUsd,
    compoundedFeesUsd: state.compoundedFeesUsd,
    convertedSolFeesUsd: state.convertedSolFeesUsd,
    exitSweptFeesUsd: state.exitSweptFeesUsd,
    idleFeeTokensUsd: state.idleFeeTokensUsd,
    netPnlUsd,
    netSolPnl,
    feeRetentionPct: retentionPct(state.grossFeesUsd, realizationCostsUsd),
    feeEfficiencyPct: efficiencyPct(state.grossFeesUsd, productiveFeesUsd),
    claimCostsUsd: state.claimCostsUsd,
    conversionCostsUsd: state.conversionCostsUsd,
    swapTxCostsUsd: state.swapTxCostsUsd,
    compoundCostsUsd: state.compoundCostsUsd,
    entryCostsUsd: state.entryCostsUsd,
    exitCostsUsd: state.exitCostsUsd,
    totalCostsUsd,
    drawdownPct: state.maxDrawdownPct,
    turnoverPerDay: (state.claims + state.compounds + state.conversions) / holdDays,
    claims: state.claims,
    compounds: state.compounds,
    conversions: state.conversions,
    skippedClaims: state.skippedClaims,
    negativeExposureCompounds: state.negativeExposureCompounds,
  };
}

interface AggregateAccumulator {
  fixtureCount: number;
  grossFeesUsd: number;
  compoundedFeesUsd: number;
  convertedSolFeesUsd: number;
  exitSweptFeesUsd: number;
  idleFeeTokensUsd: number;
  netPnlUsd: number;
  netSolPnl: number;
  claimCostsUsd: number;
  conversionCostsUsd: number;
  swapTxCostsUsd: number;
  compoundCostsUsd: number;
  entryCostsUsd: number;
  exitCostsUsd: number;
  totalCostsUsd: number;
  drawdownPct: number;
  actions: number;
  holdDays: number;
  claims: number;
  compounds: number;
  conversions: number;
  skippedClaims: number;
  negativeExposureCompounds: number;
}

function emptyAggregate(): AggregateAccumulator {
  return {
    fixtureCount: 0,
    grossFeesUsd: 0,
    compoundedFeesUsd: 0,
    convertedSolFeesUsd: 0,
    exitSweptFeesUsd: 0,
    idleFeeTokensUsd: 0,
    netPnlUsd: 0,
    netSolPnl: 0,
    claimCostsUsd: 0,
    conversionCostsUsd: 0,
    swapTxCostsUsd: 0,
    compoundCostsUsd: 0,
    entryCostsUsd: 0,
    exitCostsUsd: 0,
    totalCostsUsd: 0,
    drawdownPct: 0,
    actions: 0,
    holdDays: 0,
    claims: 0,
    compounds: 0,
    conversions: 0,
    skippedClaims: 0,
    negativeExposureCompounds: 0,
  };
}

function accumulateFixture(
  acc: AggregateAccumulator,
  result: FeeRealizationFixtureResult,
  holdDays: number,
): void {
  acc.fixtureCount += 1;
  acc.grossFeesUsd += result.grossFeesUsd;
  acc.compoundedFeesUsd += result.compoundedFeesUsd;
  acc.convertedSolFeesUsd += result.convertedSolFeesUsd;
  acc.exitSweptFeesUsd += result.exitSweptFeesUsd;
  acc.idleFeeTokensUsd += result.idleFeeTokensUsd;
  acc.netPnlUsd += result.netPnlUsd;
  acc.netSolPnl += result.netSolPnl;
  acc.claimCostsUsd += result.claimCostsUsd;
  acc.conversionCostsUsd += result.conversionCostsUsd;
  acc.swapTxCostsUsd += result.swapTxCostsUsd;
  acc.compoundCostsUsd += result.compoundCostsUsd;
  acc.entryCostsUsd += result.entryCostsUsd;
  acc.exitCostsUsd += result.exitCostsUsd;
  acc.totalCostsUsd += result.totalCostsUsd;
  acc.drawdownPct = Math.max(acc.drawdownPct, result.drawdownPct);
  acc.actions += result.claims + result.compounds + result.conversions;
  acc.holdDays += holdDays;
  acc.claims += result.claims;
  acc.compounds += result.compounds;
  acc.conversions += result.conversions;
  acc.skippedClaims += result.skippedClaims;
  acc.negativeExposureCompounds += result.negativeExposureCompounds;
}

function finalizeAggregate(
  lane: FeeRealizationLane | "overall",
  acc: AggregateAccumulator,
): FeeRealizationLaneMetrics {
  const realizationCostsUsd = acc.claimCostsUsd + acc.conversionCostsUsd + acc.swapTxCostsUsd;
  const productiveFeesUsd = acc.compoundedFeesUsd + acc.convertedSolFeesUsd + acc.exitSweptFeesUsd;
  return {
    lane,
    fixtureCount: acc.fixtureCount,
    grossFeesUsd: acc.grossFeesUsd,
    compoundedFeesUsd: acc.compoundedFeesUsd,
    convertedSolFeesUsd: acc.convertedSolFeesUsd,
    exitSweptFeesUsd: acc.exitSweptFeesUsd,
    idleFeeTokensUsd: acc.idleFeeTokensUsd,
    netPnlUsd: acc.netPnlUsd,
    netSolPnl: acc.netSolPnl,
    feeRetentionPct: retentionPct(acc.grossFeesUsd, realizationCostsUsd),
    feeEfficiencyPct: efficiencyPct(acc.grossFeesUsd, productiveFeesUsd),
    claimCostsUsd: acc.claimCostsUsd,
    conversionCostsUsd: acc.conversionCostsUsd,
    swapTxCostsUsd: acc.swapTxCostsUsd,
    compoundCostsUsd: acc.compoundCostsUsd,
    entryCostsUsd: acc.entryCostsUsd,
    exitCostsUsd: acc.exitCostsUsd,
    totalCostsUsd: acc.totalCostsUsd,
    drawdownPct: acc.drawdownPct,
    turnoverPerDay: acc.holdDays > 0 ? acc.actions / acc.holdDays : 0,
    claims: acc.claims,
    compounds: acc.compounds,
    conversions: acc.conversions,
    skippedClaims: acc.skippedClaims,
    negativeExposureCompounds: acc.negativeExposureCompounds,
  };
}

const LANES: ReadonlyArray<FeeRealizationLane> = ["normal", "runner", "hot"];

function laneMetrics(
  results: ReadonlyArray<FeeRealizationFixtureResult>,
  fixturesById: ReadonlyMap<string, FeeRealizationFixture>,
  lane: FeeRealizationLane | "overall",
): FeeRealizationLaneMetrics {
  const acc = emptyAggregate();
  for (const result of results) {
    if (lane !== "overall" && result.lane !== lane) continue;
    const fixture = fixturesById.get(result.fixtureId);
    const last = fixture?.snapshots.at(-1);
    const holdDays = last !== undefined ? Math.max(last.offsetMs / DAY_MS, 1 / 1440) : 1 / 1440;
    accumulateFixture(acc, result, holdDays);
  }
  return finalizeAggregate(lane, acc);
}

function check(name: string, passed: boolean, detail: string): FeeRealizationVerdictCheck {
  return { name, passed, detail };
}

function accumulateSolVerdict(
  arm: FeeRealizationLaneMetrics,
  legacy: FeeRealizationLaneMetrics,
  lane: FeeRealizationLane,
): FeeRealizationVerdict {
  const t = FEE_REALIZATION_THRESHOLDS.accumulateSolVsLegacy;
  const efficiencyGainPp = (arm.feeEfficiencyPct ?? 0) - (legacy.feeEfficiencyPct ?? 0);
  const netSolDelta = arm.netSolPnl - legacy.netSolPnl;
  const realizationCostSharePct =
    arm.grossFeesUsd > 0
      ? ((arm.claimCostsUsd + arm.conversionCostsUsd + arm.swapTxCostsUsd) / arm.grossFeesUsd) * 100
      : 0;
  const drawdownWorseningPp = arm.drawdownPct - legacy.drawdownPct;
  const checks = [
    check(
      "fee_efficiency_gain_pp",
      efficiencyGainPp >= t.minFeeEfficiencyGainPp,
      `${efficiencyGainPp.toFixed(2)}pp (need >= ${t.minFeeEfficiencyGainPp}pp)`,
    ),
    check(
      "net_sol_pnl_delta_usd",
      netSolDelta >= t.minNetSolPnlDeltaUsd,
      `$${netSolDelta.toFixed(4)} (need >= $${t.minNetSolPnlDeltaUsd})`,
    ),
    check(
      "realization_cost_share_of_gross_fees_pct",
      realizationCostSharePct <= t.maxRealizationCostShareOfGrossFeesPct,
      `${realizationCostSharePct.toFixed(2)}% (need <= ${t.maxRealizationCostShareOfGrossFeesPct}%)`,
    ),
    check(
      "drawdown_worsening_pp",
      drawdownWorseningPp <= t.maxDrawdownWorseningPp,
      `${drawdownWorseningPp.toFixed(2)}pp (need <= ${t.maxDrawdownWorseningPp}pp)`,
    ),
    check(
      "turnover_per_day",
      arm.turnoverPerDay <= t.maxTurnoverPerDay,
      `${arm.turnoverPerDay.toFixed(2)}/day (need <= ${t.maxTurnoverPerDay}/day)`,
    ),
  ];
  return {
    arm: "accumulate_sol",
    lane,
    verdict: checks.every((item) => item.passed) ? "PASS" : "FAIL",
    checks,
    note: "accumulate-sol vs legacy claim-to-wallet baseline",
  };
}

function autoCompoundVerdict(
  arm: FeeRealizationLaneMetrics,
  accumulate: FeeRealizationLaneMetrics,
  lane: FeeRealizationLane,
): FeeRealizationVerdict {
  const t = FEE_REALIZATION_THRESHOLDS.autoCompoundVsAccumulateSol;
  const netSolDelta = arm.netSolPnl - accumulate.netSolPnl;
  const drawdownWorseningPp = arm.drawdownPct - accumulate.drawdownPct;
  const checks = [
    check(
      "net_sol_pnl_delta_vs_accumulate_sol_usd",
      netSolDelta >= t.minNetSolPnlDeltaUsd,
      `$${netSolDelta.toFixed(4)} (need >= $${t.minNetSolPnlDeltaUsd})`,
    ),
    check(
      "drawdown_worsening_pp",
      drawdownWorseningPp <= t.maxDrawdownWorseningPp,
      `${drawdownWorseningPp.toFixed(2)}pp (need <= ${t.maxDrawdownWorseningPp}pp)`,
    ),
    check(
      "turnover_per_day",
      arm.turnoverPerDay <= t.maxTurnoverPerDay,
      `${arm.turnoverPerDay.toFixed(2)}/day (need <= ${t.maxTurnoverPerDay}/day)`,
    ),
    check(
      "negative_exposure_compounds",
      arm.negativeExposureCompounds <= t.maxNegativeExposureCompounds,
      `${arm.negativeExposureCompounds} (need <= ${t.maxNegativeExposureCompounds})`,
    ),
  ];
  return {
    arm: "auto_compound",
    lane,
    verdict: checks.every((item) => item.passed) ? "PASS" : "FAIL",
    checks,
    note: "auto-compound vs accumulate-sol on this lane",
  };
}

function defaultFallbackVerdict(
  arm: FeeRealizationLaneMetrics,
  accumulate: FeeRealizationLaneMetrics,
  lane: FeeRealizationLane,
): FeeRealizationVerdict {
  const t = FEE_REALIZATION_THRESHOLDS.defaultFallbackParity;
  const netSolDelta = Math.abs(arm.netSolPnl - accumulate.netSolPnl);
  const efficiencyDelta = Math.abs(
    (arm.feeEfficiencyPct ?? 0) - (accumulate.feeEfficiencyPct ?? 0),
  );
  const checks = [
    check(
      "fallback_net_sol_pnl_abs_delta_usd",
      netSolDelta <= t.maxNetSolPnlDeltaUsd,
      `$${netSolDelta.toFixed(4)} (need <= $${t.maxNetSolPnlDeltaUsd})`,
    ),
    check(
      "fallback_fee_efficiency_abs_delta_pp",
      efficiencyDelta <= t.maxFeeEfficiencyDeltaPp,
      `${efficiencyDelta.toFixed(4)}pp (need <= ${t.maxFeeEfficiencyDeltaPp}pp)`,
    ),
  ];
  return {
    arm: "default",
    lane,
    verdict: checks.every((item) => item.passed) ? "PASS" : "FAIL",
    checks,
    note: "default compound fallback must match accumulate-sol economics",
  };
}

function evaluateFeeRealizationVerdicts(
  arms: ReadonlyArray<FeeRealizationArmResult>,
): ReadonlyArray<FeeRealizationVerdict> {
  const byArm = new Map(arms.map((entry) => [entry.arm.id, entry]));
  const legacy = byArm.get("claim_to_wallet");
  const currentDefault = byArm.get("default");
  const autoCompound = byArm.get("auto_compound");
  const accumulate = byArm.get("accumulate_sol");
  if (
    legacy === undefined ||
    currentDefault === undefined ||
    autoCompound === undefined ||
    accumulate === undefined
  ) {
    return [];
  }
  const verdicts: FeeRealizationVerdict[] = [];
  for (const lane of LANES) {
    const legacyLane = legacy.lanes.find((entry) => entry.lane === lane);
    const defaultLane = currentDefault.lanes.find((entry) => entry.lane === lane);
    const compoundLane = autoCompound.lanes.find((entry) => entry.lane === lane);
    const accumulateLane = accumulate.lanes.find((entry) => entry.lane === lane);
    if (
      legacyLane === undefined ||
      defaultLane === undefined ||
      compoundLane === undefined ||
      accumulateLane === undefined
    ) {
      continue;
    }
    verdicts.push({
      arm: "claim_to_wallet",
      lane,
      verdict: "REFERENCE",
      checks: [],
      note: "legacy pre-fix baseline",
    });
    verdicts.push(accumulateSolVerdict(accumulateLane, legacyLane, lane));
    verdicts.push(defaultFallbackVerdict(defaultLane, accumulateLane, lane));
    verdicts.push(autoCompoundVerdict(compoundLane, accumulateLane, lane));
  }
  return verdicts;
}

export function runFeeRealizationAb(
  fixtures: ReadonlyArray<FeeRealizationFixture>,
  arms: ReadonlyArray<FeeRealizationArm> = FEE_REALIZATION_ARMS,
): FeeRealizationAbResult {
  const fixturesById = new Map(fixtures.map((fixture) => [fixture.id, fixture]));
  const armResults: FeeRealizationArmResult[] = [];
  for (const arm of arms) {
    const fixtureResults = fixtures.map((fixture) => simulateFeeRealizationFixture(fixture, arm));
    const lanes = LANES.map((lane) => laneMetrics(fixtureResults, fixturesById, lane));
    const overall = laneMetrics(fixtureResults, fixturesById, "overall");
    armResults.push({ arm, lanes, overall });
  }
  return {
    schemaVersion: 1,
    deterministic: true,
    generatedAtMs: null,
    fixtures: fixtures.map((fixture) => {
      const last = fixture.snapshots.at(-1);
      return {
        id: fixture.id,
        lane: fixture.lane,
        snapshots: fixture.snapshots.length,
        holdMs: last?.offsetMs ?? 0,
      };
    }),
    arms: armResults,
    verdicts: evaluateFeeRealizationVerdicts(armResults),
    thresholds: FEE_REALIZATION_THRESHOLDS,
    note: "Deterministic offline fixture simulation using production pure fee gates — NOT live paper evidence. Promotion requires a paper run per arm (see docs/fee-realization-ab.md).",
  };
}
