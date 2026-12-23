/**
 * Universe/discovery state and scan-set assembly for the live engine.
 */

import { addBoundedSet, setBoundedMap } from "../bounded-collections.js";
import { advanceScreenedCandidates } from "../candidate-discovery.js";
import { transitionCandidate } from "../candidate-policy.js";
import { SOL_MINT } from "../constants.js";
import { DiscoveredStatsCache } from "../discovered-stats-cache.js";
import { effectiveSolPriceUsd } from "../entry-sol-budget.js";
import { finiteNonNegativeNumber } from "../execution-helpers.js";
import { failOpenFallenAngel, evaluateFallenAngelDiscovery } from "../fallen-angel-discovery.js";
import { identifyAssetMint } from "../fallen-angel-service.js";
import { getGeckoPoolOhlcv } from "../gecko-ohlcv-service.js";
import {
  gateAndRankLaunchPools,
  resolveLaunchUniverseFetchSize,
  summarizeLaunchRejections,
} from "../launch-gate.js";
import {
  gateAndRankMarketPools,
  resolveMarketScanConfig,
  resolveUniversePageSize,
  summarizeRejections,
} from "../market-gate.js";
import {
  evaluateDlmmProPaperLane,
  dlmmProPaperConfigFrom,
  summarizeDlmmProPaperBook,
} from "../dlmm-pro-paper-service.js";
import {
  evaluateOrcaPaperLane,
  orcaPaperConfigFrom,
  summarizeOrcaPaperBook,
} from "../orca-paper-service.js";
import { paperCloseCostDepsFromConfig, shadowHedgeExecConfigFromConfig } from "../paper-ledger.js";
import { shouldDiscoverPools } from "../pool-policy.js";
import { toRaydiumPoolSnapshot } from "../raydium-market-service.js";
import {
  evaluateRaydiumPaperLane,
  raydiumPaperConfigFrom,
  summarizeRaydiumPaperBook,
} from "../raydium-paper-service.js";
import { isDefinitiveUnroutableQuoteError, routeProbeAmountAtomic } from "../route-probe.js";
import { getCachedRugCheckReport } from "../rugcheck-service.js";
import { buildActiveScanSet } from "../scan-set.js";
import { solBidResearchActive } from "../sol-bid-research.js";
import {
  DlmmProPaperPositionRecord,
  OrcaPaperPositionRecord,
  RaydiumPaperPositionRecord,
  TokenCandidateRecord,
} from "../types.js";
import {
  isActiveUniverseSafetyExclusion,
  MAX_UNIVERSE_SAFETY_EXCLUSIONS,
  pruneUniverseSafetyExclusions,
  serializeUniverseSafetyExclusion,
  UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX,
  universeSafetyExclusionKey,
  type UniverseSafetyExclusion,
} from "../universe-safety-exclusion.js";
import { assertVenueExecutionMode } from "../venues/registry.js";
import { WashEvidence } from "../wash-forensics.js";
import {
  MAX_CANDIDATE_CACHE_ENTRIES,
  MAX_CANDIDATE_POOL_ENTRIES,
  logger,
} from "./cycle-support.js";
import {
  launchGateConfig,
  loadDiscoveryPools,
  loadPersistedCandidates,
  refreshWashEvidence,
} from "./pool-state-hydration.js";
import { PositionReconcileResult } from "./position-reconcile.js";
import { DEFAULT_RUNNER_MIN_FEE_APR } from "../market-runner.js";
import { buildRunnerSlotClaims, type RunnerSlotClaim } from "./runner-slot-claim.js";
import {
  collectRoutableMints,
  resolveCandidateWallet,
  resolveMarketActiveCount,
  resolveUniversePageRequestCount,
} from "./program-policy.js";
import { Cause, Effect, Option } from "effect";
import type { GeckoOhlcvSignals } from "../gecko-ohlcv-service.js";
import type { LaunchPoolRank } from "../launch-gate.js";
import type { MarketPoolRank } from "../market-gate.js";
import type { DlmmProPoolObservation } from "../dlmm-pro-market-service.js";
import type { OrcaPoolObservation } from "../orca-market-service.js";
import type { RaydiumPoolObservation } from "../raydium-market-service.js";
import type { RugCheckReport } from "../rugcheck-service.js";
import type {
  DiscoveredPool,
  DlmmProMarketApi,
  OrcaMarketApi,
  RaydiumMarketApi,
  ScreenedPool,
} from "../services.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

/** Fresh Jupiter route-probe budget per autonomous-candidate refresh. */
const MAX_FRESH_ROUTE_PROBES_PER_CYCLE = 2;
/** Bound the per-mint probe-freshness map to active/recent candidate mints. */
const MAX_TRACKED_ROUTE_PROBE_MINTS = 5000;

type RouteProbeQuoteSwap = NonNullable<LiveProgramRuntime["adapter"]["quoteSwap"]>;

interface CachedRouteProbeDirections {
  readonly solToToken: boolean | null;
  readonly tokenToSol: boolean | null;
}

function readCachedRouteProbeDirections(
  rt: LiveProgramRuntime,
  nonSolMints: ReadonlyArray<string>,
) {
  const cachedByDirection = new Map<string, CachedRouteProbeDirections>();
  const pendingMints: string[] = [];
  for (const mint of nonSolMints) {
    const cached = {
      solToToken: rt.readRouteProbeCache(`sol-to-token:${mint}`),
      tokenToSol: rt.readRouteProbeCache(`token-to-sol:${mint}`),
    };
    cachedByDirection.set(mint, cached);
    const knownFalse = cached.solToToken === false || cached.tokenToSol === false;
    const knownTrue = cached.solToToken === true && cached.tokenToSol === true;
    if (!knownFalse && !knownTrue) pendingMints.push(mint);
  }
  return { cachedByDirection, pendingMints };
}

function selectFreshRouteProbeMints(
  rt: LiveProgramRuntime,
  eligibleForProbe: ReadonlySet<string>,
): ReadonlyArray<string> {
  if (eligibleForProbe.size === 0) return [];
  // Fairness keyed by mint identity, not candidate position: reordering the
  // candidate list (or an early return on missing decimals) can never starve
  // a mint. Never-probed mints (-1) come first, ties break on mint address.
  const candidates = [...eligibleForProbe]
    .map((mint) => ({
      mint,
      lastSelected: rt.routeProbeLastSelectedSequence.get(mint) ?? -1,
    }))
    .sort((a, b) => a.lastSelected - b.lastSelected || a.mint.localeCompare(b.mint));
  const selectedMints = candidates
    .slice(0, MAX_FRESH_ROUTE_PROBES_PER_CYCLE)
    .map((candidate) => candidate.mint);
  for (const mint of selectedMints) {
    rt.routeProbeSelectionSequence += 1;
    setBoundedMap(
      rt.routeProbeLastSelectedSequence,
      mint,
      rt.routeProbeSelectionSequence,
      MAX_TRACKED_ROUTE_PROBE_MINTS,
    );
  }
  return selectedMints;
}

interface RouteDirectionProbeOutcome {
  readonly available: boolean;
  /** True only when this verdict is safe to cache (always for success; only definitive unroutable for failure). */
  readonly cacheable: boolean;
}

function probeRouteDirection(
  rt: LiveProgramRuntime,
  direction: "sol-to-token" | "token-to-sol",
  mint: string,
  cachedValue: boolean | null,
  quote: Effect.Effect<unknown, Error>,
): Effect.Effect<RouteDirectionProbeOutcome, never> {
  if (cachedValue !== null) return Effect.succeed({ available: cachedValue, cacheable: false });
  // catchCause, not catch: a defect (e.g. a sync throw from a malformed mint
  // in the quote path) must degrade to "route unavailable" for this probe,
  // never fail the whole refresh. Transient failures (429/5xx/network/timeout)
  // return unavailable for THIS cycle without writing a negative cache entry,
  // so a healthy mint recovers on the very next cycle; only definitive
  // unroutable verdicts are negatively cached.
  return quote.pipe(
    Effect.as<RouteDirectionProbeOutcome>({ available: true, cacheable: true }),
    Effect.catchCause((cause) => {
      const error = Option.getOrNull(Cause.findErrorOption(cause));
      return Effect.succeed<RouteDirectionProbeOutcome>({
        available: false,
        cacheable: error !== null && isDefinitiveUnroutableQuoteError(error),
      });
    }),
    Effect.tap((outcome) =>
      Effect.sync(() => {
        if (outcome.cacheable) rt.writeRouteProbeCache(`${direction}:${mint}`, outcome.available);
      }),
    ),
  );
}

function probeFreshMintRoutes(
  rt: LiveProgramRuntime,
  quoteSwap: RouteProbeQuoteSwap,
  mint: string,
  input: {
    readonly solAtomic: bigint;
    readonly tokenPrice: number;
    readonly decimals: number | undefined;
    readonly cached: CachedRouteProbeDirections | undefined;
  },
): Effect.Effect<boolean, never> {
  const tokenAtomic =
    input.decimals === undefined ? 0n : routeProbeAmountAtomic(input.tokenPrice, input.decimals);
  if (input.solAtomic === 0n || tokenAtomic === 0n) return Effect.succeed(false);
  const slippageBps = rt.config.maxSwapSlippageBps;
  return Effect.all(
    [
      probeRouteDirection(
        rt,
        "sol-to-token",
        mint,
        input.cached?.solToToken ?? null,
        quoteSwap({
          inputMint: SOL_MINT,
          outputMint: mint,
          amountAtomic: input.solAtomic,
          slippageBps,
          jupiterLane: "advisory",
        }),
      ),
      probeRouteDirection(
        rt,
        "token-to-sol",
        mint,
        input.cached?.tokenToSol ?? null,
        quoteSwap({
          inputMint: mint,
          outputMint: SOL_MINT,
          amountAtomic: tokenAtomic,
          slippageBps,
          jupiterLane: "advisory",
        }),
      ),
    ],
    { concurrency: 4 },
  ).pipe(Effect.map(([solToToken, tokenToSol]) => solToToken.available && tokenToSol.available));
}

interface CandidateRouteAvailability {
  readonly routableMints: ReadonlySet<string>;
  /** Pending mints deferred past this cycle's fresh-probe cap (not a negative verdict). */
  readonly deferredMints: ReadonlySet<string>;
}

