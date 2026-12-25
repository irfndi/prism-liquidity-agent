/**
 * System One shadow consult: verdict fetch, heuristic comparison, batch queue,
 * budget hydration and verdict persistence. Shadow-only by contract — nothing
 * here makes an ENTER/EXIT decision; it annotates and (opt-in) halves a paper
 * entry.
 */

import { type AppConfig } from "../config-service.js";
import { ENTRY_SIZE_FLOOR_USD } from "../entry-sizing.js";
import { type DbApi, type MeteoraPoolStats } from "../services.js";
import {
  DEFAULT_MAX_NEGATIVE_DRIFT_BINS,
  driftGateRejected,
  recommendStrategy,
} from "../strategy-service.js";
import {
  SYSTEMONE_CONTRACT_VERSION,
  SYSTEMONE_THRESHOLDS,
  selectSystemOneQuestionsForPool,
  type SystemOneJudgments,
  type SystemOnePoolState,
  type SystemOneQuestionId,
  type SystemOneQuestionSelectionOptions,
} from "../systemone-contract.js";
import {
  drainSystemOneLocalSkipPersistEntries,
  hydrateSystemOneBudgetFromRecords,
  hydrateSystemOneVerdictCacheFromRecords,
  parseSystemOneBreakerState,
  parseSystemOneLocalSkips,
  restoreSystemOneBreakerState,
  restoreSystemOneLocalSkips,
  serializeSystemOneBreakerState,
  shouldLogSystemOneFailure,
  SYSTEMONE_BREAKER_STATE_METADATA_KEY,
  systemOneCachedSuccessVerdict,
  systemOneCacheKey,
  systemOneLocalSkipsMetadataKey,
  systemOneStoreVerdict,
  systemOneUtcDay,
  type SystemOneBudgetRecord,
  type SystemOneHydratableVerdictRow,
} from "../systemone-gate.js";
import {
  consultSystemOneJudgments,
  resolveSystemOneTarget,
  type SystemOneBudgetReservationNotice,
  type SystemOneConfigLike,
} from "../systemone-service.js";
import {
  EntryStrategySpec,
  EntryStrategyType,
  hasMeasuredFees,
  hasMeasuredVolume,
  PoolMetrics,
  PoolState,
} from "../types.js";
import { logger } from "./cycle-support.js";
import { Effect } from "effect";

/**
 * Shadow-consult skip predicate: disabled/uncredentialed, pool not
 * ENTER-eligible, pool already exiting, or full book (at MAX_OPEN_POSITIONS
 * no ENTER can execute so the halve cannot fire; fail-open: a same-cycle
 * exit frees a slot AFTER this read — the entering pool then consults
 * fresh, it just pays one call instead of riding a skip).
 */
export function systemOneShadowSkipped(input: {
  readonly ready: boolean;
  readonly entryEligible: boolean;
  readonly poolExitFired: boolean;
  readonly openPositionCount: number;
  readonly maxOpenPositions: number | undefined;
}): boolean {
  if (!input.ready) return true;
  if (!input.entryEligible || input.poolExitFired) return true;
  return input.openPositionCount >= (input.maxOpenPositions ?? 3);
}

/** Owner contract for SystemOne shadow inputs (pool + metrics + drift context). */
export interface SystemOneShadowInputs {
  readonly poolAddress: string;
  readonly pool: PoolState;
  readonly metrics: PoolMetrics;
  readonly volatilityStddev: number;
  readonly netDriftBins: number;
  readonly recentBinCount: number;
  readonly datapiStats?:
    | Pick<
        MeteoraPoolStats,
        | "tokenXVerified"
        | "tokenYVerified"
        | "tokenXFreezeAuthorityDisabled"
        | "tokenYFreezeAuthorityDisabled"
      >
    | null
    | undefined;
  readonly oorState?: string | null | undefined;
  readonly rangeHalfWidthBins?: number | null | undefined;
  readonly cooldownActive?: boolean | undefined;
  readonly recentPoolLossStreak?: number | undefined;
  readonly exitImpactPct?: number | null | undefined;
  readonly poolAgeHours?: number | null | undefined;
  readonly holders?: number | null | undefined;
  /** On-chain freeze authority observed for either leg (null/undefined = unknown). */
  readonly onChainFreezeEnabled?: boolean | null | undefined;
}

