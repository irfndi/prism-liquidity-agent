/**
 * Shared type contracts for the live scan/decision kernel extracted from
 * program.ts. Type-only leaf: no runtime imports, no cycle edges.
 */

import type {
  BonusStageTimeframe,
  BonusStageVerdict,
  evaluateBonusStageSupport,
} from "../bonus-stage.js";
import type { IdleRedeployCandidate } from "./position-reconcile.js";
import type { PositionRecord } from "../db-service.js";
import type { AdapterApi, MeteoraPoolStats } from "../services.js";
import type { SystemOneJudgments } from "../systemone-contract.js";
import type { TaSignal } from "../ta-signals.js";
import type {
  AgentDecision,
  EntrySingleSidedSide,
  EntryStrategySpec,
  PoolState,
  Position,
} from "../types.js";
import type { Effect } from "effect";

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

export interface RedeployCandidateContext {
  readonly candidate: IdleRedeployCandidate;
  readonly cycleId: string;
  readonly executedExitPools: ReadonlySet<string>;
  readonly idleCapitalUsd: number;
  readonly portfolioValueUsd: number;
  readonly openPositions: ReadonlyArray<Position>;
  readonly recentPnlUsd: number;
  readonly rollingRealizedPnlHalted: boolean;
}

export type RedeployCandidateVerdict =
  | {
      readonly verdict: "next";
    }
  | {
      readonly verdict: "done";
    };

export interface RedeployOverlayState {
  readonly decision: AgentDecision;
  readonly overlaySkip: boolean;
  readonly appliedProposalId: string | undefined;
  readonly preApplyDecision: AgentDecision | undefined;
  readonly appliedAgentProposal: boolean;
  readonly proposalValidated: boolean;
}

export interface RedeployExecutionPlan {
  readonly entryStrategySpec: EntryStrategySpec;
  readonly entryDipOffsetBins: number;
  readonly entrySingleSidedSide: EntrySingleSidedSide | undefined;
  /** Runner-lane provenance for this redeploy (candidate runner + lane on);
   *  a TA dip on a normal redeploy candidate is NOT runner provenance. */
  readonly isRunnerLaunchEntry: boolean;
  readonly effectiveEntryHalfWidth: number;
  /** Applied above-market sell-ladder band (undefined for other shapes). */
  readonly entryRangeBounds:
    | {
        readonly lowerBinId: number;
        readonly upperBinId: number;
      }
    | undefined;
  /**
   * Set when the approved runner band is infeasible (paper SOL deep-bid
   * research band cannot cover the requested depth within the width cap).
   * Dispatch MUST skip the redeploy fail-closed — the remaining plan fields
   * are inert placeholders and must never be funded as the normal range.
   */
  readonly infeasibleReason?: string | undefined;
}

export interface RedeployDipPlan {
  readonly entryDipOffsetBins: number;
  readonly entrySingleSidedSide: EntrySingleSidedSide | undefined;
  readonly isRunnerLaunchEntry: boolean;
}

export interface RedeployDispatchOutcome {
  readonly verdict: "next" | "done" | "go";
  readonly executed: boolean;
  readonly executionError: string | undefined;
  readonly positionIds: readonly string[] | undefined;
  /**
   * A live ENTER was SUBMITTED but its landing is unresolved. It may already
   * exist on-chain, so the applied proposal must be consumed (never retried)
   * and further entries must stop for this cycle.
   */
  readonly pendingVerification: boolean;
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
 * lane (normal/runner/launch/hot/idle-redeploy) can persist a from_cache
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
