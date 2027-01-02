import * as Effect from "effect/Effect";
import { SOL_MINT } from "../constants.js";
import { liveCloseCostsUsd } from "../fee-capture.js";
import { createLogger } from "../logger.js";
import {
  computeNetRealizedPnlUsd,
  computeRealizedPnlSol,
  hasMeasuredEntryOverhead,
} from "../pnl.js";
import type { DbApi, JsonValue } from "../services.js";
import type { DirectLegAtomicLeg, DirectLegAtomics, SettlementJobRecord } from "../types.js";
import type { PositionEventRow } from "../contracts/db-positions.js";
import type {
  FeeConversionLineageInput,
  SettlementActualizationInput,
} from "../contracts/db-settlements.js";
import { processOneSettlementJob } from "./settlement-execution.js";
import { atomicUsd, type SettlementProcessorInput } from "./settlement-retry.js";

const logger = createLogger("autonomous-runtime");

interface EffectiveRealizedPosition {
  readonly realizedPnlUsd: number | null;
  readonly positionPubKey: string | null;
  readonly entryOverheadUsd?: number | null | undefined;
  readonly realizedPnlSol?: number | null | undefined;
  readonly entrySolPriceUsd?: number | null | undefined;
  readonly settlementCloseSolProceedsUsd?: number | null | undefined;
  readonly settlementDirectLegProceedsUsd?: number | null | undefined;
  readonly settlementDirectLegAtomicsJson?: string | null | undefined;
  readonly cumulativeFeesClaimedUsd?: number | undefined;
  readonly cumulativeRewardsClaimedUsd?: number | undefined;
  readonly cumulativeFeesClaimedSol?: number | null | undefined;
  readonly cumulativeRewardsClaimedSol?: number | null | undefined;
}

/**
 * Issue #205: the exit's withdrawal-based realized PnL is authoritative once
 * resolved — never clobber it with a settlement-output-derived figure. The
 * settlement can be PARTIAL (observed: $24.38 sold of a $41.91 withdrawal
 * recomputed a correct +$0.78 exit into -$16.78). Only fill the NULL case
 * (exit pricing was unresolved) — and never when the null means UNKNOWN
 * ENTRY OVERHEAD: settlement output excludes the rent refund, so deriving
 * realized from it on an overhead-unknown row books a gross-of-rent figure
 * (the #243 defect through the settlement door). Unknown overhead stays
 * unknown.
 *
 * AX-X actualization narrows this: a FULLY priced group (every gate in
 * `settlementGroupRealizedUsd`) whose actual differs from the booked figure
 * by more than the audit epsilon REVISES it (see
 * `planSettlementActualization`) — booked spot pricing cannot see sale
 * slippage, so a fully confirmed sale is the truer figure. Revision still
 * requires the EXIT event's withdrawn value (the residual-cost identity
 * cannot be made exact without it) and a measured entry overhead.
 */
function effectiveSettlementRealized(
  position: EffectiveRealizedPosition,
  settlementRealizedPnlUsd: number | null,
): number | null {
  if (position.realizedPnlUsd !== null) return position.realizedPnlUsd;
  // Null settlement figure = the group did not fully price (e.g. a leg sold
  // for $0 output): both-legs-or-NULL, never fill from a partial group.
  if (settlementRealizedPnlUsd === null) return null;
  // A stored 0 overhead is legacy-unmeasured, not measured (see pnl.ts).
  const overheadUnknown =
    position.positionPubKey !== null && !hasMeasuredEntryOverhead(position.entryOverheadUsd);
  return overheadUnknown ? null : settlementRealizedPnlUsd;
}

/** Audit-identity epsilon (mirrors pnl-audit.ts): smaller diffs never revise. */
const SETTLEMENT_ACTUALIZATION_MIN_DELTA_USD = 0.05;

/**
 * Claim-time fee accrual replaced by a conversion-lineage settlement sale.
 *
 * `fee_conversion_pending` rows record claimed-fee tokens that stayed in the
 * wallet unconverted. A TERMINAL row means the retry budget was spent, so the
 * inventory is unaccounted and the orphan sweep is the only path that recovers
 * it (active `pending`/`partial` rows are reserved from the sweep — see
 * `orphan-settlement.ts`). When that recovery sale is attributed to the closed
 * position, its proceeds are NOT new income: the claim already booked the same
 * inventory at mint value. Counting both is the F4 double count ($0.98 of
 * claim-time accrual plus $0.98 of sale proceeds on one position+mint).
 *
 * The sale therefore REPLACES the accrual: the group's realized credits the
 * proceeds and drops `bookedUsd` from prior fees, so net PnL moves by exactly
 * `proceeds − booked` (the conversion shortfall/gain), and the db layer debits
 * the stored fee total by the replaced booking in the same transaction.
 */
interface ConversionLineage {
  readonly pendingIds: ReadonlyArray<string>;
  readonly bookedUsd: number;
}

const NO_CONVERSION_LINEAGE: ConversionLineage = { pendingIds: [], bookedUsd: 0 };

/** Mints a confirmed, positive-output group job actually sold. */
function confirmedSaleMints(jobs: ReadonlyArray<SettlementJobRecord>): Set<string> {
  const mints = new Set<string>();
  for (const job of jobs) {
    if (job.status !== "confirmed" || !jobHasPositiveIntent(job)) continue;
    if (job.outputUsd === null || !Number.isFinite(job.outputUsd) || job.outputUsd <= 0) continue;
    mints.add(job.tokenMint);
  }
  return mints;
}

/**
 * Terminal conversion-lineage rows this group's confirmed sales replaced, or
 * null when the queue read failed (finalization defers: proceeding would risk
 * re-booking the accrual the sale just replaced, which is exactly the defect
 * this guards).
 */
