/**
 * Once-per-cycle market-stage shadow telemetry (Issue #574 Slice 2).
 *
 * Assembles the pure classifier's pre-fetched inputs ONCE per scan cycle —
 * zero extra per-pool RPC and zero network reads:
 *
 *   - SOL/USD daily closes: persisted bounded UTC-day ring fed by the cycle's
 *     already-measured SOL price (live cycle price or paper measured price);
 *   - measured datapi aggregate fee altitude: TVL-weighted aggregate of the
 *     scan set's datapi-measured fee APR (`poolFeeAprByAddress`, modeled and
 *     heuristic observations excluded) vs its trailing daily high-water
 *     baseline;
 *   - herding: the cross-pool assessment already computed once per cycle by
 *     `assessCycleHerding` (shared with the regime gate);
 *   - crash: optional drawdown derived from the SOL daily ring when available.
 *
 * Writes the classifier result onto the runtime, logs/audits the stage with
 * known flags + reasons, and persists bounded metadata rings. Fail-open: any
 * read/write/classification failure leaves the stage `unknown` and never
 * fails the cycle.
 */

import { classifyMarketStage } from "../market-stage.js";
import { resolveMarketStagePosture } from "../market-stage-policy.js";
import {
  MARKET_STAGE_AUDIT_POOL,
  MARKET_STAGE_FEE_ALTITUDE_METADATA_KEY,
  MARKET_STAGE_HISTORY_METADATA_KEY,
  MARKET_STAGE_SOL_BACKFILL_MIN_DAYS,
  MARKET_STAGE_SOL_DAILY_METADATA_KEY,
  aggregateMeasuredFeeTvlRatio,
  appendMarketStageHistory,
  backfillSolDailyRing,
  deriveCrashInputFromSolRing,
  observeFeeAltitude,
  parseFeeAltitudeState,
  parseMarketStageHistory,
  parseSolDailyRing,
  resolveMarketStageWarmStart,
  serializeFeeAltitudeState,
  serializeMarketStageHistory,
  serializeSolDailyRing,
  solDailySeriesFromRing,
  upsertSolDailyClose,
  utcDayKey,
  type MarketStageFeeAltitudeState,
  type MarketStageHistoryEntry,
  type MarketStageSolDailyPoint,
  type MeasuredFeeTvlObservation,
} from "../market-stage-telemetry.js";
import { createLogger } from "../logger.js";
import * as Effect from "effect/Effect";
import type { MarketHerdingAssessment, MarketStageResult } from "../market-stage.js";
import type { DecisionRecord } from "../contracts/strategy-and-risk.js";
import type { DbApi } from "../services.js";
import {
  noteSentinelAuditRowWritten,
  sentinelAuditSignature,
  shouldSkipUnchangedSentinelAuditRow,
} from "./sentinel-audit.js";

const logger = createLogger("market-stage");

export interface MarketStageTelemetryRuntime {
  readonly config: {
    readonly paperTrading: boolean;
    readonly marketStagePolicyEnabled?: boolean | undefined;
    readonly marketStagePostureEnabled?: boolean | undefined;
    readonly marketStageThinFeeFloorMult?: number | undefined;
    readonly marketStageThinSizeMult?: number | undefined;
  };
  readonly db: Partial<Pick<DbApi, "getMetadata" | "setMetadata" | "getMeasuredSolDailyCloses">>;
  readonly audit: {
    readonly recordDecision: (record: DecisionRecord) => Effect.Effect<void, Error>;
  };
  readonly poolsToScan: ReadonlyArray<string>;
  readonly poolFeeAprByAddress: ReadonlyMap<
    string,
    {
      readonly feeAprPct: number;
      readonly tvlUsd: number;
      readonly measured: boolean;
    }
  >;
  readonly cycleHerdingAssessment: MarketHerdingAssessment | null;
  readonly liveCycleSolPriceUsd: number | null;
  readonly cycleSolPriceUsdForEquity: number | null;
  marketStageResult: MarketStageResult;
  readonly sentinelAuditLastRows?: Map<string, { signature: string; writtenAt: number }>;
}

function positiveFinite(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value > 0 ? value : null;
}