function refreshCandidateRouteAvailability(args: {
  readonly rt: LiveProgramRuntime;
  readonly quoteSwap: RouteProbeQuoteSwap;
  readonly nonSolMints: ReadonlyArray<string>;
  readonly tokenPrices: ReadonlyMap<string, number>;
  readonly fetchSolPriceUsd: () => Effect.Effect<number, never>;
  readonly fetchProbeDecimals: (
    mints: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, number>, never>;
}): Effect.Effect<CandidateRouteAvailability, never> {
  return Effect.gen(function* () {
    const { rt, quoteSwap, nonSolMints, tokenPrices } = args;
    // Sweep expired route-probe cache entries once per refresh: discovery
    // keeps finding new mints, so without pruning expired keys would
    // accumulate for the process lifetime.
    rt.pruneRouteProbeCache();
    // Read cached route verdicts synchronously for EVERY candidate mint:
    // both directions cached resolves without any Jupiter quote, and a
    // cached negative (either direction unavailable) resolves false.
    const { cachedByDirection, pendingMints } = readCachedRouteProbeDirections(rt, nonSolMints);
    // Bound FRESH Jupiter quotes per cycle: uncached mints beyond the cap
    // defer to later cycles instead of serializing 16-19 probes through
    // Jupiter's FIFO gate and starving the scan budget. Rotate through the
    // full candidate order so every pending mint is probed fairly.
    const eligibleForProbe = new Set(
      pendingMints.filter((mint) => (tokenPrices.get(mint) ?? 0) > 0),
    );
    const selectedMints = selectFreshRouteProbeMints(rt, eligibleForProbe);
    const selectedMintSet = new Set(selectedMints);
    const deferredMints = new Set(
      [...eligibleForProbe].filter((mint) => !selectedMintSet.has(mint)),
    );
    if (deferredMints.size > 0) {
      logger.info("Route probes deferred to next cycle", {
        deferredMints: deferredMints.size,
        probedMints: selectedMints,
        perCycleCap: MAX_FRESH_ROUTE_PROBES_PER_CYCLE,
        pendingMints: eligibleForProbe.size,
      });
    }
    const selectedResults = new Map<string, boolean>();
    if (selectedMints.length > 0) {
      const solPrice = yield* args.fetchSolPriceUsd();
      const solAtomic = routeProbeAmountAtomic(solPrice, 9);
      const probeCandidates =
        solAtomic === 0n ? [] : selectedMints.filter((mint) => (tokenPrices.get(mint) ?? 0) > 0);
      const decimalsByMint = yield* args.fetchProbeDecimals(probeCandidates);
      yield* Effect.all(
        probeCandidates.map((mint) =>
          probeFreshMintRoutes(rt, quoteSwap, mint, {
            solAtomic,
            tokenPrice: tokenPrices.get(mint) ?? 0,
            decimals: decimalsByMint.get(mint),
            cached: cachedByDirection.get(mint),
          }).pipe(
            Effect.tap((available) => Effect.sync(() => selectedResults.set(mint, available))),
          ),
        ),
        { concurrency: 4 },
      );
    }
    const routeAvailableResults = nonSolMints.map((mint) => {
      const selected = selectedResults.get(mint);
      if (selected !== undefined) return selected;
      const cached = cachedByDirection.get(mint);
      return cached?.solToToken === true && cached?.tokenToSol === true;
    });
    return {
      routableMints: collectRoutableMints(nonSolMints, routeAvailableResults),
      deferredMints,
    };
  });
}

/**

 * Universe refresh, market-scan, watchlist/candidate scan-set assembly and the
 * read-only Raydium/Orca side-lane wiring extracted from program.ts.
 */

export function installScanUniverseHelpers(rt: LiveProgramRuntime): void {
  /**
   * Persist `rejected` on this pool's candidate for a safety verdict that no
   * configuration can rehabilitate.
   *
   * `rejected` was unreachable from the engine: the only producer is a
   * `hard_safety_failure` scan verdict, and the discovery pass always builds
   * `{ kind: "safe" }`. A blacklisted pool's candidate therefore stayed
   * `eligible` in SQL and kept being counted every cycle.
   *
   * Only the third-party Data-API blacklist uses this, because `rejected` has
   * no outgoing edge: the operator-configurable gates (transfer-fee legs via
   * ALLOW_TRANSFER_FEE_TOKENS, the operator-maintained token/deployer
   * blacklist, freeze-authority adjudication) must stay re-evaluable instead.
   */
  function rejectCandidatesForPool(
    poolAddress: string,
    reason: string,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      for (const candidate of rt.autonomousCandidates.values()) {
        if (candidate.poolAddress !== poolAddress || candidate.state === "rejected") continue;
        const rejectedCandidate = transitionCandidate(
          candidate,
          {
            kind: "scan",
            observedAt: Date.now(),
            health: { kind: "hard_safety_failure", reason },
          },
          {
            minHealthyScans: rt.config.candidateMinHealthyScans,
            minObservationMs: rt.config.candidateMinObservationMs,
          },
        );
        setBoundedMap(
          rt.autonomousCandidates,
          rejectedCandidate.id,
          rejectedCandidate,
          MAX_CANDIDATE_CACHE_ENTRIES,
        );
        // catchCause, not catch: saveTokenCandidate wraps Effect.sync, so a
        // SQLite throw surfaces as a DEFECT and would kill the scheduler fiber.
        // The in-memory rejection stands regardless — the row is advisory.
        yield* rt.db.saveTokenCandidate(rejectedCandidate).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() =>
              logger.warn("Rejected-candidate persistence failed", {
                candidate: rejectedCandidate.id,
                cause: String(cause),
              }),
            ),
          ),
        );
      }
    });
  }
  /**
   * Issue #591 persisted safety exclusions, mirrored in memory. Load is
   * fail-open (a read failure keeps the in-memory set; the full per-pool
   * screen still gates every ENTER) and prunes expired/malformed/over-cap
   * DB rows so the store stays bounded. Record/clear are best-effort
   * persistence under an always-applied in-memory update: a failed write
   * only costs a re-screen after restart, never an unsafe admission.
   */
  function loadUniverseSafetyExclusions(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      rt.universeSafetyExclusions ??= new Map<string, UniverseSafetyExclusion>();
      const rows = yield* rt.db
        .getMetadataByPrefix(UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (rows === null) return;
      const { active, staleKeys } = pruneUniverseSafetyExclusions(rows, Date.now());
      rt.universeSafetyExclusions = active;
      for (const key of staleKeys) {
        yield* rt.db.deleteMetadata(key).pipe(Effect.catch(() => Effect.void));
      }
    });
  }
  function recordUniverseSafetyExclusion(
    entry: UniverseSafetyExclusion,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      rt.universeSafetyExclusions ??= new Map<string, UniverseSafetyExclusion>();
      for (const [poolAddress, existing] of rt.universeSafetyExclusions) {
        if (entry.recordedAtMs >= existing.expiresAtMs) {
          rt.universeSafetyExclusions.delete(poolAddress);
        }
      }
      rt.universeSafetyExclusions.set(entry.poolAddress, entry);
      if (rt.universeSafetyExclusions.size > MAX_UNIVERSE_SAFETY_EXCLUSIONS) {
        const soonestExpiring = [...rt.universeSafetyExclusions.values()].sort(
          (a, b) => a.expiresAtMs - b.expiresAtMs,
        );
        const overflow = rt.universeSafetyExclusions.size - MAX_UNIVERSE_SAFETY_EXCLUSIONS;
        for (const dropped of soonestExpiring.slice(0, overflow)) {
          rt.universeSafetyExclusions.delete(dropped.poolAddress);
        }
      }
      yield* rt.db
        .setMetadata(
          universeSafetyExclusionKey(entry.poolAddress),
          serializeUniverseSafetyExclusion(entry),
        )
        .pipe(
          Effect.catch((err) =>
            Effect.sync(() =>
              logger.warn("Universe safety exclusion persistence failed", {
                pool: entry.poolAddress,
                err: String(err),
              }),
            ),
          ),
        );
    });
  }
  function clearUniverseSafetyExclusion(poolAddress: string): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      if (rt.universeSafetyExclusions?.delete(poolAddress) !== true) return;
      yield* rt.db
        .deleteMetadata(universeSafetyExclusionKey(poolAddress))
        .pipe(Effect.catch(() => Effect.void));
    });
  }
  /** Leg mints already known for a pool without any RPC (ranked rows, last read). */
  function knownPoolMints(
    poolAddress: string,
  ): { readonly tokenX: string; readonly tokenY: string } | null {
    const market = rt.marketRankedByAddress.get(poolAddress)?.pool;
    if (market !== undefined) return { tokenX: market.tokenX, tokenY: market.tokenY };
    const launch = rt.launchRankedByAddress.get(poolAddress)?.pool;
    if (launch !== undefined) return { tokenX: launch.tokenX, tokenY: launch.tokenY };
    const lastKnown = rt.lastKnownPoolStates.get(poolAddress);
    if (lastKnown !== undefined) {
      return { tokenX: lastKnown.tokenX, tokenY: lastKnown.tokenY };
    }
    return null;
  }
  /**
   * True when a positionless pool is under an active #591 exclusion for its
   * CURRENT mints + transfer-fee flag. Unknown mints never match (the pool
   * stays in the scan set and the full screen adjudicates).
   */
  function isUniverseSafetyExcluded(poolAddress: string): boolean {
    const entry = rt.universeSafetyExclusions?.get(poolAddress);
    if (entry === undefined) return false;
    const mints = knownPoolMints(poolAddress);
    if (mints === null) return false;
    return isActiveUniverseSafetyExclusion(entry, {
      tokenX: mints.tokenX,
      tokenY: mints.tokenY,
      allowTransferFeeTokens: rt.config.allowTransferFeeTokens === true,
      nowMs: Date.now(),
    });
  }
  function pruneClosedPaperFeeAccruals(): void {
    for (const positionId of rt.paperFeeAccrualAt.keys()) {
      if (!rt.trackedPositions.has(positionId)) {
        rt.paperFeeAccrualAt.delete(positionId);
        rt.hedgeShadowUnhedgeableNoted.delete(positionId);
      }
    }
    for (const positionId of rt.paperPendingCompoundFeesUsd.keys()) {
      if (!rt.trackedPositions.has(positionId)) rt.paperPendingCompoundFeesUsd.delete(positionId);
    }
    for (const positionId of rt.paperLastCompoundAt.keys()) {
      if (!rt.trackedPositions.has(positionId)) rt.paperLastCompoundAt.delete(positionId);
    }
  }
  // Dispatch-deps builders for the in-slot ENTER tail: the executor wiring
  // (entry APR, rotation arm, runner floor, harvest values) must not drift
  // between lanes. exactOptionalPropertyTypes-safe.
  rt.runnerDispatchDeps = (poolAddress: string) => {
    // Yield-regression baseline must be MEASURED: a modeled (gecko) entry
    // APR off the generic binStep model can overstate the true rate ~4x, so
    // the first datapi print would tautologically read <50% of baseline and
    // confidence-1 EXIT at maturity. Unmeasured → no baseline (gate inert).
    const observedApr = rt.poolFeeAprByAddress.get(poolAddress);
    const entryAprPct = observedApr?.measured === true ? observedApr.feeAprPct : undefined;
    return {
      ...(entryAprPct !== undefined ? { entryAprPct } : undefined),
      poolAprByAddress: rt.poolFeeAprByAddress,
      ...(rt.config.marketScanRotationArmMs !== undefined
        ? { rotationArmMs: rt.config.marketScanRotationArmMs }
        : undefined),
      ...(rt.config.marketScanRunnerMinFeeApr !== undefined
        ? { runnerMinFeeApr: rt.config.marketScanRunnerMinFeeApr }
        : undefined),
    };
  };
  rt.harvestDispatchDeps = () => ({
    harvestGate: {
      harvestMinNetUsd: rt.config.harvestMinNetUsd,
      harvestMaxCostPct: rt.config.harvestMaxCostPct,
      harvestTxCostUsdEst: rt.config.harvestTxCostUsdEst,
    },
  });
  // Live close costs (liveCloseCostsUsd): the exit-swap cost and the per-claim
  // tx cost the live ledger previously never debited. Spread into every
  // executeLive dispatch so paper and live price a close the same way.
  rt.liveCostDispatchDeps = () => ({
    runnerSwapCostPct: rt.config.runnerSwapCostPct,
    feeCaptureHarvestCostUsd: rt.config.feeCaptureHarvestCostUsd,
    // AX-R / #620: full validated live cycle SOL price for the ENTER stamp /
    // EXIT conversion. Deliberately NOT `entrySolPriceUsd` (the budget-capped
    // reserve estimate, SOL-funded mode only) and never a static
    // config price: absent → executors keep SOL realized NULL.
    ...(rt.liveCycleSolPriceUsd !== null
      ? { cycleSolPriceUsd: rt.liveCycleSolPriceUsd }
      : undefined),
  });
  rt.rugDispatchDeps = () => ({
    rugExitLossPct: rt.config.rugExitLossPct,
    rugTokenBlockMs: rt.config.rugTokenBlockMs,
    stablecoinMints: rt.config.stablecoinMints,
  });
  // ─── Launch-mode execution state (Launch Mode v2) ────────────────────────
  // The launch radar's admitted pool set, populated by refreshLaunchScan ONLY
  // when both launchScanEnabled AND launchExecutionEnabled are on (the default
  // path never fills it, so the scan loop and ENTER gates below stay
  // behavior-identical).
  // Paper close-time cost wiring (paperCloseCostsUsd): the same cost knobs the
  // expected-profit ENTER gate assumes, so the ledger and the gate agree.
  rt.paperCostDispatchDeps = () => {
    const hedgeShadow = shadowHedgeExecConfigFromConfig(rt.config);
    // W3-FIDELITY: live cycle SOL price when enabled; walletless paper falls back to fixture.
    const dynamicPaperSolPriceUsd = effectiveSolPriceUsd(
      rt.entrySolPriceUsd,
      rt.liveCycleSolPriceUsd,
    );
    const paperSolPriceUsd =
      rt.config.paperUseLiveSolPrice !== false && dynamicPaperSolPriceUsd > 0
        ? dynamicPaperSolPriceUsd
        : rt.config.solPriceUsd;
    return {
      // Shared selected paper close-cost wiring (same helper feeds TA projection).
      ...paperCloseCostDepsFromConfig(rt.config, rt.liveCycleSolPriceUsd),
      solPriceUsd: paperSolPriceUsd,
      ...(solBidResearchActive(rt.config.solBidResearchEnabled, rt.config.paperTrading)
        ? { solBidResearch: true }
        : undefined),
      ...(hedgeShadow !== undefined ? { hedgeShadow } : undefined),
      rebalanceCostUsd: rt.config.rebalanceGasCostSol * paperSolPriceUsd,
      debitPaperCash: (sizeUsd: number): void => {
        if (finiteNonNegativeNumber(sizeUsd)) rt.paperCashUsd -= sizeUsd;
      },
      creditPaperCash: (netCreditUsd: number): void => {
        if (Number.isFinite(netCreditUsd)) rt.paperCashUsd += netCreditUsd;
      },
      lockPaperRent: (rentLockUsd: number): void => {
        if (finiteNonNegativeNumber(rentLockUsd)) rt.paperRentLockedUsd += rentLockUsd;
      },
      releasePaperRent: (rentLockUsd: number): void => {
        if (finiteNonNegativeNumber(rentLockUsd)) {
          rt.paperRentLockedUsd = Math.max(rt.paperRentLockedUsd - rentLockUsd, 0);
        }
      },
    };
  };
  rt.runnerAdmittedPoolSet = (): ReadonlySet<string> => rt.runnerAdmittedPoolsCache;
  // Rebuild the active scan set via the pure buildActiveScanSet helper
  // (engine/scan-set.ts): the approved (watchlist) snapshot, the market-scan
  // top-K, eligible autonomous candidates, fallen-angel candidates and launch
  // pools — plus every held pool. Held pools must survive every rebuild: a
  // pool that drops out of the market top-K while a position is still open
  // needs its protective exits (timebox/max-age/fee-il) evaluated until it
  // actually closes. Previously only refreshPoolsToScan (reconcile path)
  // added held pools and runScanCycle's rebuild wiped them, so survivors
  // were never re-scanned. Several positions can share a pool, so the held
  // set dedupes on the address.
  rt.rebuildPoolsToScan = (): void => {
    const heldPools = new Set<string>();
    for (const pos of rt.trackedPositions.values()) heldPools.add(pos.poolAddress);
    const scanSet = buildActiveScanSet({
      approvedPoolAddresses: rt.approvedPoolAddresses,
      marketScanPools: rt.marketScanPools,
      autonomousCandidatePools: rt.autonomousCandidatePools,
      fallenAngelCandidatePools: rt.fallenAngelCandidatePools,
      launchScanPools: rt.launchScanPools,
      heldPoolAddresses: heldPools,
      candidateRotationOffset: rt.positionlessCandidateCursor,
      // Measured-APR ordering: the cycle's ENTER slots reach the hottest
      // measured pool first instead of whoever the universe listed first.
      measuredAprPct: (poolAddress) => {
        const entry = rt.poolFeeAprByAddress.get(poolAddress);
        // Same provenance rule as the runner lane: a modeled (gecko) or
        // fabricated (heuristic) APR never ranks a candidate.
        return entry !== undefined && entry.measured ? entry.feeAprPct : null;
      },
    });
    // Issue #591: positionless pools under an active deterministic safety
    // exclusion leave the scan set entirely — no getPoolState, datapi detail,
    // token-risk/active-slice prefetch, or per-cycle audit. Held pools are
    // never filtered (exits always evaluate); the market gate independently
    // rejects these pools at refresh so they also stop consuming TOP_K slots.
    rt.poolsToScan = scanSet.filter(
      (poolAddress) => heldPools.has(poolAddress) || !isUniverseSafetyExcluded(poolAddress),
    );
    rt.runnerAdmittedPoolsCache = new Set([
      ...rt.approvedPoolAddresses,
      ...rt.marketScanPools,
      ...rt.autonomousCandidatePools,
      ...rt.launchScanPools,
    ]);
    rt.runnerSlotClaims = buildRunnerSlotClaims({
      runnerLaneArmed: rt.config.marketScanRunnerEnabled === true,
      poolsToScan: rt.poolsToScan,
      heldPools,
      admittedPools: rt.runnerAdmittedPoolsCache,
      runnerFloorAprPct: rt.config.marketScanRunnerMinFeeApr ?? DEFAULT_RUNNER_MIN_FEE_APR,
      requiredCycles: rt.config.marketScanRunnerConfirmCycles ?? 2,
      scannedApr: rt.poolFeeAprByAddress,
      refreshedMarketApr: rt.marketRankedByAddress,
      refreshedLaunchPools: rt.launchRankedByAddress,
    });
  };
  rt.refreshPoolsToScan = (reconcileResult: PositionReconcileResult) => {
    rt.unresolvedPoolAddresses = new Set(reconcileResult.unresolvedPoolAddresses);
    rt.rebuildPoolsToScan();
  };
  rt.refreshAutonomousCandidates = (scanOrdinal: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.config.autonomousTokenMode === "off") return;
      // Market-scan mode replaces the rotating single-page discovery with the
      // ranked universe snapshot (refreshed on MARKET_SCAN_REFRESH_INTERVAL_MS),
      // so candidates always mirror the freshest gate — no manual whitelist.
      const screened: ReadonlyArray<ScreenedPool> =
        rt.config.marketScanEnabled === true && rt.marketRankedPools.length > 0
          ? rt.marketRankedPools.slice(0, rt.config.candidateScanLimit).map((rank) => ({
              address: rank.pool.address,
              tvlUsd: rank.pool.tvlUsd,
              volume24hUsd: rank.pool.volume24hUsd,
              fees24hUsd: rank.pool.fees24hUsd,
              apr: rank.pool.apr,
              // Same convention as the screener: annualized fee/TVL.
              feeIlRatio: rank.feeAprPct / 100,
              volumeAuth: 1,
              binUtilization: 0,
              tokenX: rank.pool.tokenX,
              tokenY: rank.pool.tokenY,
              ...(rank.pool.createdAtMs === undefined
                ? undefined
                : { createdAtMs: rank.pool.createdAtMs }),
            }))
          : yield* rt.screener.screenPools(scanOrdinal).pipe(
              Effect.catch((error) => {
                logger.warn("Autonomous candidate discovery failed", {
                  error: String(error),
                });
                // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                return Effect.succeed([] as ReadonlyArray<ScreenedPool>);
              }),
            );
      const now = Date.now();
      /**
       * The one state advance a candidate is owed this cycle, or null.
       *
       * `cooling_down` returns to discovery once its cooldown lapsed. `entered`
       * returns to discovery when its pool holds NO tracked position — the
       * close may have happened through reconcile, an empty reap or a paper
       * exit, none of which pass through the EXIT tail that used to be the only
       * `cooldown_started` writer. Without this branch a candidate is "entered"
       * forever and its token is never re-admitted for the life of the row.
       */
      function candidateSettlementEvent(
        candidate: TokenCandidateRecord,
        poolsWithPositions: ReadonlySet<string>,
        observedAt: number,
      ): Parameters<typeof transitionCandidate>[1] | null {
        if (candidate.state === "cooling_down" && candidate.cooldownUntil !== null) {
          return { kind: "cooldown_elapsed", occurredAt: observedAt };
        }
        if (candidate.state === "entered" && !poolsWithPositions.has(candidate.poolAddress)) {
          // Same re-entry window the decision tail arms on a normal exit, so an
          // externally-closed position cannot re-qualify immediately.
          return {
            kind: "entry_closed",
            occurredAt: observedAt,
            cooldownUntil: observedAt + rt.config.minReentryCooldownMs,
          };
        }
        return null;
      }

      function settleCandidateStates(observedAt: number): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const poolsWithPositions = new Set<string>();
          for (const pos of rt.trackedPositions.values()) poolsWithPositions.add(pos.poolAddress);
          for (const candidate of rt.autonomousCandidates.values()) {
            const event = candidateSettlementEvent(candidate, poolsWithPositions, observedAt);
            if (event === null) continue;
            const advancedCandidate = transitionCandidate(candidate, event, {
              minHealthyScans: rt.config.candidateMinHealthyScans,
              minObservationMs: rt.config.candidateMinObservationMs,
            });
            if (advancedCandidate === candidate) continue;
            setBoundedMap(
              rt.autonomousCandidates,
              advancedCandidate.id,
              advancedCandidate,
              MAX_CANDIDATE_CACHE_ENTRIES,
            );
            yield* rt.db
              .saveTokenCandidate(advancedCandidate)
              .pipe(Effect.catch(() => Effect.void));
          }
        });
      }

      yield* settleCandidateStates(now);
      const candidatePools = screened
        .filter(
          (pool) =>
            rt.config.candidateMinPoolAgeMs <= 0 ||
            (pool.createdAtMs !== undefined &&
              now - pool.createdAtMs >= rt.config.candidateMinPoolAgeMs),
        )
        .slice(0, rt.config.candidateScanLimit);
      const mints = [...new Set(candidatePools.flatMap((pool) => [pool.tokenX, pool.tokenY]))];
      const priceEvidence =
        rt.adapter.getTokenPriceEvidence === undefined
          ? []
          : yield* rt.adapter
              .getTokenPriceEvidence(mints)
              .pipe(Effect.catch(() => Effect.succeed([])));
      function fetchSolPriceUsd(): Effect.Effect<number, never> {
        return Effect.gen(function* () {
          const prices = yield* rt.adapter
            .getTokenPrices([SOL_MINT], { useFallback: false })
            .pipe(Effect.catch(() => Effect.succeed<Record<string, number>>({})));
          return prices[SOL_MINT] ?? 0;
        });
      }

      function fetchProbeDecimals(nonSolMints: ReadonlyArray<string>) {
        return Effect.gen(function* () {
          const decimalsByMint = new Map<string, number>();
          for (const mint of nonSolMints) {
            const decimals = yield* rt.adapter
              .getTokenDecimals(mint)
              .pipe(Effect.catch(() => Effect.succeed(null)));
            if (decimals !== null) decimalsByMint.set(mint, decimals);
          }
          return decimalsByMint;
        });
      }

      const priceEvidenceByMint = new Map(
        priceEvidence.map((evidence) => [evidence.mint, evidence.priceUsd]),
      );
      const nonSolMints = mints.filter((mint) => mint !== SOL_MINT);
      const routeAvailability: CandidateRouteAvailability =
        rt.adapter.quoteSwap === undefined
          ? { routableMints: new Set<string>(), deferredMints: new Set<string>() }
          : yield* refreshCandidateRouteAvailability({
              rt,
              quoteSwap: rt.adapter.quoteSwap,
              nonSolMints,
              tokenPrices: priceEvidenceByMint,
              fetchSolPriceUsd,
              fetchProbeDecimals,
            });
      const advanced = advanceScreenedCandidates({
        walletAddress: rt.autonomousCandidateWallet,
        agentInstanceId: rt.config.agentInstanceId,
        screenedPools: candidatePools,
        existingCandidates: Array.from(rt.autonomousCandidates.values()),
        priceEvidence,
        routeAvailableMints: routeAvailability.routableMints,
        deferredRouteMints: routeAvailability.deferredMints,
        now: Date.now(),
        policy: {
          minHealthyScans: rt.config.candidateMinHealthyScans,
          minObservationMs: rt.config.candidateMinObservationMs,
        },
        maxMarketDataAgeMs: rt.config.maxMarketDataAgeMs,
      });
      for (const candidate of advanced.updatedCandidates) {
        addBoundedSet(
          rt.autonomousCandidatePoolAddresses,
          candidate.poolAddress,
          MAX_CANDIDATE_CACHE_ENTRIES,
        );
        yield* rt.db.saveTokenCandidate(candidate).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              setBoundedMap(
                rt.autonomousCandidates,
                candidate.id,
                candidate,
                MAX_CANDIDATE_CACHE_ENTRIES,
              );
            }),
          ),
          Effect.catch((error) =>
            Effect.sync(() => {
              logger.warn("Autonomous candidate persistence failed", {
                candidate: candidate.id,
                error: String(error),
              });
            }),
          ),
        );
      }
      rt.autonomousCandidatePools.clear();
      for (const poolAddress of advanced.eligiblePoolAddresses) {
        rt.autonomousCandidatePools.add(poolAddress);
        if (!rt.poolsToScan.includes(poolAddress)) rt.poolsToScan.push(poolAddress);
      }
    });
  // Fallen-angel discovery refresh (Wave 19). Opt-in via FALLEN_ANGEL_ENABLED.
  // Re-runs the gate each cycle over a fresh discovery page (any TVL above
  // fallenAngelMinTvlUsd) and feeds qualified pools into poolsToScan. RugCheck
  // reports use a bounded TTL cache; the gecko OHLCV fetch is shared with the
  // main stats path and bounded by the discovery page size.
  rt.refreshFallenAngelCandidates = (_scanOrdinal: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.config.fallenAngelEnabled !== true || !shouldDiscoverPools(rt.config)) return;
      const refreshNow = Date.now();
      if (refreshNow - rt.lastFallenAngelRefreshAtMs < rt.FALLEN_ANGEL_REFRESH_INTERVAL_MS) return;
      // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
      const discovered = yield* (
        rt.adapter
          .discoverPools(rt.fallenAngelPageOrdinal)
          // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<DiscoveredPool>)))
      );
      if (discovered.length === 0) return;
      rt.lastFallenAngelRefreshAtMs = refreshNow;
      rt.fallenAngelPageOrdinal++;

      const fetchSignals = async (pool: {
        readonly address: string;
        readonly tokenX: string;
        readonly tokenY: string;
      }) => {
        // Single-sourced asset-leg resolution (same helper the gate uses), so
        // the RugCheck report is fetched for the exact mint the gate evaluates.
        const assetMint = identifyAssetMint(
          pool.tokenX,
          pool.tokenY,
          rt.config.stablecoinMints,
          SOL_MINT,
        );
        const ohlcv: GeckoOhlcvSignals | null = await getGeckoPoolOhlcv(pool.address, {
          baseUrl: rt.config.geckoTerminalApiUrl,
        });
        let rugcheck: RugCheckReport | null = null;
        if (assetMint) {
          rugcheck = await getCachedRugCheckReport(assetMint);
        }
        return { ohlcv, rugcheck };
      };

      const result = yield* failOpenFallenAngel(() =>
        evaluateFallenAngelDiscovery(
          discovered.filter(
            (p) => Number.isFinite(p.tvlUsd) && p.tvlUsd >= rt.config.fallenAngelMinTvlUsd,
          ),
          {
            minTvlUsd: rt.config.fallenAngelMinTvlUsd,
            minDrawdownPct: rt.config.fallenAngelMinDrawdownPct ?? 0.6,
            maxDrawdownPct: rt.config.fallenAngelMaxDrawdownPct ?? 0.95,
            volBaselineMin: rt.config.fallenAngelVolBaselineMin ?? 0.02,
            volBaselineMax: rt.config.fallenAngelVolBaselineMax ?? 0.35,
            maxRugcheckScore: rt.config.fallenAngelMaxRugcheckScore ?? 60,
            minHolders: rt.config.fallenAngelMinHolders ?? 300,
            maxTop10HolderPct: rt.config.fallenAngelMaxTop10HolderPct ?? 0.5,
          },
          rt.config.stablecoinMints,
          SOL_MINT,
          fetchSignals,
        ),
      );

      rt.fallenAngelCandidatePools.clear();
      rt.fallenAngelSignals.clear();
      for (const qualified of result.qualified) {
        rt.fallenAngelCandidatePools.add(qualified.poolAddress);
        setBoundedMap(
          rt.fallenAngelSignals,
          qualified.poolAddress,
          {
            assetMint: qualified.assetMint,
            drawdownPct: qualified.drawdownPct,
          },
          MAX_CANDIDATE_POOL_ENTRIES,
        );
        if (!rt.poolsToScan.includes(qualified.poolAddress)) {
          rt.poolsToScan.push(qualified.poolAddress);
        }
      }
      if (result.qualified.length > 0) {
        logger.info(`Fallen-angel discovery: ${result.qualified.length} qualified pool(s)`, {
          pools: result.qualified.map((q) => q.poolAddress),
        });
      }
      for (const rejected of result.rejected.slice(0, 5)) {
        logger.debug("Fallen-angel candidate rejected", {
          pool: rejected.poolAddress,
          reasons: rejected.reasons,
        });
      }
    });
  // ─── Market-scan universe refresh ─────────────────────────────────────────
  // Re-runs the market gate on MARKET_SCAN_REFRESH_INTERVAL_MS: fetch the
  // top-N pages of the TVL-ranked Meteora universe, gate by TVL / fee APR /
  // volume turnover / token safety / bin step, and rebuild the active
  // top-K set. Pools that stop qualifying drop out of the active set next
  // cycle (held positions stay scanned via rebuildPoolsToScan). Every
  // failure path fails open: the last ranked set keeps serving.
  /**
   * Truncated-fetch keep-last with escape hatch: a fetch merging <50% of the
   * previous fetch is a partial-page-failure incident (keep last ranked
   * set) — but a PERSISTENT shrink (API semantics change, broken axis,
   * genuine contraction) must re-baseline after 3 consecutive truncated
   * fetches instead of freezing until restart. Returns true = keep last set.
   */
  function shouldKeepLastUniverse(fetchedCount: number): boolean {
    if (rt.lastUniverseFetchCount === 0 || fetchedCount >= rt.lastUniverseFetchCount * 0.5) {
      rt.truncatedUniverseFetches = 0;
      return false;
    }
    rt.truncatedUniverseFetches++;
    if (rt.truncatedUniverseFetches < 3) {
      logger.warn(
        "Market scan: universe fetch truncated (partial page failure?) — keeping last ranked set",
        {
          fetched: fetchedCount,
          previous: rt.lastUniverseFetchCount,
          consecutive: rt.truncatedUniverseFetches,
        },
      );
      return true;
    }
    logger.warn(
      "Market scan: universe fetch persistently truncated — accepting smaller universe as new baseline",
      { fetched: fetchedCount, previous: rt.lastUniverseFetchCount },
    );
    rt.truncatedUniverseFetches = 0;
    return false;
  }
  rt.refreshMarketUniverse = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.config.marketScanEnabled !== true) return;
      if (rt.adapter.discoverPoolsTopPages === undefined) {
        logger.warn("Market scan: adapter does not expose discoverPoolsTopPages — disabled");
        return;
      }
      if (now - rt.lastMarketRefreshAt < (rt.config.marketScanRefreshIntervalMs ?? 1_800_000))
        return;
      rt.lastMarketRefreshAt = now;
      const universePages = rt.config.marketScanUniversePages ?? 3;
      // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
      const discovered = yield* (
        rt.adapter
          .discoverPoolsTopPages(
            universePages,
            resolveUniversePageSize(
              resolveMarketActiveCount(rt.config),
              rt.config.marketScanUniversePageSize,
              resolveUniversePageRequestCount(rt.config),
            ),
            rt.config.marketScanMinTvlUsd,
          )
          // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<DiscoveredPool>)))
      );
      if (discovered.length === 0) {
        logger.warn("Market scan: universe fetch returned nothing — keeping last ranked set");
        return;
      }
      if (rt.shouldKeepLastUniverse(discovered.length)) return;
      rt.lastUniverseFetchCount = discovered.length;
      // BR7: snapshot this print's rows for per-pool detail reuse.
      rt.discoveredStatsCache.replaceSource(
        "market",
        discovered,
        now,
        rt.config.marketScanRefreshIntervalMs ?? 1_800_000,
      );
      // Issue #591: refresh persisted deterministic safety exclusions before
      // gating so excluded pools are rejected here (freeing TOP_K slots for
      // tradable pools) instead of being scanned and rejected every cycle.
      yield* rt.loadUniverseSafetyExclusions();
      const { ranked, rejected } = gateAndRankMarketPools(discovered, {
        ...resolveMarketScanConfig(rt.config),
        safetyExclusions: rt.universeSafetyExclusions,
        safetyExclusionNowMs: now,
      });
      const safetyExcludedCount = rejected.filter((entry) =>
        entry.reason.startsWith("[universe-safety-exclusion]"),
      ).length;
      rt.marketRankedPools = ranked;
      rt.marketRankedByAddress = new Map(ranked.map((r) => [r.pool.address, r]));
      const activeCount = resolveMarketActiveCount(rt.config);
      rt.marketScanPools.clear();
      for (const rank of ranked.slice(0, activeCount)) {
        rt.marketScanPools.add(rank.pool.address);
      }
      logger.info("Market scan: universe gate refreshed", {
        universe: discovered.length,
        passed: ranked.length,
        // WHY nothing passed: the gate is the door to every lane, so a 0/N
        // refresh must say WHICH filter closed it (parity with the launch
        // radar, which has always logged its rejection buckets).
        rejections: summarizeRejections(rejected)
          .slice(0, 8)
          .map((r) => `${r.category}: ${r.count} — ${r.example.slice(0, 70)}`),
        safetyExcluded: safetyExcludedCount,
        active: rt.marketScanPools.size,
        top: ranked
          .slice(0, 5)
          .map(
            (r) =>
              `${r.pool.tokenXSymbol ?? "?"}/${r.pool.tokenYSymbol ?? "?"} ${r.feeAprPct.toFixed(1)}%APR`,
          )
          .join(", "),
      });
    });
  rt.refreshLaunchScan = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.config.launchScanEnabled !== true) return;
      if (rt.adapter.discoverHotPools === undefined) {
        logger.warn("Launch radar: adapter does not expose discoverHotPools — disabled");
        return;
      }
      const intervalMs = Math.max(rt.config.launchScanRefreshIntervalMs ?? 120_000, 10_000);
      if (now - rt.lastLaunchScanAt < intervalMs) return;
      rt.lastLaunchScanAt = now;
      const discovered = yield* rt.adapter.discoverHotPools(
        resolveLaunchUniverseFetchSize(rt.config.launchScanUniverseSize, rt.config.launchScanTopK),
      );
      function handleEmptyLaunchUniverse(): void {
        logger.warn("Launch radar: hot-pool fetch returned nothing");
        // Fail closed for new launch entries (issue #201 review P2): the
        // executable snapshot could not be refreshed — a stale set must not
        // keep pools executable past their launch age or after they lose the
        // launch gate's base-fee/volume/token-safety qualifications (those
        // predicates are not rechecked by the per-pool decision chain).
        rt.launchRankedByAddress = new Map();
        if (rt.config.launchExecutionEnabled === true) {
          rt.launchScanPools.clear();
        }
      }

      if (discovered.length === 0) {
        handleEmptyLaunchUniverse();
        return;
      }
      // BR22: launch-radar rows are also Data API pool objects — cache them
      // with the tight launch-refresh staleness bound so positionless launch
      // pools reuse the row instead of issuing per-pool detail GETs every
      // scan cycle. Held positions still bypass the cache and fetch fresh.
      rt.discoveredStatsCache.replaceSource("launch", discovered, now, intervalMs);
      const gateResult = gateAndRankLaunchPools(discovered, launchGateConfig(rt.config, now));
      rt.launchRankedByAddress = new Map(gateResult.ranked.map((r) => [r.pool.address, r]));
      // The radar's observable answer to "why nothing admitted": top
      // rejection reasons with counts. A 100%-rejection universe is
      // diagnosable (age cap vs TVL cap vs token-safety floor) instead of a
      // black box.
      const rejections = summarizeLaunchRejections(gateResult.rejected);
      if (gateResult.ranked.length === 0) {
        logger.info("Launch radar: nothing admitted", {
          universe: discovered.length,
          rejections,
        });
      }
      // v2 execution lane: the admitted radar set becomes the executable
      // launch pool set, bounded to the top-K by fee yield so the per-cycle
      // RPC/decision cost stays proportional to LAUNCH_SCAN_TOP_K, not the
      // full admitted universe. Only when BOTH flags are on — the v1
      // radar-only path leaves launchScanPools empty and behavior-identical.
      function admitLaunchExecutionPools(
        ranked: ReadonlyArray<{ readonly pool: { readonly address: string } }>,
      ): void {
        if (rt.config.launchExecutionEnabled !== true) return;
        rt.launchScanPools.clear();
        for (const r of ranked.slice(0, rt.config.launchScanTopK ?? 30)) {
          rt.launchScanPools.add(r.pool.address);
        }
      }

      admitLaunchExecutionPools(gateResult.ranked);
      yield* refreshWashEvidence(rt.config, rt.adapter, gateResult.ranked, rt.washEvidenceByPool);
      logger.info("Launch radar", {
        universe: discovered.length,
        admitted: gateResult.ranked.length,
        rejected: discovered.length - gateResult.ranked.length,
        rejections,
        top: gateResult.ranked.slice(0, rt.config.launchScanTopK ?? 30).map((r) => {
          const evidence = rt.washEvidenceByPool.get(r.pool.address);
          return {
            address: r.pool.address,
            pool: `${r.pool.tokenXSymbol ?? "?"}/${r.pool.tokenYSymbol ?? "?"}`,
            feeYield1hPct: r.feeYield1hPct,
            feeYieldWindows: r.pool.feeYieldWindows,
            volumeWindows: r.pool.volumeWindows,
            volume1hUsd: r.volume1hUsd,
            ageHours:
              r.pool.createdAtMs === undefined
                ? null
                : Math.max(0, (now - r.pool.createdAtMs) / 3_600_000),
            ...(evidence !== undefined
              ? {
                  wash: {
                    suspicious: evidence.suspicious,
                    reason: evidence.reason,
                    distinctPayers: evidence.distinctPayers,
                    tradeCount: evidence.tradeCount,
                    uniquePayerRate: evidence.uniquePayerRate,
                    txsPerSecond: evidence.txsPerSecond,
                    feeCv: evidence.feeCv,
                  },
                }
              : undefined),
          };
        }),
      });
    });
  rt.refreshRaydiumRadar = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.config.raydiumRadarEnabled !== true) return;
      if (rt.raydiumMarketOption._tag !== "Some") {
        logger.warn("Raydium radar: service not provided — skipping read-only refresh");
        return;
      }
      const intervalMs = Math.max(rt.config.raydiumRadarRefreshIntervalMs ?? 300_000, 10_000);
      if (now - rt.lastRaydiumRadarAt < intervalMs) return;
      rt.lastRaydiumRadarAt = now;
      const topK = Math.trunc(rt.config.raydiumRadarTopK ?? 20);
      const pools = yield* rt.raydiumMarketOption.value.getTopPools(topK, "all");
      if (pools.length === 0) {
        logger.warn("Raydium radar: no pools returned — keeping existing snapshots");
        return;
      }
      for (const pool of pools) {
        yield* rt.db
          .saveRaydiumSnapshot(toRaydiumPoolSnapshot(pool))
          .pipe(Effect.catch(() => Effect.void));
      }
      logger.info("Raydium radar", {
        universe: pools.length,
        persisted: pools.length,
        venue: "raydium",
        top: pools.slice(0, 5).map((pool) => ({
          pool: pool.poolAddress,
          pair: pool.pairName,
          venue: pool.venue,
          tvlUsd: Math.round(pool.tvlUsd),
          volume24hUsd: Math.round(pool.volume24hUsd),
          fees24hUsd: Math.round(pool.fees24hUsd),
          feeAprPct: pool.feeAprPct,
          ageHours: pool.poolAgeHours,
        })),
      });
    });
  // ─── Raydium paper-only CLMM lane (simulation; NO live execution) ──────
  // Opt-in prototype guarded by BOTH RAYDIUM_PAPER_ENABLED=true and
  // PAPER_TRADING=true. Reads Raydium observations via the read-only service,
  // advances simulated positions in the isolated `raydium_paper_positions`
  // ledger, and never touches wallet, live adapter, Meteora positions, paper
  // cash, risk gates, or Meteora audit decisions.
  function resolveRaydiumPaperObservations(
    raydiumMarket: RaydiumMarketApi,
    existingPositions: ReadonlyArray<RaydiumPaperPositionRecord>,
    topK: number,
  ): Effect.Effect<ReadonlyArray<RaydiumPoolObservation>, never> {
    return Effect.gen(function* () {
      const topPools = yield* raydiumMarket.getTopPools(topK, "all");
      const observationsByPool = new Map(topPools.map((pool) => [pool.poolAddress, pool]));
      for (const position of existingPositions) {
        if (position.closedAt !== null || observationsByPool.has(position.poolAddress)) continue;
        const fresh = yield* raydiumMarket.getPool(position.poolAddress);
        if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
      }
      return [...observationsByPool.values()];
    });
  }
  function persistRaydiumPaperRows(
    rows: ReadonlyArray<RaydiumPaperPositionRecord>,
    expectedGeneration: number,
  ): Effect.Effect<
    {
      readonly saved: ReadonlyArray<RaydiumPaperPositionRecord>;
      readonly failed: number;
      readonly stale: boolean;
    },
    never
  > {
    return Effect.gen(function* () {
      const saved: RaydiumPaperPositionRecord[] = [];
      let failed = 0;
      let stale = false;
      for (const row of rows) {
        if (stale) break;
        const result = yield* Effect.result(
          rt.db.saveRaydiumPaperPositionIfResetGeneration(row, expectedGeneration),
        );
        if (result._tag === "Success") {
          if (result.success) saved.push(row);
          else stale = true;
        } else {
          failed += 1;
        }
      }
      if (failed > 0) {
        logger.warn("Raydium paper lane: failed to persist paper rows", {
          failed,
          total: rows.length,
        });
      }
      return { saved, failed, stale };
    });
  }
  function logRaydiumPaperChanges(
    changes: ReturnType<typeof evaluateRaydiumPaperLane>,
    savedRows: ReadonlyArray<RaydiumPaperPositionRecord>,
    existingPositions: ReadonlyArray<RaydiumPaperPositionRecord>,
  ): void {
    const savedIds = new Set(savedRows.map((row) => row.positionId));
    const book = [
      ...existingPositions.filter((position) => !savedIds.has(position.positionId)),
      ...savedRows,
    ];
    const summary = summarizeRaydiumPaperBook(book);
    logger.info("Raydium paper", {
      opened: changes.openedPositions
        .filter((position) => savedIds.has(position.positionId))
        .map((position) => ({
          positionId: position.positionId,
          pool: position.poolAddress,
          pair: position.pairName,
          depositedUsd: position.depositedUsd,
          entryPriceNative: position.entryPriceNative,
          lowerPrice: position.lowerPrice,
          upperPrice: position.upperPrice,
        })),
      closed: changes.closed
        .filter((closed) => savedIds.has(closed.positionId))
        .map((closed) => ({
          positionId: closed.positionId,
          pool: closed.poolAddress,
          reason: closed.reason,
          realizedPnlUsd: closed.realizedPnlUsd,
          closeCostsUsd: closed.closeCostsUsd,
        })),
      summary: {
        openPositions: summary.openPositions,
        openUnrealizedPnlUsd: summary.openUnrealizedPnlUsd,
        realizedPnlUsd: summary.realizedPnlUsd,
      },
    });
  }
  function persistRaydiumPaperRefresh(
    changes: ReturnType<typeof evaluateRaydiumPaperLane>,
    refreshGeneration: number,
  ): Effect.Effect<
    {
      readonly savedRows: ReadonlyArray<RaydiumPaperPositionRecord>;
      readonly resetAborted: boolean;
    },
    never
  > {
    return Effect.gen(function* () {
      // Persist closes before spending their released capacity on entries.
      // If any close write fails, the old open row still occupies a slot and
      // cash in the DB, so do not persist entries admitted on that capacity.
      const activeSaved = yield* rt.persistRaydiumPaperRows(
        changes.activeUpdates,
        refreshGeneration,
      );
      if (activeSaved.stale) return { savedRows: [], resetAborted: true };
      const closedSaved = yield* rt.persistRaydiumPaperRows(
        changes.closedPositions,
        refreshGeneration,
      );
      const priorSaved = [...activeSaved.saved, ...closedSaved.saved];
      if (closedSaved.stale) return { savedRows: priorSaved, resetAborted: true };
      if (closedSaved.failed > 0) {
        if (changes.openedPositions.length > 0) {
          logger.warn("Raydium paper lane: skipping new entries because close persistence failed", {
            failedCloses: closedSaved.failed,
            skippedEntries: changes.openedPositions.length,
          });
        }
        return { savedRows: priorSaved, resetAborted: false };
      }
      const openedSaved = yield* rt.persistRaydiumPaperRows(
        changes.openedPositions,
        refreshGeneration,
      );
      return {
        savedRows: [...priorSaved, ...openedSaved.saved],
        resetAborted: openedSaved.stale,
      };
    });
  }
  rt.refreshRaydiumPaperLane = (now: number, intervalMs: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.raydiumMarketOption._tag !== "Some") return;
      // Capture the reset generation BEFORE reading the book / awaiting market
      // observations: a concurrent `prism raydium-paper reset` deletes rows
      // and bumps the generation atomically, so stale refresh writes abort.
      const generationResult = yield* Effect.result(rt.db.getRaydiumPaperResetGeneration());
      if (generationResult._tag === "Failure") {
        logger.warn("Raydium paper lane skipped: could not read reset generation", {
          error: String(generationResult.failure),
        });
        return;
      }
      const refreshGeneration = generationResult.success;
      const readResult = yield* Effect.result(rt.db.getRaydiumPaperPositions());
      if (readResult._tag === "Failure") {
        // Never reset the book to empty on a read failure: that would restore
        // full virtual cash and free slots while real rows still exist.
        logger.warn("Raydium paper lane skipped: could not read paper book", {
          error: String(readResult.failure),
        });
        return;
      }
      const existingPositions = readResult.success;
      const topK = Math.trunc(rt.config.raydiumPaperTopK ?? 20);
      const observations = yield* rt.resolveRaydiumPaperObservations(
        rt.raydiumMarketOption.value,
        existingPositions,
        topK,
      );
      if (observations.length === 0) {
        logger.warn(
          "Raydium paper lane: no observations returned — evaluating stored marks for exits only",
        );
      }
      const changes = evaluateRaydiumPaperLane({
        now,
        config: raydiumPaperConfigFrom(rt.config, intervalMs),
        positions: existingPositions,
        observations,
      });
      const persisted = yield* persistRaydiumPaperRefresh(changes, refreshGeneration);
      if (persisted.resetAborted) {
        logger.warn("Raydium paper lane: skipping stale refresh after book reset", {
          refreshGeneration,
          skippedEntries: changes.openedPositions.length,
        });
        return;
      }
      if (persisted.savedRows.length > 0) {
        rt.logRaydiumPaperChanges(changes, persisted.savedRows, existingPositions);
      }
    });
  rt.scheduleRaydiumPaperRefresh = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.config.raydiumPaperEnabled !== true) return;
      if (rt.raydiumPaperRefreshInFlight) return;
      const intervalMs = Math.max(rt.config.raydiumPaperRefreshIntervalMs ?? 60_000, 10_000);
      if (now - rt.lastRaydiumPaperRefreshAt < intervalMs) return;
      rt.lastRaydiumPaperRefreshAt = now;
      if (rt.config.paperTrading !== true) {
        logger.warn("Raydium paper lane skipped: PAPER_TRADING=false (paper-only prototype)");
        return;
      }
      // Registry guard: Raydium CLMM is paper-only by construction.
      assertVenueExecutionMode("raydium-clmm", true);
      if (rt.raydiumMarketOption._tag !== "Some") {
        logger.warn("Raydium paper lane: service not provided — skipping");
        return;
      }
      rt.raydiumPaperRefreshInFlight = true;
      const refresh = rt.refreshRaydiumPaperLane(now, intervalMs).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rt.raydiumPaperRefreshInFlight = false;
          }),
        ),
      );
      yield* Effect.forkChild(refresh, { startImmediately: true });
    });
  // ─── Orca paper-only Whirlpool lane (simulation; NO live execution) ─────
  // Opt-in prototype guarded by BOTH ORCA_PAPER_ENABLED=true and
  // PAPER_TRADING=true. Reads Orca observations via the read-only service,
  // advances simulated positions in the isolated `orca_paper_positions`
  // ledger, and never touches wallet, live adapter, Meteora positions,
  // paper cash, risk gates, Meteora audit decisions, or the Raydium book.
  function resolveOrcaPaperObservations(
    orcaMarket: OrcaMarketApi,
    existingPositions: ReadonlyArray<OrcaPaperPositionRecord>,
    topK: number,
  ): Effect.Effect<ReadonlyArray<OrcaPoolObservation>, never> {
    return Effect.gen(function* () {
      const observationsByPool = new Map<string, OrcaPoolObservation>();
      const configuredPools = rt.config.orcaPaperPools ?? [];
      if (configuredPools.length > 0) {
        for (const poolAddress of configuredPools) {
          const fresh = yield* orcaMarket.getPool(poolAddress);
          if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
        }
      } else {
        const topPools = yield* orcaMarket.getTopPools(topK);
        for (const pool of topPools) observationsByPool.set(pool.poolAddress, pool);
      }
      for (const position of existingPositions) {
        if (position.closedAt !== null || observationsByPool.has(position.poolAddress)) continue;
        const fresh = yield* orcaMarket.getPool(position.poolAddress);
        if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
      }
      return [...observationsByPool.values()];
    });
  }
  function persistOrcaPaperRows(
    rows: ReadonlyArray<OrcaPaperPositionRecord>,
    expectedGeneration: number,
  ): Effect.Effect<
    {
      readonly saved: ReadonlyArray<OrcaPaperPositionRecord>;
      readonly failed: number;
      readonly stale: boolean;
    },
    never
  > {
    return Effect.gen(function* () {
      const saved: OrcaPaperPositionRecord[] = [];
      let failed = 0;
      let stale = false;
      for (const row of rows) {
        if (stale) break;
        const result = yield* Effect.result(
          rt.db.saveOrcaPaperPositionIfResetGeneration(row, expectedGeneration),
        );
        if (result._tag === "Success") {
          if (result.success) saved.push(row);
          else stale = true;
        } else {
          failed += 1;
        }
      }
      if (failed > 0) {
        logger.warn("Orca paper lane: failed to persist paper rows", {
          failed,
          total: rows.length,
        });
      }
      return { saved, failed, stale };
    });
  }
  function logOrcaPaperChanges(
    changes: ReturnType<typeof evaluateOrcaPaperLane>,
    savedRows: ReadonlyArray<OrcaPaperPositionRecord>,
    existingPositions: ReadonlyArray<OrcaPaperPositionRecord>,
  ): void {
    const savedIds = new Set(savedRows.map((row) => row.positionId));
    const book = [
      ...existingPositions.filter((position) => !savedIds.has(position.positionId)),
      ...savedRows,
    ];
    const summary = summarizeOrcaPaperBook(book);
    logger.info("Orca paper", {
      opened: changes.openedPositions
        .filter((position) => savedIds.has(position.positionId))
        .map((position) => ({
          positionId: position.positionId,
          pool: position.poolAddress,
          pair: position.pairName,
          depositedUsd: position.depositedUsd,
          entryPriceNative: position.entryPriceNative,
        })),
      closed: changes.closed
        .filter((closed) => savedIds.has(closed.positionId))
        .map((closed) => ({
          positionId: closed.positionId,
          pool: closed.poolAddress,
          reason: closed.reason,
          realizedPnlUsd: closed.realizedPnlUsd,
          closeCostsUsd: closed.closeCostsUsd,
        })),
      summary: {
        openPositions: summary.openPositions,
        openUnrealizedPnlUsd: summary.openUnrealizedPnlUsd,
        realizedPnlUsd: summary.realizedPnlUsd,
      },
    });
  }
  function persistOrcaPaperRefresh(
    changes: ReturnType<typeof evaluateOrcaPaperLane>,
    refreshGeneration: number,
  ): Effect.Effect<
    {
      readonly savedRows: ReadonlyArray<OrcaPaperPositionRecord>;
      readonly resetAborted: boolean;
    },
    never
  > {
    return Effect.gen(function* () {
      // Persist closes before spending their released capacity on entries.
      // If any close write fails, the old open row still occupies a slot and
      // cash in the DB, so do not persist entries admitted on that capacity.
      const activeSaved = yield* rt.persistOrcaPaperRows(changes.activeUpdates, refreshGeneration);
      if (activeSaved.stale) return { savedRows: [], resetAborted: true };
      const closedSaved = yield* rt.persistOrcaPaperRows(
        changes.closedPositions,
        refreshGeneration,
      );
      const priorSaved = [...activeSaved.saved, ...closedSaved.saved];
      if (closedSaved.stale) return { savedRows: priorSaved, resetAborted: true };
      if (closedSaved.failed > 0) {
        if (changes.openedPositions.length > 0) {
          logger.warn("Orca paper lane: skipping new entries because close persistence failed", {
            failedCloses: closedSaved.failed,
            skippedEntries: changes.openedPositions.length,
          });
        }
        return { savedRows: priorSaved, resetAborted: false };
      }
      const openedSaved = yield* rt.persistOrcaPaperRows(
        changes.openedPositions,
        refreshGeneration,
      );
      return {
        savedRows: [...priorSaved, ...openedSaved.saved],
        resetAborted: openedSaved.stale,
      };
    });
  }
  rt.refreshOrcaPaperLane = (now: number, intervalMs: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.orcaMarketOption._tag !== "Some") return;
      // Capture the reset generation BEFORE reading the book / awaiting market
      // observations: a concurrent `prism orca-paper reset` deletes rows and
      // bumps the generation atomically, so stale refresh writes abort.
      const generationResult = yield* Effect.result(rt.db.getOrcaPaperResetGeneration());
      if (generationResult._tag === "Failure") {
        logger.warn("Orca paper lane skipped: could not read reset generation", {
          error: String(generationResult.failure),
        });
        return;
      }
      const refreshGeneration = generationResult.success;
      const readResult = yield* Effect.result(rt.db.getOrcaPaperPositions());
      if (readResult._tag === "Failure") {
        // Never reset the book to empty on a read failure: that would restore
        // full virtual cash and free slots while real rows still exist.
        logger.warn("Orca paper lane skipped: could not read paper book", {
          error: String(readResult.failure),
        });
        return;
      }
      const existingPositions = readResult.success;
      const topK = Math.trunc(rt.config.orcaPaperTopK ?? 20);
      const observations = yield* rt.resolveOrcaPaperObservations(
        rt.orcaMarketOption.value,
        existingPositions,
        topK,
      );
      if (observations.length === 0) {
        logger.warn(
          "Orca paper lane: no observations returned — evaluating stored marks for exits only",
        );
      }
      const changes = evaluateOrcaPaperLane({
        now,
        config: orcaPaperConfigFrom(rt.config, intervalMs),
        positions: existingPositions,
        observations,
      });
      const persisted = yield* persistOrcaPaperRefresh(changes, refreshGeneration);
      if (persisted.resetAborted) {
        logger.warn("Orca paper lane: skipping stale refresh after book reset", {
          refreshGeneration,
          skippedEntries: changes.openedPositions.length,
        });
        return;
      }
      if (persisted.savedRows.length > 0) {
        rt.logOrcaPaperChanges(changes, persisted.savedRows, existingPositions);
      }
    });
  rt.scheduleOrcaPaperRefresh = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.config.orcaPaperEnabled !== true) return;
      if (rt.orcaPaperRefreshInFlight) return;
      const intervalMs = Math.max(rt.config.orcaPaperRefreshIntervalMs ?? 60_000, 10_000);
      if (now - rt.lastOrcaPaperRefreshAt < intervalMs) return;
      rt.lastOrcaPaperRefreshAt = now;
      if (rt.config.paperTrading !== true) {
        logger.warn("Orca paper lane skipped: PAPER_TRADING=false (paper-only prototype)");
        return;
      }
      // Registry guard: Orca Whirlpool is paper-only by construction.
      assertVenueExecutionMode("orca-whirlpool", true);
      if (rt.orcaMarketOption._tag !== "Some") {
        logger.warn("Orca paper lane: service not provided — skipping");
        return;
      }
      rt.orcaPaperRefreshInFlight = true;
      const refresh = rt.refreshOrcaPaperLane(now, intervalMs).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rt.orcaPaperRefreshInFlight = false;
          }),
        ),
      );
      yield* Effect.forkChild(refresh, { startImmediately: true });
    });
  // ─── Meteora DLMM Pro paper-only lane (simulation; NO live execution) ──
  // Opt-in prototype guarded by BOTH DLMM_PRO_PAPER_ENABLED=true and
  // PAPER_TRADING=true. Reads DLMM Pro observations via the read-only
  // service, advances simulated positions in the isolated
  // `dlmm_pro_paper_positions` ledger, and never touches wallet, live
  // adapter, Meteora positions, paper cash, risk gates, Meteora audit
  // decisions, or the Raydium/Orca books.
  function resolveDlmmProPaperObservations(
    dlmmProMarket: DlmmProMarketApi,
    existingPositions: ReadonlyArray<DlmmProPaperPositionRecord>,
    topK: number,
  ): Effect.Effect<ReadonlyArray<DlmmProPoolObservation>, never> {
    return Effect.gen(function* () {
      const observationsByPool = new Map<string, DlmmProPoolObservation>();
      const configuredPools = rt.config.dlmmProPaperPools ?? [];
      if (configuredPools.length > 0) {
        for (const poolAddress of configuredPools) {
          const fresh = yield* dlmmProMarket.getPool(poolAddress);
          if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
        }
      } else {
        const topPools = yield* dlmmProMarket.getTopPools(topK);
        for (const pool of topPools) observationsByPool.set(pool.poolAddress, pool);
      }
      for (const position of existingPositions) {
        if (position.closedAt !== null || observationsByPool.has(position.poolAddress)) continue;
        const fresh = yield* dlmmProMarket.getPool(position.poolAddress);
        if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
      }
      return [...observationsByPool.values()];
    });
  }
  function persistDlmmProPaperRows(
    rows: ReadonlyArray<DlmmProPaperPositionRecord>,
    expectedGeneration: number,
  ): Effect.Effect<
    {
      readonly saved: ReadonlyArray<DlmmProPaperPositionRecord>;
      readonly failed: number;
      readonly stale: boolean;
    },
    never
  > {
    return Effect.gen(function* () {
      const saved: DlmmProPaperPositionRecord[] = [];
      let failed = 0;
      let stale = false;
      for (const row of rows) {
        if (stale) break;
        const result = yield* Effect.result(
          rt.db.saveDlmmProPaperPositionIfResetGeneration(row, expectedGeneration),
        );
        if (result._tag === "Success") {
          if (result.success) saved.push(row);
          else stale = true;
        } else {
          failed += 1;
        }
      }
      if (failed > 0) {
        logger.warn("DLMM Pro paper lane: failed to persist paper rows", {
          failed,
          total: rows.length,
        });
      }
      return { saved, failed, stale };
    });
  }
  function logDlmmProPaperChanges(
    changes: ReturnType<typeof evaluateDlmmProPaperLane>,
    savedRows: ReadonlyArray<DlmmProPaperPositionRecord>,
    existingPositions: ReadonlyArray<DlmmProPaperPositionRecord>,
  ): void {
    const savedIds = new Set(savedRows.map((row) => row.positionId));
    const book = [
      ...existingPositions.filter((position) => !savedIds.has(position.positionId)),
      ...savedRows,
    ];
    const summary = summarizeDlmmProPaperBook(book);
    logger.info("DLMM Pro paper", {
      opened: changes.openedPositions
        .filter((position) => savedIds.has(position.positionId))
        .map((position) => ({
          positionId: position.positionId,
          pool: position.poolAddress,
          pair: position.pairName,
          depositedUsd: position.depositedUsd,
          entryPriceNative: position.entryPriceNative,
          entryFeeAprPct: position.entryFeeAprPct,
        })),
      closed: changes.closed
        .filter((closed) => savedIds.has(closed.positionId))
        .map((closed) => ({
          positionId: closed.positionId,
          pool: closed.poolAddress,
          reason: closed.reason,
          realizedPnlUsd: closed.realizedPnlUsd,
          closeCostsUsd: closed.closeCostsUsd,
        })),
      summary: {
        openPositions: summary.openPositions,
        openUnrealizedPnlUsd: summary.openUnrealizedPnlUsd,
        realizedPnlUsd: summary.realizedPnlUsd,
      },
    });
  }
  function persistDlmmProPaperRefresh(
    changes: ReturnType<typeof evaluateDlmmProPaperLane>,
    refreshGeneration: number,
  ): Effect.Effect<
    {
      readonly savedRows: ReadonlyArray<DlmmProPaperPositionRecord>;
      readonly resetAborted: boolean;
    },
    never
  > {
    return Effect.gen(function* () {
      // Persist closes before spending their released capacity on entries.
      // If any close write fails, the old open row still occupies a slot and
      // cash in the DB, so do not persist entries admitted on that capacity.
      const activeSaved = yield* rt.persistDlmmProPaperRows(
        changes.activeUpdates,
        refreshGeneration,
      );
      if (activeSaved.stale) return { savedRows: [], resetAborted: true };
      const closedSaved = yield* rt.persistDlmmProPaperRows(
        changes.closedPositions,
        refreshGeneration,
      );
      const priorSaved = [...activeSaved.saved, ...closedSaved.saved];
      if (closedSaved.stale) return { savedRows: priorSaved, resetAborted: true };
      if (closedSaved.failed > 0) {
        if (changes.openedPositions.length > 0) {
          logger.warn(
            "DLMM Pro paper lane: skipping new entries because close persistence failed",
            {
              failedCloses: closedSaved.failed,
              skippedEntries: changes.openedPositions.length,
            },
          );
        }
        return { savedRows: priorSaved, resetAborted: false };
      }
      const openedSaved = yield* rt.persistDlmmProPaperRows(
        changes.openedPositions,
        refreshGeneration,
      );
      return {
        savedRows: [...priorSaved, ...openedSaved.saved],
        resetAborted: openedSaved.stale,
      };
    });
  }
  rt.refreshDlmmProPaperLane = (now: number, intervalMs: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.dlmmProMarketOption._tag !== "Some") return;
      // Capture the reset generation BEFORE reading the book / awaiting market
      // observations: a concurrent `prism dlmm-pro-paper reset` deletes rows
      // and bumps the generation atomically, so stale refresh writes fail the
      // conditional generation check and can never resurrect deleted rows.
      const generationResult = yield* Effect.result(rt.db.getDlmmProPaperResetGeneration());
      if (generationResult._tag === "Failure") {
        logger.warn("DLMM Pro paper lane skipped: could not read reset generation", {
          error: String(generationResult.failure),
        });
        return;
      }
      const refreshGeneration = generationResult.success;
      const readResult = yield* Effect.result(rt.db.getDlmmProPaperPositions());
      if (readResult._tag === "Failure") {
        // Never reset the book to empty on a read failure: that would restore
        // full virtual cash and slots while real rows still exist.
        logger.warn("DLMM Pro paper lane skipped: could not read paper book", {
          error: String(readResult.failure),
        });
        return;
      }
      const existingPositions = readResult.success;
      const topK = Math.trunc(rt.config.dlmmProPaperTopK ?? 20);
      const observations = yield* rt.resolveDlmmProPaperObservations(
        rt.dlmmProMarketOption.value,
        existingPositions,
        topK,
      );
      if (observations.length === 0) {
        logger.warn(
          "DLMM Pro paper lane: no observations returned — evaluating stored marks for exits only",
        );
      }
      const changes = evaluateDlmmProPaperLane({
        now,
        config: dlmmProPaperConfigFrom(rt.config, intervalMs),
        positions: existingPositions,
        observations,
      });
      const persisted = yield* persistDlmmProPaperRefresh(changes, refreshGeneration);
      if (persisted.resetAborted) {
        logger.warn("DLMM Pro paper lane: skipping stale refresh after book reset", {
          refreshGeneration,
          skippedEntries: changes.openedPositions.length,
        });
        return;
      }
      if (persisted.savedRows.length > 0) {
        rt.logDlmmProPaperChanges(changes, persisted.savedRows, existingPositions);
      }
    });
  rt.scheduleDlmmProPaperRefresh = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.config.dlmmProPaperEnabled !== true) return;
      if (rt.dlmmProPaperRefreshInFlight) return;
      const intervalMs = Math.max(rt.config.dlmmProPaperRefreshIntervalMs ?? 60_000, 10_000);
      if (now - rt.lastDlmmProPaperRefreshAt < intervalMs) return;
      rt.lastDlmmProPaperRefreshAt = now;
      if (rt.config.paperTrading !== true) {
        logger.warn("DLMM Pro paper lane skipped: PAPER_TRADING=false (paper-only prototype)");
        return;
      }
      // Registry guard: Meteora DLMM Pro is paper-only by construction.
      assertVenueExecutionMode("meteora-dlmm-pro", true);
      if (rt.dlmmProMarketOption._tag !== "Some") {
        logger.warn("DLMM Pro paper lane: service not provided — skipping");
        return;
      }
      rt.dlmmProPaperRefreshInFlight = true;
      const refresh = rt.refreshDlmmProPaperLane(now, intervalMs).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rt.dlmmProPaperRefreshInFlight = false;
          }),
        ),
      );
      yield* Effect.forkChild(refresh, { startImmediately: true });
    });
  rt.rejectCandidatesForPool = rejectCandidatesForPool;
  rt.loadUniverseSafetyExclusions = loadUniverseSafetyExclusions;
  rt.recordUniverseSafetyExclusion = recordUniverseSafetyExclusion;
  rt.clearUniverseSafetyExclusion = clearUniverseSafetyExclusion;
  rt.pruneClosedPaperFeeAccruals = pruneClosedPaperFeeAccruals;
  rt.shouldKeepLastUniverse = shouldKeepLastUniverse;
  rt.resolveRaydiumPaperObservations = resolveRaydiumPaperObservations;
  rt.persistRaydiumPaperRows = persistRaydiumPaperRows;
  rt.logRaydiumPaperChanges = logRaydiumPaperChanges;
  rt.resolveOrcaPaperObservations = resolveOrcaPaperObservations;
  rt.persistOrcaPaperRows = persistOrcaPaperRows;
  rt.logOrcaPaperChanges = logOrcaPaperChanges;
  rt.resolveDlmmProPaperObservations = resolveDlmmProPaperObservations;
  rt.persistDlmmProPaperRows = persistDlmmProPaperRows;
  rt.logDlmmProPaperChanges = logDlmmProPaperChanges;
}

