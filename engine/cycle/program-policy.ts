/**
 * Decision policy helpers used by the scan loop: kill-switch cooldowns, exit
 * reasoning, TP ladders, sizing caps, rotation economics, rebalance gates and
 * proposal hard floors. Pure planning functions — no adapter or DB side
 * effects beyond what their arguments carry.
 */

import { type BonusStageVerdict } from "../bonus-stage.js";
import { diagnoseMinTicketCap } from "../config-conflicts.js";
import { type AppConfig } from "../config-service.js";
import { PositionRecord } from "../db-service.js";
import { type DepegLiquiditySignals } from "../depeg-liquidity-detector.js";
import { isEntryFundingConditionError } from "../entry-backoff.js";
import { dynamicMaxEntrySizeUsd, dynamicMinEntrySizeUsd } from "../entry-sizing.js";
import {
  compareUsdMicroTimes,
  microUsdToUsd,
  usdToMicroUsd,
  usdToMicroUsdScaled,
} from "../fixed-usd.js";
import { feeDensityPpmPerDay, type ExitCooldownTrigger } from "../cooldown.js";
import { taggedExitReason } from "../exit-reason.js";
import {
  runnerNetAprPct,
  runnerNetDailyPctAfterCosts,
  runnerSignedNetVelocityUsd,
} from "../fee-capture.js";
import { countUniversePageRequests } from "../market-gate.js";
import { DEFAULT_ROTATION_APR_MULT, DEFAULT_RUNNER_MIN_DRIFT_BINS } from "../market-runner.js";
import {
  findConsecutiveLossTrips,
  findPoolPnlKillSwitchTrips,
  type PoolPnlObservation,
} from "../pool-pnl-kill-switch.js";
import { type DbApi } from "../services.js";
import {
  DEFAULT_MAX_NEGATIVE_DRIFT_BINS,
  DEFAULT_MOMENTUM_CONF_BOOST,
  DEFAULT_MOMENTUM_REFERENCE_BINS,
  entryConfidenceForMetrics,
} from "../strategy-service.js";
import { type TokenRiskSignal } from "../token-risk-service.js";
import { buildTpLadder, serializeTpLadder } from "../tp-ladder.js";
import {
  ActionType,
  AgentDecision,
  AgentProposal,
  PoolCooldown,
  PoolMetrics,
  PoolState,
} from "../types.js";
import { logger, poolCooldownWriteFailures } from "./cycle-support.js";
import { AutonomousExecutionContext } from "./execution-context.js";
import * as Effect from "effect/Effect";

/** Persisted daily-baseline figure or null when unknown (absent/legacy). */
export function baselineFigureOrNull(value: number | null | undefined): number | null {
  return value ?? null;
}

/** Daily drawdown pct vs the day baseline (0 when baseline unknown). */
export function computeDailyDrawdownPct(baselineEquityUsd: number, equityUsd: number): number {
  return baselineEquityUsd > 0 && equityUsd < baselineEquityUsd
    ? ((baselineEquityUsd - equityUsd) / baselineEquityUsd) * 100
    : 0;
}

/** Consecutive core-data-failure counter (full-cycle failure increments). */
/**
 * Consecutive cycles in which core data was unavailable.
 *
 * Two shapes count as unavailable: every scanned pool failed, and a cycle that
 * was EXPECTED to scan pools but scanned none. The second shape is the one
 * that used to read as healthy — a dead RPC that makes discovery return
 * nothing produces `poolsScanned === 0`, and `failuresThisCycle >= poolsScanned`
 * is `0 >= 0`, so the old formula reset the counter mid-outage and the breaker
 * saw a perfectly healthy agent. An empty scan set is only legitimate when
 * nothing was expected (`expectedPools === 0`).
 */
export function updateCoreDataFailureCounter(
  consecutive: number,
  poolsScanned: number,
  failuresThisCycle: number,
  expectedPools: number,
): number {
  if (poolsScanned === 0) return expectedPools > 0 ? consecutive + 1 : 0;
  return failuresThisCycle >= poolsScanned ? consecutive + 1 : 0;
}

/** Safety-pause armed check (autonomous with an unresolved pause). */
/** A safety pause is latched (armed) and unresolved. */
export function isSafetyPauseArmed(
  activeSafetyPause: { readonly resolvedAt: number | null } | null,
): boolean {
  return activeSafetyPause !== null && activeSafetyPause.resolvedAt === null;
}

/** Aggregate unrealized PnL across tracked positions (PnL formula parity). */
export function computeCycleUnrealizedPnl(
  trackedPositions: ReadonlyMap<string, PositionRecord>,
): number {
  let pnl = 0;
  for (const p of trackedPositions.values()) {
    pnl +=
      p.currentValueUsd +
      p.cumulativeFeesClaimedUsd +
      p.cumulativeRewardsClaimedUsd -
      p.depositedUsd;
  }
  return pnl;
}

/** Kill-switch re-arm skip: same observation or longer cooldown already set. */
function shouldSkipKillSwitchRearm(
  existing: { readonly reason: string; readonly cooldownUntil: number } | null,
  observationMarker: string,
  desiredUntil: number,
): boolean {
  if (!existing) return false;
  if (existing.reason.startsWith(observationMarker)) return true;
  return existing.cooldownUntil >= desiredUntil;
}