function readMetadata(
  db: MarketStageTelemetryRuntime["db"],
  key: string,
): Effect.Effect<string | null, never> {
  const read = db.getMetadata;
  if (read === undefined) return Effect.succeed(null);
  return read.call(db, key).pipe(Effect.catch(() => Effect.succeed(null)));
}

function writeMetadata(
  db: MarketStageTelemetryRuntime["db"],
  key: string,
  value: string,
): Effect.Effect<void, never> {
  const write = db.setMetadata;
  if (write === undefined) return Effect.void;
  return write.call(db, key, value).pipe(Effect.catch(() => Effect.void));
}

/** Aggregate the measured scan-set fee APR map into a fee/TVL ratio. */
function measuredScanSetRatio(rt: MarketStageTelemetryRuntime): number | null {
  const scanSet = new Set(rt.poolsToScan);
  const observations: MeasuredFeeTvlObservation[] = [];
  for (const [address, entry] of rt.poolFeeAprByAddress) {
    if (!scanSet.has(address)) continue;
    observations.push({
      measured: entry.measured,
      feeAprPct: entry.feeAprPct,
      tvlUsd: entry.tvlUsd,
    });
  }
  return aggregateMeasuredFeeTvlRatio(observations);
}

function formatStageAuditRow(
  rt: MarketStageTelemetryRuntime,
  result: MarketStageResult,
  cycleId: string,
): string {
  const policyFlag = rt.config.marketStagePolicyEnabled === true ? "on" : "off";
  const posture =
    rt.config.marketStagePostureEnabled === true
      ? resolveMarketStagePosture({
          enabled: true,
          stage: result.stage,
          thinFeeFloorMult: rt.config.marketStageThinFeeFloorMult,
          thinSizeMult: rt.config.marketStageThinSizeMult,
        })
      : null;
  const postureTag =
    posture === null
      ? ""
      : ` posture=${posture.posture} win-churn=${posture.winChurnEligible ? "eligible" : "ineligible"} fee-floor×${posture.feeFloorMult} size×${posture.sizeMult}`;
  return `[market-stage] stage=${result.stage} known.solTrend=${result.known.solTrend} known.feeAltitude=${result.known.feeAltitude} known.herding=${result.known.herding} known.crash=${result.known.crash} policy=${policyFlag}${postureTag} cycle=${cycleId} | ${result.reasons.join(" | ")}`;
}

function backfillSolRing(
  rt: MarketStageTelemetryRuntime,
  solRing: MarketStageSolDailyPoint[],
  todayDayKey: string,
): Effect.Effect<MarketStageSolDailyPoint[], never> {
  if (solRing.length >= MARKET_STAGE_SOL_BACKFILL_MIN_DAYS) return Effect.succeed(solRing);
  const readMeasured = rt.db.getMeasuredSolDailyCloses;
  if (readMeasured === undefined) return Effect.succeed(solRing);
  return readMeasured.call(rt.db).pipe(
    Effect.map((measured) => backfillSolDailyRing(solRing, measured, todayDayKey)),
    Effect.catch(() => Effect.succeed(solRing)),
  );
}

function applyWarmStart(
  rt: MarketStageTelemetryRuntime,
  result: MarketStageResult,
  currentFeeRatio: number | null,
  history: ReadonlyArray<MarketStageHistoryEntry>,
  solRing: MarketStageSolDailyPoint[],
  cycleId: string,
  nowMs: number,
): Effect.Effect<boolean, never> {
  if (
    result.stage !== "unknown" ||
    currentFeeRatio !== null ||
    rt.cycleHerdingAssessment !== null
  ) {
    return Effect.succeed(false);
  }
  const warm = resolveMarketStageWarmStart(history, nowMs);
  if (warm === null) return Effect.succeed(false);
  rt.marketStageResult = warm;
  logger.info(
    `[market-stage] warm-start carried over persisted stage=${warm.stage} until scan hydration completes`,
    { cycleId, stage: warm.stage },
  );
  return writeMetadata(
    rt.db,
    MARKET_STAGE_SOL_DAILY_METADATA_KEY,
    serializeSolDailyRing(solRing),
  ).pipe(Effect.as(true));
}

