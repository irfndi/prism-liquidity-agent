/**
 * Read-only venue allocation framework: sample-size-aware venue assessment,
 * explicit promotion/demotion rules and a proposed default-off paper A/B arm.
 *
 * It consumes the `prism forensics --venue-scorecard` report (closed paper
 * cohorts) and never writes, routes, or sizes anything. All uncertainty is
 * sample-size aware: the win-rate interval is Wilson (correct for small n) and
 * the mean-PnL interval is a Student-t interval over the priced closes' sample
 * standard deviation. When the evidence cannot support a call the venue is
 * `insufficient-evidence`, never an implicit pass or fail.
 */
import { createLogger } from "./logger.js";
import {
  routeVenueAllocation,
  routeVenueAllocationKernel,
  type VenueRouterKernelDeps,
  type VenueRouterRoute,
  type VenueRouterSource,
} from "./venue-allocation-router.js";
import { VENUE_ALLOCATION_POLICY, type VenueAllocationPolicy } from "./venue-allocation-policy.js";
import type { VenueScorecardReport } from "./venue-scorecard.js";

type VenueScorecardReportRow = VenueScorecardReport["venues"][number];
type VenueId = VenueScorecardReportRow["venue"];

type VenueEvidenceGrade = "none" | "too-thin" | "directional" | "sufficient";
type VenueAllocationDecision = "insufficient-evidence" | "hold" | "promote" | "demote";

interface NumericInterval {
  readonly lower: number;
  readonly upper: number;
}

interface VenueAllocationAssessment {
  readonly venue: VenueScorecardReportRow["venue"];
  readonly label: string;
  readonly pricedCloses: number;
  readonly unpricedCloses: number;
  readonly unpricedSharePct: number | null;
  readonly observationDays: number | null;
  readonly evidenceGrade: VenueEvidenceGrade;
  readonly winRatePct: number | null;
  readonly wilsonWinRatePct: NumericInterval | null;
  readonly meanPnlUsd: number | null;
  readonly meanPnlCiUsd: NumericInterval | null;
  readonly profitFactor: number | null;
  readonly profitFactorUnbounded: boolean;
  readonly maxDrawdownPct: number | null;
  readonly decision: VenueAllocationDecision;
  readonly reasons: ReadonlyArray<string>;
  readonly closesToPositiveMeanCi: number | null;
}

interface VenueWeightShare {
  readonly venue: VenueId;
  readonly weightPct: number;
}

/**
 * Read-only integer capital router preview (the `venue-allocation-router`
 * kernel family). Weights are diagnostic only: `applied` is always false and
 * no execution, sizing or routing path consumes them.
 */
interface VenueRouterBlock {
  readonly mode: "paper-router-diagnostic";
  /** The proposed policy's master switch. Off means every route is zero. */
  readonly enabled: boolean;
  readonly applied: false;
  readonly minCloses: number;
  readonly minWindowDays: number;
  readonly totalWeightBps: number;
  readonly routes: ReadonlyArray<VenueRouterRoute>;
}

interface VenueRouterSeamReport {
  readonly mode: "shadow" | "primary";
  readonly source: VenueRouterSource;
  readonly agreedWithOracle: boolean;
}

interface VenueRouterSeamOptions extends VenueRouterKernelDeps {
  readonly mode: "shadow" | "primary";
}

interface VenueAllocationPlan {
  readonly generatedAt: number;
  readonly dbPath: string;
  readonly policyEnabled: boolean;
  readonly policy: VenueAllocationPolicy;
  readonly venues: ReadonlyArray<VenueAllocationAssessment>;
  readonly arms: {
    readonly controlWeights: ReadonlyArray<VenueWeightShare>;
    readonly treatmentWeights: ReadonlyArray<VenueWeightShare>;
    readonly treatmentIsNoOp: boolean;
  };
  readonly router: VenueRouterBlock;
  readonly note: string;
}

type VenueAllocationKernelPlan = VenueAllocationPlan & {
  readonly routerKernel: VenueRouterSeamReport;
};

const logger = createLogger("venue-allocation");

const Z_95 = 1.959964;

