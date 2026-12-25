/**
 * Pure type/interface contracts for the internal LP score diagnostic and the
 * manual Fabriq snapshot comparison fixtures. Type-only imports keep
 * `lp-score.ts`, `lp-score-calibration.ts`, report analytics, and the CLI
 * contract free of circular module edges.
 */
import type { QuarantineReason } from "./ledger-classification.js";

export type LpScoreCurrency = "usd" | "sol";
export type LpScoreModelVersion = "prism-lp-diagnostic-v2";
export type LpScoreScope = "closed-only" | "closed-plus-open-diagnostic";

export interface LpScorePosition {
  readonly positionId: string;
  readonly poolAddress: string;
  /** Null/non-positive = UNKNOWN deposit (incomplete), never dust. */
  readonly depositedUsd: number | null;
  /** Open timestamp used for time-weighted capital-at-work (PositionRecord.timestamp compatibility). */
  readonly openedAtMs?: number | null | undefined;
  readonly timestamp?: number | null | undefined;
  /** Current mark for open-position scope/optional inclusion; ignored for closed rows. */
  readonly currentValueUsd?: number | null | undefined;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  /**
   * Exact event-time SOL valuations of fee/reward claims (migration v52).
   * Null/absent = unknown (legacy row or unpriceable flow): the SOL score
   * falls back explicitly to the USD cumulative at the entry SOL price,
   * never zero-filling unknown SOL.
   */
  readonly cumulativeFeesClaimedSol?: number | null | undefined;
  readonly cumulativeRewardsClaimedSol?: number | null | undefined;
  readonly closedAt: number | null;
  readonly paperExitedAt?: number | null | undefined;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol?: number | null | undefined;
  readonly entrySolPriceUsd?: number | null | undefined;
  /**
   * On-chain position pubkey for LIVE rows (null/absent for paper rows).
   * Present + close on/after the rent epoch + unmeasured overhead =
   * rent-unaccounted (see module doc); absent means "not a live row".
   */
  readonly positionPubKey?: string | null | undefined;
  /** Measured entry overhead (rent), as stored on the ledger row. */
  readonly entryOverheadUsd?: number | null | undefined;
  /** EXIT/ENTER metadata kind ("tx_history_backfill" for synthetic rows). */
  readonly provenanceKind?: string | null | undefined;
  /** EXIT metadata emptyReap (proven-empty account — non-economic). */
  readonly emptyReap?: boolean | null | undefined;
  /** ENTER fillVerified (false = unverified fill read). */
  readonly entryFillVerified?: boolean | null | undefined;
  /** Stamped by chain-ledger repair (measured deposit + realized). */
  readonly repaired?: boolean | null | undefined;
}

export interface LpScoreCoverage {
  readonly closedInPeriod: number;
  readonly scored: number;
  readonly excludedDust: number;
  readonly excludedIncomplete: number;
  readonly excludedOpen: number;
  /** Open positions included in the optional open-inclusive diagnostic score. */
  readonly includedOpen: number;
  readonly excludedOutsidePeriod: number;
  /** Live priced closes excluded as gross-of-rent (unknown overhead). */
  readonly excludedRentUnaccounted: number;
  /** Non-economic quarantined rows (backfill/empty-reap/zero-basis). */
  readonly excludedQuarantined: number;
  /** Quarantined rows by reason (additive; zeros are honest). */
  readonly quarantinedByReason: Readonly<Record<QuarantineReason, number>>;
  /**
   * True when (incomplete + rent-unaccounted) is at most
   * `LP_SCORE_MAX_INCOMPLETE_SHARE` of (scored + incomplete + rent). False
   * also when that denominator is 0 (no trustworthy observation at all).
   */
  readonly coverageComplete: boolean;
  /**
   * Percent version of the guard ratio above; null when the denominator is 0.
   */
  readonly incompleteSharePct: number | null;
}

export interface LpScoreEvidence {
  readonly activeWeeks: number;
  readonly requiredWeeks: number;
  readonly factor: number;
  readonly level: "limited" | "developing" | "full";
  /** Fabriq's qualifying-profit floor for the scoring currency (diagnostic target). */
  readonly qualifyingProfitThreshold: number;
  /** Net PnL at/above the qualifying-profit floor (never a trade/risk gate). */
  readonly qualifyingProfitMet: boolean;
}