function runTelemetry(
  rt: MarketStageTelemetryRuntime,
  cycleId: string,
  nowMs: number,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const [historyRaw, solRaw, feeRaw] = yield* Effect.all(
      [
        readMetadata(rt.db, MARKET_STAGE_HISTORY_METADATA_KEY),
        readMetadata(rt.db, MARKET_STAGE_SOL_DAILY_METADATA_KEY),
        readMetadata(rt.db, MARKET_STAGE_FEE_ALTITUDE_METADATA_KEY),
      ],
      { concurrency: 3 },
    );
    const history = parseMarketStageHistory(historyRaw);
    let solRing: MarketStageSolDailyPoint[] = parseSolDailyRing(solRaw);
    const feeState: MarketStageFeeAltitudeState = parseFeeAltitudeState(feeRaw);

    const todayDayKey = utcDayKey(nowMs);
    const solPrice =
      positiveFinite(rt.liveCycleSolPriceUsd) ?? positiveFinite(rt.cycleSolPriceUsdForEquity);
    if (solPrice !== null) {
      solRing = upsertSolDailyClose(solRing, todayDayKey, solPrice);
    }
    solRing = yield* backfillSolRing(rt, solRing, todayDayKey);
    const solSeries = solDailySeriesFromRing(solRing);
    const crash = deriveCrashInputFromSolRing(solRing);

    const currentFeeRatio = measuredScanSetRatio(rt);
    const feeObservation = observeFeeAltitude(feeState, currentFeeRatio, nowMs);

    const result = classifyMarketStage({
      solUsdDailySeries: solSeries.length > 0 ? solSeries : undefined,
      feeAltitude: feeObservation.input,
      herding: rt.cycleHerdingAssessment,
      crash,
    });
    rt.marketStageResult = result;

    if (yield* applyWarmStart(rt, result, currentFeeRatio, history, solRing, cycleId, nowMs)) {
      return;
    }

    const entry: MarketStageHistoryEntry = {
      at: nowMs,
      cycleId,
      stage: result.stage,
      known: result.known,
      reasons: result.reasons,
    };
    const nextHistory = appendMarketStageHistory(history, entry);
    const row = formatStageAuditRow(rt, result, cycleId);
    logger.info(row, {
      cycleId,
      stage: result.stage,
      solTrend: result.known.solTrend,
      feeAltitude: result.known.feeAltitude,
      herding: result.known.herding,
      crash: result.known.crash,
    });

    const stageSignature = sentinelAuditSignature(cycleId, row);
    if (!shouldSkipUnchangedSentinelAuditRow(rt, MARKET_STAGE_AUDIT_POOL, stageSignature, nowMs)) {
      const written = yield* rt.audit
        .recordDecision({
          timestamp: nowMs,
          cycleId,
          poolAddress: MARKET_STAGE_AUDIT_POOL,
          action: "HOLD",
          confidence: 1,
          reasoning: row,
          riskResult: { approved: true, reason: row },
          executed: true,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(Effect.result);
      if (written._tag === "Success") {
        noteSentinelAuditRowWritten(rt, MARKET_STAGE_AUDIT_POOL, stageSignature, nowMs);
      }
    }

    yield* Effect.all(
      [
        writeMetadata(
          rt.db,
          MARKET_STAGE_HISTORY_METADATA_KEY,
          serializeMarketStageHistory(nextHistory),
        ),
        writeMetadata(rt.db, MARKET_STAGE_SOL_DAILY_METADATA_KEY, serializeSolDailyRing(solRing)),
        writeMetadata(
          rt.db,
          MARKET_STAGE_FEE_ALTITUDE_METADATA_KEY,
          serializeFeeAltitudeState(feeObservation.state),
        ),
      ],
      { concurrency: 1 },
    );
  });
}

/**
 * Compute + persist the current market stage once per scan cycle. Never fails:
 * telemetry is observational and a write failure must not affect trading.
 */
export function refreshMarketStageTelemetry(
  rt: MarketStageTelemetryRuntime,
  cycleId: string,
  nowMs: number = Date.now(),
): Effect.Effect<void, never> {
  return runTelemetry(rt, cycleId, nowMs).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        logger.warn("Market-stage telemetry failed (fail-open, stage stays previous/unknown)", {
          cycleId,
          cause: String(cause),
        });
      }),
    ),
  );
}