/** Paper venues the allocation arms can route between (the offline DAMM v2 recorder is evidence only). */
const ALLOCATED_VENUES: ReadonlySet<VenueId> = new Set<VenueId>([
  "meteora-dlmm-classic",
  "meteora-dlmm-pro-paper",
  "raydium-clmm-paper",
  "orca-whirlpool-paper",
]);

const T_95_TABLE: ReadonlyArray<number> = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145,
  2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048,
  2.045, 2.042,
];

function tCritical95(df: number): number {
  if (df < 1) return Number.NaN;
  if (df <= T_95_TABLE.length) return T_95_TABLE[df - 1] ?? 2.0423;
  // Conservative bucket bounds: each value is the critical value at the
  // bucket's smallest df, so the interval is never narrower than the exact
  // Student-t interval for any df in the bucket (upper bounds verified:
  // df 31-40 <= 2.0423, 41-60 <= 2.0211, 61-120 <= 2.0003, >120 < 1.98).
  if (df <= 40) return 2.0423;
  if (df <= 60) return 2.0211;
  if (df <= 120) return 2.0003;
  return 1.98;
}

function wilsonIntervalPct(wins: number, priced: number): NumericInterval | null {
  if (priced <= 0 || wins < 0 || wins > priced) return null;
  const p = wins / priced;
  const z2 = Z_95 * Z_95;
  const denom = 1 + z2 / priced;
  const center = (p + z2 / (2 * priced)) / denom;
  const half = (Z_95 * Math.sqrt((p * (1 - p)) / priced + z2 / (4 * priced * priced))) / denom;
  return { lower: Math.max(0, center - half) * 100, upper: Math.min(1, center + half) * 100 };
}

function meanPnlIntervalUsd(row: VenueScorecardReportRow): NumericInterval | null {
  if (row.priced < 2 || row.netPnlUsd === null || row.pnlStdDevUsd === null) return null;
  if (!Number.isFinite(row.pnlStdDevUsd) || row.pnlStdDevUsd < 0) return null;
  const mean = row.netPnlUsd / row.priced;
  const standardError = row.pnlStdDevUsd / Math.sqrt(row.priced);
  const margin = tCritical95(row.priced - 1) * standardError;
  return { lower: mean - margin, upper: mean + margin };
}

function evidenceGradeOf(priced: number, policy: VenueAllocationPolicy): VenueEvidenceGrade {
  if (priced <= 0) return "none";
  if (priced < policy.evidence.minPricedClosesForVerdict) return "too-thin";
  if (priced < policy.evidence.minPricedClosesForPromotion) return "directional";
  return "sufficient";
}

function observationDaysOf(row: VenueScorecardReportRow): number | null {
  if (row.firstPricedClosedAtMs === null || row.lastPricedClosedAtMs === null) return null;
  const spanMs = row.lastPricedClosedAtMs - row.firstPricedClosedAtMs;
  if (!Number.isFinite(spanMs) || spanMs < 0) return null;
  return spanMs / 86_400_000;
}

function profitFactorPasses(row: VenueScorecardReportRow, policy: VenueAllocationPolicy): boolean {
  return (
    row.profitFactorUnbounded ||
    (row.profitFactor !== null && row.profitFactor >= policy.promotion.minProfitFactor)
  );
}

interface DecisionOutcome {
  readonly decision: VenueAllocationDecision;
  readonly reasons: ReadonlyArray<string>;
}

interface DecisionInput {
  readonly row: VenueScorecardReportRow;
  readonly priced: number;
  readonly unpricedSharePct: number | null;
  readonly observationDays: number | null;
  readonly meanPnlCiUsd: NumericInterval | null;
  readonly policy: VenueAllocationPolicy;
}

function evidenceFailuresOf(input: DecisionInput): string[] {
  const { priced, unpricedSharePct, observationDays, policy } = input;
  const failures: string[] = [];
  if (priced < policy.evidence.minPricedClosesForPromotion) {
    failures.push(`priced closes ${priced} < ${policy.evidence.minPricedClosesForPromotion}`);
  }
  if (unpricedSharePct !== null && unpricedSharePct > policy.evidence.maxUnpricedSharePct) {
    failures.push(
      `unpriced share ${unpricedSharePct.toFixed(1)}% > ${policy.evidence.maxUnpricedSharePct}%`,
    );
  }
  if (
    observationDays === null ||
    observationDays < policy.evidence.minObservationDaysForPromotion
  ) {
    const shown = observationDays === null ? "unknown" : `${observationDays.toFixed(1)}d`;
    failures.push(
      `observation window ${shown} < ${policy.evidence.minObservationDaysForPromotion}d`,
    );
  }
  return failures;
}

