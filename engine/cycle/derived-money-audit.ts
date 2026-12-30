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
import { evaluateCompoundYieldGate, type CompoundYieldGate } from "../compound-yield-gate.js";
import { closeCostKnobsFromConfig } from "../close-costs.js";
import { economicExitRoundTripCostUsd, type CloseCostKnobs } from "../hold-policy.js";
import { positionRangeChangedOrOpenedAt } from "./program-policy.js";
import { deriveReceiptSwapCostPct, TIER1_SWAP_COST_BOUNDS } from "../config/derived-policy.js";
import { createLogger } from "../logger.js";
import * as Effect from "effect/Effect";
import { failOpenPromise } from "../promise-seam.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { currentEquityUsd, derivedHoldingDays, maxEntrySizeUsdFor } from "./runtime-capital.js";
import {
  noteSentinelAuditRowWritten,
  sentinelAuditSignature,
  shouldSkipUnchangedSentinelAuditRow,
} from "./sentinel-audit.js";

const logger = createLogger("derived-money");

const DAY_MS = 86_400_000;

/** How many measured transactions the reserve sample may look back over. */
const SOL_COST_SAMPLE_LIMIT = 25;

/** The measured cost of transactions the engine actually submitted. */
interface SolCostSamples {
  readonly entryOverheadsLamports: readonly number[];
  readonly prepTxFeeLamports: readonly number[];
  readonly unpricedEntryOverheads: number;
  readonly unpricedPrepFees: number;
  readonly swapShortfallPctSamples: readonly number[];
}

const EMPTY_SAMPLES: SolCostSamples = {
  entryOverheadsLamports: [],
  prepTxFeeLamports: [],
  unpricedEntryOverheads: 0,
  unpricedPrepFees: 0,
  swapShortfallPctSamples: [],
};

/**
 * The runtime slice the per-position derivations read — one position's accrual,
 * the pool's APR observation and the cycle's shared cost knobs. Narrow on
 * purpose: `LiveProgramRuntime` satisfies it structurally, and a unit test can
 * supply exactly these fields instead of fabricating the whole agent runtime.
 */
export interface DerivedMoneyRuntime {
  readonly config: {
    readonly feeClaimIntervalMs: number;
    readonly minRebalanceIntervalMs: number;
  };
  readonly poolFeeAprByAddress: ReadonlyMap<
    string,
    { readonly feeAprPct: number; readonly measured: boolean }
  >;
  readonly paperPendingCompoundFeesUsd: ReadonlyMap<string, number>;
  readonly paperLastCompoundAt: ReadonlyMap<string, number>;
  readonly derivedMoney: {
    readonly costs: CloseCostKnobs;
    readonly gateFloorUsd: number | null;
    readonly holdingDays: number;
  };
}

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
      unpricedEntryOverheads: samples.unpricedEntryOverheads,
      unpricedPrepFees: samples.unpricedPrepFees,
      swapShortfallPctSamples: samples.swapShortfallPctSamples ?? [],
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
    const holdingDays = derivedHoldingDays(rt);
    const reserves = deriveSolReserves({
      entryOverheadLamportsSamples: samples.entryOverheadsLamports,
      prepTxFeeLamportsSamples: samples.prepTxFeeLamports,
      configuredMinEntryLamports: rt.config.solMinEntryLamports ?? 0,
      configuredGasReserveLamports: rt.config.solGasReserveLamports ?? 0,
      unpricedEntryOverheadCount: samples.unpricedEntryOverheads,
      unpricedPrepFeeCount: samples.unpricedPrepFees,
    });
    // The cycle-level row reports the MEDIAN of the per-position derivations over
    // the tracked book, so it describes live state rather than a placeholder.
    // The ENTER floor is priced at the ticket the policy would actually grant
    // (`maxEntrySizeUsdFor`), never at a size the cycle does not have.
    const nowMs = Date.now();
    const ticketUsd = yield* failOpenPromise(
      "cycle.entry-cap-blood",
      () => maxEntrySizeUsdFor(rt, currentEquityUsd(rt)),
      () => rt.config.maxEntrySizeUsd,
    );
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
        positions.map((pos) =>
          rebalanceIntervalMsForPosition(
            rt,
            pos,
            nowMs,
            pos.lowerBinId <= pos.activeBinId && pos.activeBinId <= pos.upperBinId,
          ),
        ),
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
    const tier1SwapCost =
      rt.config.tier0Active === true
        ? deriveReceiptSwapCostPct({
            shortfallPctSamples: samples.swapShortfallPctSamples,
            ...TIER1_SWAP_COST_BOUNDS.RUNNER_SWAP_COST_PCT,
          })
        : undefined;
    const snapshotWithTier1: DerivedMoneySnapshot =
      tier1SwapCost === undefined ? snapshot : { ...snapshot, tier1SwapCost };
    rt.derivedMoneySnapshot = snapshotWithTier1;
    rt.solMinEntryLamports = BigInt(Math.max(0, Math.round(reserves.minEntry.value)));
    rt.solGasReserveLamports = BigInt(Math.max(0, Math.round(reserves.gasReserve.value)));
  }).pipe(Effect.catchCause(() => Effect.void));
}