// oxlint-disable-next-line complexity -- measured-only state projection with optional safety signals.
export function buildSystemOneShadowState(inputs: SystemOneShadowInputs): SystemOnePoolState {
  const feesMeasured = hasMeasuredFees(inputs.metrics);
  const stats = inputs.datapiStats ?? null;
  const aggregateLegFlag = (
    tokenXFlag: boolean | null | undefined,
    tokenYFlag: boolean | null | undefined,
  ): boolean | null => {
    if (tokenXFlag === false || tokenYFlag === false) return false;
    if (tokenXFlag === true && tokenYFlag === true) return true;
    return null;
  };
  const isVerified =
    stats === null ? null : aggregateLegFlag(stats.tokenXVerified, stats.tokenYVerified);
  const dataApiFreezeDisabled =
    stats === null
      ? null
      : aggregateLegFlag(stats.tokenXFreezeAuthorityDisabled, stats.tokenYFreezeAuthorityDisabled);
  const freezeDisabled =
    inputs.onChainFreezeEnabled === true || dataApiFreezeDisabled === false
      ? false
      : dataApiFreezeDisabled === null && inputs.onChainFreezeEnabled === false
        ? true
        : dataApiFreezeDisabled;
  return {
    poolAddress: inputs.poolAddress,
    tokenXSymbol: inputs.pool.tokenXSymbol,
    tokenYSymbol: inputs.pool.tokenYSymbol,
    tvlUsd: inputs.pool.tvlUsd,
    volume24hUsd: inputs.pool.volume24hUsd,
    // MEASURED-ONLY discipline: modeled/unmeasured fees never leave as facts.
    fees24hUsd: feesMeasured ? inputs.pool.fees24hUsd : null,
    statsSource: inputs.pool.statsSource,
    volumeAuthenticityKnown: hasMeasuredVolume(inputs.metrics),
    feeIlRatioKnown: feesMeasured,
    binUtilizationKnown: inputs.metrics.binUtilizationKnown,
    feeIlRatio: feesMeasured ? inputs.metrics.feeIlRatio : null,
    volumeAuthenticity: inputs.metrics.volumeAuthenticity,
    binUtilization: inputs.metrics.binUtilization,
    volatilityStddev: inputs.volatilityStddev,
    netDriftBins: inputs.recentBinCount >= 2 ? inputs.netDriftBins : null,
    binStep: inputs.pool.binStep,
    tvlVelocity: inputs.metrics.tvlVelocity,
    feeYieldWindows: inputs.pool.feeYieldWindows ?? null,
    poolAgeHours: inputs.poolAgeHours ?? null,
    holders: inputs.holders ?? null,
    isVerified,
    freezeDisabled,
    recentPoolLossStreak: inputs.recentPoolLossStreak,
    cooldownActive: inputs.cooldownActive === true,
    recentBinCount: inputs.recentBinCount,
    oorState: inputs.oorState ?? null,
    rangeHalfWidthBins: inputs.rangeHalfWidthBins ?? null,
    exitImpactPct: inputs.exitImpactPct ?? null,
  };
}

export function systemOneCacheKeyForPool(input: {
  readonly config: SystemOneConfigLike;
  readonly pool: PoolState;
  readonly metrics: PoolMetrics;
  readonly netDriftBins: number;
  readonly volatilityStddev: number;
  readonly oorState: string | null;
  readonly questionIds: ReadonlyArray<SystemOneQuestionId>;
}): string {
  const target = resolveSystemOneTarget(input.config);
  return systemOneCacheKey({
    provider: target.provider,
    model: target.model,
    contractVersion: SYSTEMONE_CONTRACT_VERSION,
    poolAddress: input.pool.address,
    statsSource: input.pool.statsSource,
    netDriftBins: input.netDriftBins,
    volatilityStddev: input.volatilityStddev,
    binUtilizationKnown: input.metrics.binUtilizationKnown,
    feeIlRatioKnown: hasMeasuredFees(input.metrics),
    volumeAuthenticityKnown: hasMeasuredVolume(input.metrics),
    oorState: input.oorState,
    questionIds: input.questionIds,
  });
}

/** Owner contract for the heuristic side of the shadow comparison. */
interface SystemOneShadowHeuristic {
  readonly deposit: EntryStrategySpec;
  readonly driftReject: boolean;
}