function profitabilityFailuresOf(input: DecisionInput): string[] {
  const { row, policy } = input;
  const failures: string[] = [];
  if (row.netPnlUsd === null || row.netPnlUsd <= 0) {
    const shown = row.netPnlUsd === null ? "unknown" : row.netPnlUsd.toFixed(2);
    failures.push(`net PnL ${shown} <= 0`);
  }
  if (!profitFactorPasses(row, policy)) {
    const shown = row.profitFactor === null ? "unknown" : row.profitFactor.toFixed(2);
    failures.push(`profit factor ${shown} < ${policy.promotion.minProfitFactor}`);
  }
  return failures;
}

function riskFailuresOf(input: DecisionInput): string[] {
  const { row, meanPnlCiUsd, policy } = input;
  const failures: string[] = [];
  if (row.maxDrawdownPct === null || row.maxDrawdownPct > policy.promotion.maxDrawdownPct) {
    const shown = row.maxDrawdownPct === null ? "unknown" : `${row.maxDrawdownPct.toFixed(1)}%`;
    failures.push(`max drawdown ${shown} > ${policy.promotion.maxDrawdownPct}%`);
  }
  if (meanPnlCiUsd === null || meanPnlCiUsd.lower <= 0) {
    const shown = meanPnlCiUsd === null ? "unknown" : meanPnlCiUsd.lower.toFixed(2);
    failures.push(`mean PnL 95% CI lower ${shown} <= 0`);
  }
  return failures;
}

function promotionFailuresOf(input: DecisionInput): string[] {
  return [
    ...evidenceFailuresOf(input),
    ...profitabilityFailuresOf(input),
    ...riskFailuresOf(input),
  ];
}

function demotionReasonsOf(input: DecisionInput): string[] {
  const { row, meanPnlCiUsd, policy } = input;
  const reasons: string[] = [];
  if (meanPnlCiUsd !== null && meanPnlCiUsd.upper < 0) {
    reasons.push(`mean PnL 95% CI upper ${meanPnlCiUsd.upper.toFixed(2)} < 0`);
  }
  if (row.maxDrawdownPct !== null && row.maxDrawdownPct > policy.demotion.maxDrawdownPct) {
    reasons.push(
      `max drawdown ${row.maxDrawdownPct.toFixed(1)}% > ${policy.demotion.maxDrawdownPct}%`,
    );
  }
  return reasons;
}

function decideVenue(input: DecisionInput): DecisionOutcome {
  if (input.priced < input.policy.evidence.minPricedClosesForVerdict) {
    return {
      decision: "insufficient-evidence",
      reasons: [
        `${input.priced} priced close(s); no call below ${input.policy.evidence.minPricedClosesForVerdict}`,
      ],
    };
  }
  if (promotionFailuresOf(input).length === 0) {
    return { decision: "promote", reasons: ["all promotion thresholds met"] };
  }
  const demotionReasons = demotionReasonsOf(input);
  if (demotionReasons.length > 0) return { decision: "demote", reasons: demotionReasons };
  return { decision: "hold", reasons: promotionFailuresOf(input) };
}

function closesToPositiveMeanCi(
  row: VenueScorecardReportRow,
  meanPnlUsd: number | null,
): number | null {
  if (meanPnlUsd === null || meanPnlUsd <= 0) return null;
  if (row.pnlStdDevUsd === null || row.priced < 2) return null;
  if (row.pnlStdDevUsd === 0) return 0;
  let needed = row.priced;
  while (needed < row.priced + 10_000) {
    const margin = tCritical95(needed - 1) * (row.pnlStdDevUsd / Math.sqrt(needed));
    if (meanPnlUsd > margin) return needed - row.priced;
    needed += 1;
  }
  return null;
}

