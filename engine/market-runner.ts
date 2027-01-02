/** Market-runner lane: high-yield rotation for the market scan.
 *
 * A market-scan pool whose MEASURED (datapi) fee APR clears the runner floor
 * enters with the LAUNCH posture (time-boxed, dip-anchored, scale-in) instead
 * of the flat normal posture — the engine holds HIGH-YIELD pools rather than
 * flat majors. The rotation exits the lowest-APR held position when the
 * portfolio is full and a much hotter runner is available.
 *
 * Pure module (like market-gate.ts / launch-gate.ts): no Effect services,
 * deterministic tests.
 */

import { launchEntrySizeUsd } from "./launch-position.js";
import { runnerNetAprPct } from "./fee-capture.js";

export const DEFAULT_RUNNER_MIN_FEE_APR = 500;
export const DEFAULT_ROTATION_APR_MULT = 5;
const DEFAULT_ROTATION_ARM_TTL_MS = 1_800_000;
export const MAX_RUNNER_CONFIRM_CYCLES = 4;
/** Default runner drift floor: matches the normal-lane drift-gate default
 *  (MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS = -8). A runner below this floor is a
 *  sustained decliner, not a dip. */
export const DEFAULT_RUNNER_MIN_DRIFT_BINS = -8;

/** Maximum age accepted across the retained APR confirmation window. */
export function runnerObservationMaxGapMs(
  printIntervalMs: number,
  cycleJitterMs: number,
  confirmCycles: number,
): number {
  const interval = Number.isFinite(printIntervalMs) ? Math.max(0, printIntervalMs) : 0;
  const jitter = Number.isFinite(cycleJitterMs) ? Math.max(0, cycleJitterMs) : 0;
  const observationCount = Number.isFinite(confirmCycles)
    ? Math.max(1, Math.ceil(confirmCycles))
    : 1;
  return (observationCount - 1) * (interval + jitter);
}

/** A scanned pool is a RUNNER when the lane is enabled, the pool is in the
 * admitted scan set, its fees are MEASURED (datapi — modeled gecko /
 * heuristic fees never classify, same measured-only exclusion as paper fee
 * accrual), and its fee APR clears the runner floor. The drift floor keeps the
 * dip-ladder honest: a runner whose net active-bin drift sits BELOW
 * `runnerMinDriftBins` is a sustained decliner, not a shakeout — it is never
 * admitted to the runner lane even when its APR is enormous. It is not
 * classified, so the generic `[drift-gate]` judges it on the normal lane (the
 * `[runner-drift-gate]` attribution row only fires when that gate rejects it
 * too). Unknown drift (no bin history) fails OPEN — it cannot prove a decline,
 * so admission is not blocked on a cold start.
 *
 * Admission scope (`admittedPools`): the caller supplies every pool admitted
 * to the scan cycle via a managed path — watchlist, market top-K, eligible
 * autonomous candidates, or the launch radar (the same set the ENTER
 * unmanaged-pool guard accepts). Membership stays REQUIRED: a merely-held
 * or fallen-angel-only pool never classifies. Gating on the bare market
 * top-K evaluated equally-hot watchlist/autonomous pools on the normal lane,
 * where the [ta-gate] damper blocked them forever and the launch dispatch
 * never ran (field: PUNCH/SOL, measured APR ~8600%, [ta-gate] 161x). */
function passesRunnerDriftFloor(
  netDriftBins: number | null | undefined,
  runnerMinDriftBins: number | undefined,
): boolean {
  if (netDriftBins === undefined) return true;
  if (netDriftBins === null) return true;
  if (!Number.isFinite(netDriftBins)) return true;
  return netDriftBins >= (runnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS);
}

interface MarketRunnerAprParams {
  readonly enabled: boolean;
  readonly admittedPools: ReadonlySet<string>;
  readonly poolAddress: string;
  readonly statsSource: string | undefined;
  readonly feeAprPct: number;
  readonly runnerMinFeeApr: number | undefined;
}

