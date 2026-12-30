/**
 * Hot-window lane, drift metrics, strategy-shape resolution and per-decision
 * tail plumbing extracted from program.ts.
 */

import { utcDayStart } from "../churn-guard.js";
import { PositionRecord } from "../db-service.js";
import { positionsForPool } from "../execution-helpers.js";
import {
  computeShortWindowVolumes,
  detectVolumeSpike,
  evaluateHotWindowEnter,
  hotWindowDayKey,
  hotWindowTvlThresholdRow,
  isHotLossReentryBlocked,
  needsHotWindowStatsRefresh,
} from "../hot-window.js";
import { DecisionExecPool } from "../paper-ledger.js";
import { usdToMicroUsdField } from "../fixed-usd.js";
import {
  runBloodEntryBatch,
  TVL_THRESHOLD_FAILURE_DECISION,
  tvlThresholdRequest,
} from "../blood-entry-kernels.js";
import { classifyOorSideKernel } from "../blood-entry-subkernels.js";
import { failOpenPromise } from "../promise-seam.js";
import {
  evaluateHotWindowSolBidExit,
  isHotWindowSolBidPosition,
  type HotWindowSolBidExitFacts,
} from "../hot-window-sol-bid.js";
import { hotWindowExitCodeKernel } from "./decide-guards-kernels.js";
import { solBidResearchActive } from "../sol-bid-research.js";
import { computeBinVolatilityStddev, recommendStrategy } from "../strategy-service.js";
import {
  AgentDecision,
  BelowSpotBidAskPlan,
  EntryStrategySpec,
  EntryStrategyType,
  PoolState,
} from "../types.js";
import { logger, numberOrDefault } from "./cycle-support.js";
import { planHotWindowSolBid, type HotWindowSolBidPlanResult } from "./entry-geometry.js";
import { readSnapshotSeries } from "./snapshot-history.js";
import {
  buildHotEnterReasoning,
  buildHotWindowVolumeSpike,
  isHotBurstEntry,
  resolveHotWindowSizeBand,
} from "./launch-helpers.js";
import * as Effect from "effect/Effect";
import type { VolumeSpikeResult } from "../hot-window.js";
import type { MeteoraPoolStats, RiskResult } from "../services.js";
import type { TaSignal } from "../ta-signals.js";
import type {
  HotWindowCycleConfig,
  HotWindowEnterOutcome,
  PoolDriftMetrics,
  TailPosition,
} from "./live-program-model.js";
import { persistSystemOneVerdict } from "./systemone-runtime.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

type PoolSupportHelpers = Pick<
  LiveProgramRuntime,
  | "readHotWindowDayState"
  | "hotWindowEffectiveTvlUsd"
  | "evaluateHotWindowExits"
  | "qualifyHotWindowEnter"
  | "buildHotWindowShortWindowVolume"
  | "buildHotWindowConfig"
  | "runHotWindowLane"
  | "resolvePoolDriftMetrics"
  | "resolveEntryStrategySpec"
  | "resolveTailPosition"
  | "recordEnteredPositionForSystemOne"
  | "processDecisionTail"
>;