/** Disagreement predicate: deposit mismatch or any risk flag. Thresholds
 *  mirror the replay calibration (toxic>=0.2, stress>=0.23). */
export function systemOneShadowDisagrees(
  judgments: SystemOneJudgments,
  heuristic: SystemOneShadowHeuristic,
): boolean {
  if (judgments.depositPick !== heuristic.deposit) return true;
  if ((judgments.toxicFlowNoul ?? 0) >= SYSTEMONE_THRESHOLDS.toxicFlowDisagree) return true;
  if ((judgments.regimeStressNoul ?? 0) >= SYSTEMONE_THRESHOLDS.regimeStressDisagree) return true;
  return heuristic.driftReject;
}

/** Paper-only soft gate: halve (never veto) on validated stress threshold.
 *  A-tune→B-validate: stress>=0.35 kept PF 3.53 vs base 1.74 on split B.
 *  Fail-open: !ok or null stress never halves. Pure — unit-tested directly. */
export function systemOneStressHalvesSize(
  judgments: Pick<SystemOneJudgments, "ok" | "regimeStressNoul"> | null,
  threshold: number,
): boolean {
  if (judgments === null || judgments.ok !== true) return false;
  const stress = judgments.regimeStressNoul;
  if (stress === null || !Number.isFinite(stress)) return false;
  return stress >= threshold;
}

/** Owner contract for the halve-size inputs (flag + judgments + full size). */
export interface SystemOneStressHalveInput {
  readonly paperTrading: boolean | undefined;
  readonly halveEnabled: boolean | undefined;
  readonly threshold: number;
  readonly judgments: Pick<SystemOneJudgments, "ok" | "regimeStressNoul"> | null;
  readonly fullSizeUsd: number;
  /** Halve floor (micro profiles); defaults to ENTRY_SIZE_FLOOR_USD. */
  readonly minSizeUsd?: number | undefined;
}

/** Owner contract for the halve-size verdict. */
export interface SystemOneStressHalveResult {
  readonly halved: boolean;
  readonly floored: boolean;
  readonly positionSizeUsd: number;
}

/** Halve the full size on stress, floored at the configured dust floor. Pure. */
export function resolveSystemOneStressHalve(
  input: SystemOneStressHalveInput,
): SystemOneStressHalveResult {
  const halved =
    input.paperTrading === true &&
    input.halveEnabled === true &&
    systemOneStressHalvesSize(input.judgments, input.threshold);
  if (!halved) return { halved: false, floored: false, positionSizeUsd: input.fullSizeUsd };
  const halvedRaw = input.fullSizeUsd / 2;
  // Floor follows the profile (micro floors), and never exceeds the full
  // size — a $8 entry must not "halve" UP to a $10 floor.
  const floorUsd = Math.min(input.minSizeUsd ?? ENTRY_SIZE_FLOOR_USD, input.fullSizeUsd);
  const positionSizeUsd = Math.max(halvedRaw, floorUsd);
  return { halved: true, floored: positionSizeUsd !== halvedRaw, positionSizeUsd };
}

/** Owner contract for heuristic builder inputs (drift context + config). */
interface SystemOneShadowHeuristicInputs {
  readonly entryStrategyType: EntryStrategyType;
  readonly volatilityStddev: number;
  readonly volatilityExitStddev: number | undefined;
  readonly volatilityExitPriceBps?: number | undefined;
  readonly binStep?: number | undefined;
  readonly netDriftBins: number;
  readonly maxNegativeDriftBins: number | undefined;
}

export function buildSystemOneShadowHeuristic(
  inputs: SystemOneShadowHeuristicInputs,
): SystemOneShadowHeuristic {
  // Same regime pick as the in-slot tail (see resolveEntryStrategySpec):
  // concrete shape as-is, auto from volatility/trend. Inlined — the tail
  // helper lives inside runScanCycle and is out of reach at module scope.
  const deposit: EntryStrategySpec =
    inputs.entryStrategyType !== "auto"
      ? inputs.entryStrategyType
      : recommendStrategy({
          volatilityStddev: inputs.volatilityStddev,
          highVolThreshold: inputs.volatilityExitStddev,
          volatilityExitPriceBps: inputs.volatilityExitPriceBps,
          legacyVolatilityExitStddev: inputs.volatilityExitStddev,
          binStep: inputs.binStep,
          netDriftBins: inputs.netDriftBins,
        });
  return {
    deposit,
    driftReject: driftGateRejected(
      inputs.netDriftBins,
      inputs.maxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS,
    ),
  };
}