export function initScanUniverseState(rt: LiveProgramRuntime): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    // ─── Pool discovery ────────────────────────────────────────────────────────

    rt.poolsToScan = [...rt.config.watchlistPools];
    // Issue #591: in-memory mirror of the persisted safety exclusions
    // (loaded from metadata at each market-universe refresh; recorded by
    // the per-pool safety screen on deterministic pre-runner rejections).
    rt.universeSafetyExclusions = new Map<string, UniverseSafetyExclusion>();
    // Hydrate persisted exclusions from the previous process up front so
    // watchlist/launch pools are filtered from the very first scan set;
    // the market-universe refresh re-loads before every gate (pruning TTL).
    yield* rt.loadUniverseSafetyExclusions();
    // Round-robin cursor into the positionless candidate tail (buildActiveScanSet
    // rotates that tail while keeping held pools first). Advanced by the number
    // of positionless pools actually evaluated each cycle so a cycle truncated
    // by SCAN_CYCLE_BUDGET_MS resumes at the first pool it skipped.
    rt.positionlessCandidateCursor = 0;
    rt.autonomousCandidateWallet = resolveCandidateWallet(rt.executionWalletAddress);
    rt.autonomousCandidates = new Map<string, TokenCandidateRecord>();
    rt.autonomousCandidatePools = new Set<string>();
    // Fallen-angel candidates (Wave 19): pools that cleared the fallen-angel
    // gate (RugCheck security + GeckoTerminal drawdown/vol). Opt-in, inert when
    // FALLEN_ANGEL_ENABLED is off. `fallenAngelSignals` carries the per-pool
    // qualification so the ENTER gate can re-confirm without re-fetching.
    rt.fallenAngelCandidatePools = new Set<string>();
    rt.fallenAngelSignals = new Map<
      string,
      { readonly assetMint: string; readonly drawdownPct: number }
    >();
    rt.autonomousCandidatePoolAddresses = new Set<string>();
    yield* loadPersistedCandidates(
      rt.config,
      rt.db,
      rt.autonomousCandidateWallet,
      rt.autonomousCandidates,
      rt.autonomousCandidatePools,
      rt.autonomousCandidatePoolAddresses,
    );
    yield* loadDiscoveryPools(rt.config, rt.screener, rt.poolsToScan);
    rt.approvedPoolAddresses = [...rt.poolsToScan];
    rt.unresolvedPoolAddresses = new Set<string>();
    // Pools whose atomic rebalance failed mid-execution — re-read on-chain
    // state at the next cycle's reconcile before deciding again.
    rt.reconcileRequestedPools = new Set<string>();
    // Pools already warned about an unpriced EXIT this session, so the warning
    // + memory entry fire once per pool instead of every cycle.
    rt.unpricedExitWarnedPools = new Set<string>();
    // Paper notional-fee accrual clock keyed by stable ledger identity so range
    // updates and rebalances keep the same elapsed-time baseline.
    rt.paperFeeAccrualAt = new Map<string, number>();
    // Paper auto-compound simulation state: accrued-not-yet-compounded fees and
    // the last simulated compound timestamp, keyed by ledger identity.
    rt.paperPendingCompoundFeesUsd = new Map<string, number>();
    rt.paperLastCompoundAt = new Map<string, number>();
    // Session-local one-time warning memory marks for unhedgeable paper mints.
    rt.hedgeShadowUnhedgeableNoted = new Set<string>();
    // Trailing-stop phantom-EXIT guard (#153): consecutive cycles the drawdown
    // has breached the stop. EXIT fires only after the breach persists for
    // TRAILING_STOP_CONFIRM_CYCLES cycles, so a single noisy snapshot read
    // (unstable tracked-peak / value) cannot trigger EXIT churn. Session-local.
    rt.trailingStopBreachCount = new Map<string, number>();
    // BR25a: one wallet-wide position-head getProgramAccounts fetch per scan
    // cycle, shared by every held pool's external-close reconcile.
    rt.cycleWalletPositionHeads = null;
    // ─── Market-scan state (universe-driven trading, no manual watchlist) ────
    // The ranked universe snapshot from the last gate refresh, the addresses of
    // the top-K pools actively scanned this cycle, and the last refresh time.
    // When MARKET_SCAN_ENABLED, the watchlist is an OPTIONAL overlay: the
    // active set is rebuilt each cycle from these + eligible candidates + held
    // positions (exits must never stall).
    rt.marketRankedPools = [];
    // AX-PERF: address index over marketRankedPools, rebuilt at each refresh
    // assignment — runnerExemptMintSet previously linear-scanned per pool.
    rt.marketRankedByAddress = new Map<string, MarketPoolRank>();
    // BR28: address index over the launch radar's admitted rows (refreshed with
    // the radar) so token-risk prefetch can include launch-pool leg mints.
    rt.launchRankedByAddress = new Map<string, LaunchPoolRank>();
    // BR7/BR22: discovery-row stats cache shared by the market universe and
    // launch radar refreshes (positionless pools only — see resolvePoolStats).
    // Entries carry the refresh timestamp + source-specific staleness bound so
    // reuse is age-bounded and the runner ring can dedupe by print time.
    rt.discoveredStatsCache = new DiscoveredStatsCache();
    rt.lastMarketRefreshAt = 0;
    // Raw merged size of the last successful universe fetch: a later fetch
    // merging at <50% of it is a partial-page-failure incident (the adapter
    // isolates failed pages to []), not a market event — keep the last set.
    rt.lastUniverseFetchCount = 0;
    rt.truncatedUniverseFetches = 0;
    rt.marketScanPools = new Set<string>();
    // Per-cycle fee APR observations keyed by pool. Rotation uses the current
    // cycle's values; `measured` keeps modeled gecko/heuristic fees out.
    rt.poolFeeAprByAddress = new Map<
      string,
      { feeAprPct: number; tvlUsd: number; measured: boolean; scanCount: number }
    >();
    // blacklist/freeze/token-risk, metrics, pre-filter, risk tail — plus the
    // launch-specific ENTER criteria.
    rt.launchScanPools = new Set<string>();
    rt.runnerSlotClaims = new Map<string, RunnerSlotClaim>(); // rebuilt each rebuildPoolsToScan
    // Wash forensics: per-pool evidence fetched during the radar refresh
    // (one Helius call per admitted pool) and consumed by the launch ENTER
    // gate. Stale-by-one-refresh is fine — the evidence is a trend signal.
    rt.washEvidenceByPool = new Map<string, WashEvidence>();
    // Session-local in-memory per-position peak 1h fees for the launch
    // volume-decay exit (restart resets; the time-box backstops the gap).
    rt.launchPeakFees1h = new Map<string, number>();
    // Normal-lane fee-decay peak (seeded on first post-entry observation).
    rt.feeDecayPeakFees1h = new Map<string, number>();
    // Runner-classification admission scope: pools admitted to the scan set via
    // ANY managed path (watchlist / market top-K / autonomous candidates /
    // launch radar) — the same set the ENTER unmanaged-pool guard accepts.
    // Bare marketScanPools membership evaluated equally-hot watchlist pools on
    // the normal lane, where [ta-gate] blocked them forever (field: PUNCH/SOL
    // measured APR ~8600%, [ta-gate] 161x, 0 executed).
    // AX-PERF: built once per rebuildPoolsToScan (all four source sets are
    // mutated only by the cycle-start refreshes that precede the rebuild),
    // instead of a fresh 4-set spread per pool evaluation.
    rt.runnerAdmittedPoolsCache = new Set(rt.approvedPoolAddresses);
  });
}