export function createPoolSupportHelpers(rt: LiveProgramRuntime): PoolSupportHelpers {
  /** Hot-window daily state: loss-halt flag, day key, consumed trip budget. */
  function readHotWindowDayState(nowMs: number, dailyLossHaltUsd: number) {
    return Effect.gen(function* () {
      // Daily loss halt: sum today's closed hot-window realized PnL.
      // AX-PERF: SQL-side sum over today's hot-window closes (UTC day window
      // == hotWindowDayKey equality) instead of the full closed ledger.
      let halted = false;
      const dayKey = hotWindowDayKey(nowMs);
      const todaysRealizedHot = yield* rt.db
        .getHotWindowRealizedSumSince(utcDayStart(nowMs))
        .pipe(Effect.catch(() => Effect.succeed(0)));
      if (todaysRealizedHot < -dailyLossHaltUsd) halted = true;
      // Trip budget for today.
      const tripsRaw = yield* rt.db
        .getMetadata(`hot_trips:${dayKey}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const tripsToday = tripsRaw === null ? 0 : Number(tripsRaw) || 0;
      return { halted, dayKey, tripsToday };
    });
  }
  /** Fresh/requalified hot-window candidate TVL: the data-API print wins when valid. */
  function hotWindowEffectiveTvlUsd(pool: PoolState, datapiStats: MeteoraPoolStats | null): number {
    if (datapiStats === null) return pool.tvlUsd;
    if (!Number.isFinite(datapiStats.tvlUsd) || datapiStats.tvlUsd <= 0) return pool.tvlUsd;
    return datapiStats.tvlUsd;
  }
  /** Micro-USD form of the effective hot-window TVL (F8). */
  function hotWindowEffectiveTvlUsdMicro(
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    effectiveTvlUsd: number,
  ): number | undefined {
    if (datapiStats !== null && Number.isFinite(datapiStats.tvlUsd) && datapiStats.tvlUsd > 0) {
      return usdToMicroUsdField(datapiStats.tvlUsd);
    }
    return pool.tvlUsdMicro ?? usdToMicroUsdField(effectiveTvlUsd);
  }
  /**
   * Fill evidence for a below-market single-sided-SOL hot bid. The band opens
   * wholly below market, so a booked fee or a persisted snapshot whose active
   * bin sat inside `[lower, upper]` since entry proves price reached the bid
   * (a gap-down that recovers above the band before the next scan still
   * counts). Both facts survive restarts.
   *
   * When the configurable below-range HOLD is on (`exitOnBelowRange: false`),
   * a snapshot strictly BELOW `lowerBinId` also proves the bid was crossed:
   * a gap-through to below the band that later bounces above `upperBinId` is
   * a FILLED-and-recovered dip (the LAMPORT case), and without the widened
   * lower bound the above-band reading would look "still resting" forever.
   * The default (`true`) keeps the original strict in-band read byte-identical
   * — a below-band read already stops out on that path. DLMM bin ids are
   * int32-bounded, so `Number.MIN_SAFE_INTEGER` covers every possible bin.
   *
   * Fail-open to `false`: an unreadable history leaves the bid unfilled — the
   * timebox still bounds the position, so unknown never fabricates an exit.
   */
  function hotBidFilled(
    pos: PositionRecord,
    nowMs: number,
    exitOnBelowRange: boolean,
  ): Effect.Effect<boolean, never> {
    if (pos.cumulativeFeesClaimedUsd > 0) return Effect.succeed(true);
    const since = Math.max(pos.timestamp, pos.lastRebalanceAt > 0 ? pos.lastRebalanceAt + 1 : 0);
    if (!Number.isFinite(since) || since > nowMs) return Effect.succeed(false);
    const lowerBinId = exitOnBelowRange ? pos.lowerBinId : Number.MIN_SAFE_INTEGER;
    return rt.db
      .existsSnapshotInBinRange(pos.poolAddress, since, nowMs, lowerBinId, pos.upperBinId)
      .pipe(Effect.catch(() => Effect.succeed(false)));
  }
  /** Exit decision for one held hot position (null = keep holding). */
  function hotWindowPositionExit(input: {
    readonly pos: PositionRecord;
    readonly pool: PoolState;
    readonly hotCfg: HotWindowCycleConfig;
    readonly nowMs: number;
    readonly halted: boolean;
    readonly belowMarketBid: HotWindowSolBidExitFacts | undefined;
  }): Effect.Effect<AgentDecision | null, never> {
    // oxlint-disable-next-line complexity -- hot-window geometric OOR + Blood exit code mapping.
    return Effect.gen(function* () {
      const { pos, pool, hotCfg, nowMs, halted, belowMarketBid } = input;
      const ageMs = nowMs - pos.timestamp;
      // The below-market SOL bid OOR verdict is geometric (fill state and
      // bin ratio) and stays TS; the ordered halt > oor > timebox exit code
      // is the Blood `decide-guards` kernel's decision.
      const oorReason =
        belowMarketBid !== undefined
          ? evaluateHotWindowSolBidExit(belowMarketBid)
          : pos.outOfRangeSince !== null
            ? "oor"
            : null;
      const ageKnown = Number.isFinite(ageMs);
      const ageSafeKnown = ageKnown
        ? Math.min(Math.max(Math.trunc(ageMs), 0), Number.MAX_SAFE_INTEGER)
        : 0;
      const holdMaxKnown = Number.isFinite(hotCfg.holdMaxMs);
      const holdMaxSafe = holdMaxKnown
        ? Math.min(Math.max(Math.trunc(hotCfg.holdMaxMs), 0), Number.MAX_SAFE_INTEGER)
        : 0;
      const code = yield* failOpenPromise(
        "hot-window.exit-code-blood",
        () =>
          hotWindowExitCodeKernel(
            {
              modeHot: true,
              halted,
              outOfRange: oorReason !== null,
              ageKnown,
              ageMs: ageSafeKnown,
              holdMaxKnown,
              holdMaxMs: holdMaxSafe,
            },
            { pool: pos.poolAddress },
          ),
        () => null,
      );
      if (code === null) return null;
      const reason =
        code === 1 ? "halt" : code === 2 ? (oorReason ?? "oor") : code === 3 ? "timebox" : null;
      if (reason === null) return null;
      // The bid tag makes an unfilled-above read ("still resting") auditable
      // against a filled-and-recovered one when the lane does exit.
      const bidTag =
        belowMarketBid === undefined
          ? ""
          : `, sol-bid ${pos.lowerBinId}..${pos.upperBinId} active ${pool.activeBinId} filled=${belowMarketBid.filled}`;
      return {
        action: "EXIT",
        poolAddress: pos.poolAddress,
        positionId: pos.positionId,
        confidence: 1,
        reasoning: `[hot-window:${reason}] ${pos.positionId} (halted=${halted}, age ${(ageMs / 60_000).toFixed(0)}m, hold ${hotCfg.holdMaxMs / 60_000}m${bidTag})`,
      };
    });
  }
  /** Exit lifecycle for held hot positions. */
  function evaluateHotWindowExits(
    pool: PoolState,
    hotPositions: PositionRecord[],
    hotCfg: HotWindowCycleConfig,
    nowMs: number,
    halted: boolean,
  ): Effect.Effect<AgentDecision[], never> {
    return Effect.gen(function* () {
      const hotDecisions: Array<AgentDecision> = [];
      for (const pos of hotPositions) {
        // A below-market SOL bid opens OUT of range by construction: its exit
        // verdict is geometric (see evaluateHotWindowExit), and the fill
        // evidence decides whether an above-band reading is "still resting"
        // or "filled and recovered".
        //
        // ANCHOR CHOICE (verified in code): `valuation_anchor_bin_id` is the
        // persisted OPEN / last-re-anchor bin — seeded at ENTER for live
        // (`buildLivePositionRecord`) and paper (`paper-ledger`), COALESCEd by
        // the positions upsert (a NULL save can never clear it) and re-stamped
        // only by a rebalance. The `active_bin_id` column is a full-replace
        // value: it is the entry bin for legacy rows (the only anchor they
        // have) but adoption/current-bin paths write it with whatever bin they
        // saw, so it is a FALLBACK only. For a legacy row without an anchor
        // the fallback equals the current bin → ratio 0 → runaway fails open
        // instead of fabricating an exit.
        const belowMarketBid = isHotWindowSolBidPosition(pos)
          ? {
              activeBinId: pool.activeBinId,
              lowerBinId: pos.lowerBinId,
              upperBinId: pos.upperBinId,
              filled: yield* hotBidFilled(pos, nowMs, hotCfg.solBidExitOnBelowRange),
              binStep: pool.binStep,
              entryActiveBinId: pos.valuationAnchorBinId ?? pos.activeBinId,
              runawayPct: hotCfg.solBidRunawayPct,
              exitOnBelowRange: hotCfg.solBidExitOnBelowRange,
              oorSide: yield* failOpenPromise(
                "hot-window.oor-side",
                () => classifyOorSideKernel(pos.lowerBinId, pos.upperBinId, pool.activeBinId),
                () => null,
              ),
            }
          : undefined;
        const exit = yield* hotWindowPositionExit({
          pos,
          pool,
          hotCfg,
          nowMs,
          halted,
          belowMarketBid,
        });
        if (exit !== null) hotDecisions.push(exit);
      }
      return hotDecisions;
    });
  }
  /**
   * Build the qualifying hot-window ENTER. The opt-in single-sided SOL bid is
   * resolved here: OFF (default) keeps the lane's symmetric two-sided entry
   * byte-identical; ON requires a SOL quote leg and a bid that fits one
   * Meteora position (70 bins), else the ENTER is skipped with the tagged
   * `[hot-window-sol-bid]` reason — never a silently narrowed or wrong-token
   * shape. The resolved plan is attached so the gates, both executors and the
   * recorded position fund exactly this band.
   */
  /** Explicit below-spot plan fields for a hot-window ENTER decision. */
  function hotBidDecisionFields(plan: BelowSpotBidAskPlan | undefined): Partial<AgentDecision> {
    if (plan === undefined) return {};
    return {
      entrySingleSidedSide: plan.forceSingleSided,
      entryDipOffsetBins: -plan.dipOffsetBins,
      entryBelowSpotBidAsk: plan,
    };
  }
  /** Audit suffix naming the bid band (empty for the symmetric entry). */
  function hotBidReasonSuffix(plan: BelowSpotBidAskPlan | undefined): string {
    if (plan === undefined) return "";
    return `, sol-bid ${plan.lowerBinId}..${plan.upperBinId} (${(plan.dipOffsetPct * 100).toFixed(1)}% depth, ${plan.bandBins} bins)`;
  }
  /** Deposit distribution for a hot ENTER (the bid plan wins over the knob). */
  function hotWindowEntryStrategySpec(plan: BelowSpotBidAskPlan | undefined): EntryStrategySpec {
    if (plan !== undefined) return plan.strategySpec;
    return rt.config.hotWindowEntryStrategyType ?? "spot";
  }
  function hotWindowEnterDecision(input: {
    readonly poolAddress: string;
    readonly sizeUsd: number;
    readonly reasoning: string;
    readonly plan: BelowSpotBidAskPlan | undefined;
  }): AgentDecision {
    return {
      action: "ENTER",
      poolAddress: input.poolAddress,
      confidence: 0.7,
      reasoning: input.reasoning,
      positionSizeUsd: input.sizeUsd,
      positionMode: "hot-window",
      entryStrategySpec: hotWindowEntryStrategySpec(input.plan),
      ...hotBidDecisionFields(input.plan),
    };
  }
  function resolveHotWindowBidEnter(input: {
    readonly poolAddress: string;
    readonly pool: PoolState;
    readonly hotCfg: HotWindowCycleConfig;
    readonly sizeUsd: number;
    readonly feeTvlRatio1h: number | null;
    readonly volumeSpikeVerdict: VolumeSpikeResult | null;
    readonly tripsToday: number;
  }): HotWindowEnterOutcome {
    const bid = resolveHotWindowSolBidForPool(input.pool);
    if (bid !== null && !bid.ok) return { hotEnter: null, hotSkipReason: bid.reason };
    const plan = bid === null ? undefined : bid.plan;
    const burstEntry = isHotBurstEntry(
      input.volumeSpikeVerdict,
      input.feeTvlRatio1h ?? undefined,
      input.hotCfg.printingRatio1h,
    );
    const reasoning =
      buildHotEnterReasoning(
        burstEntry,
        input.volumeSpikeVerdict?.ratio ?? null,
        input.feeTvlRatio1h ?? undefined,
        input.pool.tvlUsd,
        input.sizeUsd,
        input.tripsToday,
        input.hotCfg.maxTripsPerDay,
      ) + hotBidReasonSuffix(plan);
    return {
      hotEnter: hotWindowEnterDecision({
        poolAddress: input.poolAddress,
        sizeUsd: input.sizeUsd,
        reasoning,
        plan,
      }),
      hotSkipReason: "",
    };
  }
  /** ENTER a currently-printing, correctly-sized pool (no hot held, no non-hot held). */
  function qualifyHotWindowEnter(
    poolAddress: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    hotCfg: HotWindowCycleConfig,
    nowMs: number,
    tripsToday: number,
  ): Effect.Effect<HotWindowEnterOutcome, never> {
    // oxlint-disable-next-line complexity -- batched TVL kernel dispatch adds decode branches.
    return Effect.gen(function* () {
      // Flash trigger B (volume burst): fees lag volume, so a measured
      // burst against the pool's OWN trailing snapshot baseline is the
      // EARLY entry signal while the 1h fee ratio still lags its floor.
      // Measured stats only (datapi/gecko rows); modeled heuristic volume
      // never classifies. Fail-open: thin history or unmeasured source →
      // no verdict → trigger A rules alone.
      function detectHotVolumeBurst(): Effect.Effect<
        { readonly verdict: VolumeSpikeResult | null; readonly measuredVolume24h: number | null },
        never
      > {
        return Effect.gen(function* () {
          if (
            hotCfg.volumeSpike === undefined ||
            (pool.statsSource !== "datapi" && pool.statsSource !== "geckoterminal")
          ) {
            return { verdict: null, measuredVolume24h: null };
          }
          const volWindowMs = Math.max(
            30 * 60_000,
            (hotCfg.volumeSpike.baselineWindow + 3) * (rt.config.scanIntervalMs ?? 600_000),
          );
          const volSnaps = yield* readSnapshotSeries(
            rt.db,
            poolAddress,
            nowMs - volWindowMs,
            nowMs,
          );
          const measuredVols = volSnaps
            .filter((s) => s.statsSource === "datapi" || s.statsSource === "geckoterminal")
            .map((s) => s.volume24hUsd);
          if (measuredVols.length === 0) {
            return { verdict: null, measuredVolume24h: null };
          }
          return {
            verdict: detectVolumeSpike({
              volumes: measuredVols,
              baselineWindow: hotCfg.volumeSpike.baselineWindow,
              spikeRatio: hotCfg.volumeSpike.spikeRatio,
              minPoints: hotCfg.volumeSpike.minPoints,
            }),
            measuredVolume24h: pool.volume24hUsd,
          };
        });
      }

      function readShortWindowVolumes(): Effect.Effect<
        { readonly volume1mUsd: number | null; readonly volume5mUsd: number | null },
        never
      > {
        if (hotCfg.shortWindowVolume === undefined) {
          return Effect.succeed({ volume1mUsd: null, volume5mUsd: null });
        }
        if (pool.statsSource !== "datapi" && pool.statsSource !== "geckoterminal") {
          return Effect.succeed({ volume1mUsd: null, volume5mUsd: null });
        }
        return Effect.gen(function* () {
          const now = Date.now();
          const snaps = yield* readSnapshotSeries(rt.db, poolAddress, now - 10 * 60_000, now);
          const readings = snaps
            .filter((s) => s.statsSource === "datapi" || s.statsSource === "geckoterminal")
            .map((s) => ({ tsMs: s.timestamp, volume24hUsd: s.volume24hUsd }));
          return computeShortWindowVolumes({
            readings,
            nowMs: now,
            maxStalenessMs: Math.max(5 * 60_000, 2 * (rt.config.scanIntervalMs ?? 600_000)),
          });
        });
      }

      const burst = yield* detectHotVolumeBurst();
      const volumeSpikeVerdict = burst.verdict;
      const measuredVolume24h = burst.measuredVolume24h;
      const shortVolumes = yield* readShortWindowVolumes();
      const hotTvlUsd = rt.hotWindowEffectiveTvlUsd(pool, datapiStats);
      const hotTvlMicro = hotWindowEffectiveTvlUsdMicro(pool, datapiStats, hotTvlUsd);
      const tvlReq = tvlThresholdRequest("tvl-threshold-hot-window", [
        hotWindowTvlThresholdRow("hot-window", {
          config: hotCfg,
          tvlUsd: hotTvlUsd,
          tvlUsdMicro: hotTvlMicro,
        }),
      ]);
      const tvlBatch = yield* failOpenPromise(
        "cycle.hot-window-tvl-blood",
        () => runBloodEntryBatch([tvlReq], { pool: poolAddress }),
        () => null,
      );
      const tvlDecision =
        tvlBatch === null
          ? TVL_THRESHOLD_FAILURE_DECISION
          : (tvlReq.read(tvlBatch)["hot-window"] ?? TVL_THRESHOLD_FAILURE_DECISION);
      const enterEval = evaluateHotWindowEnter(
        {
          config: hotCfg,
          feeTvlRatio1h: datapiStats?.feeTvlRatio1h ?? null,
          tvlUsd: hotTvlUsd,
          tvlUsdMicro: hotTvlMicro,
          volumeSpike: volumeSpikeVerdict,
          volume24hUsd: measuredVolume24h,
          volume1mUsd: shortVolumes.volume1mUsd,
          volume5mUsd: shortVolumes.volume5mUsd,
          baseFeePct: datapiStats?.baseFeePct ?? pool.baseFeePct ?? null,
        },
        tvlDecision,
      );
      if (enterEval.qualify) {
        return resolveHotWindowBidEnter({
          poolAddress,
          pool,
          hotCfg,
          sizeUsd: enterEval.sizeUsd,
          feeTvlRatio1h: datapiStats?.feeTvlRatio1h ?? null,
          volumeSpikeVerdict,
          tripsToday,
        });
      }
      return { hotEnter: null, hotSkipReason: enterEval.rejectReason ?? "rejected" };
    });
  }
  // ── Hot-window capture lane ──────────────────────────────────────────
  // A config-gated high-frequency lane that ONLY enters a pool currently
  // printing fees within a depth band so a tiny entry captures a meaningful
  // share. It fully owns any pool it holds a hot position on or is about to
  // enter — the generic loop is skipped for owned pools (no double-entry).
  // Returns decisions to emit, or null to fall through to the generic loop.
  function buildHotWindowShortWindowVolume():
    | { readonly minVolume1mUsd: number; readonly minVolume5mUsd: number }
    | undefined {
    const minVolume1mUsd = numberOrDefault(rt.config.hotWindowMinVolume1mUsd, 0);
    const minVolume5mUsd = numberOrDefault(rt.config.hotWindowMinVolume5mUsd, 0);
    if (!(minVolume1mUsd > 0 && minVolume5mUsd > 0)) return undefined;
    return { minVolume1mUsd, minVolume5mUsd };
  }
  /** Opt-in single-sided SOL bid plan for this pool (null when the knob is off). */
  function resolveHotWindowSolBidForPool(pool: PoolState): HotWindowSolBidPlanResult | null {
    if (rt.config.hotWindowSingleSidedSolEnabled !== true) return null;
    return planHotWindowSolBid({
      pool,
      config: rt.config,
      strategySpec: rt.config.hotWindowEntryStrategyType ?? "spot",
    });
  }
  /** Build the hot-window config bundle from operator config (pure). */
  function buildHotWindowConfig(): HotWindowCycleConfig {
    return {
      enabled: true,
      ...resolveHotWindowSizeBand(
        rt.config.hotWindowEntrySizeUsd,
        rt.config.hotWindowMaxPoolTvlUsd,
        rt.config.hotWindowMinPoolTvlUsd,
        rt.config.hotWindowPrintingRatio1h,
      ),
      minSharePct: rt.config.hotWindowMinSharePct ?? 0.005,
      maxSharePct: rt.config.hotWindowMaxSharePct ?? 0.05,
      holdMaxMs: rt.config.hotWindowHoldMaxMs ?? 1_800_000,
      maxTripsPerDay: rt.config.hotWindowMaxTripsPerDay ?? 30,
      dailyLossHaltUsd: rt.config.hotWindowDailyLossHaltUsd ?? 3,
      maxOpen: rt.config.hotWindowMaxOpen ?? 2,
      lossReentryBlockMs: rt.config.hotWindowReentryBlockMs ?? 3_600_000,
      minBaseFeePct: rt.config.hotWindowMinBaseFeePct ?? 0,
      solBidRunawayPct: rt.config.hotWindowSolBidRunawayPct ?? 0,
      solBidExitOnBelowRange: rt.config.hotWindowSolBidExitOnBelowRange !== false,
      volumeSpike: buildHotWindowVolumeSpike(
        rt.config.flashVolumeTriggerEnabled,
        rt.config.flashBaselineWindow,
        rt.config.flashMinSpikeRatio,
        rt.config.flashMinVolumeUsd,
      ),
      shortWindowVolume: rt.buildHotWindowShortWindowVolume(),
    };
  }
  function runHotWindowLane(
    poolAddress: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    suppressEnter: boolean,
    datapiStatsObservedAtMs: number | null = null,
  ): Effect.Effect<ReadonlyArray<AgentDecision> | null, never> {
    if (rt.config.hotWindowEnabled !== true) return Effect.succeed(null);
    return Effect.gen(function* () {
      const nowMs = Date.now();
      const allPoolPositions = positionsForPool(rt.trackedPositions, poolAddress);
      const hotPositions = allPoolPositions.filter((p) => p.positionMode === "hot-window");
      const nonHotHeld = allPoolPositions.filter((p) => p.positionMode !== "hot-window").length > 0;
      const hotCfg = rt.buildHotWindowConfig();
      const dayState = yield* rt.readHotWindowDayState(nowMs, hotCfg.dailyLossHaltUsd);
      // Exit lifecycle for held hot positions.
      const hotDecisions = yield* rt.evaluateHotWindowExits(
        pool,
        hotPositions,
        hotCfg,
        nowMs,
        dayState.halted,
      );
      /** Refresh stale reused universe stats before a hot-window ENTER (fail closed on failure). */
      function resolveFreshCandidateStats(): Effect.Effect<
        { readonly stats: MeteoraPoolStats | null; readonly skipReason: string | null },
        never
      > {
        if (!needsHotWindowStatsRefresh(datapiStatsObservedAtMs, nowMs)) {
          return Effect.succeed({ stats: datapiStats, skipReason: null });
        }
        const observedAgeMs =
          datapiStatsObservedAtMs !== null ? nowMs - datapiStatsObservedAtMs : null;
        return Effect.gen(function* () {
          const fresh = yield* rt.meteoraDatapi.getPoolData(poolAddress);
          if (fresh === null) {
            logger.warn(
              "Hot-window: stale candidate stats could not be refreshed — skipping ENTER",
              { pool: poolAddress, observedAgeMs },
            );
            return { stats: datapiStats, skipReason: "stale-stats-refresh-failed" };
          }
          logger.info("Hot-window: refreshed stale candidate stats before ENTER", {
            pool: poolAddress,
            observedAgeMs,
            feeTvlRatio1h: fresh.feeTvlRatio1h,
            tvlUsd: fresh.tvlUsd,
          });
          return { stats: fresh, skipReason: null };
        });
      }
      /** Cheap capacity/day-budget conditions checked before any hot-window refresh. */
      function hotEnterCapacitySkipReason(
        hotPositions: PositionRecord[],
        nonHotHeld: boolean,
        dayState: { readonly halted: boolean; readonly tripsToday: number },
        hotCfg: HotWindowCycleConfig,
      ): string | null {
        if (hotPositions.length > 0) return "already-holding-hot";
        if (dayState.halted) return "daily-loss-halt";
        if (nonHotHeld) return "non-hot-held";
        const openHot = Array.from(rt.trackedPositions.values()).filter(
          (p) => p.positionMode === "hot-window",
        ).length;
        if (openHot >= hotCfg.maxOpen) return "open-cap";
        if (dayState.tripsToday >= hotCfg.maxTripsPerDay) return "trip-budget";
        return null;
      }

      /** AX-X loss re-entry block: fresh closed-row read, fail-open on errors. */
      function hotLossReentryBlockReason(
        hotCfg: HotWindowCycleConfig,
        nowMs: number,
      ): Effect.Effect<string | null, never> {
        if (!(hotCfg.lossReentryBlockMs > 0)) return Effect.succeed(null);
        const readLatestLoss = rt.db.getLatestHotWindowLossCloseAt;
        return Effect.gen(function* () {
          const latestLossCloseAtMs = readLatestLoss
            ? yield* readLatestLoss(poolAddress, nowMs - hotCfg.lossReentryBlockMs).pipe(
                Effect.catch(() => Effect.succeed(null)),
              )
            : null;
          return isHotLossReentryBlocked({
            blockMs: hotCfg.lossReentryBlockMs,
            latestLossCloseAtMs,
            nowMs,
          })
            ? "loss-reentry-block"
            : null;
        });
      }

      // ENTER a currently-printing, correctly-sized pool (only when this pool
      // holds no hot position and carries no non-hot position this cycle).
      function resolveHotEnter(
        hotPositions: PositionRecord[],
        nonHotHeld: boolean,
        dayState: { readonly halted: boolean; readonly tripsToday: number },
        hotCfg: HotWindowCycleConfig,
        nowMs: number,
      ): Effect.Effect<
        { readonly hotEnter: AgentDecision | null; readonly hotSkipReason: string | null },
        never
      > {
        return Effect.gen(function* () {
          const capacityReason = hotEnterCapacitySkipReason(
            hotPositions,
            nonHotHeld,
            dayState,
            hotCfg,
          );
          if (capacityReason !== null) return { hotEnter: null, hotSkipReason: capacityReason };
          const lossReason = yield* hotLossReentryBlockReason(hotCfg, nowMs);
          if (lossReason !== null) return { hotEnter: null, hotSkipReason: lossReason };
          const freshStats = yield* resolveFreshCandidateStats();
          if (freshStats.skipReason !== null) {
            return { hotEnter: null, hotSkipReason: freshStats.skipReason };
          }
          const entered = yield* rt.qualifyHotWindowEnter(
            poolAddress,
            pool,
            freshStats.stats,
            hotCfg,
            nowMs,
            dayState.tripsToday,
          );
          if (entered.hotEnter === null) {
            return { hotEnter: null, hotSkipReason: entered.hotSkipReason };
          }
          return { hotEnter: entered.hotEnter, hotSkipReason: null };
        });
      }

      // Entry safety rejection blocks NEW entries only — held-position exit
      // evaluation (timebox/OOR/daily-loss above) always runs. Research mode
      // also skips new hot admission so a qualifying hot pool cannot leave a
      // non-null hotLane that blocks the research launch path; held hot exits
      // still evaluate/return above.
      const suppressReason = solBidResearchActive(
        rt.config.solBidResearchEnabled,
        rt.config.paperTrading,
      )
        ? "research-lane-active"
        : suppressEnter
          ? "safety-rejected"
          : null;
      const hotEnterState =
        suppressReason !== null
          ? { hotEnter: null, hotSkipReason: suppressReason }
          : yield* resolveHotEnter(hotPositions, nonHotHeld, dayState, hotCfg, nowMs);
      const hotEnter = hotEnterState.hotEnter;
      const hotSkipReason = hotEnterState.hotSkipReason;
      // Funnel audit: every pool the lane does not enter gets one
      // attributable skip line so the idle lane is never a silent black box.
      if (hotSkipReason !== null) {
        logger.info("Hot-window skip", {
          pool: poolAddress,
          reason: hotSkipReason,
          feeTvlRatio1h: datapiStats?.feeTvlRatio1h ?? null,
          tvlUsd: pool.tvlUsd,
          tripsToday: dayState.tripsToday,
          openHot: Array.from(rt.trackedPositions.values()).filter(
            (p) => p.positionMode === "hot-window",
          ).length,
        });
      }
      // Return hot decisions to the shared execution tail. Generic lifecycle
      // rules continue managing any non-hot positions on the same pool.
      if (hotPositions.length > 0 || hotEnter !== null) {
        if (hotEnter !== null) {
          hotDecisions.push(hotEnter);
        }
        return hotDecisions;
      }
      return null;
    });
  }
  function resolvePoolDriftMetrics(
    binHistory: ReadonlyMap<string, ReadonlyArray<number>>,
    poolAddress: string,
    volatilityLookbackSnapshots: number,
  ): PoolDriftMetrics {
    const recentBins = binHistory.get(poolAddress) ?? [];
    // Net active-bin drift over the recent-bin ring — the momentum signal
    // shared by the entry-shape resolution, the drift gate, and runner
    // admission. Null when the pool has no bin history (cold start): runner
    // admission fails OPEN on unknown drift (it cannot prove a decline).
    const netDriftBins =
      recentBins.length >= 2 ? recentBins[recentBins.length - 1]! - recentBins[0]! : 0;
    const lookback = Math.max(2, volatilityLookbackSnapshots);
    const volatilityBins =
      recentBins.length > lookback ? recentBins.slice(recentBins.length - lookback) : recentBins;
    return {
      netDriftBins,
      volatilityStddev: computeBinVolatilityStddev(volatilityBins),
      volatilityBins,
      recentBins,
    };
  }
  /** Deposit distribution for entries: configured shape as-is; auto picks from volatility regime. */
  async function resolveEntryStrategySpec(
    entryStrategyType: EntryStrategyType,
    volatilityStddev: number,
    highVolThreshold: number | undefined,
    netDriftBins: number,
    taSignal?: TaSignal | null,
    athBidaskThreshold?: number,
    binStep?: number,
    volatilityExitPriceBps?: number,
    legacyVolatilityExitStddev?: number,
  ): Promise<EntryStrategySpec> {
    if (entryStrategyType !== "auto") return entryStrategyType;
    const baseArgs = {
      volatilityStddev,
      highVolThreshold,
      netDriftBins,
      athProximity: taSignal?.athProximity ?? null,
      athBidaskThreshold,
      atSupport: taSignal?.atSupport ?? false,
    };
    return await recommendStrategy(
      binStep === undefined
        ? baseArgs
        : {
            ...baseArgs,
            binStep,
            volatilityExitPriceBps,
            legacyVolatilityExitStddev,
          },
    );
  }
  function resolveTailPosition(
    trackedPositions: Map<string, PositionRecord>,
    decision: AgentDecision,
    poolAddress: string,
  ): TailPosition {
    const targeted =
      decision.positionId === undefined ? undefined : trackedPositions.get(decision.positionId);
    return {
      pos: targeted?.poolAddress === poolAddress ? targeted : undefined,
      hasOpenPosition: positionsForPool(trackedPositions, poolAddress).length > 0,
    };
  }
  /**
   * Per-decision tail: overlay → supervised → risk → execution → audit.
   * Decisions run sequentially so a queued proposal consumed by one decision
   * is gone for the next, and executions mutate tracking deterministically
   * (per-position decisions first, ENTER last). An empty hold short-circuits.
   */
  /**
   * Fallback outcome linkage for executed ENTERs that never produced a
   * sizing verdict (runner/launch/hot-window/fallen-angel lanes and the
   * post-loop redeploy pass): link this cycle's persisted verdict for
   * the pool (a fresh shadow row, or a from_cache consumption copy when the
   * row is already linked to a sibling position), else persist the captured
   * cache-hit consult as a linked from_cache row. When neither exists yet
   * (batched shadow consult flushed after the scan loop) the entered-position
   * map above lets the flush link its row. Fail-open throughout.
   */
  function linkEnteredPositionForSystemOne(input: {
    readonly cycleId: string;
    readonly poolAddress: string;
    readonly positionId: string;
    readonly ladderPairId: string | null;
  }): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const linkByCyclePool = rt.db.linkSystemOneVerdictsByCyclePool;
      if (linkByCyclePool !== undefined) {
        const linkedId = yield* linkByCyclePool({
          cycleId: input.cycleId,
          poolAddress: input.poolAddress,
          positionId: input.positionId,
          ladderPairId: input.ladderPairId,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        if (linkedId !== null) return;
      }
      const cached = rt.systemOneCycleCachedConsults.get(`${input.cycleId}:${input.poolAddress}`);
      if (cached === undefined || !cached.judgments.ok) return;
      const verdictId = yield* persistSystemOneVerdict(
        {
          db: rt.db,
          cycleId: input.cycleId,
          poolAddress: input.poolAddress,
          statsSource: cached.statsSource,
          feesMeasured: cached.feesMeasured,
          fromCache: true,
          cacheAgeMs: cached.cacheAgeMs,
          judgments: cached.judgments,
          halveApplied: false,
          threshold: cached.threshold,
          cacheKey: cached.cacheKey,
        },
        rt.config,
      );
      if (verdictId === null || rt.db.linkSystemOneVerdictsToPosition === undefined) return;
      yield* rt.db
        .linkSystemOneVerdictsToPosition({
          verdictId,
          positionId: input.positionId,
          ladderPairId: input.ladderPairId,
        })
        .pipe(Effect.catch(() => Effect.void));
    });
  }
  function recordEnteredPositionForSystemOne(input: {
    readonly cycleId: string;
    readonly poolAddress: string;
    readonly positionIds: readonly string[];
    readonly ladderPairId: string | undefined;
    readonly sizingVerdictId: number | null;
  }): Effect.Effect<void, never> {
    const enteredPositionId = input.positionIds[0];
    if (enteredPositionId === undefined) return Effect.void;
    const ladderPairId = input.ladderPairId ?? null;
    rt.systemOneCycleEnteredPositions.set(`${input.cycleId}:${input.poolAddress}`, {
      positionId: enteredPositionId,
      ladderPairId,
    });
    if (input.sizingVerdictId !== null) {
      if (rt.db.linkSystemOneVerdictsToPosition === undefined) return Effect.void;
      return rt.db
        .linkSystemOneVerdictsToPosition({
          verdictId: input.sizingVerdictId,
          positionId: enteredPositionId,
          ladderPairId,
        })
        .pipe(
          Effect.map(() => undefined),
          Effect.catch(() => Effect.void),
        );
    }
    return linkEnteredPositionForSystemOne({
      cycleId: input.cycleId,
      poolAddress: input.poolAddress,
      positionId: enteredPositionId,
      ladderPairId,
    });
  }
  function processDecisionTail(
    rawDecisions: ReadonlyArray<AgentDecision>,
    _poolAddress: string,
    trackedPositions: Map<string, PositionRecord>,
    finalDecisions: Array<AgentDecision>,
    runDecisionPreRisk: (
      decision: AgentDecision,
      pos: PositionRecord | undefined,
      hasOpenPosition: boolean,
    ) => Effect.Effect<
      {
        decision: AgentDecision;
        appliedQueuedProposalId: string | undefined;
        appliedAgentProposal: boolean;
        proposalValidated: boolean;
        preApplyDecision: AgentDecision | undefined;
      },
      Error
    >,
    evaluateDecisionRisk: (
      decision: AgentDecision,
      pos: PositionRecord | undefined,
      appliedAgentProposal: boolean,
      preApplyDecision: AgentDecision | undefined,
      appliedQueuedProposalId: string | undefined,
    ) => Effect.Effect<{ decision: AgentDecision; riskResult: RiskResult; denied: boolean }, Error>,
    executeDecisionTail: (
      decision: AgentDecision,
      pos: PositionRecord | undefined,
      appliedQueuedProposalId: string | undefined,
    ) => Effect.Effect<
      {
        done: boolean;
        executed: boolean;
        executionError: string | undefined;
        executionSkipped: boolean;
        movedLiveFunds: boolean;
        pendingVerification: boolean;
        positionIds: readonly string[];
        ladderPairId?: string | undefined;
        targetPool: DecisionExecPool;
      },
      Error
    >,
    refreshPostExecutionWallet: (
      decision: AgentDecision,
      movedLiveFunds: boolean,
    ) => Effect.Effect<void, Error>,
    recordPostExecutionAudit: (
      decision: AgentDecision,
      executed: boolean,
      executionError: string | undefined,
      executionSkipped: boolean,
      targetPool: DecisionExecPool,
    ) => Effect.Effect<void, Error>,
    updatePostExecutionBookkeeping: (
      decision: AgentDecision,
      executed: boolean,
      executionError: string | undefined,
      pos: PositionRecord | undefined,
      appliedQueuedProposalId: string | undefined,
      riskResult: RiskResult,
      positionIds: readonly string[],
      targetPool: DecisionExecPool,
      pendingVerification: boolean,
    ) => Effect.Effect<void, Error>,
    cycleId: string,
    systemOneSizingVerdictId: number | null,
  ): Effect.Effect<void, Error> {
    return Effect.gen(function* () {
      for (const rawDecision of rawDecisions) {
        let decision = rawDecision;
        // The position this decision targets (EXIT/REBALANCE/HOLD). ENTER and
        // the default positionless HOLD have none. Re-resolved against the
        // live map so executions always act on current state.
        const { pos, hasOpenPosition } = rt.resolveTailPosition(
          trackedPositions,
          decision,
          decision.poolAddress,
        );
        const preRisk = yield* runDecisionPreRisk(decision, pos, hasOpenPosition);
        decision = preRisk.decision;
        const riskOutcome = yield* evaluateDecisionRisk(
          decision,
          pos,
          preRisk.appliedAgentProposal,
          preRisk.preApplyDecision,
          preRisk.appliedQueuedProposalId,
        );
        decision = riskOutcome.decision;
        const riskResult = riskOutcome.riskResult;
        if (riskOutcome.denied) continue;
        const execResult = yield* executeDecisionTail(
          decision,
          pos,
          preRisk.appliedQueuedProposalId,
        );
        if (execResult.done) continue;
        yield* refreshPostExecutionWallet(decision, execResult.movedLiveFunds);
        yield* recordPostExecutionAudit(
          decision,
          execResult.executed,
          execResult.executionError,
          execResult.executionSkipped,
          execResult.targetPool,
        );
        yield* updatePostExecutionBookkeeping(
          decision,
          execResult.executed,
          execResult.executionError,
          pos,
          preRisk.appliedQueuedProposalId,
          riskResult,
          execResult.positionIds,
          execResult.targetPool,
          execResult.pendingVerification,
        );
        if (execResult.executed && decision.action === "ENTER") {
          yield* rt.recordEnteredPositionForSystemOne({
            cycleId,
            poolAddress: decision.poolAddress,
            positionIds: execResult.positionIds,
            ladderPairId: execResult.ladderPairId,
            sizingVerdictId: systemOneSizingVerdictId,
          });
        }
        finalDecisions.push(decision);
      }
    });
  }
  return {
    readHotWindowDayState,
    hotWindowEffectiveTvlUsd,
    evaluateHotWindowExits,
    qualifyHotWindowEnter,
    buildHotWindowShortWindowVolume,
    buildHotWindowConfig,
    runHotWindowLane,
    resolvePoolDriftMetrics,
    resolveEntryStrategySpec,
    resolveTailPosition,
    recordEnteredPositionForSystemOne,
    processDecisionTail,
  };
}
