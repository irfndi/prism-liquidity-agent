import type * as Effect from "effect/Effect";
import type { AgentProposalMode, AutonomousTokenMode } from "../types.js";

/** Effect shape of config readings: reads the active ConfigProvider, never fails. */
type Configurable<A> = Effect.Effect<A, never, never>;

/** Raw band thresholds passed from market-scan knobs to the band cross-checks. */
export interface MarketScanBandInputs {
  readonly marketScanMinBinStepRaw: number;
  readonly marketScanMaxBinStepRaw: number;
  readonly marketScanMinTurnoverRaw: number;
  readonly marketScanMaxTurnoverRaw: number;
  readonly launchScanMinTvlUsdRaw: number;
  readonly launchScanMaxTvlUsdRaw: number;
}

/** Owner contract for the System One shadow-consult settings (see AppConfig). */
export interface SystemOneSettings {
  readonly systemOneEnabled: boolean;
  readonly systemOneProvider: string;
  readonly systemOneModel: string;
  readonly systemOneBaseUrl: string;
  readonly systemOneApiKey: string;
  readonly geminiApiKey: string;
  readonly opencodeApiKey: string;
  readonly opencodeOrgId: string;
  readonly cloudflareAccountId: string;
  readonly cloudflareApiToken: string;
  readonly systemOneTimeoutMs: number;
  readonly systemOneCacheTtlMs: number;
  readonly systemOneSharedCachePath: string;
  readonly systemOneStressHalveEnabled: boolean;
  readonly systemOneStressHalveThreshold: number;
  readonly systemOneModelsDevEnabled: boolean;
  readonly systemOneMaxQuestionsPerCall: number;
  readonly systemOneMaxContextTokens: number;
  readonly systemOneMaxCallsPerHour: number;
  readonly systemOneDailyBudgetUsd: number;
}

/**
 * Validator surface loaded once by `config-service.ts` and threaded into the
 * pure section loaders. Keeping these effectful validators in the service
 * module preserves the import-boundary contract (no section imports errors.ts
 * or the service hub).
 */
export interface ConfigLoadHelpers {
  readonly registerConfigDefault: (name: string, applied: string) => void;
  readonly validatedNumber: (
    name: string,
    min: number,
    fallback: number,
    max?: number,
  ) => Configurable<number>;
  readonly validatedBoolean: (name: string, fallback: boolean) => Configurable<boolean>;
  /** True when a non-empty value for `name` exists in the active env layer. */
  readonly configKeyProvided: (name: string) => Configurable<boolean>;
  readonly validatedEnum: <T extends string>(
    name: string,
    allowed: ReadonlyArray<T>,
    fallback: T,
  ) => Configurable<T>;
  readonly validatedNonNegativeOrFallback: (name: string, fallback: number) => Configurable<number>;
  readonly loadAgentProposalMode: () => Configurable<AgentProposalMode>;
  readonly dieIfNonFiniteNumberEnv: (name: string, raw: string) => Configurable<void>;
  readonly dieIfNotIntegerEnv: (name: string, raw: string) => Configurable<void>;
  readonly parsePublicKeyList: (raw: string, envName: string) => Configurable<Array<string>>;
  readonly parseCopySignalV2PubkeyList: (
    raw: string,
    envName: string,
  ) => Configurable<Array<string>>;
  readonly parseCopySignalV2FeedId: (raw: string, envName: string) => Configurable<string>;
  readonly parseAutonomousTokenMode: (raw: string) => Configurable<AutonomousTokenMode>;
  readonly loadWalletPrivateKey: () => Configurable<string>;
  readonly requireAgentInstanceId: (raw: string) => Configurable<string>;
  readonly assertSolBidResearchPaperOnly: (
    solBidResearchEnabled: boolean,
    paperTrading: boolean,
  ) => Configurable<void>;
  readonly assertSupportRangePaperOnly: (
    supportRangeEnabled: boolean,
    paperTrading: boolean,
  ) => Configurable<void>;
  readonly assertHedgeShadowPaperOnly: (
    hedgeShadowEnabled: boolean,
    paperTrading: boolean,
  ) => Configurable<void>;
  readonly resolveSupportRangeExtendedLowerPct: (raw: number, defaultLowerPct: number) => number;
  readonly warnOrRejectConfigValue: (
    strict: boolean,
    name: string,
    raw: string,
    applied: string,
  ) => void;
  readonly loadSystemOneSettings: (paperTrading: boolean) => Configurable<SystemOneSettings>;
}
