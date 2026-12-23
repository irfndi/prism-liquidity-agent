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
  measuredFeeRateUsdPerMs,
  type DerivedMoneySnapshot,
  type DerivedNumber,
} from "../derived-money-path.js";
import { closeCostKnobsFromConfig } from "../close-costs.js";
import { economicExitRoundTripCostUsd } from "../hold-policy.js";
import { createLogger } from "../logger.js";
import { Effect } from "effect";
import type { LiveProgramRuntime } from "./live-program-types.js";

const logger = createLogger("derived-money");

const DAY_MS = 86_400_000;

/** How many measured transactions the reserve sample may look back over. */
const SOL_COST_SAMPLE_LIMIT = 25;

/** The measured cost of transactions the engine actually submitted. */
interface SolCostSamples {
  readonly entryOverheadsLamports: readonly number[];
  readonly prepTxFeeLamports: readonly number[];
}

const EMPTY_SAMPLES: SolCostSamples = { entryOverheadsLamports: [], prepTxFeeLamports: [] };

/**
 * The median of the per-position derivations, reported as the cycle-level
 * value — with the binding/reason of the value that landed in the middle, so
 * a book where every position fell back says so instead of reporting a single
 * measured position as if it spoke for the book. `empty` is the answer when no
 * position is tracked.
 */
function medianDerived(values: readonly DerivedNumber[], empty: DerivedNumber): DerivedNumber {
  if (values.length === 0) return empty;
  const sorted = [...values].sort((a, b) => a.value - b.value);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  if (values.length === 1) return median;
  return {
    ...median,
    detail: `${median.detail} (median over ${values.length} position(s))`,
  };
}

function readSolCostSamples(rt: LiveProgramRuntime): Effect.Effect<SolCostSamples, never> {
  const read = rt.db.getMeasuredSolCostSamples;
  if (read === undefined) return Effect.succeed(EMPTY_SAMPLES);
  return read.call(rt.db, SOL_COST_SAMPLE_LIMIT).pipe(
    Effect.map((samples) => ({
      entryOverheadsLamports: samples.entryOverheadsLamports,
      prepTxFeeLamports: samples.prepTxFeesLamports,
    })),
    Effect.catch(() => Effect.succeed(EMPTY_SAMPLES)),
  );
}

/**
 * Recompute the cycle's derived money-path snapshot and publish it. Idempotent
 * and cheap (one bounded SQLite read plus arithmetic), so the cycle can call it
 * again when a fresher SOL price arrives.
 */
export function refreshDerivedMoney(rt: LiveProgramRuntime): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    const samples = yield* readSolCostSamples(rt);
    const costs = closeCostKnobsFromConfig(rt.config);
    const gateFloorUsd = harvestGateFloorUsd({
      harvestMinNetUsd: rt.config.harvestMinNetUsd,
      harvestMaxCostPct: rt.config.harvestMaxCostPct,
      harvestTxCostUsdEst: rt.config.harvestTxCostUsdEst,
    });
    const holdingDays = rt.derivedHoldingDays();
    const reserves = deriveSolReserves({
      entryOverheadLamportsSamples: samples.entryOverheadsLamports,
      prepTxFeeLamportsSamples: samples.prepTxFeeLamports,
      configuredMinEntryLamports: rt.config.solMinEntryLamports ?? 0,
      configuredGasReserveLamports: rt.config.solGasReserveLamports ?? 0,
    });
    // The cycle-level row reports the MEDIAN of the per-position derivations over
    // the tracked book, so it describes live state rather than a placeholder.
    // The ENTER floor is priced at the ticket the policy would actually grant
    // (`maxEntrySizeUsdFor`), never at a size the cycle does not have.
    const nowMs = Date.now();
    const ticketUsd = rt.maxEntrySizeUsdFor(rt.currentEquityUsd());
    rt.derivedMoney = { costs, gateFloorUsd, holdingDays };
    const positions = Array.from(rt.trackedPositions.values());
    const snapshot: DerivedMoneySnapshot = {
      claimInterval: medianDerived(
        positions.map((pos) => claimIntervalMsForPosition(rt, pos, nowMs)),
        deriveClaimIntervalMs({
          gateFloorUsd,
          feeRateUsdPerMs: null,
          configuredMs: rt.config.feeClaimIntervalMs,
        }),
      ),
      expectedProfitMinNet: deriveExpectedProfitMinNetUsd({
        positionSizeUsd: ticketUsd,
        holdingDays,
        costs,
        configuredUsd: rt.config.expectedProfitMinNetUsd ?? 0,
      }),
      rebalanceInterval: medianDerived(
        positions.map((pos) => rebalanceIntervalMsForPosition(rt, pos, nowMs)),
        deriveRebalanceIntervalMs({
          roundTripCostUsd: economicExitRoundTripCostUsd({
            positionSizeUsd: ticketUsd,
            ageMs: holdingDays * DAY_MS,
            costs,
          }),
          feeRateUsdPerMs: null,
          configuredMs: rt.config.minRebalanceIntervalMs,
        }),
      ),
      solMinEntry: reserves.minEntry,
      solGasReserve: reserves.gasReserve,
    };
    rt.derivedMoneySnapshot = snapshot;
    rt.solMinEntryLamports = BigInt(Math.max(0, Math.round(reserves.minEntry.value)));
    rt.solGasReserveLamports = BigInt(Math.max(0, Math.round(reserves.gasReserve.value)));
  }).pipe(Effect.catchCause(() => Effect.void));
}

