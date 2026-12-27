/**
 * Autonomous runtime barrel. Implementation lives in cohesive modules under
 * `engine/autonomous/`: safety pauses, daily equity baseline, settlement retry
 * state, settlement execution, settlement actualization, and orphan sweeps.
 */
export {
  CORE_DATA_PAUSE_FAILURE_THRESHOLD,
  decayExecutionFailureCounter,
  isActionAllowedDuringSafetyPause,
  nextSettlementRetryAt,
  oldestActiveSettlementAgeMs,
  safetyPauseBlockReason,
  settlementOverduePauseAction,
  shouldAutoResolveCoreDataPause,
  shouldAutoResolveDailyDrawdownPause,
  shouldAutoResolveExecutionFailuresPause,
  shouldTriggerSafetyPause,
  type CoreDataAutoResolveInput,
  type DailyDrawdownAutoResolveInput,
  type ExecutionFailuresAutoResolveInput,
  type SafetyPauseReason,
  type SafetyPauseThresholdInput,
  type SettlementOverduePauseAction,
  type SettlementOverduePauseInput,
} from "./autonomous/safety-pauses.js";
export {
  applyEmptyReapBaselineCorrection,
  loadDailyBaselineSeedContributions,
  loadDailyEquityBaseline,
  persistDailyEquityBaseline,
  type DailyBaselineSeedContributions,
  type DailyEquityBaseline,
  type DailyEquityBaselineScope,
  type EmptyReapBaselineCorrection,
} from "./autonomous/daily-baseline.js";
export {
  isTransientSettlementError,
  type SettlementProcessorInput,
} from "./autonomous/settlement-retry.js";
export {
  isUsableProbeChunk,
  SETTLEMENT_IMPACT_PROBE_DIVISORS,
  settlementProbeChunk,
  settlementProbeRemainder,
  settlementQuoteShortfallPct,
  settlementShortfallBlocks,
} from "./autonomous/settlement-execution.js";
export { processSettlementJobs } from "./autonomous/settlement-actualization.js";
export {
  settlementFailureAlerts,
  type SkippedSettlementActualization,
} from "./autonomous/settlement-failure-alerts.js";
export {
  loadPositionBackedMints,
  matchOrphanMintToClosedPosition,
  ORPHAN_SETTLEMENT_ATTRIBUTION_WINDOW_MS,
  persistSweptSettlementJobs,
  sweepOrphanSettlements,
  type OrphanAttributionPosition,
  type OrphanAttributionTarget,
  type OrphanSettlementSweepInput,
} from "./autonomous/orphan-settlement.js";