/** APR/admission qualification ignoring the drift floor. Used by the
 *  [runner-drift-gate] so a known-decliner runner is rejected with its own
 *  attributable audit row instead of being silently demoted to the normal
 *  lane — the fall-through happens only when that lane's own drift gate
 *  admits the pool. */
export function isMarketRunnerAprQualified(params: MarketRunnerAprParams): boolean {
  if (!params.enabled) return false;
  if (!params.admittedPools.has(params.poolAddress)) return false;
  if (params.statsSource !== "datapi") return false;
  if (!Number.isFinite(params.feeAprPct) || params.feeAprPct <= 0) return false;
  if (params.feeAprPct < (params.runnerMinFeeApr ?? DEFAULT_RUNNER_MIN_FEE_APR)) return false;
  return true;
}

export function isMarketRunnerPool(
  params: MarketRunnerAprParams & {
    /** Net active-bin drift over the recent-bin window, or null when unknown. */
    netDriftBins?: number | null;
    runnerMinDriftBins?: number | undefined;
  },
): boolean {
  if (!isMarketRunnerAprQualified(params)) return false;
  if (!passesRunnerDriftFloor(params.netDriftBins, params.runnerMinDriftBins)) return false;
  return true;
}

/** Runner drift gate verdict (true = reject).
 *
 * The gate adjudicates only what NO lane would admit: an APR-qualified runner
 * candidate whose net drift is below the runner floor AND below the normal
 * drift gate (`MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS`), or a cold-start runner
 * with a known ~24h falling-knife drop.
 *
 * Demotion is deliberate. The runner floor is part of runner CLASSIFICATION
 * (`isMarketRunnerPool`), so a pool below it is not a runner and the generic
 * `[drift-gate]` judges it on the normal lane. Rejecting it here too would let
 * a runner-only floor override an operator who deliberately loosened the
 * normal gate (floor −8 vs normal −20 at −12 drift): the pool is denied the
 * runner posture either way, and the normal lane then admits or rejects it on
 * its own floor — the pre-runner-gate fall-through, preserved. A candidate
 * inside the runner floor is a runner; the (possibly stricter) normal floor
 * never applies to it. Unknown/NaN drift fails OPEN — it cannot prove a
 * decline (`knownKnife` covers the cold-start falling-knife case). */
export function runnerDriftGateRejects(input: {
  readonly runnerCandidate: boolean;
  readonly netDriftBins: number;
  readonly runnerMinDriftBins?: number | undefined;
  readonly normalMinDriftBins?: number | undefined;
  readonly knownKnife: boolean;
}): boolean {
  if (!input.runnerCandidate) return false;
  if (input.knownKnife) return true;
  const runnerFloor = input.runnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS;
  const normalFloor = input.normalMinDriftBins ?? runnerFloor;
  return input.netDriftBins < runnerFloor && input.netDriftBins < normalFloor;
}

/** Audit/log wording for a fired `[runner-drift-gate]`. The two causes are
 *  different decisions and must never share floor wording: a sustained
 *  decliner sits below BOTH drift floors, while a cold-start falling knife has
 *  no usable bin history at all (`isKnownFallingKnife` only fires when drift is
 *  unknown), so its drift number is not evidence and must not be presented as
 *  a floor breach. */
export interface RunnerDriftRejectionText {
  /** Fragments for the `logger.info` line after the "—". */
  readonly logDetail: string;
  /** Full `[runner-drift-gate]` audit `reasoning`. */
  readonly reasoning: string;
  /** Full `[runner-drift-gate]` audit `riskResult.reason`. */
  readonly riskReason: string;
}

