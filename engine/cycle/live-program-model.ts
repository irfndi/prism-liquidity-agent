/**
 * Shared type contracts for the live scan/decision kernel extracted from
 * program.ts. Type-only leaf: no runtime imports, no cycle edges.
 */

import type {
  BonusStageTimeframe,
  BonusStageVerdict,
  evaluateBonusStageSupport,
} from "../bonus-stage.js";
import type { PositionRecord } from "../db-service.js";
import type { AdapterApi, MeteoraPoolStats } from "../services.js";
import type { SystemOneJudgments } from "../systemone-contract.js";
import type { TaSignal } from "../ta-signals.js";
import type { AgentDecision, PoolState } from "../types.js";
import type * as Effect from "effect/Effect";

export interface LaneThresholdsRecord {
  readonly minFeeIlRatio?: unknown;
  readonly volumeAuthThreshold?: unknown;
  readonly minBinUtilization?: unknown;
}

export interface SignalWeightsRecord {
  readonly feeIlRatio?: unknown;
  readonly volumeAuthenticity?: unknown;
  readonly binUtilization?: unknown;
  readonly tvlUsd?: unknown;
  readonly tvlVelocity?: unknown;
  readonly updatedAt?: unknown;
}

export interface PoolStatsOutcome {
  readonly pool: PoolState;
  readonly datapiStats: MeteoraPoolStats | null;
  /** Universe print time when stats came from cache; null = fresh detail just fetched. */
  readonly datapiStatsObservedAtMs: number | null;
  /**
   * True only when the stats verdict is a PRESERVED DISCOVERY FALLBACK (a
   * universe row reused, or a suspicious cached row kept after a failed detail
   * refresh). This is the blacklist-quarantine provenance — deliberately
   * separate from `datapiStatsObservedAtMs`, which also marks an ordinary
   * cache hit on a REAL detail response (that one carries no quarantine
   * exemption). Null/absent provenance fails toward "fresh".
   */
  readonly datapiStatsPreservedDiscoveryFallback: boolean;
  readonly poolFeeAprPct: number;
  readonly runnerAprOutlier: boolean;
  readonly runnerConsecutiveCount: number;
  readonly rawPoolTvlUsd: number;
}

export interface FreezeTrustClassification {
  readonly freezeEnabledX: boolean;
  readonly freezeEnabledY: boolean;
  readonly trustedX: boolean;
  readonly trustedY: boolean;
  readonly untrustedFreezeX: boolean;
  readonly untrustedFreezeY: boolean;
}

export type FreezeLegStatus =
  | "datapiVerified"
  | "sus"
  | "goPlusRisk"
  | "jupiterVerified"
  | "unknown";

export type MintAuthorityOutcome =
  | {
      readonly ok: true;
      readonly auth: Effect.Success<ReturnType<AdapterApi["getMintAuthorities"]>>;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface HotWindowCycleConfig {
  readonly enabled: true;
  readonly entrySizeUsd: number;
  readonly maxPoolTvlUsd: number;
  readonly minPoolTvlUsd: number;
  readonly printingRatio1h: number;
  readonly minSharePct: number;
  readonly maxSharePct: number;
  readonly holdMaxMs: number;
  readonly maxTripsPerDay: number;
  readonly dailyLossHaltUsd: number;
  readonly maxOpen: number;
  readonly lossReentryBlockMs: number;
  /** Measured base-fee floor percent (0 = off). */
  readonly minBaseFeePct: number;
  /** Unfilled upside runaway reset fraction (0 = off). */
  readonly solBidRunawayPct: number;
  /** Default true: a below-range bid stops at the lower edge; false holds. */
  readonly solBidExitOnBelowRange: boolean;
  readonly volumeSpike:
    | {
        readonly baselineWindow: number;
        readonly spikeRatio: number;
        readonly minPoints: number;
        readonly minVolumeUsd: number;
      }
    | undefined;
  readonly shortWindowVolume:
    | {
        readonly minVolume1mUsd: number;
        readonly minVolume5mUsd: number;
      }
    | undefined;
}

/** Hot-window ENTER admission outcome: the decision, or the skip reason. */
export interface HotWindowEnterOutcome {
  readonly hotEnter: AgentDecision | null;
  readonly hotSkipReason: string;
}

export interface PoolDriftMetrics {
  readonly netDriftBins: number;
  readonly volatilityStddev: number;
  readonly volatilityBins: ReadonlyArray<number>;
  readonly recentBins: ReadonlyArray<number>;
}

export interface TailPosition {
  readonly pos: PositionRecord | undefined;
  readonly hasOpenPosition: boolean;
}

export interface IlDominanceSignal {
  readonly ilUsd: number;
  readonly hodlValueUsd: number;
  readonly feesClaimedUsd: number;
}

export interface LifecycleExit {
  readonly reasoning: string;
}

export interface LaunchFees1h {
  readonly currentFees1hUsd: number | null;
  readonly peakFees1hUsd: number | null;
}

export interface SystemOneConsult {
  readonly judgments: SystemOneJudgments | null;
  readonly fromCache: boolean;
  readonly cacheAgeMs: number | null;
  readonly verdictId: number | null;
}

/**
 * Cached shadow consult captured for this cycle so an executed ENTER in any
 * lane (normal/runner/launch/hot) can persist a from_cache
 * consumption row and link its outcome even when the inline sizing path
 * never consumed the cache entry.
 */
export interface SystemOneCachedConsultContext {
  readonly judgments: SystemOneJudgments;
  readonly cacheAgeMs: number | null;
  readonly cacheKey: string;
  readonly statsSource: string | null;
  readonly feesMeasured: boolean;
  readonly threshold: number;
}

export interface BonusStageSupportContext {
  readonly support: ReturnType<typeof evaluateBonusStageSupport>;
  readonly daily: TaSignal | null;
}

export interface SupportRangeTaContext {
  readonly dailySignal: TaSignal | null;
  readonly timeframes: ReadonlyArray<BonusStageTimeframe>;
}

export interface RunnerNetBleed {
  readonly bleed: boolean;
  readonly reason: string;
}

export interface NormalRotationVetting {
  readonly vetted: boolean;
  readonly candidateTimeInRangePct: number;
}

export interface PoolStateExitContext {
  readonly ilDominance: IlDominanceSignal | null;
  readonly faLifecycle: LifecycleExit | null;
  readonly tpTargetLifecycle: LifecycleExit | null;
  readonly supportRangeLifecycle: LifecycleExit | null;
  readonly bonusStage: BonusStageVerdict | null;
}

export type ClaimFeesResult = Exclude<Effect.Success<ReturnType<AdapterApi["claimFees"]>>, null>;

export interface HarvestGateCheck {
  readonly proceed: boolean;
  readonly pendingUsd: number | null;
  readonly hasPendingReader: boolean;
}

export interface CompoundPrecheckDecision {
  readonly proceed: boolean;
  readonly reason: string;
}

export interface CompoundClaimCheck {
  readonly skip: boolean;
  readonly headroomUsd: number;
}