function loadConversionLineage(
  input: SettlementProcessorInput,
  positionId: string,
  jobs: ReadonlyArray<SettlementJobRecord>,
): Effect.Effect<ConversionLineage | null, never> {
  const listPending = input.db.listFeeConversionPending;
  if (!listPending) return Effect.succeed(NO_CONVERSION_LINEAGE);
  const saleMints = confirmedSaleMints(jobs);
  if (saleMints.size === 0) return Effect.succeed(NO_CONVERSION_LINEAGE);
  return listPending({ positionId }).pipe(
    Effect.map((rows) => {
      const pendingIds: string[] = [];
      let bookedUsd = 0;
      for (const row of rows) {
        if (row.status !== "terminal" || !saleMints.has(row.mint)) continue;
        if (row.estimatedUsd === null) continue;
        if (!Number.isFinite(row.estimatedUsd) || row.estimatedUsd <= 0) continue;
        pendingIds.push(row.id);
        bookedUsd += row.estimatedUsd;
      }
      return pendingIds.length === 0 ? NO_CONVERSION_LINEAGE : { pendingIds, bookedUsd };
    }),
    Effect.catch((error) => {
      logger.warn(
        "[settlement-lineage] fee-conversion queue unavailable — deferring finalize so the replaced accrual cannot be booked twice",
        {
          position: positionId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return Effect.succeed(null);
    }),
  );
}

/**
 * Minimum share of the exit's non-direct withdrawn leg that tracked settlement
 * job sales must cover before an actualization may overwrite an already-priced
 * spot realized. Below this floor the group's surviving jobs sold only a crumb
 * (manual operator sweeps, shared-mint wallet clamping across concurrent jobs,
 * or replaced/terminal job rows took the rest) — their proceeds are partial
 * evidence and must never book the missing token leg as a realized loss.
 */
const MIN_ACTUALIZATION_SALE_COVERAGE_RATIO = 0.5;
/** Non-direct token legs at or below this dollar value are dust, not coverage evidence. */
const MIN_ACTUALIZATION_NON_DIRECT_USD = 1;

/** Position shape the actualization planner needs (a superset of the fill view). */
interface ActualizationPosition extends EffectiveRealizedPosition {
  readonly positionId: string;
  readonly depositedUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
}

/** Planned settlement actualization handed to the db layer (see services.ts). */
type SettlementActualizationPlan = SettlementActualizationInput;

/** One stored position event as the actualization planner reads it. */
type StoredPositionEventView = Pick<
  PositionEventRow,
  "valueUsd" | "feesUsd" | "valueSol" | "feesSol" | "solPriceUsd" | "metadata"
> & { readonly event: string };

/** Withdrawn-net (EXIT value_usd) of the FIRST exit — mirrors the audit query. */
function firstExitWithdrawnNetUsd(events: ReadonlyArray<StoredPositionEventView>): number | null {
  const exit = events.find((event) => event.event === "EXIT");
  if (!exit || exit.valueUsd === null || !Number.isFinite(exit.valueUsd)) return null;
  return exit.valueUsd;
}

/** Exit-time SOL price from the FIRST EXIT event — mirrors pnl-audit's `$.exitSolPriceUsd`. */
function firstExitSolPriceUsd(events: ReadonlyArray<StoredPositionEventView>): number | null {
  const exit = events.find((event) => event.event === "EXIT");
  if (!exit || exit.metadata === null) return null;
  try {
    const parsed: unknown = JSON.parse(exit.metadata);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
    // SAFETY: The preceding tag check establishes a plain metadata object.
    const raw = (parsed as { readonly exitSolPriceUsd?: JsonValue }).exitSolPriceUsd;
    if (raw === undefined || Object.prototype.toString.call(raw) !== "[object Number]") return null;
    // SAFETY: The tag check above establishes a JSON number value.
    const price = raw as number;
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}

/** CLAIM kind of a stored event's metadata, or null when unreadable. */
function storedEventKind(metadata: string | null): string | null {
  if (metadata === null) return null;
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
    // SAFETY: The preceding branch establishes a plain JSON object at this I/O boundary.
    const kind = (parsed as { readonly kind?: JsonValue }).kind;
    if (Object.prototype.toString.call(kind) !== "[object String]") return null;
    // SAFETY: The preceding branch establishes the asserted primitive type before this operation.
    return kind as string;
  } catch {
    return null;
  }
}

/** Exit-sweep fees credited AFTER realized (mirrors the audit's sweep sum). */
function sweepFeeUsdFromEvents(events: ReadonlyArray<StoredPositionEventView>): number {
  let total = 0;
  for (const event of events) {
    if (event.event !== "CLAIM" || storedEventKind(event.metadata) !== "exit_sweep") continue;
    if (event.feesUsd !== null && Number.isFinite(event.feesUsd)) total += event.feesUsd;
  }
  return total;
}

/** Priced exit-sweep rewards credited AFTER realized (inside the sale total, not prior fees). */
function sweepRewardUsdFromEvents(events: ReadonlyArray<StoredPositionEventView>): number {
  let total = 0;
  for (const event of events) {
    if (event.event !== "CLAIM" || storedEventKind(event.metadata) !== "exit_sweep_reward")
      continue;
    if (event.valueUsd !== null && Number.isFinite(event.valueUsd)) total += event.valueUsd;
  }
  return total;
}

/**
 * Exact SOL value of exit-sweep events of one kind, or null when any sweep
 * event lacks a finite per-flow SOL value (legacy rows). No event = exact 0.
 */
function sweepSolFromEvents(
  events: ReadonlyArray<StoredPositionEventView>,
  kind: "exit_sweep" | "exit_sweep_reward",
): number | null {
  let total = 0;
  let saw = false;
  for (const event of events) {
    if (event.event !== "CLAIM" || storedEventKind(event.metadata) !== kind) continue;
    saw = true;
    const value = kind === "exit_sweep" ? event.feesSol : event.valueSol;
    if (value == null || !Number.isFinite(value)) return null;
    total += value;
  }
  return saw ? total : 0;
}

interface PriorSolCumulatives {
  readonly priorFeesSol: number | null;
  readonly priorRewardsSol: number | null;
}

/**
 * Prior (pre-exit-sweep) event-time SOL cumulatives: the stored lifetime
 * cumulatives include the exit sweep credited AFTER realized was computed,
 * so the sweep SOL events are subtracted back out. Any missing component
 * (legacy row, unpriceable flow, or failed event read) leaves the exact leg
 * NULL and lets the finalizer use the explicit legacy fallback.
 */
function priorSolCumulativesFromEvents(
  position: {
    readonly cumulativeFeesClaimedSol?: number | null | undefined;
    readonly cumulativeRewardsClaimedSol?: number | null | undefined;
  },
  events: ReadonlyArray<StoredPositionEventView>,
  eventsOk: boolean,
): PriorSolCumulatives {
  if (!eventsOk) return { priorFeesSol: null, priorRewardsSol: null };
  const finite = (value: number | null | undefined): number | null =>
    value != null && Number.isFinite(value) ? value : null;
  const feesSol = finite(position.cumulativeFeesClaimedSol);
  const rewardsSol = finite(position.cumulativeRewardsClaimedSol);
  const sweepFeesSol = sweepSolFromEvents(events, "exit_sweep");
  const sweepRewardsSol = sweepSolFromEvents(events, "exit_sweep_reward");
  return {
    priorFeesSol:
      feesSol !== null && sweepFeesSol !== null ? Math.max(0, feesSol - sweepFeesSol) : null,
    priorRewardsSol:
      rewardsSol !== null && sweepRewardsSol !== null
        ? Math.max(0, rewardsSol - sweepRewardsSol)
        : null,
  };
}

interface PriorCumulatives {
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd: number;
}

/**
 * Split the post-sweep cumulatives back into their PRIOR values. The exit
 * sweeps are already inside the exit withdrawal / settlement sale proceeds,
 * and the ledger credits them into the cumulatives only after booking;
 * adding the full lifetime totals to sale-derived proceeds double-counts the
 * sweep. (The audit/actualization residual still subtracts the swept FEE
 * from fees — it rides inside withdrawnNetUsd — while swept REWARDS stay in
 * cumulativeRewardsClaimedUsd because withdrawnNetUsd excludes LM rewards.)
 */
function priorCumulativesFromEvents(
  position: {
    readonly cumulativeFeesClaimedUsd: number;
    readonly cumulativeRewardsClaimedUsd: number;
  },
  events: ReadonlyArray<StoredPositionEventView>,
): PriorCumulatives {
  return {
    priorFeesUsd: Math.max(0, position.cumulativeFeesClaimedUsd - sweepFeeUsdFromEvents(events)),
    priorRewardsUsd: Math.max(
      0,
      position.cumulativeRewardsClaimedUsd - sweepRewardUsdFromEvents(events),
    ),
  };
}

/**
 * Residual modeled costs that make the audit identity exact for the actual:
 * `actual = withdrawnNet + priorFees + rewards − deposit − residual`.
 * Prior fees exclude the exit sweep (already inside the withdrawal and
 * credited into the cumulative only after realized was computed).
 */
function settlementActualizationResidualUsd(input: {
  readonly withdrawnNetUsd: number;
  readonly priorFeesUsd: number;
  readonly rewardsUsd: number;
  readonly depositedUsd: number;
  readonly actualRealizedUsd: number;
}): number {
  return (
    input.withdrawnNetUsd +
    input.priorFeesUsd +
    input.rewardsUsd -
    input.depositedUsd -
    input.actualRealizedUsd
  );
}

/** Non-direct token value withdrawn at exit when direct-leg proceeds are known. */
function nonDirectWithdrawnUsdForActualization(
  position: ActualizationPosition,
  withdrawnNetUsd: number,
): number | null {
  const direct = position.settlementDirectLegProceedsUsd;
  if (direct === null || direct === undefined || !Number.isFinite(direct) || direct < 0) {
    return null;
  }
  return Math.max(0, withdrawnNetUsd + (position.entryOverheadUsd ?? 0) - direct);
}

/** True when group job sales cover enough of the withdrawn leg to reprice spot realized. */
function hasGroupSaleCoverage(
  nonDirectWithdrawnUsd: number | null,
  groupGrossSaleUsd: number,
): boolean {
  if (nonDirectWithdrawnUsd === null || nonDirectWithdrawnUsd <= MIN_ACTUALIZATION_NON_DIRECT_USD) {
    return true;
  }
  return (
    Number.isFinite(groupGrossSaleUsd) &&
    groupGrossSaleUsd >= nonDirectWithdrawnUsd * MIN_ACTUALIZATION_SALE_COVERAGE_RATIO
  );
}

/** Finite residual modeled cost for an actualization revision, or null. */
function finiteActualizationResidual(input: {
  readonly withdrawnNetUsd: number;
  readonly priorFeesUsd: number;
  readonly rewardsUsd: number;
  readonly depositedUsd: number;
  readonly actualRealizedUsd: number;
}): number | null {
  const residual = settlementActualizationResidualUsd(input);
  return Number.isFinite(residual) ? residual : null;
}

/**
 * Plan a revision of a booked realized from a fully priced settlement
 * group, or null when the booked figure stands (no group figure, small
 * diff, unknown overhead, or no EXIT withdrawal to anchor the identity).
 * Reads the position's events (fail-open to none) only when the diff
 * already clears the threshold.
 */
function skipSettlementActualization(
  input: SettlementProcessorInput,
  position: ActualizationPosition,
  nonDirectWithdrawnUsd: number | null,
  groupGrossSaleUsd: number,
  bookedUsd: number,
): null {
  logger.warn(
    "[settlement-actualization-skipped] group job sales cover too little of withdrawn non-direct leg; keeping booked spot realized",
    { position: position.positionId, nonDirectWithdrawnUsd, groupGrossSaleUsd, bookedUsd },
  );
  if (nonDirectWithdrawnUsd !== null) {
    input.onActualizationSkipped?.({
      positionId: position.positionId,
      nonDirectWithdrawnUsd,
      groupGrossSaleUsd,
      bookedUsd,
    });
  }
  return null;
}

/** True when the group must be revised even inside the audit epsilon. */
function revisionRequired(
  settlementRealizedPnlUsd: number,
  bookedUsd: number,
  force: boolean,
): boolean {
  return (
    force || Math.abs(settlementRealizedPnlUsd - bookedUsd) > SETTLEMENT_ACTUALIZATION_MIN_DELTA_USD
  );
}

function planSettlementActualization(
  input: SettlementProcessorInput,
  position: ActualizationPosition,
  settlementRealizedPnlUsd: number | null,
  exitSolPriceUsd: number | null | undefined,
  events: ReadonlyArray<StoredPositionEventView>,
  priorFeesUsd: number,
  priorRewardsUsd: number,
  priorSol: PriorSolCumulatives,
  groupGrossSaleUsd: number,
  forceRevision: boolean,
): SettlementActualizationPlan | null {
  const bookedUsd = position.realizedPnlUsd;
  if (bookedUsd === null || settlementRealizedPnlUsd === null) return null;
  if (!revisionRequired(settlementRealizedPnlUsd, bookedUsd, forceRevision)) return null;
  const overheadUnknown =
    position.positionPubKey !== null && !hasMeasuredEntryOverhead(position.entryOverheadUsd);
  if (overheadUnknown) return null;
  const withdrawnNetUsd = firstExitWithdrawnNetUsd(events);
  if (withdrawnNetUsd === null) return null;
  const nonDirectWithdrawnUsd = nonDirectWithdrawnUsdForActualization(position, withdrawnNetUsd);
  if (!hasGroupSaleCoverage(nonDirectWithdrawnUsd, groupGrossSaleUsd)) {
    return skipSettlementActualization(
      input,
      position,
      nonDirectWithdrawnUsd,
      groupGrossSaleUsd,
      bookedUsd,
    );
  }
  const residualModeledCostsUsd = finiteActualizationResidual({
    withdrawnNetUsd,
    priorFeesUsd,
    rewardsUsd: position.cumulativeRewardsClaimedUsd,
    depositedUsd: position.depositedUsd,
    actualRealizedUsd: settlementRealizedPnlUsd,
  });
  if (residualModeledCostsUsd === null) return null;
  const toSol = computeRealizedPnlSol({
    proceedsUsd: settlementRealizedPnlUsd + position.depositedUsd,
    basisUsd: position.depositedUsd,
    entrySolPriceUsd: position.entrySolPriceUsd,
    exitSolPriceUsd,
    priorFeesUsd,
    priorRewardsUsd,
    priorFeesSol: priorSol.priorFeesSol,
    priorRewardsSol: priorSol.priorRewardsSol,
  });
  const negativeResidual = residualModeledCostsUsd < -SETTLEMENT_ACTUALIZATION_MIN_DELTA_USD;
  const plan: SettlementActualizationPlan = {
    fromUsd: bookedUsd,
    toUsd: settlementRealizedPnlUsd,
    fromSol: position.realizedPnlSol ?? null,
    toSol,
    residualModeledCostsUsd,
    negativeResidual,
  };
  logActualizationPlan(position.positionId, plan);
  return plan;
}

function logActualizationPlan(positionId: string, plan: SettlementActualizationPlan): void {
  // A negative residual means the sale beat the spot booking (price rose
  // between close and sale, or the spot leg underpriced): the actual is
  // still booked, but the fiction is flagged — never silently clamped.
  if (plan.negativeResidual) {
    logger.warn(
      "[settlement-actualized-negative-residual] actualized realized implies negative modeled costs — booked as-is, identity residual flagged",
      {
        position: positionId,
        fromUsd: plan.fromUsd,
        toUsd: plan.toUsd,
        residualModeledCostsUsd: plan.residualModeledCostsUsd,
      },
    );
  } else {
    logger.info("[settlement-actualized] revising booked realized from confirmed sale proceeds", {
      position: positionId,
      fromUsd: plan.fromUsd,
      toUsd: plan.toUsd,
      residualModeledCostsUsd: plan.residualModeledCostsUsd,
    });
  }
}

/** True when a job intended to sell a positive amount (unparseable = positive, fail-closed). */
function jobHasPositiveIntent(job: SettlementJobRecord): boolean {
  try {
    return BigInt(job.amountAtomic) > 0n;
  } catch {
    return true;
  }
}

/**
 * SOL-denominated realized PnL for a settlement finalize (AX-R). Follows the
 * SAME effective-source rule as USD: computed only for a settlement fill-in;
 * otherwise the exit-time SOL booking is preserved verbatim. Derive proceeds
 * from the effective USD result so both denominations share one identity.
 */
function settlementFinalizeRealizedPnlSol(input: {
  readonly position: EffectiveRealizedPosition & {
    readonly depositedUsd: number;
    readonly cumulativeFeesClaimedUsd: number;
    readonly cumulativeRewardsClaimedUsd: number;
  };
  readonly effectiveRealizedPnlUsd: number | null;
  readonly exitSolPriceUsd: number | null | undefined;
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd: number;
  readonly priorSol: PriorSolCumulatives;
}): number | null {
  const settlementIsSource =
    input.position.realizedPnlUsd === null && input.effectiveRealizedPnlUsd !== null;
  if (!settlementIsSource) return input.position.realizedPnlSol ?? null;
  return computeRealizedPnlSol({
    proceedsUsd: input.effectiveRealizedPnlUsd + input.position.depositedUsd,
    basisUsd: input.position.depositedUsd,
    entrySolPriceUsd: input.position.entrySolPriceUsd,
    exitSolPriceUsd: input.exitSolPriceUsd,
    priorFeesUsd: input.priorFeesUsd,
    priorRewardsUsd: input.priorRewardsUsd,
    priorFeesSol: input.priorSol.priorFeesSol,
    priorRewardsSol: input.priorSol.priorRewardsSol,
  });
}

/** A stored close SOL component counts as priced only when finite and non-negative. */
function isPricedCloseSolProceeds(value: number | null | undefined): boolean {
  return value != null && Number.isFinite(value) && value >= 0;
}

type JsonRecord = { readonly [key: string]: JsonValue };

function asJsonRecord(value: JsonValue): JsonRecord | null {
  if (Object.prototype.toString.call(value) !== "[object Object]") return null;
  // SAFETY: The tag check above establishes a plain JSON object before indexing.
  return value as JsonRecord;
}

function jsonString(value: JsonValue | undefined): string | null {
  if (value === undefined || Object.prototype.toString.call(value) !== "[object String]") {
    return null;
  }
  // SAFETY: The tag check above establishes a JSON string value.
  return value as string;
}

function jsonNonNegativeInt(value: JsonValue | undefined): number | null {
  if (value === undefined || Object.prototype.toString.call(value) !== "[object Number]") {
    return null;
  }
  // SAFETY: The tag check above establishes a JSON number value.
  const number = value as number;
  if (!Number.isInteger(number) || number < 0 || number > 255) return null;
  return number;
}

function parseNonNegativeAtomicString(value: JsonValue | undefined): bigint | null {
  const text = jsonString(value);
  if (text === null) return null;
  try {
    const amount = BigInt(text);
    return amount >= 0n ? amount : null;
  } catch {
    return null;
  }
}

function parseStoredDirectLegPart(item: JsonValue): DirectLegAtomicLeg | null {
  const part = asJsonRecord(item);
  if (part === null) return null;
  const mint = jsonString(part.mint);
  const amountAtomic = jsonString(part.amountAtomic);
  if (mint === null || mint.length === 0 || amountAtomic === null) return null;
  if (parseNonNegativeAtomicString(part.amountAtomic) === null) return null;
  if (part.decimals === undefined || part.decimals === null) {
    return { mint, amountAtomic };
  }
  const decimals = jsonNonNegativeInt(part.decimals);
  if (decimals === null) return null;
  return { mint, amountAtomic, decimals };
}

function parseStoredDirectLegParts(
  value: JsonValue | undefined,
): ReadonlyArray<DirectLegAtomicLeg> | null {
  if (!Array.isArray(value)) return null;
  const parts: DirectLegAtomicLeg[] = [];
  for (const item of value) {
    const part = parseStoredDirectLegPart(item);
    if (part === null) return null;
    parts.push(part);
  }
  return parts;
}

function parseDirectLegAtomics(json: string | null | undefined): DirectLegAtomics | null {
  if (json == null || json === "") return null;
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const record = asJsonRecord(parsed);
  if (record === null) return null;
  if (parseNonNegativeAtomicString(record.nativeSolAtomic) === null) return null;
  const legs = parseStoredDirectLegParts(record.legs);
  const rewards = parseStoredDirectLegParts(record.rewards);
  if (legs === null || rewards === null) return null;
  const nativeSolAtomic = jsonString(record.nativeSolAtomic);
  if (nativeSolAtomic === null) return null;
  return { nativeSolAtomic, legs, rewards };
}

function usableDirectPrice(price: number | undefined): number | null {
  return price != null && Number.isFinite(price) && price > 0 ? price : null;
}

function resolveRepriceSolPrice(
  configuredSolPrice: number | undefined,
  fetchedSolPrice: number | undefined,
): number | null {
  return usableDirectPrice(configuredSolPrice) ?? usableDirectPrice(fetchedSolPrice) ?? null;
}

function resolvePartDecimals(
  input: SettlementProcessorInput,
  part: DirectLegAtomicLeg,
): Effect.Effect<number | null, never> {
  if (part.decimals !== undefined) return Effect.succeed(part.decimals);
  return input.adapter.getTokenDecimals(part.mint).pipe(
    Effect.map((decimals) =>
      Number.isInteger(decimals) && decimals >= 0 && decimals <= 255 ? decimals : null,
    ),
    Effect.catch(() => Effect.succeed(null)),
  );
}

function priceDirectAtomicPart(
  input: SettlementProcessorInput,
  part: DirectLegAtomicLeg,
  fetchedPrices: Readonly<Record<string, number>>,
): Effect.Effect<number | null, never> {
  const amount = parseNonNegativeAtomicString(part.amountAtomic);
  if (amount === null) return Effect.succeed(null);
  if (amount === 0n) return Effect.succeed(0);
  const price = usableDirectPrice(fetchedPrices[part.mint]);
  if (price === null) return Effect.succeed(null);
  return resolvePartDecimals(input, part).pipe(
    Effect.map((decimals) => {
      if (decimals === null) return null;
      const usd = atomicUsd(amount, decimals, price);
      return Number.isFinite(usd) && usd >= 0 ? usd : null;
    }),
  );
}

/**
 * Reprices a direct leg whose exit-time USD was unpriceable from persisted
 * atomics, or returns `undefined` when the existing direct-leg figure is
 * already priced/absent (no override). Fetches mint prices via the adapter;
 * any missing price/decimals yields null (both-legs-or-NULL), never partial.
 */
function repriceDirectLegFromAtomics(
  input: SettlementProcessorInput,
  position: EffectiveRealizedPosition,
): Effect.Effect<number | null | undefined, never> {
  if (isPricedCloseSolProceeds(position.settlementDirectLegProceedsUsd)) {
    return Effect.succeed(undefined);
  }
  const atomics = parseDirectLegAtomics(position.settlementDirectLegAtomicsJson);
  if (atomics === null) return Effect.succeed(undefined);
  const parts = [...atomics.legs, ...atomics.rewards];
  const mints = [...new Set([SOL_MINT, ...parts.map((part) => part.mint)])];
  return Effect.gen(function* () {
    const fetched = yield* input.adapter
      .getTokenPrices(mints, { useFallback: false })
      .pipe(Effect.catch(() => Effect.succeed<Record<string, number>>({})));
    const solPrice = resolveRepriceSolPrice(input.solPriceUsd, fetched[SOL_MINT]);
    if (solPrice === null) return null;
    const nativeAtomic = parseNonNegativeAtomicString(atomics.nativeSolAtomic);
    if (nativeAtomic === null) return null;
    let total = nativeAtomic > 0n ? atomicUsd(nativeAtomic, 9, solPrice) : 0;
    for (const part of parts) {
      const partUsd = yield* priceDirectAtomicPart(input, part, fetched);
      if (partUsd === null) return null;
      total += partUsd;
    }
    return Number.isFinite(total) && total >= 0 ? total : null;
  });
}

/**
 * Direct-leg component of settlement proceeds: the v39 direct-leg total
 * (native SOL delta incl. rent refund + stablecoin legs) when present,
 * else the legacy v35 close-SOL leg. Null when neither is priced — the
 * group then stays NULL rather than fabricating the missing leg.
 */
function settlementDirectProceedsUsd(position: EffectiveRealizedPosition): number | null {
  const directLegUsd = position.settlementDirectLegProceedsUsd;
  if (directLegUsd != null) return isPricedCloseSolProceeds(directLegUsd) ? directLegUsd : null;
  const closeSolUsd = position.settlementCloseSolProceedsUsd;
  return isPricedCloseSolProceeds(closeSolUsd) ? (closeSolUsd ?? null) : null;
}

/** Every job's output and execution cost is finite, and positive-intent legs sold for positive output. */
function settlementJobsFullyPriced(
  jobs: ReadonlyArray<SettlementJobRecord & { outputUsd: number; executionCostUsd: number }>,
): boolean {
  return jobs.every(
    (job) =>
      Number.isFinite(job.outputUsd) &&
      Number.isFinite(job.executionCostUsd) &&
      (!jobHasPositiveIntent(job) || job.outputUsd > 0),
  );
}

/**
 * Settlement-derived realized PnL for a completed group, or null when any
 * component is unpriced. Job output is the post-swap SOL delta for non-SOL
 * legs; the close's direct legs are stored on the position and added once:
 * the v39 direct-leg total (native SOL delta incl. rent refund + stablecoin
 * legs) when present, else the legacy v35 direct SOL leg. The rent refund
 * inside the direct total is then removed with the measured entry overhead.
 * Settlement slippage already lives in `outputUsd` (the execution-cost terms
 * cancel), while gas, claims, and entry overhead debit proceeds. A priced
 * gross below the measured overhead stays null rather than booking the
 * floored remainder. Both-legs-or-NULL: a job that intended to sell a
 * positive amount but confirmed with $0/non-finite output valued that leg
 * at $0 — filling from the group total would book the missing leg as a loss,
 * and a missing direct-leg component likewise nulls the group.
 */
function settlementGroupRealizedUsd(input: {
  readonly position: EffectiveRealizedPosition & {
    readonly depositedUsd: number;
    readonly cumulativeFeesClaimedUsd: number;
    readonly cumulativeRewardsClaimedUsd: number;
  };
  /** Cumulative fees/rewards BEFORE the exit sweeps (sweeps are inside the sale proceeds). */
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd: number;
  readonly jobs: ReadonlyArray<
    SettlementJobRecord & { outputUsd: number; executionCostUsd: number }
  >;
  readonly outputUsd: number;
  readonly executionCostUsd: number;
  readonly closeCostsUsd: number;
}): number | null {
  const directProceedsUsd = settlementDirectProceedsUsd(input.position);
  const directPriced = directProceedsUsd !== null;
  const settlementProceedsUsd = input.outputUsd + (directProceedsUsd ?? 0);
  const entryOverheadUsd = hasMeasuredEntryOverhead(input.position.entryOverheadUsd)
    ? (input.position.entryOverheadUsd ?? 0)
    : 0;
  const grossProceedsUsd = settlementProceedsUsd + input.executionCostUsd;
  const overheadCovered = entryOverheadUsd === 0 || grossProceedsUsd >= entryOverheadUsd;
  const realizedPnlUsd = computeNetRealizedPnlUsd({
    finalValueUsd: settlementProceedsUsd + input.executionCostUsd,
    cumulativeFeesClaimedUsd: input.priorFeesUsd,
    cumulativeRewardsClaimedUsd: input.priorRewardsUsd,
    costBasisUsd: input.position.depositedUsd,
    settlementCostUsd: input.executionCostUsd,
    executionCostUsd: input.closeCostsUsd + entryOverheadUsd,
  });
  const outputsFullyPriced =
    settlementJobsFullyPriced(input.jobs) && directPriced && overheadCovered;
  return outputsFullyPriced ? realizedPnlUsd : null;
}

type CompleteSettlementJob = SettlementJobRecord & {
  outputUsd: number;
  executionCostUsd: number;
};

/** Jobs with both money fields recorded, or null when any job is incomplete. */
function completeConfirmedJobs(
  jobs: ReadonlyArray<SettlementJobRecord>,
): ReadonlyArray<CompleteSettlementJob> | null {
  const confirmedJobs = jobs.filter((job) => job.status === "confirmed");
  const completeJobs = confirmedJobs.filter(
    (job): job is CompleteSettlementJob => job.outputUsd !== null && job.executionCostUsd !== null,
  );
  return completeJobs.length === confirmedJobs.length ? completeJobs : null;
}

/** Effective realized figures for one group: actualization wins, else #205 fill/booked. */
function resolveFinalizeRealized(
  input: SettlementProcessorInput,
  position: ActualizationPosition,
  settlementRealizedPnlUsd: number | null,
  events: ReadonlyArray<StoredPositionEventView>,
  priorFeesUsd: number,
  priorRewardsUsd: number,
  priorSol: PriorSolCumulatives,
  groupGrossSaleUsd: number,
  forceRevision: boolean,
) {
  // AX-X actualization: a fully priced group reprices a booked figure
  // whose spot withdrawal never saw the sale slippage. Any other case
  // keeps the #205 rule (booked stands; settlement only fills NULL).
  // Dual-PnL SOL realized converts proceeds at the EXIT-time SOL price (the
  // same `exitSolPriceUsd` pnl-audit re-derives), never the later finalization
  // price — otherwise a delayed settlement sale makes SOL PnL diverge from USD.
  const exitSolPriceUsd = firstExitSolPriceUsd(events) ?? input.solPriceUsd ?? null;
  const settlementActualization = planSettlementActualization(
    input,
    position,
    settlementRealizedPnlUsd,
    exitSolPriceUsd,
    events,
    priorFeesUsd,
    priorRewardsUsd,
    priorSol,
    groupGrossSaleUsd,
    forceRevision,
  );
  const effectiveRealizedPnlUsd = settlementActualization
    ? settlementActualization.toUsd
    : effectiveSettlementRealized(position, settlementRealizedPnlUsd);
  const realizedPnlSol = settlementActualization
    ? settlementActualization.toSol
    : settlementFinalizeRealizedPnlSol({
        position,
        effectiveRealizedPnlUsd,
        exitSolPriceUsd,
        priorFeesUsd,
        priorRewardsUsd,
        priorSol,
      });
  return { effectiveRealizedPnlUsd, realizedPnlSol, settlementActualization };
}

/**
 * True when a same-position settlement job exists in the DB outside this
 * processed group without being confirmed — e.g. an impact-chunk remainder
 * queued moments ago. Finalizing the processed subset would book a partial
 * sale as the whole group, so the group waits for the sibling. A failed
 * list read falls open to the processed-only view (legacy behavior).
 */
function hasUnconfirmedSettlementSibling(
  input: SettlementProcessorInput,
  jobs: ReadonlyArray<SettlementJobRecord>,
): Effect.Effect<boolean, never> {
  const first = jobs[0];
  if (!first) return Effect.succeed(false);
  const groupIds = new Set(jobs.map((job) => job.id));
  return input.db.listSettlementJobs(first.walletAddress, first.agentInstanceId).pipe(
    Effect.map((all) =>
      all.some(
        (job) =>
          job.positionId === first.positionId &&
          !groupIds.has(job.id) &&
          job.status !== "confirmed" &&
          job.status !== "terminal",
      ),
    ),
    Effect.catch(() => Effect.succeed(false)),
  );
}

function collectSettlementGroupJobs(
  input: SettlementProcessorInput,
  positionId: string,
  processedJobs: ReadonlyArray<SettlementJobRecord>,
): Effect.Effect<ReadonlyArray<SettlementJobRecord>, never> {
  return Effect.gen(function* () {
    if (processedJobs.length === 0) return [];
    const first = processedJobs[0]!;
    // Include every durable job for this position (previously finalized jobs +
    // newly attributed orphan jobs) so re-actualization composes the full
    // proceeds picture instead of only the latest subset.
    const listed = yield* input.db
      .listSettlementJobs(first.walletAddress, first.agentInstanceId)
      .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<SettlementJobRecord>>([])));
    const byId = new Map<string, SettlementJobRecord>();
    for (const job of [...listed, ...processedJobs]) {
      if (job.positionId === positionId) byId.set(job.id, job);
    }
    return [...byId.values()];
  });
}