export function runnerDriftRejectionText(input: {
  readonly netDriftBins: number;
  readonly runnerMinDriftBins: number;
  readonly normalMinDriftBins: number;
  readonly knownKnife: boolean;
  readonly knifeReason: string;
}): RunnerDriftRejectionText {
  if (input.knownKnife) {
    return {
      logDetail: `known falling knife (${input.knifeReason} on a non-major pool, bin drift unknown)`,
      reasoning: `[runner-drift-gate] known falling knife — ${input.knifeReason} over ~24h on a non-major pool with no usable bin history — falling through support, no dip entry`,
      riskReason: `[runner-drift-gate] falling knife: ${input.knifeReason}; drift unknown (${input.netDriftBins} not evaluated against the ${input.runnerMinDriftBins}/${input.normalMinDriftBins} floors)`,
    };
  }
  return {
    logDetail: `net drift ${input.netDriftBins} bins below runner floor ${input.runnerMinDriftBins} and normal floor ${input.normalMinDriftBins}`,
    reasoning: `[runner-drift-gate] runner net drift ${input.netDriftBins} bins below both the runner floor (${input.runnerMinDriftBins}) and the normal drift gate (${input.normalMinDriftBins}) — sustained decliner, not a dip`,
    riskReason: `[runner-drift-gate] drift ${input.netDriftBins} < ${input.runnerMinDriftBins} (runner) and < ${input.normalMinDriftBins} (normal)`,
  };
}

interface HeldPositionApr {
  /** Stable position identity; pool address is not unique with multi-position pools. */
  readonly positionId: string;
  readonly poolAddress: string;
  readonly feeAprPct: number;
  /** Pool TVL at the last evaluation — the net-fee capture model needs it to
   * estimate the position's share of fees (small entries on deep pools
   * capture a fraction of the headline APR). */
  readonly tvlUsd: number;
}

/** Rotation-target eligibility filters (all optional; absent = no filter). */
interface RotationTargetFilter {
  /** Economic-exit maturity gate (MIN_YIELD_EXIT_AGE_MS, default 12h): a held
   *  position younger than this is never a rotation target. Rotation is the
   *  same economic-exit class as the yield-regression exit — it must not
   *  churn a minutes-old entry (2026-08-21 field incident: a $20 position
   *  entered at 14:32 was rotation-exited at 14:37 for −$0.01). Only
   *  capital-protection exits stay age-free. */
  readonly minAgeMs?: number | undefined;
  /** Clock override for tests. */
  readonly nowMs?: number | undefined;
  /**
   * Optional per-position selection score. When supplied, the lowest finite
   * non-negative score is selected while the returned `feeAprPct` carries
   * that score. The program uses this for net APR; the legacy fallback uses
   * the pool APR.
   */
  readonly selectionScoreByPositionId?: ReadonlyMap<string, number> | undefined;
}

function resolveRotationNowMs(nowMs: number | undefined): number {
  return nowMs === undefined ? Date.now() : nowMs;
}

function rotationPositionSkipped(
  poolAddress: string,
  openedAt: number | undefined,
  excludePoolAddress: string | undefined,
  nowMs: number,
  minAgeMs: number | undefined,
): boolean {
  if (poolAddress === excludePoolAddress) return true;
  if (minAgeMs === undefined) return false;
  if (minAgeMs <= 0) return false;
  return nowMs - (openedAt ?? 0) < minAgeMs;
}

function rotationCandidateApr(feeAprPct: number | undefined): number | null {
  if (feeAprPct === undefined || !Number.isFinite(feeAprPct) || feeAprPct < 0) return null;
  return feeAprPct;
}

function selectedRotationApr(
  grossApr: number,
  positionId: string,
  selectionScores: ReadonlyMap<string, number> | undefined,
): number | null {
  if (selectionScores === undefined) return grossApr;
  const selected = selectionScores.get(positionId);
  return selected !== undefined && Number.isFinite(selected) && selected >= 0 ? selected : null;
}

