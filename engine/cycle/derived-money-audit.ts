/** @file AX-DERIVE: per-cycle refresh of the four derived money-path fields.
 *
 * The derivations are pure (`engine/derived-money-path.ts`); this module is the
 * runtime half: it gathers the measurements ONCE per cycle (the SQLite sample of
 * measured transaction costs), prices them at the cycle's SOL price, publishes
 * the result on the runtime for the money paths to read, and records the
 * `[derived-money]` audit row next to `[capital-policy]`.
 *
 * Refreshed once at cycle start and again as soon as the cycle's live SOL price
 * lands (the lamport reserves are price-denominated, so they must be priced with
 * the newest one). Recording is telemetry: a failure here must never replace the
 * cycle's result.
 */
import {
  DERIVED_MONEY_AUDIT_POOL,
  deriveClaimIntervalMs,
  deriveExpectedProfitMinNetUsd,
  deriveRebalanceIntervalMs,
  deriveSolReserves,
  formatDerivedMoneyAuditRow,
  harvestGateFloorUsd,
  type DerivedMoneySnapshot,
  type DerivedNumber,
} from "../derived-money-path.js";
import { closeCostKnobsFromConfig } from "../close-costs.js";
import { resolveCycleSolPriceUsd } from "../entry-sol-budget.js";
import { createLogger } from "../logger.js";
import { Effect } from "effect";
import type { LiveProgramRuntime } from "./live-program-types.js";

const logger = createLogger("derived-money");

/** How many measured transactions the reserve sample may look back over. */
const SOL_COST_SAMPLE_LIMIT = 25;

/** The measured cost of transactions the engine actually submitted. */
interface SolCostSamples {
  readonly entryOverheadsUsd: readonly number[];
  readonly prepTxFeesUsd: readonly number[];
}

const EMPTY_SAMPLES: SolCostSamples = { entryOverheadsUsd: [], prepTxFeesUsd: [] };

function readSolCostSamples(rt: LiveProgramRuntime): Effect.Effect<SolCostSamples, never> {
  const read = rt.db.getMeasuredSolCostSamples;
  if (read === undefined) return Effect.succeed(EMPTY_SAMPLES);
  return read.call(rt.db, SOL_COST_SAMPLE_LIMIT).pipe(
    Effect.map((samples) => ({
      entryOverheadsUsd: samples.entryOverheadsUsd,
      prepTxFeesUsd: samples.prepTxFeesUsd,
    })),
    Effect.catch(() => Effect.succeed(EMPTY_SAMPLES)),
  );
}

/**
 * Recompute the cycle's derived money-path snapshot and publish it. Idempotent
 * and cheap (one bounded SQLite read plus arithmetic), so the cycle can call it
 * again when a fresher SOL price arrives.
 */