function settlementGroupAllConfirmed(jobs: ReadonlyArray<SettlementJobRecord>): boolean {
  return (
    jobs.length > 0 &&
    !jobs.some(
      (job) =>
        (job.status !== "confirmed" && job.status !== "terminal") ||
        job.chunkRemainderAtomic != null,
    )
  );
}

function settlementGroupReady(jobs: ReadonlyArray<SettlementJobRecord>): boolean {
  if (!settlementGroupAllConfirmed(jobs)) return false;
  return !jobs.every((job) => job.finalizedAt !== null);
}

function loadSettlementEvents(
  input: SettlementProcessorInput,
  positionId: string,
): Effect.Effect<
  { readonly events: ReadonlyArray<StoredPositionEventView>; readonly ok: boolean },
  never
> {
  return input.db.getPositionEventsByPosition(positionId).pipe(
    Effect.map((events) => ({ events, ok: true })),
    Effect.catch(() => Effect.succeed({ events: [], ok: false })),
  );
}

function closeCostsForSettlement(
  input: SettlementProcessorInput,
  positionAgeMs: number,
  depositedUsd: number,
): number {
  return liveCloseCostsUsd({
    positionSizeUsd: depositedUsd,
    ageDays: Math.max(positionAgeMs, 0) / 86_400_000,
    swapCostPct: 0,
    harvestCostUsd: input.liveClaimTxCostUsd ?? 0,
    txCostUsd: input.liveCloseTxCostUsd ?? 0,
  });
}