function rotationCandidateForPosition(
  pos: {
    readonly positionId: string;
    readonly poolAddress: string;
    readonly openedAt?: number;
  },
  poolAprByAddress: ReadonlyMap<
    string,
    { feeAprPct: number; tvlUsd: number; measured?: boolean | undefined }
  >,
  excludePoolAddress: string | undefined,
  nowMs: number,
  minAgeMs: number | undefined,
  selectionScores: ReadonlyMap<string, number> | undefined,
): HeldPositionApr | null {
  if (rotationPositionSkipped(pos.poolAddress, pos.openedAt, excludePoolAddress, nowMs, minAgeMs)) {
    return null;
  }
  const entry = poolAprByAddress.get(pos.poolAddress);
  if (entry === undefined || entry.measured === false) return null;
  const grossApr = rotationCandidateApr(entry.feeAprPct);
  if (grossApr === null) return null;
  const apr = selectedRotationApr(grossApr, pos.positionId, selectionScores);
  if (apr === null) return null;
  return {
    positionId: pos.positionId,
    poolAddress: pos.poolAddress,
    feeAprPct: apr,
    tvlUsd: entry.tvlUsd,
  };
}

function isLowerRotationApr(candidate: HeldPositionApr, worst: HeldPositionApr | null): boolean {
  return worst === null || candidate.feeAprPct < worst.feeAprPct;
}

/** The lowest eligible rotation score, or null when no measured APR exists.
 * Unmeasured map entries are ignored when callers mark them explicitly; test
 * fixtures without `measured` retain the pure helper's pool-APR behavior. */
export function lowestAprHeldPosition(
  positions: Iterable<{
    readonly positionId: string;
    readonly poolAddress: string;
    readonly openedAt?: number;
  }>,
  poolAprByAddress: ReadonlyMap<
    string,
    { feeAprPct: number; tvlUsd: number; measured?: boolean | undefined }
  >,
  excludePoolAddress?: string,
  filter?: RotationTargetFilter,
): HeldPositionApr | null {
  const nowMs = resolveRotationNowMs(filter?.nowMs);
  const minAgeMs = filter?.minAgeMs;
  const selectionScores = filter?.selectionScoreByPositionId;
  let worst: HeldPositionApr | null = null;
  for (const pos of positions) {
    const candidate = rotationCandidateForPosition(
      pos,
      poolAprByAddress,
      excludePoolAddress,
      nowMs,
      minAgeMs,
      selectionScores,
    );
    if (candidate !== null && isLowerRotationApr(candidate, worst)) {
      worst = candidate;
    }
  }
  return worst;
}

/** Candidate APR must be positive-finite: a non-positive runner never rotates. */
function isPositiveFiniteApr(apr: number): boolean {
  return Number.isFinite(apr) && apr > 0;
}

/** Held APR must be non-negative-finite: a flat 0% major is a valid rotation baseline. */
function isNonNegativeFiniteApr(apr: number): boolean {
  return Number.isFinite(apr) && apr >= 0;
}

/** Rotation multiplier must be finite and at least 1 (below 1 would rotate into worse pools). */
function isValidRotationMultiplier(multiplier: number): boolean {
  return Number.isFinite(multiplier) && multiplier >= 1;
}

/**
 * Actual runner size dispatchLaunchEnter can open: launch sizing
 * (min(maxSize, 0.5×wallet, 0.005×TVL)) capped by the pool's per-pool
 * allocation headroom. Rotation net-APR comparisons must use this size —
 * the configured max size overstates capture share and understates the
 * fixed harvest cost when wallet/TVL/allocation shrink the real entry.
 */
export function resolveRotationRunnerSizeUsd(input: {
  readonly walletBalanceUsd: number;
  readonly poolTvlUsd: number;
  readonly maxSizeUsd: number | undefined;
  readonly portfolioValueUsd: number;
  readonly poolExposureUsd: number;
  readonly maxPerPoolAllocationPct: number | undefined;
  readonly walletFraction?: number | undefined;
  readonly tvlFraction?: number | undefined;
}): number {
  const rawSizeUsd = launchEntrySizeUsd({
    walletUsd: input.walletBalanceUsd,
    poolTvlUsd: input.poolTvlUsd,
    maxSizeUsd: input.maxSizeUsd ?? 100,
    walletFraction: input.walletFraction,
    tvlFraction: input.tvlFraction,
  });
  if (!(rawSizeUsd > 0)) return 0;
  const pct = input.maxPerPoolAllocationPct ?? 0.4;
  const headroomUsd = Math.max(input.portfolioValueUsd * pct - input.poolExposureUsd, 0);
  return Math.min(rawSizeUsd, headroomUsd);
}

