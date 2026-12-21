import { AdapterLive } from "./adapter-service.js";
import { AlertLive } from "./alert-service.js";
import { AuditLive } from "./audit-service.js";
import { BlacklistLive } from "./blacklist-service.js";
import { ConfigService, ConfigLive } from "./config-service.js";
import type { AppConfig } from "./config-service.js";
import { recordConfigHistory } from "./config-history.js";
import { CopySignalLive } from "./copy-trading-signals.js";
import { DbLive } from "./db-service.js";
import { DexScreenerLive } from "./dexscreener-service.js";
import { EntryPrepLive } from "./entry-prep-service.js";
import { GeckoTerminalLive } from "./gecko-terminal-service.js";
import { HttpStatusServerLive } from "./http-status-server.js";
import { MemoryLive } from "./memory-service.js";
import { MeteoraDatapiLive } from "./meteora-datapi-service.js";
import { DlmmProMarketLive } from "./dlmm-pro-market-service.js";
import { OrcaMarketLive } from "./orca-market-service.js";
import { isProposalStale } from "./proposal-schema.js";
import { RaydiumMarketLive } from "./raydium-market-service.js";
import { RevenueConfigServiceLive } from "./revenue-config-service.js";
import { RiskLiveFromConfig } from "./risk-service.js";
import { ScreenerLiveFromConfig } from "./screener-service.js";
import {
  AdapterService,
  StrategyService,
  MemoryService,
  RiskService,
  BlacklistService,
  AuditService,
  ScreenerService,
  DbService,
  RevenueConfigService,
  AgentStateService,
  HttpStatusServerService,
  EntryPrepService,
  MeteoraDatapiService,
  DlmmProMarketService,
  OrcaMarketService,
  RaydiumMarketService,
  GeckoTerminalService,
  DexScreenerService,
  AlertService,
  CopySignalService,
} from "./services.js";
import { AgentStateMutable } from "./state-service.js";
import { StrategyLive } from "./strategy-service.js";
import { Effect, Layer } from "effect";

import { installStartupHelpers, startupLiveRuntime } from "./cycle/startup-and-hydration.js";
import { resolveAutonomousExecution } from "./cycle/program-policy.js";
import { installScanUniverseHelpers } from "./cycle/scan-universe.js";
import { installIdleRedeployHelpers } from "./cycle/idle-redeploy.js";
export { computeLiveIdleCapitalUsd } from "./cycle/idle-redeploy.js";
export type { LiveIdleCapitalUsdInput } from "./cycle/idle-redeploy.js";
import { installPostCycleHelpers } from "./cycle/post-cycle-maintenance.js";
import { installClaimFeesHelpers } from "./cycle/live-claim-fees.js";
import { installPoolScreeningHelpers } from "./cycle/live-pool-screening.js";
import { installPoolSupportHelpers } from "./cycle/live-pool-support.js";
import { installEvaluatePool } from "./cycle/live-evaluate-pool.js";
import { runLiveProgramLifecycle } from "./cycle/program-lifecycle.js";
import type { LiveProgramRuntime } from "./cycle/live-program-types.js";

export {
  planRedeploySolGate,
  resizeEnterToFreeSol,
  type RedeploySolGate,
} from "./cycle/sol-budget.js";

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
  computeIdleRedeployConfidence,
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

type AllServices =
  | ConfigService
  | AdapterService
  | StrategyService
  | MemoryService
  | RiskService
  | BlacklistService
  | AuditService
  | ScreenerService
  | DbService
  | RevenueConfigService
  | AgentStateService
  | HttpStatusServerService
  | EntryPrepService
  | MeteoraDatapiService
  | GeckoTerminalService
  | DexScreenerService
  | RaydiumMarketService
  | DlmmProMarketService
  | OrcaMarketService
  | AlertService
  | CopySignalService;

/** Agent-state snapshot layer (proposal queue itself is DB-backed). */
function buildAgentStateLayer(): Layer.Layer<AgentStateService, never, never> {
  return AgentStateMutable().layer;
}