function equalWeights(
  allVenues: ReadonlyArray<VenueId>,
  weightedVenues: ReadonlySet<VenueId>,
): ReadonlyArray<VenueWeightShare> {
  const total = weightedVenues.size;
  if (total === 0) return allVenues.map((venue) => ({ venue, weightPct: 0 }));
  const rawShare = 100 / total;
  const share = Math.round(rawShare * 100) / 100;
  let assigned = 0;
  let assignedCount = 0;
  return allVenues.map((venue) => {
    if (!weightedVenues.has(venue)) return { venue, weightPct: 0 };
    assignedCount += 1;
    if (assignedCount === total) {
      return { venue, weightPct: Math.round((100 - assigned) * 100) / 100 };
    }
    assigned += share;
    return { venue, weightPct: share };
  });
}

const VENUE_ALLOCATION_NOTE =
  "read-only evidence only: this plan changes no strategy knob, sizing rule or server config; the proposed policy is default-off and its paper A/B arms are inert until a venue clears every promotion threshold; arms cover the four paper books only (an offline DAMM v2 recorder row is evidence, never allocated); wilsonWinRatePct is the 95% Wilson score interval over priced closes; meanPnlCiUsd is the 95% Student-t interval over the priced closes' realized PnL using their sample standard deviation; observationDays spans the first to last priced close and unpriced closes never extend it or fill a missing value; closesToPositiveMeanCi solves the same Student-t bound and is null when the mean is not positive";

/** Whole-day observation window, conservatively floored (unknown reads 0). */
function wholeDaysOf(observationDays: number | null): number {
  if (observationDays === null || !Number.isFinite(observationDays) || observationDays <= 0) {
    return 0;
  }
  const days = Math.floor(observationDays);
  return Number.isSafeInteger(days) ? days : Number.MAX_SAFE_INTEGER;
}

/**
 * Host fixed-point projection of the net-EV lower confidence bound into
 * integer basis points: one bps is `1e-4` of the scorecard's USD unit. The
 * promotion gate consumes only the sign; the magnitude is preserved for
 * TS/Lean/Blood parity. Flooring keeps a positive bound from rounding up.
 */
function lcbNetEvBpsOf(interval: NumericInterval | null): number {
  if (interval === null || !Number.isFinite(interval.lower)) return 0;
  const scaled = Math.floor(interval.lower * 10_000);
  if (Number.isSafeInteger(scaled)) return scaled;
  return interval.lower > 0 ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER;
}

function venueRouterBlockOf(
  assessments: ReadonlyArray<VenueAllocationAssessment>,
  policy: VenueAllocationPolicy,
): VenueRouterBlock {
  const venues = assessments
    .filter((assessment) => ALLOCATED_VENUES.has(assessment.venue))
    .map((assessment) => ({
      venue: assessment.venue,
      enabled: policy.enabled,
      closedCount: assessment.pricedCloses,
      windowDays: wholeDaysOf(assessment.observationDays),
      lcbNetEvBps: lcbNetEvBpsOf(assessment.meanPnlCiUsd),
      maxWeightBps: policy.allocation.maxVenueWeightBps,
    }));
  const routes = routeVenueAllocation({
    minCloses: policy.evidence.minPricedClosesForPromotion,
    minWindowDays: policy.evidence.minObservationDaysForPromotion,
    venues,
  });
  return {
    mode: "paper-router-diagnostic",
    enabled: policy.enabled,
    applied: false,
    minCloses: policy.evidence.minPricedClosesForPromotion,
    minWindowDays: policy.evidence.minObservationDaysForPromotion,
    totalWeightBps: routes.reduce((total, route) => total + route.weightBps, 0),
    routes,
  };
}

function routesAgree(
  left: ReadonlyArray<VenueRouterRoute>,
  right: ReadonlyArray<VenueRouterRoute>,
): boolean {
  if (left.length !== right.length) return false;
  return left.every((route, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      route.venue === other.venue &&
      route.promoted === other.promoted &&
      route.weightBps === other.weightBps
    );
  });
}

/**
 * Evaluate every venue in a venue scorecard report against the proposed
 * default-off policy. Pure and read-only: same report and policy give the same
 * plan.
 */