export type LpScoreProfitSource = "fees" | "liquidity" | "rewards" | "mixed" | "no_profit";

export interface LpScoreMetrics {
  readonly netPnl: number | null;
  readonly grossProfit: number | null;
  readonly grossLoss: number | null;
  readonly profitFactor: number | null;
  readonly totalDeposits: number | null;
  /** Time-weighted average capital deployed over the scoring window (fallback: total deposits). */
  readonly capitalAtWorkUsd: number | null;
  /** Gross-positive PnL / capitalAtWork × 100 (diagnostic; not the curve input after 2026-12-23 recalibration). */
  readonly capitalEfficiencyReturnPct: number | null;
  /** Gross-positive PnL / totalDeposits × 100 (the capital-efficiency curve input). */
  readonly capitalEfficiencyDepositReturnPct: number | null;
  readonly returnOnCapitalPct: number | null;
  readonly winRatePct: number | null;
  readonly fees: number | null;
  readonly rewards: number | null;
  readonly liquidityPnl: number | null;
  readonly retainedFeePct: number | null;
  readonly feeShareOfProfit: number | null;
  readonly profitSource: LpScoreProfitSource;
  readonly worstLossPctOfCapital: number | null;
  readonly maxDrawdownPctOfCapital: number | null;
}

export interface LpScoreDimensions {
  readonly profitEarned: number | null;
  readonly capitalEfficiency: number | null;
  readonly feeEfficiency: number | null;
  readonly consistency: number | null;
  readonly lossControl: number | null;
}

export interface LpScoreResult {
  readonly modelVersion: LpScoreModelVersion;
  readonly official: false;
  readonly status: "ready" | "provisional" | "insufficient_data";
  readonly scope: LpScoreScope;
  readonly currency: LpScoreCurrency;
  readonly fromMs: number | null;
  readonly toMs: number | null;
  readonly score: number | null;
  readonly dimensions: LpScoreDimensions;
  readonly metrics: LpScoreMetrics;
  readonly coverage: LpScoreCoverage;
  readonly evidence: LpScoreEvidence;
}

export interface LpScoreInput {
  readonly positions: ReadonlyArray<LpScorePosition>;
  /**
   * Open positions threaded in ONLY so `excludedOpen` is a real count. They
   * never score (Fabriq is closed-only). The report passes its already-read
   * open ledger here; omitting it yields an honest 0, not a fabricated count.
   */
  readonly openPositions?: ReadonlyArray<LpScorePosition> | undefined;
  /**
   * Diagnostic-only: value active positions at their current mark and include
   * them in the score (`scope: closed-plus-open-diagnostic`). Default false —
   * Fabriq documents LP score as closed positions only.
   */
  readonly includeOpenPositions?: boolean | undefined;
  readonly currency: LpScoreCurrency;
  readonly fromMs?: number | null | undefined;
  readonly toMs?: number | null | undefined;
}

export type ReportLpScoreWindowLabel = "trailing-7d" | "trailing-30d";

export interface ReportLpScoreWindowBlock {
  readonly label: ReportLpScoreWindowLabel;
  readonly fromMs: number;
  readonly toMs: number;
  readonly sol: LpScoreResult;
  readonly usd: LpScoreResult;
}

export interface LpScoreActiveScope {
  readonly includedInScore: boolean;
  readonly positions: number;
  readonly pools: number;
  readonly depositedUsd: number | null;
  readonly currentValueUsd: number | null;
  readonly claimedFeesUsd: number | null;
  readonly claimedRewardsUsd: number | null;
  readonly unrealizedPnlUsd: number | null;
  readonly depositedSol: number | null;
  readonly currentValueSol: number | null;
  readonly claimedFeesSol: number | null;
  readonly claimedRewardsSol: number | null;
  readonly unrealizedPnlSol: number | null;
  readonly note: string;
}

export interface LpScorePolicyCoverage {
  readonly estimated: false;
  readonly status: "unavailable";
  readonly rule: string;
  readonly excludedIneligible: null;
  readonly excludedUnverifiableQuality: null;
  readonly note: string;
}