/** Rotation fires when the candidate runner's APR >= the worst held APR times
 * the configured multiplier — a 5,000% runner vs a flat 25% major clears it;
 * a 30% marginal pool does not. */
export function shouldRotate(
  candidateAprPct: number,
  worst: HeldPositionApr | null,
  aprMult?: number,
): boolean {
  if (!worst) return false;
  if (!isPositiveFiniteApr(candidateAprPct)) return false;
  if (!isNonNegativeFiniteApr(worst.feeAprPct)) return false;
  const multiplier = aprMult ?? DEFAULT_ROTATION_APR_MULT;
  if (!isValidRotationMultiplier(multiplier)) return false;
  return candidateAprPct > worst.feeAprPct && candidateAprPct >= worst.feeAprPct * multiplier;
}

/** One recorded fee-APR print in a pool's confirmation ring. */
export interface RunnerAprObservation {
  readonly at: number;
  readonly apr: number;
}

export interface RunnerAprAppendResult {
  readonly ring: RunnerAprObservation[];
  readonly appended: boolean;
  /** Timestamp recorded for the head. */
  readonly at: number;
  /** True when a clock reading at or behind the head forced the ring to
   *  restart from this print (see below). */
  readonly resetOnClockBackstep: boolean;
}

/**
 * Appends this cycle's APR print to a pool's newest-first confirmation ring.
 *
 * Two kinds of print reach this ring and their identities differ:
 *
 * - a universe print carries its own `observedAtMs` (`identityAt`), so the SAME
 *   print served across cycles — or an older detail print arriving late — must
 *   be refused: appending it again would fake the persistence the ring exists
 *   to measure.
 * - a fresh detail print has NO identity (`identityAt` null); it is a distinct
 *   observation by construction and must always be recorded, even when a
 *   corrected/earlier system clock puts its reading at or behind the persisted
 *   head. A reading at or behind the head means the clock moved BACKWARDS, so
 *   the real time since those older prints is unmeasurable: their continuity
 *   with this print cannot be shown. The ring therefore restarts from this
 *   print (streak 1) instead of stamping it past the head — a monotonic stamp
 *   would turn an unknown gap into a 1 ms one and let one fresh print chain
 *   onto a stale history, which is exactly the single-cycle spike the ring
 *   exists to refuse.
 *
 * The ring keeps at most `maxEntries` prints.
 */
export function appendRunnerAprObservation(input: {
  readonly ring: ReadonlyArray<RunnerAprObservation>;
  /** Clock reading for a print with no identity of its own. */
  readonly at: number;
  /** The print's own observed timestamp when the source publishes one. */
  readonly identityAt?: number | null;
  readonly apr: number;
  readonly maxEntries: number;
}): RunnerAprAppendResult {
  const identityAt = input.identityAt ?? null;
  if (identityAt !== null && input.ring.some((observation) => observation.at >= identityAt)) {
    return { ring: [...input.ring], appended: false, at: input.at, resetOnClockBackstep: false };
  }
  const head = input.ring[0];
  const backstep = identityAt === null && head !== undefined && input.at <= head.at;
  if (backstep) {
    return {
      ring: [{ at: input.at, apr: input.apr }],
      appended: true,
      at: input.at,
      resetOnClockBackstep: true,
    };
  }
  const at = identityAt ?? input.at;
  const bound = Number.isFinite(input.maxEntries) ? Math.max(1, Math.floor(input.maxEntries)) : 1;
  return {
    ring: [{ at, apr: input.apr }, ...input.ring].slice(0, bound),
    appended: true,
    at,
    resetOnClockBackstep: false,
  };
}