interface SystemOneShadowLogRow {
  readonly feeIlRatio: number;
  readonly volumeAuthenticity: number;
  readonly binUtilization: number;
}

export interface PendingSystemOneConsult {
  readonly poolAddress: string;
  readonly cacheKey: string;
  readonly state: SystemOnePoolState;
  readonly heuristic: SystemOneShadowHeuristic;
  readonly metrics: SystemOneShadowLogRow;
  readonly statsSource: string | null;
  readonly feesMeasured: boolean;
  readonly threshold: number;
}

/**
 * The paper stress halve is the only sizing consumer of a fresh verdict.
 * Deferred batch verdicts arrive after sizing, so a sizing-enabled scan must
 * consult inline per pool to halve the same cycle; shadow-only scans keep the
 * deferred one-call batch.
 */
export function systemOneSizingConsumesFreshVerdicts(config: AppConfig): boolean {
  return config.paperTrading === true && config.systemOneStressHalveEnabled === true;
}

/** Enabled AND credentialed: only this target can make a paid consultation. */
export function systemOneTargetReady(config: AppConfig): boolean {
  return config.systemOneEnabled === true && resolveSystemOneTarget(config).ready;
}

export function createSystemOneBatchQueue(
  poolCount: number,
  sizingEnabled: boolean,
): Map<string, PendingSystemOneConsult> | null {
  if (sizingEnabled || poolCount <= 1) return null;
  return new Map<string, PendingSystemOneConsult>();
}

export function logSystemOneShadowVerdict(
  poolAddress: string,
  judgments: SystemOneJudgments,
  heuristic: SystemOneShadowHeuristic,
  metrics: SystemOneShadowLogRow,
  disagrees: boolean,
): void {
  logger.info("SystemOne shadow judgments", {
    pool: poolAddress,
    depositPick: judgments.depositPick,
    depositConfidence: judgments.depositConfidence,
    // oxlint-disable-next-line anti-slop/no-shape-in-symbol-names -- versioned contract field name.
    depositShapeClearNoul: judgments.depositShapeClearNoul,
    toxicFlowNoul: judgments.toxicFlowNoul,
    recoveryHoldNoul: judgments.recoveryHoldNoul,
    oorMeanRevertNoul: judgments.oorMeanRevertNoul,
    drainRiskNoul: judgments.drainRiskNoul,
    washManipulationNoul: judgments.washManipulationNoul,
    spikeExhaustionNoul: judgments.spikeExhaustionNoul,
    regimeStressNoul: judgments.regimeStressNoul,
    rotationWorthChurnNoul: judgments.rotationWorthChurnNoul,
    tokenLegitAmbiguousNoul: judgments.tokenLegitAmbiguousNoul,
    proposalSanityNoul: judgments.proposalSanityNoul,
    alertSeverity: judgments.alertSeverity,
    heuristic: {
      deposit: heuristic.deposit,
      driftReject: heuristic.driftReject,
      feeIlRatio: metrics.feeIlRatio,
      volumeAuthenticity: metrics.volumeAuthenticity,
      binUtilization: metrics.binUtilization,
    },
    agrees: !disagrees,
  });
}

/** Owner contract for one SystemOne consult's inputs (shadow path + ENTER-slot re-consult share it). */
export interface SystemOneFetchInput {
  readonly poolAddress: string;
  readonly pool: PoolState;
  readonly metrics: PoolMetrics;
  readonly volatilityStddev: number;
  readonly netDriftBins: number;
  readonly recentBinCount: number;
  readonly systemOneConfig: SystemOneConfigLike;
  readonly datapiStats?:
    | Pick<
        MeteoraPoolStats,
        | "tokenXVerified"
        | "tokenYVerified"
        | "tokenXFreezeAuthorityDisabled"
        | "tokenYFreezeAuthorityDisabled"
      >
    | null
    | undefined;
  readonly oorState?: string | null | undefined;
  readonly rangeHalfWidthBins?: number | null | undefined;
  readonly cooldownActive?: boolean | undefined;
  readonly recentPoolLossStreak?: number | undefined;
  readonly exitImpactPct?: number | null | undefined;
  /** On-chain freeze authority observed for either leg (null/undefined = unknown). */
  readonly onChainFreezeEnabled?: boolean | null | undefined;
  /** Optional question selection scope; folded into the cache key. */
  readonly questionOptions?: SystemOneQuestionSelectionOptions | undefined;
  /** Failed refreshes keep an unexpired successful cache entry in place. */
  readonly refreshCachePolicy?: "replace" | "preserve-success" | undefined;
  /** Durable budget-reservation sink (awaited before the paid provider call). */
  readonly reserveBudget?:
    | ((notice: SystemOneBudgetReservationNotice) => void | Promise<void>)
    | undefined;
  readonly releaseBudgetReservation?: ((requestId: string) => void | Promise<void>) | undefined;
}