function buildFinalizeBase(
  input: SettlementProcessorInput,
  positionId: string,
  position: NonNullable<Effect.Success<ReturnType<DbApi["getPosition"]>>>,
  jobs: ReadonlyArray<SettlementJobRecord>,
  resolved: ReturnType<typeof resolveFinalizeRealized>,
  repricedDirectLegUsd: number | null | undefined,
  refinalize: boolean,
  lineage: FeeConversionLineageInput | undefined,
) {
  const base = {
    positionId,
    realizedPnlUsd: resolved.effectiveRealizedPnlUsd,
    realizedPnlSol: resolved.realizedPnlSol,
    jobIds: jobs.map((job) => job.id),
    finalizedAt: input.now,
    signalSnapshotId: position.entrySignalSnapshotId,
    ...(lineage === undefined ? undefined : { feeConversionLineage: lineage }),
  };
  const repriced =
    repricedDirectLegUsd === undefined
      ? base
      : { ...base, settlementDirectLegProceedsUsd: repricedDirectLegUsd };
  return refinalize ? { ...repriced, refinalize: true } : repriced;
}

function persistSettlementFinalize(
  input: SettlementProcessorInput,
  finalizeBase: ReturnType<typeof buildFinalizeBase>,
  actualization: ReturnType<typeof resolveFinalizeRealized>["settlementActualization"],
): Effect.Effect<void, never> {
  const write = actualization
    ? input.db.finalizeSettlementGroup({ ...finalizeBase, settlementActualization: actualization })
    : input.db.finalizeSettlementGroup(finalizeBase);
  return write.pipe(Effect.catch(() => Effect.void));
}