/** Trailing consecutive above-floor APR observations (newest-first). Breaks
 * on the first below-floor OR stale (> maxGapMs old) observation — two
 * cycles three days apart are not "consecutive". This is the persistence
 * gate behind runner admission and rotation: a single-cycle fee spike must
 * never qualify a pool (rule: require fee production across consecutive
 * observations). */
export function consecutiveAboveFloorObservations(
  observations: ReadonlyArray<{ at: number; apr: number }>,
  floorApr: number,
  now: number,
  maxGapMs: number,
): number {
  let count = 0;
  for (const o of observations) {
    if (now - o.at > maxGapMs) break;
    if (o.apr < floorApr) break;
    count += 1;
  }
  return count;
}

/** G2 rotation-arm metadata written beside a cross-pool rotation EXIT. */
interface RotationArmMetadata {
  readonly runner: string;
  readonly at: number;
  /** "normal" = normal-lane challenger rotation; absent = legacy runner arm. */
  readonly kind?: "runner" | "normal";
  /** Required challenger net APR (normal arms); recomputed at EXIT execution. */
  readonly requiredNetAprPct?: number;
  readonly challengerSizeUsd?: number;
  /** Active-bin capture share captured when the arm was written (measured or
   *  capped fallback); absent on legacy arms → flat size/TVL fallback. */
  readonly shareEstimate?: number;
  readonly harvestCostUsd?: number;
  readonly conversionCostPct?: number;
  /** Empirical/realized time-in-range fraction captured when the arm was written. */
  readonly timeInRangePct?: number | undefined;
}

/** Minimal dependency surface for the rotation-arm validity check. */
interface RotationArmValidityInput {
  readonly raw: string;
  readonly nowMs: number;
  readonly armTtlMs?: number | undefined;
  readonly poolAprByAddress?:
    | ReadonlyMap<
        string,
        { feeAprPct: number; tvlUsd?: number | undefined; measured?: boolean | undefined }
      >
    | undefined;
  readonly runnerMinFeeApr?: number | undefined;
}

function parseRotationArm(raw: string): RotationArmMetadata | null {
  try {
    // SAFETY: Rotation metadata is written by the engine; primitive fields are checked before use.
    const arm = JSON.parse(raw) as RotationArmMetadata;
    if (
      Object.prototype.toString.call(arm.runner) !== "[object String]" ||
      !Number.isFinite(arm.at)
    ) {
      return null;
    }
    if (arm.kind !== undefined && arm.kind !== "runner" && arm.kind !== "normal") return null;
    return arm;
  } catch {
    return null;
  }
}

function rotationArmTimeInRangeOk(arm: RotationArmMetadata): boolean {
  return (
    arm.timeInRangePct === undefined ||
    (Number.isFinite(arm.timeInRangePct) && arm.timeInRangePct > 0)
  );
}

/** True when `armAt` sits in (nowMs - ttlMs, nowMs]: an arm stamped in the
 *  future (clock rollback or hand-edited metadata) is NOT fresh — a negative
 *  age must never extend the TTL indefinitely. */
function isFreshRotationArm(armAt: number, nowMs: number, armTtlMs: number | undefined): boolean {
  if (!Number.isFinite(armAt) || !Number.isFinite(nowMs)) return false;
  const ttlMs = armTtlMs ?? DEFAULT_ROTATION_ARM_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
  const ageMs = nowMs - armAt;
  return ageMs >= 0 && ageMs < ttlMs;
}

function rotationArmPassesRunnerGate(
  arm: RotationArmMetadata,
  input: RotationArmValidityInput,
  armFresh: boolean,
): boolean {
  const runnerStats = input.poolAprByAddress?.get(arm.runner);
  const runnerApr = runnerStats?.feeAprPct ?? 0;
  return (
    armFresh &&
    runnerStats?.measured !== false &&
    runnerApr >= (input.runnerMinFeeApr ?? 500) &&
    rotationArmTimeInRangeOk(arm)
  );
}