/**
 * Single SystemOne consult + cache store under the coarse regime key.
 * Transport/response-validation failures return a NON-NULL judgment with
 * `ok: false`; they are negative-cached with a short TTL and never stored as
 * `ok: true`. (`null` is reserved for an Effect-level failure.) A
 * `refreshCachePolicy: "preserve-success"` refresh keeps an unexpired
 * successful cache entry when the refresh fails instead of replacing it with
 * the negative entry. Callers must check `ok`, not only for `null`.
 */
export function fetchSystemOneVerdict(
  input: SystemOneFetchInput,
): Effect.Effect<SystemOneJudgments | null, never> {
  const state = buildSystemOneShadowState({
    poolAddress: input.poolAddress,
    pool: input.pool,
    metrics: input.metrics,
    volatilityStddev: input.volatilityStddev,
    netDriftBins: input.netDriftBins,
    recentBinCount: input.recentBinCount,
    datapiStats: input.datapiStats,
    oorState: input.oorState,
    rangeHalfWidthBins: input.rangeHalfWidthBins,
    cooldownActive: input.cooldownActive,
    recentPoolLossStreak: input.recentPoolLossStreak,
    exitImpactPct: input.exitImpactPct,
    onChainFreezeEnabled: input.onChainFreezeEnabled,
  });
  const questionIds = selectSystemOneQuestionsForPool(state, input.questionOptions);
  const target = resolveSystemOneTarget(input.systemOneConfig);
  const cacheKey = systemOneCacheKeyForPool({
    config: input.systemOneConfig,
    pool: input.pool,
    metrics: input.metrics,
    netDriftBins: input.netDriftBins,
    volatilityStddev: input.volatilityStddev,
    oorState: input.oorState ?? null,
    questionIds,
  });
  return Effect.tryPromise(() =>
    consultSystemOneJudgments(
      state,
      {
        ...input.systemOneConfig,
        systemOneEnabled: true,
      },
      {
        reserveBudget: input.reserveBudget,
        releaseBudgetReservation: input.releaseBudgetReservation,
        questionOptions: input.questionOptions,
      },
    ),
  ).pipe(
    Effect.catch(() => Effect.succeed(null)),
    Effect.map((judgments) => {
      if (judgments === null) return null;
      const cacheTtlMs = input.systemOneConfig.systemOneCacheTtlMs ?? 45 * 60_000;
      const sharedCachePath = input.systemOneConfig.systemOneSharedCachePath;
      if (!judgments.ok) {
        if (
          judgments.providerAttempted === true &&
          shouldLogSystemOneFailure(`fresh:${input.poolAddress}:${judgments.failure ?? "error"}`)
        ) {
          logger.info("SystemOne shadow consult skipped/failed", {
            pool: input.poolAddress,
            provider: target.provider,
            model: target.model,
            failure: judgments.failure ?? "error",
          });
        }
        const preserveSuccess =
          input.refreshCachePolicy === "preserve-success" &&
          systemOneCachedSuccessVerdict(cacheKey, Date.now(), cacheTtlMs, sharedCachePath) !== null;
        if (!preserveSuccess) {
          systemOneStoreVerdict(cacheKey, judgments, Date.now(), sharedCachePath);
        }
        return judgments;
      }
      systemOneStoreVerdict(cacheKey, judgments, Date.now(), sharedCachePath);
      return judgments;
    }),
  );
}