/**
 * The fees this position has earned but not yet claimed, TOGETHER with the window
 * that accrued them — the two only mean something as a pair.
 *
 * Paper accrual is tracked per position on the runtime, and a compound RESETS the
 * pending balance and advances `paperLastCompoundAt`, not `lastFeeClaimAt`. Using
 * the claim clock as the window would therefore divide a post-compound balance by
 * a window that still contains the fees already compounded, understating the rate
 * and stretching the cadence it derives (a $0.60 balance accruing $1/day read over
 * 24h instead of 14.4h). The window starts at the later of the two clocks.
 *
 * Live positions report pending fees only through the harvest-gate read (which
 * the cadence exists to avoid repeating), so `null` here means "not measurable
 * synchronously", which sends the derivation to its pool-APR source rather than
 * to a stale claimed total.
 */
function pendingAccrualFor(
  rt: DerivedMoneyRuntime,
  position: { readonly positionId: string; readonly lastFeeClaimAt: number },
  nowMs: number,
): { readonly feesUsd: number; readonly windowMs: number } | null {
  const pending = rt.paperPendingCompoundFeesUsd.get(position.positionId);
  if (pending === undefined || !Number.isFinite(pending) || pending <= 0) return null;
  const lastCompoundAt = rt.paperLastCompoundAt.get(position.positionId) ?? 0;
  const windowStart = Math.max(
    Number.isFinite(lastCompoundAt) ? lastCompoundAt : 0,
    position.lastFeeClaimAt,
  );
  return { feesUsd: pending, windowMs: Math.max(nowMs - windowStart, 0) };
}

/**
 * The measured fee rate for one position, shared by the cadence and the dwell.
 *
 * The pool-APR source is gated on the observation's PROVENANCE: an APR tracked
 * from DexScreener, GeckoTerminal or the adapter's heuristic is a model, and the
 * repo's rule is that modeled or fabricated fees never drive a money path — a
 * fabricated APR would otherwise replace the configured dwell with a break-even
 * hold invented from fiction.
 */
function feeRateFor(
  rt: DerivedMoneyRuntime,
  position: {
    readonly positionId: string;
    readonly poolAddress: string;
    readonly lastFeeClaimAt: number;
    readonly depositedUsd: number;
  },
  nowMs: number,
): number | null {
  const accrual = pendingAccrualFor(rt, position, nowMs);
  const observation = rt.poolFeeAprByAddress.get(position.poolAddress);
  const measured = measuredFeeRateUsdPerMs({
    pendingFeesUsd: accrual?.feesUsd ?? null,
    pendingWindowMs: accrual?.windowMs ?? 0,
    feeAprPct: observation?.measured === true ? observation.feeAprPct : null,
    positionSizeUsd: position.depositedUsd,
  });
  return measured?.rate ?? null;
}