interface NormalArmFields {
  readonly requiredNetAprPct: number;
  readonly challengerSizeUsd: number;
  readonly shareEstimate: number;
  readonly harvestCostUsd: number;
  readonly conversionCostPct: number;
  readonly tvlUsd: number;
  readonly timeInRangePct: number;
}

function finiteOptional(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) ? value : null;
}

function positiveOptional(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}

function normalArmTimeInRangePct(value: number | undefined): number | null {
  if (value === undefined) return null;
  if (!Number.isFinite(value)) return null;
  if (value <= 0) return null;
  if (value > 1) return null;
  return value;
}

function resolveNormalArmFields(
  arm: RotationArmMetadata,
  challengerStats:
    | { feeAprPct: number; tvlUsd?: number | undefined; measured?: boolean | undefined }
    | undefined,
): NormalArmFields | null {
  const requiredNetAprPct = finiteOptional(arm.requiredNetAprPct);
  const challengerSizeUsd = positiveOptional(arm.challengerSizeUsd);
  const shareEstimate = positiveOptional(arm.shareEstimate);
  const harvestCostUsd = finiteOptional(arm.harvestCostUsd);
  const conversionCostPct = finiteOptional(arm.conversionCostPct);
  const tvlUsd = positiveOptional(challengerStats?.tvlUsd);
  const timeInRangePct = normalArmTimeInRangePct(arm.timeInRangePct);
  if (requiredNetAprPct === null) return null;
  if (challengerSizeUsd === null) return null;
  if (harvestCostUsd === null) return null;
  if (conversionCostPct === null) return null;
  if (tvlUsd === null) return null;
  if (timeInRangePct === null) return null;
  return {
    requiredNetAprPct,
    challengerSizeUsd,
    shareEstimate: shareEstimate ?? Math.min(challengerSizeUsd / tvlUsd, 1),
    harvestCostUsd,
    conversionCostPct,
    tvlUsd,
    timeInRangePct,
  };
}

function normalRotationArmIsValid(
  arm: RotationArmMetadata,
  challengerStats:
    | { feeAprPct: number; tvlUsd?: number | undefined; measured?: boolean | undefined }
    | undefined,
  challengerApr: number,
  armFresh: boolean,
): boolean {
  if (!armFresh || challengerStats?.measured === false) return false;
  const fields = resolveNormalArmFields(arm, challengerStats);
  if (fields === null) return false;
  const netApr = runnerNetAprPct({
    grossAprPct: challengerApr,
    poolTvlUsd: fields.tvlUsd,
    shareEstimate: fields.shareEstimate,
    harvestCostUsd: fields.harvestCostUsd,
    conversionCostPct: fields.conversionCostPct,
    positionSizeUsd: fields.challengerSizeUsd,
    timeInRangePct: fields.timeInRangePct,
  });
  return Number.isFinite(netApr) && netApr >= fields.requiredNetAprPct;
}

/**
 * G2 rotation-arm validity: the incumbent EXIT executes only while its arm is
 * fresh AND the challenger still qualifies. Runner arms require measured APR
 * at/above the floor plus positive captured time-in-range; normal arms
 * recompute the challenger NET APR with the persisted real in-range fraction
 * and compare against the arm's required net APR.
 */
export function isRotationArmValid(input: RotationArmValidityInput): boolean {
  const arm = parseRotationArm(input.raw);
  if (arm === null) return false;
  const armFresh = isFreshRotationArm(arm.at, input.nowMs, input.armTtlMs);
  if (arm.kind !== "normal") {
    return rotationArmPassesRunnerGate(arm, input, armFresh);
  }
  const challengerStats = input.poolAprByAddress?.get(arm.runner);
  const challengerApr = challengerStats?.feeAprPct ?? 0;
  return normalRotationArmIsValid(arm, challengerStats, challengerApr, armFresh);
}