export function refreshDerivedMoney(
  rt: LiveProgramRuntime,
): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    const samples = yield* readSolCostSamples(rt);
    const solPriceUsd = resolveCycleSolPriceUsd({
      paperTrading: rt.config.paperTrading,
      entrySolPriceUsd: rt.entrySolPriceUsd,
      liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
      paperFallbackSolPriceUsd: rt.config.solPriceUsd,
    });
    const costs = closeCostKnobsFromConfig(rt.config);
    const gateFloorUsd = harvestGateFloorUsd({
      harvestMinNetUsd: rt.config.harvestMinNetUsd,
      harvestMaxCostPct: rt.config.harvestMaxCostPct,
      harvestTxCostUsdEst: rt.config.harvestTxCostUsdEst,
    });
    const holdingDays = rt.derivedHoldingDays();
    const reserves = deriveSolReserves({
      entryOverheadUsdSamples: samples.entryOverheadsUsd,
      prepTxFeeUsdSamples: samples.prepTxFeesUsd,
      solPriceUsd,
      configuredMinEntryLamports: rt.config.solMinEntryLamports ?? 0,
      configuredGasReserveLamports: rt.config.solGasReserveLamports ?? 0,
    });
    // The cycle-level row has no position of its own: it reports the
    // unknown-measurement answer (the static fallback), which is what a
    // measurement-less caller would get. Per-position rows below carry the
    // measured value. Sizing a ticket the cycle does not yet have would be a
    // fabricated input, so the ENTER floor is reported at the ticket floor.
    const ticketUsd = rt.entryFloorUsd();
    rt.derivedMoney = {
      costs,
      gateFloorUsd,
      entryFloorUsd: ticketUsd,
      holdingDays,
    };
    const snapshot: DerivedMoneySnapshot = {
      claimInterval: deriveClaimIntervalMs({
        gateFloorUsd,
        accruedFeesUsd: 0,
        ageMs: 0,
        configuredMs: rt.config.feeClaimIntervalMs,
      }),
      expectedProfitMinNet: deriveExpectedProfitMinNetUsd({
        positionSizeUsd: ticketUsd,
        holdingDays,
        costs,
        configuredUsd: rt.config.expectedProfitMinNetUsd ?? 0,
      }),
      rebalanceInterval: deriveRebalanceIntervalMs({
        ageMs: 0,
        accruedFeesUsd: 0,
        positionSizeUsd: ticketUsd,
        costs,
        configuredMs: rt.config.minRebalanceIntervalMs,
      }),
      solMinEntry: reserves.minEntry,
      solGasReserve: reserves.gasReserve,
    };
    rt.derivedMoneySnapshot = snapshot;
    rt.solMinEntryLamports = BigInt(Math.max(0, Math.round(reserves.minEntry.value)));
    rt.solGasReserveLamports = BigInt(Math.max(0, Math.round(reserves.gasReserve.value)));
  }).pipe(Effect.catchCause(() => Effect.void));
}

/** Claim cadence for one position, from its own measured accrual rate. */
export function claimIntervalMsForPosition(
  rt: LiveProgramRuntime,
  position: {
    readonly timestamp: number;
    readonly cumulativeFeesClaimedUsd: number;
  },
  nowMs: number,
): DerivedNumber {
  return deriveClaimIntervalMs({
    gateFloorUsd: rt.derivedMoney.gateFloorUsd,
    accruedFeesUsd: position.cumulativeFeesClaimedUsd,
    ageMs: Math.max(nowMs - position.timestamp, 0),
    configuredMs: rt.config.feeClaimIntervalMs,
  });
}

/** Rebalance dwell for one position, from the exit-maturity break-even identity. */
export function rebalanceIntervalMsForPosition(
  rt: LiveProgramRuntime,
  position: {
    readonly timestamp: number;
    readonly cumulativeFeesClaimedUsd: number;
    readonly depositedUsd: number;
  },
  nowMs: number,
): DerivedNumber {
  return deriveRebalanceIntervalMs({
    ageMs: Math.max(nowMs - position.timestamp, 0),
    accruedFeesUsd: position.cumulativeFeesClaimedUsd,
    positionSizeUsd: position.depositedUsd,
    costs: rt.derivedMoney.costs,
    configuredMs: rt.config.minRebalanceIntervalMs,
  });
}

/** The one `[derived-money]` audit row per cycle. */
export function recordDerivedMoneyAuditRow(
  rt: LiveProgramRuntime,
  cycleId: string,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const row = formatDerivedMoneyAuditRow(rt.derivedMoneySnapshot);
    logger.info(row, { cycleId });
    yield* rt.audit
      .recordDecision({
        timestamp: Date.now(),
        cycleId,
        poolAddress: DERIVED_MONEY_AUDIT_POOL,
        action: "HOLD",
        confidence: 1,
        reasoning: row,
        riskResult: { approved: true, reason: row },
        executed: true,
        paperTrading: rt.config.paperTrading,
      })
      .pipe(Effect.catch(() => Effect.void));
  }).pipe(Effect.catchCause(() => Effect.void));
}