interface SystemOneVerdictPersistInput {
  readonly db: DbApi;
  readonly cycleId: string;
  readonly poolAddress: string;
  readonly statsSource: string | null;
  readonly feesMeasured: boolean;
  readonly fromCache: boolean;
  readonly cacheAgeMs: number | null;
  readonly judgments: SystemOneJudgments;
  readonly halveApplied: boolean;
  readonly threshold: number;
  /** Coarse cache key embedded in judgments_json for startup cache hydration. */
  readonly cacheKey?: string | null | undefined;
}

/** Persist one fresh/cached System One verdict row (fail-open; zero writes when
 *  System One is inactive because callers only reach this with a verdict). */
export function persistSystemOneVerdict(
  input: SystemOneVerdictPersistInput,
  config: SystemOneConfigLike,
): Effect.Effect<number | null, never> {
  const save = input.db.saveSystemOneVerdict;
  if (save === undefined) return Effect.succeed(null);
  // Local breaker/budget/limit refusals never reached the provider: persisting
  // them as failed verdicts bloats the ledger and makes the report's
  // failureRate look like a model outage instead of a local skip. Provider
  // failures (rate_limited/error/timeout/invalid) still persist.
  if (input.judgments.providerAttempted !== true) return Effect.succeed(null);
  const target = resolveSystemOneTarget(config);
  const storedJudgments =
    input.cacheKey !== undefined && input.cacheKey !== null && input.cacheKey !== ""
      ? { ...input.judgments, cacheKey: input.cacheKey }
      : input.judgments;
  return save({
    timestamp: Date.now(),
    cycleId: input.cycleId,
    poolAddress: input.poolAddress,
    positionId: null,
    provider: target.provider,
    model: target.model,
    contractVersion: SYSTEMONE_CONTRACT_VERSION,
    statsSource: input.statsSource,
    feesMeasured: input.feesMeasured,
    fromCache: input.fromCache,
    cacheAgeMs: input.cacheAgeMs,
    judgmentsJson: JSON.stringify(storedJudgments),
    failure: input.judgments.failure,
    estimatedCostUsd: input.judgments.estimatedCostUsd,
    halveApplied: input.halveApplied,
    stressScore: input.judgments.regimeStressNoul,
    threshold: input.threshold,
    providerAttempted: input.judgments.providerAttempted,
    requestId: input.fromCache ? null : (input.judgments.requestId ?? null),
    budgetReservedAtMs: input.fromCache ? null : (input.judgments.budgetReservedAtMs ?? null),
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}

function providerModelKeyFromBreakerMetadataKey(metadataKey: string): string | undefined {
  const prefix = `${SYSTEMONE_BREAKER_STATE_METADATA_KEY}:`;
  if (!metadataKey.startsWith(prefix)) return undefined;
  const suffix = metadataKey.slice(prefix.length);
  return suffix === "" ? undefined : suffix;
}

export function persistSystemOneGateState(
  db: DbApi,
  metadataKey: string = SYSTEMONE_BREAKER_STATE_METADATA_KEY,
  providerModelKey?: string,
): Effect.Effect<void, never> {
  if (db.setMetadata == null) return Effect.void;
  const bucketKey = providerModelKey ?? providerModelKeyFromBreakerMetadataKey(metadataKey);
  return Effect.gen(function* () {
    yield* db
      .setMetadata(metadataKey, serializeSystemOneBreakerState(bucketKey))
      .pipe(Effect.catch(() => Effect.void));
    // Persist local-skip counters accumulated since the last flush so the
    // refusals are visible to `prism status` across process restarts.
    if (db.setMetadata == null) return;
    for (const entry of drainSystemOneLocalSkipPersistEntries()) {
      yield* db.setMetadata(entry.key, entry.value).pipe(Effect.catch(() => Effect.void));
    }
  });
}

/** Provider/model-scoped breaker key: switching providers never inherits an
 *  unrelated provider's cooldown/failure tier. */
export function systemOneBreakerStateKeyForConfig(config: SystemOneConfigLike): string {
  const target = resolveSystemOneTarget(config);
  return `${SYSTEMONE_BREAKER_STATE_METADATA_KEY}:${target.provider}:${target.model}`;
}

export interface SystemOneGateHydration {
  budgetHydrated: boolean;
  breakerRestored: boolean;
  verdictCacheHydrated: boolean;
  /**
   * Breaker metadata key the budget/breaker/local-skip state was hydrated
   * for. A hot provider/model switch changes the key: budget, breaker and
   * local-skip counters must re-hydrate for the new bucket (the verdict
   * cache is provider-scoped by key already and needs no re-hydration).
   */
  hydratedBreakerKey?: string | undefined;
}

export function systemOneGateNeedsHydration(
  state: SystemOneGateHydration,
  breakerMetadataKey?: string,
): boolean {
  if (!state.budgetHydrated || !state.breakerRestored || !state.verdictCacheHydrated) return true;
  return breakerMetadataKey !== undefined && state.hydratedBreakerKey !== breakerMetadataKey;
}

interface SystemOneHydrationRows {
  readonly budgetRecords: ReadonlyArray<SystemOneBudgetRecord>;
  readonly verdictRows: ReadonlyArray<SystemOneHydratableVerdictRow>;
}

/**
 * Read the persisted budget ledger for restart hydration. Durable
 * reservations carry the full paid-call cost and are returned FIRST so a
 * partially written per-pool verdict set can never restore less than was
 * charged. Returns null when either read fails: fail closed (defer paid
 * consultations) instead of undercounting spend.
 */
function readSystemOneBudgetRows(
  db: DbApi,
  sinceMs: number,
): Effect.Effect<SystemOneHydrationRows | null, never> {
  return Effect.gen(function* () {
    const getVerdicts = db.getSystemOneVerdicts;
    if (getVerdicts === undefined) return { budgetRecords: [], verdictRows: [] };
    const read = yield* getVerdicts(sinceMs).pipe(
      Effect.map((rows) => ({ ok: true as const, rows })),
      Effect.catch((error) => {
        logger.warn("SystemOne budget hydration failed — paid consultations deferred", {
          error: error instanceof Error ? error.message : String(error),
        });
        return Effect.succeed({ ok: false as const, rows: [] });
      }),
    );
    if (!read.ok) return null;
    const getReservations = db.getSystemOneBudgetReservations;
    if (getReservations === undefined) {
      return { budgetRecords: read.rows, verdictRows: read.rows };
    }
    const reservations = yield* getReservations(sinceMs).pipe(
      Effect.map((rows) => ({ ok: true as const, rows })),
      Effect.catch((error) => {
        logger.warn("SystemOne budget reservation read failed — paid consultations deferred", {
          error: error instanceof Error ? error.message : String(error),
        });
        return Effect.succeed({ ok: false as const, rows: [] });
      }),
    );
    if (!reservations.ok) return null;
    const reservationRecords: SystemOneBudgetRecord[] = [];
    for (const row of reservations.rows) {
      if (row.estimatedCostUsd !== null && !Number.isFinite(row.estimatedCostUsd)) continue;
      reservationRecords.push({
        timestamp: row.reservedAtMs,
        budgetReservedAtMs: row.reservedAtMs,
        requestId: row.requestId,
        fromCache: false,
        providerAttempted: true,
        estimatedCostUsd: row.estimatedCostUsd,
        budgetReservation: true,
      });
    }
    return { budgetRecords: [...reservationRecords, ...read.rows], verdictRows: read.rows };
  });
}

/** No storage I/O for a scan that cannot consult. */
export function hydrateSystemOneIfEnabled(
  db: DbApi,
  state: SystemOneGateHydration,
  enabled: boolean,
  cacheTtlMs: number = 45 * 60_000,
  breakerMetadataKey: string = SYSTEMONE_BREAKER_STATE_METADATA_KEY,
): Effect.Effect<void, never> {
  if (!enabled || !systemOneGateNeedsHydration(state, breakerMetadataKey)) return Effect.void;
  return hydrateSystemOneGateState(db, state, cacheTtlMs, breakerMetadataKey);
}

function hydrateSystemOneGateState(
  db: DbApi,
  state: SystemOneGateHydration,
  cacheTtlMs: number,
  breakerMetadataKey: string,
): Effect.Effect<void, never> {
  // oxlint-disable-next-line complexity -- budget + verdict-cache + breaker hydration sequence.
  return Effect.gen(function* () {
    const nowMs = Date.now();
    const hourCutoff = nowMs - 60 * 60_000;
    const dayStart = Math.floor(nowMs / 86_400_000) * 86_400_000;
    const cacheCutoff = nowMs - Math.max(0, cacheTtlMs);
    const sinceMs = Math.min(hourCutoff, dayStart, cacheCutoff);
    const bucketKey = providerModelKeyFromBreakerMetadataKey(breakerMetadataKey);
    // Hot provider/model switch: this bucket has never been hydrated, so
    // its budget/breaker/local-skip state must restore from ITS persisted
    // keys even though the previous provider's flags are already set.
    const keyChanged =
      state.hydratedBreakerKey !== undefined && state.hydratedBreakerKey !== breakerMetadataKey;
    const needsBudget = !state.budgetHydrated || keyChanged;
    const needsBreaker = !state.breakerRestored || keyChanged;
    if (needsBudget || !state.verdictCacheHydrated) {
      const rows = yield* readSystemOneBudgetRows(db, sinceMs);
      if (rows !== null) {
        if (needsBudget) {
          hydrateSystemOneBudgetFromRecords(rows.budgetRecords, nowMs, bucketKey);
          state.budgetHydrated = true;
        }
        if (!state.verdictCacheHydrated) {
          hydrateSystemOneVerdictCacheFromRecords(rows.verdictRows, {
            nowMs,
            ttlMs: cacheTtlMs,
          });
          state.verdictCacheHydrated = true;
        }
      }
    }
    if (needsBreaker) {
      if (db.getMetadata == null) {
        state.breakerRestored = true;
      } else {
        const read = yield* db.getMetadata(breakerMetadataKey).pipe(
          Effect.map((raw) => ({ ok: true as const, raw })),
          Effect.catch((error) => {
            logger.warn("SystemOne breaker state restore failed — preserving persisted state", {
              error: error instanceof Error ? error.message : String(error),
            });
            return Effect.succeed({ ok: false as const, raw: null });
          }),
        );
        if (read.ok) {
          const parsed = parseSystemOneBreakerState(read.raw);
          if (parsed !== null) restoreSystemOneBreakerState(parsed, nowMs, bucketKey);
          state.breakerRestored = true;
        }
      }
    }
    if (bucketKey !== undefined && db.getMetadata != null) {
      const day = systemOneUtcDay(nowMs);
      const localSkipRaw = yield* db
        .getMetadata(systemOneLocalSkipsMetadataKey(bucketKey, day))
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const parsedLocalSkips = parseSystemOneLocalSkips(localSkipRaw);
      if (parsedLocalSkips !== null) {
        restoreSystemOneLocalSkips(bucketKey, day, parsedLocalSkips, nowMs);
      }
    }
    if (state.breakerRestored) {
      state.hydratedBreakerKey = breakerMetadataKey;
      yield* persistSystemOneGateState(db, breakerMetadataKey, bucketKey);
    }
  });
}

export function stampSystemOneVerdictConsumption(input: {
  readonly db: DbApi;
  readonly verdictId: number;
  readonly halveApplied: boolean;
  readonly stressScore: number | null;
  readonly threshold: number;
}): Effect.Effect<boolean, never> {
  const update = input.db.updateSystemOneVerdictConsumption;
  // False = consumption is unconfirmed, so the caller must not link this row
  // to a position (the link would claim a halve the row never recorded).
  if (update === undefined) return Effect.succeed(false);
  return update({
    verdictId: input.verdictId,
    halveApplied: input.halveApplied,
    stressScore: input.stressScore,
    threshold: input.threshold,
  }).pipe(
    Effect.map(() => true),
    Effect.catch(() => Effect.succeed(false)),
  );
}

// Consume an applied queued proposal only once its outcome is final: after
// successful execution, when the applied decision is a non-executing HOLD, or
// when a live ENTER was SUBMITTED but its landing is unresolved (pending
// verification). A pending ENTER may already exist on-chain, so leaving it
// queued would let the next cycle re-enter and duplicate the position — the
// reconcile pass owns the outcome from here. Only a DEFINITE failure retains
// the proposal for retry. Risk-engine denials are handled separately
// (reject + drop) before this runs.
//
// A consumed proposal must never REAPPEAR when the delete fails: a silent
// swallow leaves it `approved` and `resolveQueuedProposal` lists it again next
// cycle (a pending ENTER is not yet in `trackedPositions`, so nothing else
// blocks the replay). Retry once, then reject the row as a non-replayable
// marker; when the status write ALSO fails the row is still `approved`, so a
// durable consumed marker is written as the last-resort non-replayable
// evidence. Only a definite execution failure retains the proposal for retry.