/** HTTP status layer: live server on a configured port, inert stub otherwise. */
function resolveHttpLayer(
  cfg: AppConfig | undefined,
  agentStateLayer: Layer.Layer<AgentStateService, never, never>,
  dbLayer: Layer.Layer<DbService, never, never>,
): Layer.Layer<HttpStatusServerService, never, never> {
  if (cfg && cfg.agentHttpPort > 0) {
    return Layer.provide(HttpStatusServerLive(cfg), Layer.merge(agentStateLayer, dbLayer));
  }
  return Layer.succeed(HttpStatusServerService, {
    start: () => Effect.void,
    stop: () => Effect.void,
  });
}

function buildLayerForConfig(cfg: AppConfig): Layer.Layer<AllServices, never, never> {
  const dbLayer = DbLive(cfg.sqliteDbPath);
  const configLayer = Layer.succeed(ConfigService, cfg);

  const adapter = Layer.provide(AdapterLive, Layer.merge(configLayer, dbLayer));
  const memory = Layer.provide(MemoryLive, dbLayer);
  const audit = Layer.provide(AuditLive, dbLayer);
  const meteoraDatapi = Layer.provide(MeteoraDatapiLive, configLayer);

  const screenerDeps = Layer.merge(adapter, StrategyLive);
  const screener = Layer.provide(ScreenerLiveFromConfig, Layer.merge(screenerDeps, configLayer));

  // Reads the shared ConfigService object per evaluation so SIGHUP hot reloads
  // update the gates instead of requiring a restart.
  const risk = Layer.provide(RiskLiveFromConfig, configLayer);
  const blacklist = BlacklistLive({
    deployerBlacklistPath: cfg.deployerBlacklistPath,
    tokenBlacklistPath: cfg.tokenBlacklistPath,
  });

  const revenueConfigDeps = Layer.merge(dbLayer, configLayer);
  const revenueConfig = Layer.provide(RevenueConfigServiceLive, revenueConfigDeps);

  const entryPrepDeps = Layer.merge(Layer.merge(adapter, configLayer), dbLayer);
  const entryPrep = Layer.provide(EntryPrepLive, entryPrepDeps);

  const merged = Layer.merge(adapter, StrategyLive);
  const merged2 = Layer.merge(merged, dbLayer);
  const merged3 = Layer.merge(merged2, memory);
  const merged4 = Layer.merge(merged3, risk);
  const merged5 = Layer.merge(merged4, blacklist);
  const merged6 = Layer.merge(merged5, audit);
  const merged7 = Layer.merge(merged6, screener);
  const merged8 = Layer.merge(merged7, configLayer);
  const merged11 = Layer.merge(merged8, revenueConfig);
  const merged11a = Layer.merge(merged11, entryPrep);
  const merged11b = Layer.merge(merged11a, meteoraDatapi);
  const geckoTerminal = Layer.provide(GeckoTerminalLive, configLayer);
  const merged11c = Layer.merge(merged11b, geckoTerminal);
  const dexScreener = Layer.provide(DexScreenerLive, configLayer);
  const merged11d = Layer.merge(merged11c, dexScreener);
  const raydiumMarket = Layer.provide(RaydiumMarketLive, configLayer);
  const merged11e = Layer.merge(merged11d, raydiumMarket);
  const orcaMarket = Layer.provide(OrcaMarketLive, configLayer);
  const dlmmProMarket = Layer.provide(DlmmProMarketLive, configLayer);
  const merged11e2 = Layer.merge(Layer.merge(merged11e, orcaMarket), dlmmProMarket);
  const merged11f = merged11e2;

  const agentStateLayer = buildAgentStateLayer();

  const httpLayer = resolveHttpLayer(cfg, agentStateLayer, dbLayer);

  const merged13 = Layer.merge(merged11f, agentStateLayer);
  const merged15 = Layer.merge(merged13, httpLayer);

  const alertDeps = Layer.merge(dbLayer, configLayer);
  const alertLayer = Layer.provide(AlertLive, alertDeps);
  const merged16 = Layer.merge(merged15, alertLayer);
  // DB-backed so the copy-signal v2 replay high-water mark persists across
  // restarts; without DbService the live consumer rejects v2 fail-closed.
  const copySignalLayer = Layer.provide(CopySignalLive, Layer.merge(configLayer, dbLayer));
  const merged17 = Layer.merge(merged16, copySignalLayer);

  return merged17;
}