export interface LpScoreCalibration {
  readonly profile: string;
  readonly confidence: "heuristic";
  readonly official: false;
  readonly anchors: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
}

export interface ReportLpScoreOptions {
  readonly includeOpenPositions?: boolean | undefined;
}

/** The five Fabriq-shaped dimensions, keyed off the dimension vector. */
export type LpScoreDimensionKey = keyof LpScoreDimensions;
/** The curve shape a dimension's score mapping takes (see lp-score-curves.ts). */
export type LpScoreCurveKind = "saturating" | "linear" | "concave" | "exponential-decay";

export type LpScoreLeverConfidence = "measured" | "heuristic" | "speculative";

interface LpScoreLeverInput {
  readonly key: string;
  readonly label: string;
  readonly unit: string;
  readonly current: number | null;
  /** Signed weighted points per +1 unit; null when the input or curve is unknown. */
  readonly pointsPerUnit: number | null;
  readonly note: string | null;
}

export interface LpScoreDimensionLever {
  readonly dimension: LpScoreDimensionKey;
  readonly label: string;
  readonly weight: number;
  readonly curve: LpScoreCurveKind;
  readonly curveModel: string;
  /** Prism's own v2 diagnostic for this dimension (may differ from Fabriq's). */
  readonly prismScore: number | null;
  /** Fabriq's own number for this dimension when a snapshot is known. */
  readonly externalScore: number | null;
  readonly benchmarkScore: number | null;
  /** benchmark - gapBasis current, in raw dimension points. */
  readonly gapPoints: number | null;
  /** gapPoints x weight: what closing the whole gap is worth in total score. */
  readonly weightedGapPoints: number | null;
  /** The curve driver the sensitivity is expressed in. */
  readonly driver: {
    readonly key: string;
    readonly unit: string;
    readonly current: number | null;
    readonly requiredForBenchmark: number | null;
  };
  readonly pointsPerDriverUnit: number | null;
  readonly inputs: ReadonlyArray<LpScoreLeverInput>;
}

export interface LpScoreBacklogItem {
  readonly rank: number;
  readonly dimension: LpScoreDimensionKey;
  readonly action: string;
  /** Real config key / gate / lane the action maps to. */
  readonly engineKnob: string;
  readonly inputKey: string;
  readonly inputChange: {
    readonly from: number | null;
    readonly to: number | null;
    readonly unit: string;
  } | null;
  /** Weighted points from the stated delta at today's sensitivity (capped at the gap). */
  readonly expectedPoints: number | null;
  readonly confidence: LpScoreLeverConfidence;
  readonly speculative: boolean;
  readonly assumption: string;
}

export interface LpScoreLeverReport {
  readonly modelVersion: LpScoreModelVersion;
  readonly official: false;
  readonly currency: LpScoreCurrency;
  readonly score: number | null;
  /** Where `gapPoints` is measured from (see LP_SCORE_EXTERNAL_SNAPSHOT). */
  readonly gapBasis: "external-fabriq-snapshot";
  readonly externalSnapshot: {
    readonly source: string;
    readonly capturedAt: string;
    readonly score: number;
    readonly dimensions: LpScoreDimensions;
  };
  readonly benchmark: {
    readonly source: string;
    readonly dimensions: LpScoreDimensions;
  };
  readonly dimensions: ReadonlyArray<LpScoreDimensionLever>;
  /** Ranked by expected weight gap, fee/capital first (highest weighted gap wins). */
  readonly backlog: ReadonlyArray<LpScoreBacklogItem>;
  readonly note: string;
}

export interface ReportLpScoreBlock {
  readonly modelVersion: LpScoreModelVersion;
  readonly official: false;
  readonly note: string;
  readonly period: {
    readonly fromMs: number;
    readonly toMs: number;
    readonly label: "month-to-date-utc";
  };
  readonly sol: LpScoreResult;
  readonly usd: LpScoreResult;
  /** Trailing windows for regime comparison (same internal heuristic/model). */
  readonly windows: {
    readonly trailing7d: ReportLpScoreWindowBlock;
    readonly trailing30d: ReportLpScoreWindowBlock;
  };
  /** Active (open) position scope: always shown separately, never silently folded into closed score. */
  readonly activeScope: LpScoreActiveScope;
  readonly policyCoverage: LpScorePolicyCoverage;
  readonly calibration: LpScoreCalibration;
  /**
   * Per-dimension lever audit + ranked backlog (non-official, read-only): what
   * moves each dimension, today's input values, weighted points per unit of
   * input, and the input level the documented benchmark needs.
   */
  readonly levers: {
    readonly usd: LpScoreLeverReport;
    readonly sol: LpScoreLeverReport;
  };
  /** Populated by the CLI when a manual Fabriq snapshot file is supplied. */
  readonly snapshotComparisons?: ReadonlyArray<LpScoreSnapshotComparison> | undefined;
}