function finalizeSettlementPosition(
  input: SettlementProcessorInput,
  positionId: string,
  jobs: ReadonlyArray<SettlementJobRecord>,
  completeJobs: ReadonlyArray<CompleteSettlementJob>,
  position: NonNullable<Effect.Success<ReturnType<DbApi["getPosition"]>>>,
  refinalize: boolean,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const repricedDirectLegUsd = yield* repriceDirectLegFromAtomics(input, position);
    const effectivePosition =
      repricedDirectLegUsd === undefined
        ? position
        : { ...position, settlementDirectLegProceedsUsd: repricedDirectLegUsd };
    const loadedEvents = yield* loadSettlementEvents(input, positionId);
    const events = loadedEvents.events;
    const { priorFeesUsd, priorRewardsUsd } = priorCumulativesFromEvents(position, events);
    const priorSol = priorSolCumulativesFromEvents(position, events, loadedEvents.ok);
    // F4: a sale that recovered fee-conversion inventory replaces the
    // claim-time accrual (see ConversionLineage). The group's realized credits
    // the proceeds and drops the replaced booking from prior fees, and the db
    // layer debits the same booking from the stored fee total, so the audit
    // identity keeps re-deriving from the SAME numbers.
    const lineage = yield* loadConversionLineage(input, positionId, jobs);
    if (lineage === null) return;
    const replacedFeesUsd = Math.min(priorFeesUsd, lineage.bookedUsd);
    const priorFeesEffectiveUsd = Math.max(0, priorFeesUsd - replacedFeesUsd);
    const allJobsPriced = jobs.length > 0 && completeJobs.length === jobs.length;
    const outputUsd = completeJobs.reduce((sum, job) => sum + job.outputUsd, 0);
    const executionCostUsd = completeJobs.reduce((sum, job) => sum + job.executionCostUsd, 0);
    const closeCostsUsd = closeCostsForSettlement(
      input,
      input.now - position.timestamp,
      position.depositedUsd,
    );
    // Both-legs-or-NULL: an unpriced terminal job in the group makes the
    // proceeds incomplete, so the group finalizes without repricing rather
    // than booking its missing leg as $0.
    const settlementRealizedPnlUsd = allJobsPriced
      ? settlementGroupRealizedUsd({
          position: effectivePosition,
          priorFeesUsd: priorFeesEffectiveUsd,
          priorRewardsUsd,
          jobs: completeJobs,
          outputUsd,
          executionCostUsd,
          closeCostsUsd,
        })
      : null;
    // A replaced accrual always needs the revision written: the fee debit
    // changes the stored fee total even when the sale matched the accrual to
    // within the audit epsilon, so the residual (and the EXIT provenance) must
    // be re-derived or the row would read as drift.
    const lineageReplacesFees = replacedFeesUsd > 0;
    const resolved = resolveFinalizeRealized(
      input,
      effectivePosition,
      settlementRealizedPnlUsd,
      events,
      priorFeesEffectiveUsd,
      priorRewardsUsd,
      priorSol,
      outputUsd + executionCostUsd,
      lineageReplacesFees,
    );
    // Only a figure the settlement actually produced may carry the debit: the
    // booked spot figure stands with its original accrual (otherwise the
    // stored fees and the stored realized would disagree by the booking).
    const settlementProducedFigure =
      resolved.settlementActualization !== null || position.realizedPnlUsd === null;
    const lineageApplied =
      lineageReplacesFees && settlementProducedFigure && resolved.effectiveRealizedPnlUsd !== null
        ? { pendingIds: lineage.pendingIds, bookedUsd: replacedFeesUsd }
        : undefined;
    const finalizeBase = buildFinalizeBase(
      input,
      positionId,
      position,
      jobs,
      resolved,
      repricedDirectLegUsd,
      refinalize,
      lineageApplied,
    );
    yield* persistSettlementFinalize(input, finalizeBase, resolved.settlementActualization);
  });
}