/** Kill-switch cooldown row for a fresh trip. */
function buildKillSwitchCooldown(
  tripPoolAddress: string,
  tripPositionIdsLength: number,
  tripRealizedPnlUsd: number,
  existing: { readonly cooldownUntil: number; readonly consecutiveOorExits: number } | null,
  desiredUntil: number,
  thresholdUsd: number | undefined,
  observationMarker: string,
) {
  return {
    poolAddress: tripPoolAddress,
    cooldownUntil: Math.max(existing?.cooldownUntil ?? 0, desiredUntil),
    reason:
      `${observationMarker} trailing ${tripPositionIdsLength} known closes ` +
      `net $${tripRealizedPnlUsd.toFixed(2)} below ` +
      `$${(thresholdUsd ?? -15).toFixed(2)}`,
    consecutiveOorExits: existing?.consecutiveOorExits ?? 0,
  };
}

/**
 * Read the existing cooldown row for an arm merge. A failed read NEVER
 * surfaces as "no cooldown": the caller must defer the arm (the latch is
 * set here) because setPoolCooldown INSERT OR REPLACEs — merging against
 * a presumed-empty row would shrink a longer active horizon.
 */
function readExistingCooldownForArm(
  db: DbApi,
  poolAddress: string,
  armLabel: string,
): Effect.Effect<{ ok: true; cooldown: PoolCooldown | null } | { ok: false }, never> {
  return Effect.gen(function* () {
    const existingRead = yield* db.getPoolCooldown(poolAddress).pipe(
      Effect.map((cooldown) => ({ ok: true as const, cooldown })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
    );
    if (!existingRead.ok) {
      poolCooldownWriteFailures.add(poolAddress);
      logger.warn(
        `${armLabel} Pool ${poolAddress} existing cooldown read FAILED — arm deferred, ENTER blocked fail-closed until a merged arm persists: ${existingRead.error instanceof Error ? existingRead.error.message : String(existingRead.error)}`,
      );
      return { ok: false as const };
    }
    return { ok: true as const, cooldown: existingRead.cooldown };
  });
}

/** Trailing-sum kill-switch arm: persist a cooldown per tripped pool. */
export function armTrailingPnlCooldowns(args: {
  db: DbApi;
  closedPositions: ReadonlyArray<PoolPnlObservation>;
  minClosedPositions: number;
  thresholdUsd: number;
  cooldownMs: number;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const trips = findPoolPnlKillSwitchTrips(args.closedPositions, {
      minClosedPositions: args.minClosedPositions,
      thresholdUsd: args.thresholdUsd,
    });
    for (const trip of trips) {
      const existingRead = yield* readExistingCooldownForArm(
        args.db,
        trip.poolAddress,
        "[pool-pnl-kill-switch]",
      );
      if (!existingRead.ok) continue;
      const existing = existingRead.cooldown;
      const latestPositionId = trip.positionIds[0] ?? "unknown";
      const observationMarker = `[pool-pnl-kill-switch] ${latestPositionId}`;
      const desiredUntil = Date.now() + args.cooldownMs;
      if (shouldSkipKillSwitchRearm(existing, observationMarker, desiredUntil)) {
        // Readable row already covers this arm (same observation persisted,
        // or a longer horizon): a latch from an earlier deferred/failed arm
        // for this desired horizon is no longer needed.
        poolCooldownWriteFailures.delete(trip.poolAddress);
        continue;
      }
      const cooldown = buildKillSwitchCooldown(
        trip.poolAddress,
        trip.positionIds.length,
        trip.realizedPnlUsd,
        existing,
        desiredUntil,
        args.thresholdUsd,
        observationMarker,
      );
      const armed = yield* args.db.setPoolCooldown(cooldown).pipe(
        Effect.map(() => true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!armed) {
        poolCooldownWriteFailures.add(trip.poolAddress);
        logger.warn(
          `[pool-pnl-kill-switch] Pool ${trip.poolAddress} cooldown write FAILED — ENTER blocked fail-closed until the arm persists`,
        );
        continue;
      }
      poolCooldownWriteFailures.delete(trip.poolAddress);
      logger.warn(
        `[pool-pnl-kill-switch] Pool ${trip.poolAddress} cooled down until ${new Date(cooldown.cooldownUntil).toISOString()} — trailing realized PnL $${trip.realizedPnlUsd.toFixed(2)} across ${trip.positionIds.length} closes`,
      );
    }
  });
}

/**
 * Consecutive-loss arm horizon for one trip. Missing `closedAt` (legacy
 * callers/mocks) falls back to `now + cooldownMs`; otherwise the horizon is
 * capped at `latestLossClosedAt + cooldownMs`, and a close already older than
 * the cooldown returns null (skip the retroactive arm).
 */
function resolveConsecutiveLossArmUntil(
  now: number,
  cooldownMs: number,
  latestLossClosedAt: number | null,
): number | null {
  if (latestLossClosedAt === null) return now + cooldownMs;
  const anchoredUntil = latestLossClosedAt + cooldownMs;
  if (anchoredUntil <= now) return null;
  return Math.min(now + cooldownMs, anchoredUntil);
}

function buildConsecutiveLossCooldown(args: {
  readonly poolAddress: string;
  readonly observationMarker: string;
  readonly streakLength: number;
  readonly realizedPnlUsd: number;
  readonly maxConsecLosses: number;
  readonly existing: PoolCooldown | null;
  readonly desiredUntil: number;
}): PoolCooldown {
  return {
    poolAddress: args.poolAddress,
    cooldownUntil: Math.max(args.existing?.cooldownUntil ?? 0, args.desiredUntil),
    reason:
      `${args.observationMarker} ${args.streakLength} consecutive priced losses ` +
      `net $${args.realizedPnlUsd.toFixed(2)} (max ${args.maxConsecLosses})`,
    consecutiveOorExits: args.existing?.consecutiveOorExits ?? 0,
  };
}

/**
 * AX-X consecutive-loss arm: a separate priced-loss streak counter arming
 * the SAME persisted pool cooldown. Distinct observation marker so the
 * trailing trip's re-arm skip never suppresses it (and vice versa); the
 * longer desired horizon wins via shouldSkipKillSwitchRearm + max().
 *
 * Immaterial scratch closes are ignored by `findConsecutiveLossTrips`
 * (`minLossUsd` OR `minLossPct` of `depositedUsd`; both 0 = count every
 * negative close). Arm horizons are anchored to the newest material losing
 * close — `min(now + cooldownMs, latestLossClosedAt + cooldownMs)` — and a
 * close already older than `cooldownMs` skips the arm entirely, so widening
 * the breaker or lowering the limit can never retroactively ban a pool from
 * stale historical closes (legacy mocks without `closedAt` fall back to now).
 */
export function armConsecutiveLossCooldowns(args: {
  db: DbApi;
  closedPositions: ReadonlyArray<PoolPnlObservation>;
  maxConsecLosses: number;
  cooldownMs: number;
  minLossUsd?: number | undefined;
  minLossPct?: number | undefined;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const trips = yield* Effect.tryPromise(() =>
      findConsecutiveLossTrips(args.closedPositions, {
        maxConsecLosses: args.maxConsecLosses,
        minLossUsd: args.minLossUsd,
        minLossPct: args.minLossPct,
      }),
    ).pipe(Effect.catch(() => Effect.succeed([])));
    const now = Date.now();
    for (const trip of trips) {
      const desiredUntil = resolveConsecutiveLossArmUntil(
        now,
        args.cooldownMs,
        trip.latestLossClosedAt,
      );
      if (desiredUntil === null) {
        // The whole losing streak is older than the cooldown it would arm:
        // writing now + cooldownMs would retroactively ban a pool for a
        // ledger observation that already aged out. Skip and clear any stale
        // latch — there is no arm left to retry.
        poolCooldownWriteFailures.delete(trip.poolAddress);
        logger.info(
          `[pool-pnl-kill-switch-consec] Pool ${trip.poolAddress} newest material loss is older than cooldown ${args.cooldownMs}ms — skipping retroactive arm`,
        );
        continue;
      }
      const existingRead = yield* readExistingCooldownForArm(
        args.db,
        trip.poolAddress,
        "[pool-pnl-kill-switch-consec]",
      );
      if (!existingRead.ok) continue;
      const existing = existingRead.cooldown;
      const latestPositionId = trip.positionIds[0] ?? "unknown";
      const observationMarker = `[pool-pnl-kill-switch-consec] ${latestPositionId}`;
      if (shouldSkipKillSwitchRearm(existing, observationMarker, desiredUntil)) {
        // Readable row already covers this arm: clear any latch left by an
        // earlier deferred/failed arm for this desired horizon.
        poolCooldownWriteFailures.delete(trip.poolAddress);
        continue;
      }
      const cooldown = buildConsecutiveLossCooldown({
        poolAddress: trip.poolAddress,
        observationMarker,
        streakLength: trip.streakLength,
        realizedPnlUsd: trip.realizedPnlUsd,
        maxConsecLosses: args.maxConsecLosses,
        existing,
        desiredUntil,
      });
      const armed = yield* args.db.setPoolCooldown(cooldown).pipe(
        Effect.map(() => true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!armed) {
        poolCooldownWriteFailures.add(trip.poolAddress);
        logger.warn(
          `[pool-pnl-kill-switch-consec] Pool ${trip.poolAddress} cooldown write FAILED — ENTER blocked fail-closed until the arm persists`,
        );
        continue;
      }
      poolCooldownWriteFailures.delete(trip.poolAddress);
      logger.warn(
        `[pool-pnl-kill-switch-consec] Pool ${trip.poolAddress} cooled down until ${new Date(cooldown.cooldownUntil).toISOString()} — ${trip.streakLength} consecutive priced losses net $${trip.realizedPnlUsd.toFixed(2)}`,
      );
    }
  });
}

/** Active market-scan set size (top-K bounded by the max pool cap). */
export function resolveMarketActiveCount(config: AppConfig): number {
  return Math.min(config.marketScanTopK ?? 30, config.marketScanMaxPools ?? 60);
}

/** Expected page requests for one market-universe refresh (BR14 budget divisor). */
export function resolveUniversePageRequestCount(config: AppConfig): number {
  return countUniversePageRequests(
    config.marketScanUniversePages ?? 3,
    config.marketScanUniverseSort === "fee" ? "fee" : "tvl",
    config.marketScanUniverseCreatedAxis !== false,
  );
}

/** Redeploy portfolio value: paper cash + open marks, or wallet + positions. */
export function resolveRedeployPortfolioValueUsd(
  paperTrading: boolean,
  hasWallet: boolean,
  paperCashUsd: number,
  lastWalletBalanceUsd: number,
  openPositions: ReadonlyArray<{ readonly currentValueUsd: number }>,
  /**
   * Open live DLMM Pro book equity (principal marks + priced pending fees).
   * Live-only: those rows live in metadata, not `trackedPositions`, so without
   * this a funded live position reads as a wallet drawdown. Paper mode never
   * folds them in (the DLMM Pro paper ledger is separate virtual cash).
   */
  dlmmProLiveOpenEquityUsd = 0,
): number {
  const openValueUsd = openPositions.reduce((sum, pos) => sum + pos.currentValueUsd, 0);
  if (paperTrading) return paperCashUsd + openValueUsd;
  if (!hasWallet) return paperCashUsd;
  const liveDlmmProUsd =
    Number.isFinite(dlmmProLiveOpenEquityUsd) && dlmmProLiveOpenEquityUsd > 0
      ? dlmmProLiveOpenEquityUsd
      : 0;
  return lastWalletBalanceUsd + openValueUsd + liveDlmmProUsd;
}

/** Routable mints from probe results (positional parallel arrays). */
export function collectRoutableMints(
  nonSolMints: ReadonlyArray<string>,
  routeAvailableResults: ReadonlyArray<boolean>,
): Set<string> {
  const routable = new Set<string>();
  for (let i = 0; i < nonSolMints.length; i++) {
    const mint = nonSolMints[i];
    if (mint && routeAvailableResults[i]) routable.add(mint);
  }
  return routable;
}

/** Autonomous execution context (null outside canary/live with a wallet). */
export function resolveAutonomousExecution(
  config: AppConfig,
  executionWalletAddress: string | null,
): AutonomousExecutionContext | null {
  if (config.autonomousTokenMode === "off" || executionWalletAddress === null) return null;
  return {
    mode: config.autonomousTokenMode,
    walletAddress: executionWalletAddress,
    agentInstanceId: config.agentInstanceId,
    settlementMaxPendingMs: config.settlementMaxPendingMs,
    settlementDustUsd: config.settlementDustUsd,
  };
}

/** SOL-funded entry mode (autonomous canary/live spend native SOL for legs). */
export function isSolFundedEntryMode(
  autonomousTokenMode: AppConfig["autonomousTokenMode"],
): boolean {
  return autonomousTokenMode === "canary" || autonomousTokenMode === "live";
}

/** Candidate wallet identity ("paper" when walletless). */
export function resolveCandidateWallet(executionWalletAddress: string | null): string {
  return executionWalletAddress ?? "paper";
}

/** Exempted-leg labels for the trusted-stablecoin freeze exemption. */
export function describeExemptedFreezeLegs(
  pool: PoolState,
  freezeEnabledX: boolean,
  trustedX: boolean,
  freezeEnabledY: boolean,
  trustedY: boolean,
): string {
  return [
    freezeEnabledX && trustedX ? `${pool.tokenXSymbol} (${pool.tokenX})` : null,
    freezeEnabledY && trustedY ? `${pool.tokenYSymbol} (${pool.tokenY})` : null,
  ]
    .filter((s) => s !== null)
    .join(" and ");
}

/** Freeze authority enabled via Data API flag or on-chain authority. */
export function isFreezeAuthorityEnabled(
  freezeDisabledFlag: boolean | null | undefined,
  onChainFreezeAuthority: string | null | undefined,
): boolean {
  return freezeDisabledFlag === false || onChainFreezeAuthority != null;
}

/** Stablecoin-allowlist trust for a token leg. */
export function isTrustedMint(
  stablecoinMints: ReadonlySet<string> | undefined,
  mint: string,
): boolean {
  return stablecoinMints?.has(mint) === true;
}

/** Freeze-enabled leg outside the trust allowlist. */
export function hasUntrustedFreeze(freezeEnabled: boolean, trusted: boolean): boolean {
  return freezeEnabled && !trusted;
}

/** Mint authority for blacklist screening (undefined when unknown). */
export function resolveMintAuthority(
  auth: { readonly mintAuthority?: string | null } | null,
): string | undefined {
  return auth?.mintAuthority ?? undefined;
}

/** EXIT cooldown trigger class (null = churn-throttle path). */
export function classifyExitCooldownTrigger(
  exitReasoning: string,
  position: PositionRecord | undefined,
  oorGracePeriodCycles: number,
): ExitCooldownTrigger | null {
  // A loss-cap exit is a failed pool thesis: block re-entry for the (long)
  // loss-cap duration rather than the generic churn throttle. Checked FIRST
  // because the reason text also carries the mark PnL, which must not be
  // misread as another trigger class.
  if (exitReasoning.includes("[position-loss-cap]")) return "loss-cap";
  if (
    exitReasoning.includes("volatility") ||
    // IL-dominance fires only while out of range and is a capital-protection
    // stop, so it takes the escalating OOR cooldown instead of the generic
    // 2h churn throttle that other exit classes fall back to.
    exitReasoning.includes("[il-dominance]") ||
    (position !== undefined &&
      position.oorCycleCount >= oorGracePeriodCycles &&
      position.oorCycleCount > 0)
  ) {
    return "oor";
  }
  if (
    exitReasoning.includes("Fee/IL ratio") ||
    exitReasoning.includes("Volume authenticity") ||
    exitReasoning.includes("[fee-decay]")
  ) {
    return "low-yield";
  }
  return null;
}

/** Measured fee density per day (null unless datapi-measured). */
export function resolveFeeDensityPerDay(
  statsSource: PoolState["statsSource"],
  tvlUsd: number,
  fees24hUsd: number,
): number | null {
  return statsSource === "datapi" && tvlUsd > 0 && Number.isFinite(fees24hUsd) && fees24hUsd >= 0
    ? fees24hUsd / tvlUsd
    : null;
}

/**
 * Measured fee density per day in integer ppm (null unless datapi-measured).
 * The cooldown band compares in this quantized unit so the decision is exact.
 */
export function resolveFeeDensityPpmPerDay(
  statsSource: PoolState["statsSource"],
  tvlUsd: number,
  fees24hUsd: number,
): number | null {
  return statsSource === "datapi" ? feeDensityPpmPerDay(fees24hUsd, tvlUsd) : null;
}

/** W15 fast-EXIT reasoning from present signals. */
export function buildW15ExitReasoning(
  depeg: DepegLiquiditySignals["depeg"],
  liquidityDrain: DepegLiquiditySignals["liquidityDrain"],
): string {
  return taggedExitReason(
    "w15",
    [depeg ? "stablecoin depeg" : null, liquidityDrain ? "liquidity drain" : null]
      .filter(Boolean)
      .join(" + "),
  );
}

/** Dust-cleanup EXIT gate: REAL mark below the dust threshold. */
export function isDustExit(dustExitUsd: number | undefined, currentValueUsd: number): boolean {
  return (dustExitUsd ?? 0) > 0 && currentValueUsd < (dustExitUsd ?? 0);
}

/** Dust-cleanup EXIT reasoning. */
export function buildDustExitReasoning(
  currentValueUsd: number,
  dustExitUsd: number | undefined,
): string {
  return taggedExitReason(
    "dust-cleanup",
    `Position value $${currentValueUsd.toFixed(2)} below $${(dustExitUsd ?? 0).toFixed(2)} dust threshold — reclaiming slot`,
  );
}

export function bonusStageIsActive(stage: BonusStageVerdict | null): boolean {
  return stage !== null && stage.active;
}

export function bonusStageExitReason(stage: BonusStageVerdict | null): string | null {
  if (stage === null) return null;
  if (stage.invalidated || stage.expired) return stage.reason;
  return null;
}

/** Single-rung TP ladder for a normal ENTER (null when disabled). */
export function resolveNormalEnterTpLadder(
  currentPrice: number,
  takeProfitEnabled: boolean | undefined,
  takeProfitPct: number | undefined,
  trailingStopPct: number | undefined,
): ReturnType<typeof buildTpLadder> | null {
  if (takeProfitEnabled !== true) return null;
  return buildTpLadder(currentPrice, {
    rungs: [takeProfitPct ?? 0.15],
    fractions: [1],
    invalidationStopPct: trailingStopPct ?? 0.1,
  });
}

/** Momentum-boosted normal ENTER confidence with operator defaults.
 *  Provenance-aware: modeled fee/IL (gecko/heuristic) gets no vote — see
 *  entryConfidenceForMetrics in strategy-service. */
export function resolveNormalEntryConfidence(
  metrics: PoolMetrics,
  referenceBins: number | undefined,
  confBoost: number | undefined,
): number {
  return entryConfidenceForMetrics(metrics, {
    referenceBins: referenceBins ?? DEFAULT_MOMENTUM_REFERENCE_BINS,
    confBoost: confBoost ?? DEFAULT_MOMENTUM_CONF_BOOST,
  });
}

/** TP-ladder spread for an ENTER decision (undefined when no ladder). */
export function resolveTpLadderSpread(
  tpLadder: ReturnType<typeof buildTpLadder> | null,
):
  | { readonly tpLadderJson: string | undefined; readonly invalidationStopPrice: number }
  | undefined {
  if (tpLadder === null) return undefined;
  return {
    tpLadderJson: serializeTpLadder(tpLadder.ladder) ?? undefined,
    invalidationStopPrice: tpLadder.invalidationPrice,
  };
}

function positionNetVelocityParams(
  fees24hUsd: number,
  poolTvlUsd: number,
  positionSizeUsd: number,
  halfWidthBins: number,
  binStep: number,
  volatilityStddev: number,
  swapCostPct: number | undefined,
  harvestCostUsd: number | undefined,
  conversionCostPct: number | undefined,
  scanIntervalMs: number | undefined,
  timeInRangePct: number,
  activeBinShare?: number | null,
) {
  return {
    fees24hUsd,
    poolTvlUsd,
    positionSizeUsd,
    rangeHalfWidthBins: halfWidthBins,
    binStep,
    volatilityStddev,
    swapCostPct: swapCostPct ?? 0.005,
    harvestCostUsd: harvestCostUsd ?? 0.01,
    conversionCostPct: conversionCostPct ?? 0.05,
    timeInRangePct,
    maxExitsPerDay: 86_400_000 / (scanIntervalMs ?? 600_000),
    activeBinShare,
  };
}

/** Floored net-daily-yield after churn/IL/swap/conversion costs (ENTER/rotation floor). */
export function computePositionNetDailyPct(
  fees24hUsd: number,
  poolTvlUsd: number,
  positionSizeUsd: number,
  halfWidthBins: number,
  binStep: number,
  volatilityStddev: number,
  swapCostPct: number | undefined,
  harvestCostUsd: number | undefined,
  conversionCostPct: number | undefined,
  scanIntervalMs: number | undefined,
  timeInRangePct: number,
  activeBinShare?: number | null,
): number {
  return runnerNetDailyPctAfterCosts(
    positionNetVelocityParams(
      fees24hUsd,
      poolTvlUsd,
      positionSizeUsd,
      halfWidthBins,
      binStep,
      volatilityStddev,
      swapCostPct,
      harvestCostUsd,
      conversionCostPct,
      scanIntervalMs,
      timeInRangePct,
      activeBinShare,
    ),
  );
}

/**
 * Unfloored signed net-daily-yield percent after churn/IL/swap/conversion
 * costs: negative is true net bleed, zero/positive is not. Null when any
 * required input is unknown/invalid (never fabricated breakeven).
 */
export function computePositionSignedNetDailyPct(
  fees24hUsd: number,
  poolTvlUsd: number,
  positionSizeUsd: number,
  halfWidthBins: number,
  binStep: number,
  volatilityStddev: number,
  swapCostPct: number | undefined,
  harvestCostUsd: number | undefined,
  conversionCostPct: number | undefined,
  scanIntervalMs: number | undefined,
  timeInRangePct: number,
  activeBinShare?: number | null,
): number | null {
  const signed = runnerSignedNetVelocityUsd(
    positionNetVelocityParams(
      fees24hUsd,
      poolTvlUsd,
      positionSizeUsd,
      halfWidthBins,
      binStep,
      volatilityStddev,
      swapCostPct,
      harvestCostUsd,
      conversionCostPct,
      scanIntervalMs,
      timeInRangePct,
      activeBinShare,
    ),
  );
  return signed === null ? null : signed * 100;
}

/** True when either Jupiter or configured GoPlus token-risk screening can answer. */
export function tokenRiskScreeningEnabled(config: {
  readonly jupiterTokenRiskEnabled?: boolean;
  readonly goPlusTokenRiskEnabled?: boolean;
  readonly goPlusApiKey?: string;
  readonly goPlusApiSecret?: string;
}): boolean {
  if (config.jupiterTokenRiskEnabled !== false) return true;
  return (
    config.goPlusTokenRiskEnabled !== false &&
    (config.goPlusApiKey?.trim().length ?? 0) > 0 &&
    (config.goPlusApiSecret?.trim().length ?? 0) > 0
  );
}

/** Hard-risk reason for one token leg (null = clean). */
export function resolveLegRiskReason(
  risks: ReadonlyMap<string, TokenRiskSignal>,
  mint: string,
  symbol: string,
): string | null {
  const signal = risks.get(mint);
  if (signal === undefined) return null;
  if (signal.isSus) {
    return `${symbol} (${mint}): Jupiter audit flags suspicious (isSus)`;
  }
  if (signal.goPlusHardRisk != null) {
    return `${symbol} (${mint}): GoPlus ${signal.goPlusHardRisk}`;
  }
  if (signal.organicScoreLabel === "low") {
    return `${symbol} (${mint}): Jupiter organic score is low`;
  }
  return null;
}

/** A REBALANCE with a top-up injects fresh wallet capital into the position. */
function spendsFreshCapital(decision: AgentDecision): boolean {
  return decision.action === "REBALANCE" && decision.rebalanceParams?.topUp !== undefined;
}

/** Wallet USD must be re-read after any live decision that can move wallet capital. */
export function shouldRefreshWalletAfter(
  decision: AgentDecision,
  movedLiveFunds: boolean,
): boolean {
  return (
    movedLiveFunds &&
    (decision.action === "ENTER" || decision.action === "EXIT" || spendsFreshCapital(decision))
  );
}

/** A failed refresh after capital deployment must block further entries this cycle. */
export function walletRefreshFailureBlocksEntries(decision: AgentDecision): boolean {
  return decision.action === "ENTER" || spendsFreshCapital(decision);
}

/**
 * Global percentage ceiling for every ENTER lane. The static USD ceiling is
 * conservative-lane-only (docs/environment.md); the percentage cap is the
 * cross-lane growth control.
 */
function percentageCeilingActive(
  sizeUsd: number,
  equityUsd: number,
  maxEntrySizePct: number | undefined,
): maxEntrySizePct is number {
  return (
    Number.isFinite(sizeUsd) &&
    maxEntrySizePct !== undefined &&
    Number.isFinite(maxEntrySizePct) &&
    maxEntrySizePct > 0 &&
    Number.isFinite(equityUsd) &&
    equityUsd > 0
  );
}

export function applyEntryPercentageCeiling(
  sizeUsd: number,
  equityUsd: number,
  maxEntrySizePct: number | undefined,
): number {
  if (!percentageCeilingActive(sizeUsd, equityUsd, maxEntrySizePct)) return sizeUsd;
  const sizeMicro = usdToMicroUsd(sizeUsd);
  const equityMicro = usdToMicroUsd(equityUsd);
  const capMicro = usdToMicroUsdScaled(equityUsd, maxEntrySizePct);
  if (sizeMicro === null || equityMicro === null || capMicro === null) return sizeUsd;
  if (compareUsdMicroTimes(equityMicro, maxEntrySizePct, sizeMicro) !== -1) return sizeUsd;
  const cappedUsd = microUsdToUsd(capMicro < sizeMicro ? capMicro : sizeMicro);
  return cappedUsd < sizeUsd ? cappedUsd : sizeUsd;
}

export function capEntrySizeToPercentageCeiling(
  decision: AgentDecision,
  equityUsd: number,
  maxEntrySizePct: number | undefined,
): void {
  if (decision.action !== "ENTER") return;
  const sizeUsd = decision.positionSizeUsd;
  if (sizeUsd === undefined) return;
  const cappedSizeUsd = applyEntryPercentageCeiling(sizeUsd, equityUsd, maxEntrySizePct);
  if (cappedSizeUsd === sizeUsd) return;
  decision.positionSizeUsd = cappedSizeUsd;
  decision.reasoning += ` (size capped to dynamic max $${cappedSizeUsd.toFixed(2)})`;
}

/** Diagnostic suffix appended when a skipped min-ticket ENTER is caused by
 * an unreachable configured entry cap at the current equity. Never mutates or
 * loosens the gate. */
export function minTicketCapDetail(
  config: Pick<
    AppConfig,
    | "maxEntrySizeUsd"
    | "maxEntrySizePct"
    | "maxPerPoolAllocationPct"
    | "entrySizeFloorUsd"
    | "minEntrySizeUsd"
    | "minEntrySizePct"
  >,
  equityUsd: number,
): string {
  const conflict = diagnoseMinTicketCap({
    entrySizeFloorUsd: config.entrySizeFloorUsd,
    minEntrySizeUsd: dynamicMinEntrySizeUsd({
      equityUsd,
      minEntrySizeUsd: config.minEntrySizeUsd,
      minEntrySizePct: config.minEntrySizePct,
    }),
    maxEntrySizeUsd: dynamicMaxEntrySizeUsd({
      equityUsd,
      maxEntrySizeUsd: config.maxEntrySizeUsd,
      maxEntrySizePct: config.maxEntrySizePct,
    }),
    maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
    equityUsd,
  });
  return conflict === null ? "" : ` (${conflict.message})`;
}

/** Rotation comparison costs with operator defaults. */
export function resolveRotationCosts(
  harvestCostUsd: number | undefined,
  conversionCostPct: number | undefined,
  minYieldExitAgeMs: number | undefined,
) {
  return {
    harvestCostUsd: harvestCostUsd ?? 0.01,
    conversionCostPct: conversionCostPct ?? 0.05,
    minAgeMs: minYieldExitAgeMs ?? 43_200_000,
  };
}

/** Incumbent position size for rotation comparison (100 default when unknown). */
function resolveIncumbentSizeUsd(incumbentPos: PositionRecord | undefined): number {
  return incumbentPos?.currentValueUsd ?? incumbentPos?.depositedUsd ?? 100;
}

export function incumbentNetAprByPositionId(
  positions: Iterable<PositionRecord>,
  candidatePoolAddress: string,
  poolFeeAprByAddress: ReadonlyMap<
    string,
    { feeAprPct: number; tvlUsd: number; measured: boolean }
  >,
  harvestCostUsd: number,
  conversionCostPct: number,
  timeInRangePctForPosition: (position: PositionRecord) => number,
): Map<string, number> {
  const result = new Map<string, number>();
  for (const incumbent of positions) {
    if (incumbent.poolAddress === candidatePoolAddress) continue;
    const observed = poolFeeAprByAddress.get(incumbent.poolAddress);
    if (observed === undefined || observed.measured !== true) continue;
    const incumbentSizeUsd = resolveIncumbentSizeUsd(incumbent);
    const shareEstimate =
      observed.tvlUsd > 0 && incumbentSizeUsd > 0
        ? Math.min(incumbentSizeUsd / observed.tvlUsd, 1)
        : 0;
    const netApr = runnerNetAprPct({
      grossAprPct: observed.feeAprPct,
      poolTvlUsd: observed.tvlUsd,
      shareEstimate,
      harvestCostUsd,
      conversionCostPct,
      positionSizeUsd: incumbentSizeUsd,
      timeInRangePct: timeInRangePctForPosition(incumbent),
    });
    if (Number.isFinite(netApr) && netApr >= 0) {
      result.set(incumbent.positionId, netApr);
    }
  }
  return result;
}

/** Rotation superiority multiple (doubled on euphoria-damper spikes). */
export function resolveRotationAprMult(
  runnerAprOutlier: boolean,
  rotationAprMult: number | undefined,
): number | undefined {
  return runnerAprOutlier ? (rotationAprMult ?? DEFAULT_ROTATION_APR_MULT) * 2 : rotationAprMult;
}

/** Fallen-angel TP ladder with operator defaults. */
export function resolveFallenAngelLadder(
  currentPrice: number,
  tpRungs: ReadonlyArray<number> | undefined,
  tpFractions: ReadonlyArray<number> | undefined,
  invalidationStopPct: number | undefined,
): ReturnType<typeof buildTpLadder> {
  return buildTpLadder(currentPrice, {
    rungs: tpRungs ?? [0.15, 0.3, 0.5],
    fractions: tpFractions ?? [0.4, 0.3, 0.3],
    invalidationStopPct: invalidationStopPct ?? 0.25,
  });
}

/** Position share of pool TVL, capped at 100% (0 when unmeasurable). */
export function resolvePositionSharePct(tvlUsd: number, currentValueUsd: number): number {
  return tvlUsd > 0 && currentValueUsd > 0 ? Math.min(currentValueUsd / tvlUsd, 1) : 0;
}

/**
 * Daily-fee input to the rebalance gas gate. Paper: measured fees only —
 * modeled fees must not pass the gate (the paper benefit sim zeroes them
 * already). Live: the SDK simulation is the real benefit gate; modeled
 * fees here only size a ~$0.005 threshold.
 */
export function rebalanceDailyFeesUsd(input: {
  readonly paperTrading: boolean | undefined;
  readonly feesMeasured: boolean;
  readonly fees24hUsd: number;
  readonly positionSharePct: number;
}): number {
  const feesUsd = input.paperTrading === true && !input.feesMeasured ? 0 : input.fees24hUsd;
  return feesUsd * input.positionSharePct;
}

/**
 * Grace-floor check: the hard floor binds ONLY the grace bypass — a
 * rebalance satisfying the configured interval on its own terms (incl.
 * interval=0 fast-churn profiles) is never floored.
 */
export function rebalanceFloorSatisfied(
  oorGraceExpired: boolean,
  timeSinceRebalMs: number,
  floorMs: number,
): boolean {
  return !oorGraceExpired || timeSinceRebalMs >= floorMs;
}

/**
 * Timestamp of the last range-establishing event: position open (`timestamp`)
 * or a later REBALANCE/compound (`lastRebalanceAt`). Rows created at ENTER
 * store `lastRebalanceAt = 0` (never rebalanced), so interval, grace-floor,
 * redistribution and flip-cooldown gates must anchor here — using the raw 0
 * makes a fresh position look infinitely old and bypasses every gate.
 */
export function positionRangeChangedOrOpenedAt(pos: {
  readonly timestamp: number;
  readonly lastRebalanceAt: number;
}): number {
  const last =
    Number.isFinite(pos.lastRebalanceAt) && pos.lastRebalanceAt > 0 ? pos.lastRebalanceAt : 0;
  const opened = Number.isFinite(pos.timestamp) && pos.timestamp > 0 ? pos.timestamp : 0;
  return Math.max(last, opened);
}

/** Tracked position targeted by a REBALANCE capital-gate re-check. */
export function resolveRebalanceGatePosition(
  adjustedPositionId: string | undefined,
  decisionPositionId: string | undefined,
  trackedPositions: ReadonlyMap<string, PositionRecord>,
): PositionRecord | undefined {
  const gatePosId = adjustedPositionId ?? decisionPositionId;
  return gatePosId !== undefined ? trackedPositions.get(gatePosId) : undefined;
}

/** Carry the launch lane marker onto an adjusted ENTER (echo/resize);
 *  a proposal that changes the action away from ENTER wins outright. */
function preserveLaunchMarker(
  deterministic: AgentDecision,
  adjusted: AgentDecision,
): AgentDecision {
  if (
    deterministic.positionMode !== undefined &&
    deterministic.action === "ENTER" &&
    adjusted.action === "ENTER"
  ) {
    return { ...adjusted, positionMode: deterministic.positionMode };
  }
  return adjusted;
}

/** Preserve deterministic EXIT reasoning across an advisor echo. */
function preserveExitReasoning(
  originalAction: ActionType,
  decisionAction: ActionType,
  deterministicReasoning: string,
  decision: AgentDecision,
): AgentDecision {
  if (originalAction === "EXIT" && decisionAction === "EXIT" && deterministicReasoning.length > 0) {
    return { ...decision, reasoning: deterministicReasoning };
  }
  return decision;
}

/** Result of applying a validated proposal adjustment. */
export interface CommitProposalDecisionResult {
  readonly decision: AgentDecision;
  readonly hardFloorBlocked: boolean;
}

/** Pure commit step for a validated proposal adjustment: preserve lane/reasoning
 *  markers against the ADJUSTED decision, then apply the ENTER hard floor to
 *  the post-adjustment action. */
export function commitProposalDecision(input: {
  readonly deterministic: AgentDecision;
  readonly adjusted: AgentDecision;
  readonly hardFloorReason: string | null;
}): CommitProposalDecisionResult {
  const { deterministic, adjusted, hardFloorReason } = input;
  let current = preserveLaunchMarker(deterministic, adjusted);
  current = preserveExitReasoning(
    deterministic.action,
    current.action,
    deterministic.reasoning,
    current,
  );
  if (current.action === "ENTER" && hardFloorReason !== null) {
    return {
      decision: {
        action: "HOLD",
        poolAddress: current.poolAddress,
        confidence: 0,
        reasoning: `[proposal-hard-floor] ${hardFloorReason} — agent-proposed ENTER overridden to HOLD`,
      },
      hardFloorBlocked: true,
    };
  }
  return { decision: current, hardFloorBlocked: false };
}

/** Fee/IL leg of the proposal hard floor (null = pass). */
export function feeIlHardFloorReason(
  ilProtectionEnabled: boolean | undefined,
  feeIlRatioKnown: boolean,
  feeIlRatio: number,
  minFeeIlRatio: number,
): string | null {
  if (ilProtectionEnabled === true && feeIlRatioKnown && feeIlRatio < minFeeIlRatio) {
    return `[fee-il-gate] Fee/IL ${feeIlRatio.toFixed(2)} below ${minFeeIlRatio}`;
  }
  return null;
}

/**
 * Drift leg of the proposal hard floor (null = pass). The caller supplies the
 * Blood-primary `drift_rejects` verdict; when the kernel is unavailable its
 * fail-closed failure policy supplies `true` (reject).
 */
export function driftHardFloorReason(
  inLaunchScan: boolean,
  runner: boolean,
  netDriftBins: number,
  maxNegativeDriftBins: number | undefined,
  driftRejected: boolean,
): string | null {
  if (!inLaunchScan && !runner && driftRejected) {
    return `[drift-gate] net drift ${netDriftBins} < ${maxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS}`;
  }
  return null;
}

/** Launch-drift leg of the proposal hard floor (null = pass). */
export function launchDriftHardFloorReason(
  launchScanEnabled: boolean | undefined,
  netDriftBins: number,
  minDriftBins: number | undefined,
): string | null {
  if (
    launchScanEnabled === true &&
    netDriftBins < (minDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS)
  ) {
    return `[launch-drift-gate] net drift ${netDriftBins} < ${minDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS}`;
  }
  return null;
}

/** Proposal with deterministic originals backfilled for validation. */
export function buildProposalToEvaluate(
  agentProposal: AgentProposal,
  decisionAction: ActionType,
  decisionConfidence: number,
): AgentProposal {
  return {
    ...agentProposal,
    ...(agentProposal.originalAction === undefined
      ? { originalAction: decisionAction }
      : undefined),
    ...(agentProposal.originalConfidence === undefined
      ? { originalConfidence: decisionConfidence }
      : undefined),
  };
}

/** Hybrid live EXIT for a paper-tracked position (PAPER_MODE_EXIT_LIVE). */
export function shouldPaperExitGoLive(input: {
  readonly paperTrading: boolean;
  readonly action: string;
  readonly positionPubKey: string | null | undefined;
  readonly paperModeExitLive: boolean;
}): boolean {
  return (
    input.paperTrading &&
    input.action === "EXIT" &&
    input.positionPubKey != null &&
    input.positionPubKey !== "" &&
    input.paperModeExitLive
  );
}

/** SOL-funded ENTER failing on a funding condition: capacity, not an error. */
export function isCapacityExecutionFailure(
  action: ActionType,
  solFunded: boolean,
  executionError: string | undefined,
): boolean {
  return action === "ENTER" && solFunded && isEntryFundingConditionError(executionError);
}