export function evaluateVenueAllocation(
  report: VenueScorecardReport,
  policy: VenueAllocationPolicy = VENUE_ALLOCATION_POLICY,
): VenueAllocationPlan {
  const assessments: VenueAllocationAssessment[] = report.venues.map((row) => {
    const priced = row.priced;
    const unpriced = Math.max(0, row.closes - row.priced);
    const unpricedSharePct = row.closes > 0 ? (unpriced / row.closes) * 100 : null;
    const observationDays = observationDaysOf(row);
    const meanPnlCiUsd = meanPnlIntervalUsd(row);
    const meanPnlUsd = row.netPnlUsd === null || priced <= 0 ? null : row.netPnlUsd / priced;
    const outcome = decideVenue({
      row,
      priced,
      unpricedSharePct,
      observationDays,
      meanPnlCiUsd,
      policy,
    });
    return {
      venue: row.venue,
      label: row.label,
      pricedCloses: priced,
      unpricedCloses: unpriced,
      unpricedSharePct,
      observationDays,
      evidenceGrade: evidenceGradeOf(priced, policy),
      winRatePct: row.winRatePct,
      wilsonWinRatePct: wilsonIntervalPct(row.wins, priced),
      meanPnlUsd,
      meanPnlCiUsd,
      profitFactor: row.profitFactor,
      profitFactorUnbounded: row.profitFactorUnbounded,
      maxDrawdownPct: row.maxDrawdownPct,
      decision: outcome.decision,
      reasons: outcome.reasons,
      closesToPositiveMeanCi: closesToPositiveMeanCi(row, meanPnlUsd),
    };
  });

  const allVenues = assessments
    .map((assessment) => assessment.venue)
    .filter((venue) => ALLOCATED_VENUES.has(venue));
  const allVenueSet = new Set<VenueId>(allVenues);
  const controlWeights = equalWeights(allVenues, allVenueSet);
  const promoted = new Set<VenueId>(
    assessments
      .filter(
        (assessment) => assessment.decision === "promote" && ALLOCATED_VENUES.has(assessment.venue),
      )
      .map((assessment) => assessment.venue),
  );
  const treatmentIsNoOp = promoted.size === 0;
  const treatmentWeights = treatmentIsNoOp ? controlWeights : equalWeights(allVenues, promoted);

  return {
    generatedAt: report.generatedAt,
    dbPath: report.dbPath,
    policyEnabled: policy.enabled,
    policy,
    venues: assessments,
    arms: { controlWeights, treatmentWeights, treatmentIsNoOp },
    router: venueRouterBlockOf(assessments, policy),
    note: VENUE_ALLOCATION_NOTE,
  };
}

/**
 * Kernel-verified plan for the opt-in read-only router seam
 * (`PRISM_BLOOD_VENUE_ROUTER=shadow|primary`). The base plan is always the
 * unchanged TypeScript evaluation; the Blood leg recomputes the router block
 * and is compared against the oracle on every call.
 *
 * - `shadow` keeps the oracle routes and only reports the Blood verdict.
 * - `primary` adopts the Blood routes when the kernel answered, and the
 *   oracle routes otherwise.
 *
 * The router block is diagnostic (`applied: false`): nothing in the engine
 * reads it, so neither mode can change a live or paper decision.
 */
export async function evaluateVenueAllocationWithRouterKernel(
  report: VenueScorecardReport,
  policy: VenueAllocationPolicy = VENUE_ALLOCATION_POLICY,
  options: VenueRouterSeamOptions,
): Promise<VenueAllocationKernelPlan> {
  const plan = evaluateVenueAllocation(report, policy);
  const result = await routeVenueAllocationKernel(
    {
      minCloses: plan.router.minCloses,
      minWindowDays: plan.router.minWindowDays,
      venues: plan.router.routes,
    },
    options,
  );
  const agreedWithOracle = routesAgree(result.routes, plan.router.routes);
  if (!agreedWithOracle) {
    logger.warn(
      "[venue-allocation-router] Blood routes disagree with the TypeScript oracle — keeping the oracle routes",
    );
  }
  const adopt = options.mode === "primary" && result.source === "blood" && agreedWithOracle;
  const router = adopt
    ? {
        ...plan.router,
        routes: result.routes,
        totalWeightBps: result.routes.reduce((total, route) => total + route.weightBps, 0),
      }
    : plan.router;
  return {
    ...plan,
    router,
    routerKernel: { mode: options.mode, source: result.source, agreedWithOracle },
  };
}
