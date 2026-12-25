import { isProposalStale } from "./proposal-schema.js";

export { resizeEnterToFreeSol } from "./cycle/sol-budget.js";

export { estimatePositionValue } from "./cycle/position-mark.js";

// Re-exported so existing importers (bench/metrics-data-path.test.ts) keep
// importing from program.js while the implementation lives in scan-set.js.
export { snapshotPriceDrift } from "./scan-set.js";

export { resolvePaperLadderSplit, type PaperLadderSplit } from "./paper-ledger.js";

/** Eligible autonomous candidate id for a pool (entered or eligible). */

export { isProposalStale };

// ─── Extracted cycle modules ────────────────────────────────────────────────

export type { TokenPriceMap } from "./cycle/cycle-support.js";

export { executeLive } from "./cycle/live-rebalance-dispatch.js";
export { bookedPrepCostUsd } from "./cycle/live-entry.js";

export {
  REWARD_CLAIM_ATA_RENT_COUNT,
  computePaperFeeAccrualDetailed,
  computePaperFeeAccrualUsd,
  estimatePaperRebalanceBenefit,
  evaluateHarvestGate,
  evaluateRewardClaimRentFloor,
} from "./cycle/paper-economics.js";
export type {
  HarvestGateConfig,
  HarvestGateDecision,
  PaperAccrualEventMetadata,
  PaperFeeAccrualDetail,
  PaperFeeAccrualInput,
  RebalanceBenefitEstimate,
  RewardClaimRentFloorDecision,
} from "./cycle/paper-economics.js";

export { executePaper, loadPaperCashLedger } from "./cycle/paper-execution.js";

export { buildPositionSnapshots } from "./cycle/pool-state-hydration.js";

export {
  avgTrackedPositionAgeMin,
  isSafetyBinsSkippable,
  reconcilePositions,
} from "./cycle/position-reconcile.js";

export {
  applyEntryPercentageCeiling,
  capEntrySizeToPercentageCeiling,
  isSafetyPauseArmed,
  positionRangeChangedOrOpenedAt,
  updateCoreDataFailureCounter,
} from "./cycle/program-policy.js";

export {
  decisionChangesExecutableBehavior,
  finalizeAppliedProposal,
  finalizeAppliedProposalOrBlock,
  recordAppliedProposalRiskDenial,
  resolveNormalEnterSize,
  retryBlockedProposalConsumption,
  shouldHoldForSupervisedApproval,
  unconsumedBlockedProposalSet,
} from "./cycle/proposal-dispatch.js";
export type { NormalEnterSize, NormalEnterSizeInput } from "./cycle/proposal-dispatch.js";
export { computeLedgerExitRealized, ledgerPricingUnresolved } from "./cycle/settlement-ledger.js";

export {
  buildSystemOneShadowState,
  fetchSystemOneVerdict,
  resolveSystemOneStressHalve,
  systemOneStressHalvesSize,
} from "./cycle/systemone-runtime.js";
export type {
  SystemOneFetchInput,
  SystemOneShadowInputs,
  SystemOneStressHalveInput,
  SystemOneStressHalveResult,
} from "./cycle/systemone-runtime.js";

export { buildLayer, program } from "./cycle/program-runtime.js";
