/**
 * Compatibility barrel for engine service contracts.
 *
 * Domain contracts live under `engine/contracts/*`; this module keeps the
 * historical public import surface (`AdapterService`, `DbService`, `DbApi`,
 * `AdapterApi`, …) re-exported from one path.
 */

export type {
  EntryPreparationOutcome,
  EntryPreparationReceipt,
  FeeConversionLegResult,
  JsonValue,
} from "./types.js";

export { AdapterService } from "./contracts/adapter.js";
export type {
  AdapterApi,
  AdapterClaimsApi,
  AdapterExecutionApi,
  AdapterMarketApi,
  AdapterMetadataApi,
  AdapterSwapsApi,
  AdapterWalletPositionsApi,
  AtaRentReclaimOptions,
  AtaRentReclaimResult,
  DiscoveredPool,
  DiscoveredWindow,
  PreparedSwap,
  SwapQuote,
  SwapRequest,
  SwapSimulation,
  SwapStatus,
  TokenMetadataHint,
  TokenPriceEvidence,
  WalletValuationSnapshot,
} from "./contracts/adapter.js";

export {
  AuditService,
  BlacklistService,
  EntryPrepService,
  MemoryService,
  RiskService,
  ScreenerService,
  StrategyService,
} from "./contracts/strategy-and-risk.js";
export type {
  AuditApi,
  BlacklistApi,
  DecisionRecord,
  EntryPrepApi,
  EvolvableThresholds,
  LaneOutcomeRecord,
  MemoryApi,
  OutcomeRecord,
  RiskApi,
  RiskContext,
  RiskResult,
  ScreenedPool,
  ScreenerApi,
  StrategyApi,
} from "./contracts/strategy-and-risk.js";

export {
  AlertService,
  CopySignalService,
  DexScreenerService,
  DlmmProMarketService,
  GeckoTerminalService,
  MeteoraDatapiService,
  OrcaMarketService,
  RaydiumMarketService,
} from "./contracts/market-and-external.js";
export type {
  AlertApi,
  AlertSeverity,
  AlertType,
  CopySignalApi,
  CopySignalObservation,
  CopySignalResult,
  DexScreenerApi,
  DexscreenerPoolStats,
  DlmmProMarketApi,
  DlmmProPoolObservation,
  DlmmProPoolTokenInfo,
  EngineAlert,
  GeckoPoolStats,
  GeckoTerminalApi,
  MeteoraDatapiApi,
  MeteoraDatapiObservation,
  MeteoraPoolStats,
  OrcaMarketApi,
  OrcaPoolObservation,
  OrcaPoolTokenInfo,
  RaydiumMarketApi,
  RaydiumPoolObservation,
  RaydiumPoolTypeFilter,
  RaydiumTokenInfo,
} from "./contracts/market-and-external.js";

export { DbService } from "./contracts/db.js";
export type {
  DbApi,
  DbAuditMemoryApi,
  DbCandidatesOpsApi,
  DbPaperApi,
  DbPositionsApi,
  DbProposalsApi,
  DbSettlementsApi,
  DbSignalsApi,
  DbSnapshotsApi,
  EnqueueProposalResult,
  ProposalConflict,
} from "./contracts/db.js";

export {
  AgentStateService,
  ConfigService,
  FeedbackService,
  HttpStatusServerService,
  RevenueConfigService,
} from "./contracts/core.js";
export { LocalKeypairSignerLive, SignerService } from "./signer-service.js";
export type {
  AgentFeedback,
  AgentStateApi,
  FeedbackApi,
  FeedbackCategory,
  FeedbackContext,
  FeedbackEntry,
  FeedbackResult,
  FeedbackSeverity,
  HttpStatusServerApi,
  RevenueConfig,
  RevenueConfigApi,
} from "./contracts/core.js";