export interface FabriqSnapshotCoverage {
  readonly positionsScored: number | null;
  readonly excludedIncomplete: number | null;
  readonly excludedUnverifiableQuality: number | null;
  readonly excludedIneligible: number | null;
  readonly excludedDust: number | null;
  readonly excludedEmpty: number | null;
}

export interface FabriqSnapshotEvidence {
  readonly activeWeeks: number | null;
  readonly requiredWeeks: number | null;
  readonly factor: number | null;
  readonly level: string | null;
}

export interface FabriqSnapshotProfitability {
  readonly netPnl: number | null;
  readonly grossProfit: number | null;
  readonly grossLoss: number | null;
  readonly profitFactor: number | null;
}

export interface FabriqSnapshotFeeBreakdown {
  readonly fees: number | null;
  readonly rewards: number | null;
  readonly liquidityPnl: number | null;
  readonly retainedFeePct: number | null;
  readonly profitSource: string | null;
}

export interface FabriqActiveSummary {
  readonly positions: number | null;
  readonly pools: number | null;
  readonly depositedUsd: number | null;
  readonly currentValueUsd: number | null;
  readonly withdrawnUsd: number | null;
  readonly claimedFeesUsd: number | null;
  readonly pendingFeesUsd: number | null;
}

export interface FabriqSnapshot {
  readonly source: string;
  readonly capturedAt: string | null;
  readonly periodLabel: string | null;
  readonly fromMs: number | null;
  readonly toMs: number | null;
  readonly currency: LpScoreCurrency;
  readonly status: string | null;
  readonly officialModelVersion: string | null;
  readonly officialScore: number | null;
  readonly dimensions: LpScoreDimensions;
  readonly evidence: FabriqSnapshotEvidence | null;
  readonly coverage: FabriqSnapshotCoverage | null;
  readonly profitability: FabriqSnapshotProfitability | null;
  readonly feeBreakdown: FabriqSnapshotFeeBreakdown | null;
  readonly activeSummary: FabriqActiveSummary | null;
  readonly notes: string | null;
}

export interface LpScoreSnapshotComparison {
  readonly source: string;
  readonly capturedAt: string | null;
  readonly currency: LpScoreCurrency;
  readonly snapshot: FabriqSnapshot;
  readonly prism: {
    readonly modelVersion: string;
    readonly official: false;
    readonly status: LpScoreResult["status"];
    readonly scope: LpScoreResult["scope"];
    readonly score: number | null;
    readonly dimensions: LpScoreDimensions;
    readonly metrics: LpScoreResult["metrics"];
    readonly coverage: LpScoreResult["coverage"];
    readonly evidence: LpScoreResult["evidence"];
  };
  readonly scoreDelta: number | null;
  readonly dimensionDeltas: {
    readonly profitEarned: number | null;
    readonly capitalEfficiency: number | null;
    readonly feeEfficiency: number | null;
    readonly consistency: number | null;
    readonly lossControl: number | null;
  };
  readonly periodComparison: {
    readonly prismFromMs: number;
    readonly prismToMs: number;
    readonly snapshotFromMs: number | null;
    readonly snapshotToMs: number | null;
    readonly overlaps: boolean | null;
  };
  readonly coverageComparison: {
    readonly local: LpScoreResult["coverage"];
    readonly snapshot: FabriqSnapshotCoverage | null;
    readonly policyNote: string;
  };
  readonly activeScopeComparison: {
    readonly local: LpScoreActiveScope;
    readonly snapshot: FabriqActiveSummary | null;
  };
  readonly notes: ReadonlyArray<string>;
}