/** Finalizes one position's settlement group when every job confirmed with money fields. */
function finalizeOneSettlementGroup(
  input: SettlementProcessorInput,
  positionId: string,
  processedJobs: ReadonlyArray<SettlementJobRecord>,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const jobs = yield* collectSettlementGroupJobs(input, positionId, processedJobs);
    const ready = settlementGroupReady(jobs);
    // A once-finalized confirmed group can be revisited when its direct leg
    // was unpriced and persisted atomics can now reprice it, or when a
    // previously finalized sibling coexists with a newly confirmed job (a
    // revived terminal row). Otherwise the finalized latch stands.
    if (!ready && !settlementGroupAllConfirmed(jobs)) return;
    if (yield* hasUnconfirmedSettlementSibling(input, jobs)) return;
    const completeJobs = completeConfirmedJobs(jobs);
    if (completeJobs === null) return;
    const position = yield* input.db
      .getPosition(positionId)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!position) return;
    if (!ready) {
      const repricedDirectLegUsd = yield* repriceDirectLegFromAtomics(input, position);
      if (repricedDirectLegUsd === undefined || repricedDirectLegUsd === null) return;
    }
    // Refinalize when the group is not first-time-ready (direct-leg reprice)
    // or when any member already carries a finalization latch (a revived
    // sibling now confirmed alongside it): stampFinalizedSettlementJobs then
    // updates every member instead of throwing on the already-finalized one.
    const refinalize = !ready || jobs.some((job) => job.finalizedAt !== null);
    yield* finalizeSettlementPosition(input, positionId, jobs, completeJobs, position, refinalize);
  });
}