/** The fees this position has earned but not yet claimed, when the engine can
 *  see them without an on-chain read: paper accrual is tracked per position on
 *  the runtime, and live positions report pending fees only through the
 *  harvest-gate read (which the cadence exists to avoid repeating). `null` means
 *  "not measurable here", which sends the derivation to its pool-APR source
 *  rather than to a stale claimed total. */
function pendingFeesUsdFor(
  rt: LiveProgramRuntime,
  position: { readonly positionId: string },
): number | null {
  const pending = rt.paperPendingCompoundFeesUsd.get(position.positionId);
  return pending !== undefined && Number.isFinite(pending) && pending > 0 ? pending : null;
}

/** The measured fee rate for one position, shared by the cadence and the dwell. */
function feeRateFor(
  rt: LiveProgramRuntime,
  position: {
    readonly positionId: string;
    readonly poolAddress: string;
    readonly lastFeeClaimAt: number;
    readonly depositedUsd: number;
  },
  nowMs: number,
): number | null {
  const measured = measuredFeeRateUsdPerMs({
    pendingFeesUsd: pendingFeesUsdFor(rt, position),
    sinceLastClaimMs: Math.max(nowMs - position.lastFeeClaimAt, 0),
    feeAprPct: rt.poolFeeAprByAddress.get(position.poolAddress)?.feeAprPct,
    positionSizeUsd: position.depositedUsd,
  });
  return measured?.rate ?? null;
}

/**
 * Claim cadence for one position, from its measured fee rate: the accrual window
 * since its last claim when that is measurable, else the pool's measured fee APR
 * against this position's size.
 */
export function claimIntervalMsForPosition(
  rt: LiveProgramRuntime,
  position: {
    readonly positionId: string;
    readonly poolAddress: string;
    readonly lastFeeClaimAt: number;
    readonly depositedUsd: number;
  },
  nowMs: number,
): DerivedNumber {
  return deriveClaimIntervalMs({
    gateFloorUsd: rt.derivedMoney.gateFloorUsd,
    feeRateUsdPerMs: feeRateFor(rt, position, nowMs),
    configuredMs: rt.config.feeClaimIntervalMs,
  });
}

/** Rebalance dwell for one position, from the same measured rate. */
export function rebalanceIntervalMsForPosition(
  rt: LiveProgramRuntime,
  position: {
    readonly positionId: string;
    readonly poolAddress: string;
    readonly lastFeeClaimAt: number;
    readonly depositedUsd: number;
  },
  nowMs: number,
): DerivedNumber {
  return deriveRebalanceIntervalMs({
    roundTripCostUsd: economicExitRoundTripCostUsd({
      positionSizeUsd: position.depositedUsd,
      ageMs: Math.max(nowMs - position.lastFeeClaimAt, 0),
      costs: rt.derivedMoney.costs,
    }),
    feeRateUsdPerMs: feeRateFor(rt, position, nowMs),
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