/**
 * Build the full service layer from one configuration source. When a config
 * is supplied it is used for every service AND for DB/blacklist/HTTP wiring;
 * when omitted, ConfigLive is resolved once and that exact AppConfig feeds
 * every layer (never a mix of env-discovered config and fallback paths).
 */
export function buildLayer(cfg?: AppConfig): Layer.Layer<AllServices, never, never> {
  if (cfg !== undefined) return buildLayerForConfig(cfg);
  return Layer.unwrap(
    Effect.gen(function* () {
      const resolved = yield* ConfigService;
      return buildLayerForConfig(resolved);
    }).pipe(Effect.provide(ConfigLive)),
  );
}

// oxlint-disable-next-line complexity -- lifecycle wiring (signal drain state) adds branches to the program generator.
export const program = Effect.gen(function* () {
  const config = yield* ConfigService;
  const adapter = yield* AdapterService;
  const executionWalletAddress = adapter.getWalletAddress();
  const autonomousExecution = resolveAutonomousExecution(config, executionWalletAddress);
  const strategy = yield* StrategyService;
  const memory = yield* MemoryService;
  const risk = yield* RiskService;
  const blacklist = yield* BlacklistService;
  const audit = yield* AuditService;
  const screener = yield* ScreenerService;
  const db = yield* DbService;
  // Journal strategy/config changes and Prism version transitions once per
  // boot (also marks CLI-recorded pending changes as applied). Fail-open.
  yield* recordConfigHistory({ db, source: "startup" });
  const revenueConfigSvc = yield* RevenueConfigService;
  const agentState = yield* AgentStateService;
  const httpStatusServer = yield* HttpStatusServerService;
  const meteoraDatapi = yield* MeteoraDatapiService;
  const gecko = yield* GeckoTerminalService;
  const dexscreenerOption = yield* Effect.serviceOption(DexScreenerService);
  const raydiumMarketOption = yield* Effect.serviceOption(RaydiumMarketService);
  const orcaMarketOption = yield* Effect.serviceOption(OrcaMarketService);
  const dlmmProMarketOption = yield* Effect.serviceOption(DlmmProMarketService);
  const alertSvc = yield* AlertService;
  const copySignalsOption = yield* Effect.serviceOption(CopySignalService);

  // SAFETY: the runtime object is populated by the service acquisition above,
  // the explicit helper installers below and startupLiveRuntime before any
  // scan cycle reads a field; it mirrors the original closure bindings exactly.
  const rt = {
    config,
    adapter,
    executionWalletAddress,
    autonomousExecution,
    strategy,
    memory,
    risk,
    blacklist,
    audit,
    screener,
    db,
    revenueConfigSvc,
    agentState,
    httpStatusServer,
    meteoraDatapi,
    gecko,
    dexscreenerOption,
    raydiumMarketOption,
    orcaMarketOption,
    dlmmProMarketOption,
    alertSvc,
    copySignalsOption,
  } as LiveProgramRuntime;

  installStartupHelpers(rt);
  installScanUniverseHelpers(rt);
  installIdleRedeployHelpers(rt);
  installPostCycleHelpers(rt);
  installClaimFeesHelpers(rt);
  installPoolScreeningHelpers(rt);
  installPoolSupportHelpers(rt);
  installEvaluatePool(rt);

  const shouldContinue = yield* startupLiveRuntime(rt);
  if (!shouldContinue) return;
  return yield* runLiveProgramLifecycle(rt);
});