/** Finalizes positions whose every settlement job confirmed (settlement fills NULL realized; a fully priced group may actualize a booked figure — see planSettlementActualization). */
function finalizeSettlementGroups(
  input: SettlementProcessorInput,
  processed: ReadonlyArray<SettlementJobRecord>,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const byPosition = new Map<string, SettlementJobRecord[]>();
    for (const job of processed) {
      if (job.positionId === null) continue;
      const group = byPosition.get(job.positionId);
      if (group === undefined) byPosition.set(job.positionId, [job]);
      else group.push(job);
    }
    for (const [positionId, jobs] of byPosition) {
      yield* finalizeOneSettlementGroup(input, positionId, jobs);
    }
  });
}

/** Processes due settlement jobs and finalizes positions whose settlements completed. */
export function processSettlementJobs(
  input: SettlementProcessorInput,
): Effect.Effect<ReadonlyArray<SettlementJobRecord>, never> {
  return Effect.gen(function* () {
    if (input.mode === "off" || input.mode === "shadow") return input.jobs;
    const processed: SettlementJobRecord[] = [];
    for (const job of input.jobs) {
      const result = yield* processOneSettlementJob(input, job);
      if (result) processed.push(result);
    }
    yield* finalizeSettlementGroups(input, processed);
    return processed;
  });
}