/**
 * The derived compound gate for one position: the SAME measured fee rate the
 * claim cadence and rebalance dwell use (`feeRateFor` — no second computation),
 * plus the position's own measured mark drift. Shared by the live claim path
 * and the paper compound simulation so both lanes decide from one number.
 *
 * The age is the position's own: a mark that has not had time to move has no
 * exposure rate, and the gate says so rather than reading zero.
 */
export function compoundYieldGateFor(
  rt: DerivedMoneyRuntime,
  position: {
    readonly positionId: string;
    readonly poolAddress: string;
    readonly lastFeeClaimAt: number;
    readonly depositedUsd: number;
    readonly currentValueUsd: number | null;
    readonly timestamp: number;
    readonly valueMarkKnown?: boolean | null;
  },
  nowMs: number,
): CompoundYieldGate {
  return evaluateCompoundYieldGate({
    feeRateUsdPerMs: feeRateFor(rt, position, nowMs),
    depositedUsd: position.depositedUsd,
    currentValueUsd: position.currentValueUsd,
    valueMarkKnown: position.valueMarkKnown,
    ageMs: nowMs - position.timestamp,
  });
}

/**
 * Claim cadence for one position, from its measured fee rate: the accrual window
 * since its last claim when that is measurable, else the pool's measured fee APR
 * against this position's size.
 */
export function claimIntervalMsForPosition(
  rt: DerivedMoneyRuntime,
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

/** Rebalance dwell for one position, from the same measured rate.
 *
 *  The round trip is priced over the position's OWN age, not the time since its
 *  last claim: `liveCloseCostsUsd` charges the per-day harvest cost against the
 *  age it is given, so a successful claim would otherwise erase the earlier
 *  holding period from the cost side and shorten the dwell every time the
 *  position claimed. The fee-accrual window is a different quantity and stays
 *  inside `feeRateFor`. */
export function rebalanceIntervalMsForPosition(
  rt: DerivedMoneyRuntime,
  position: {
    readonly positionId: string;
    readonly poolAddress: string;
    readonly lastFeeClaimAt: number;
    readonly depositedUsd: number;
    readonly timestamp: number;
    readonly lastRebalanceAt: number;
  },
  nowMs: number,
  inRange: boolean,
): DerivedNumber {
  // An out-of-range position earns none of the rate the break-even projection
  // assumes, so waiting for it to "earn back" one round trip can never converge:
  // the projected income is fiction while the position sits outside its range.
  // The configured dwell stands instead, and the OOR grace + net-benefit gate
  // own the decision — a derived hold must never postpone the rebalance that puts
  // the capital back to work (the same guard the volatility EXIT already keeps).
  if (!inRange) {
    return {
      value: rt.config.minRebalanceIntervalMs,
      binding: "static-fallback",
      detail: `static ${rt.config.minRebalanceIntervalMs}`,
      reason:
        "position is out of range — the break-even hold prices fees it is not earning, so the configured dwell stands",
    };
  }
  return deriveRebalanceIntervalMs({
    roundTripCostUsd: economicExitRoundTripCostUsd({
      positionSizeUsd: position.depositedUsd,
      ageMs: Math.max(nowMs - positionRangeChangedOrOpenedAt(position), 0),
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
    const nowMs = Date.now();
    const signature = sentinelAuditSignature(cycleId, row);
    if (shouldSkipUnchangedSentinelAuditRow(rt, DERIVED_MONEY_AUDIT_POOL, signature, nowMs)) {
      return;
    }
    const written = yield* rt.audit
      .recordDecision({
        timestamp: nowMs,
        cycleId,
        poolAddress: DERIVED_MONEY_AUDIT_POOL,
        action: "HOLD",
        confidence: 1,
        reasoning: row,
        riskResult: { approved: true, reason: row },
        executed: true,
        paperTrading: rt.config.paperTrading,
      })
      .pipe(Effect.result);
    if (written._tag === "Success") {
      noteSentinelAuditRowWritten(rt, DERIVED_MONEY_AUDIT_POOL, signature, nowMs);
    }
  }).pipe(Effect.catchCause(() => Effect.void));
}
