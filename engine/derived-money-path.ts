/** @file AX-DERIVE: the four money-path fields that were safe to derive.
 *
 * `feeClaimIntervalMs`, `expectedProfitMinNetUsd`, `minRebalanceIntervalMs` and
 * the two SOL lamport reserves (`solMinEntryLamports`, `solGasReserveLamports`)
 * each had a configured literal that duplicated a decision the engine already
 * makes from measured state. They are now DERIVED per cycle/per position, and
 * the configured literal survives only as an absolute clamp.
 *
 * Every function here is pure and takes its measurements as arguments, so the
 * identity is testable without a runtime. The audit row
 * (`formatDerivedMoneyAuditRow`) names each input and which clamp bound it, in
 * the style of `[capital-policy]`: a derived number is never silent.
 *
 * Degenerate input never yields a plausible-looking small number: each function
 * returns the static value with `binding: "refused"`/`"static-fallback"` and a
 * reason that says what was missing.
 */

import { economicExitRoundTripCostUsd, type CloseCostKnobs } from "./hold-policy.js";
import type { ReceiptSwapCostDerivation } from "./config/derived-policy.js";

/** Sentinel pool address for the per-cycle `[derived-money]` audit row. Never a
 *  real base58 pool, so per-pool attribution and rejection counts skip it. */
export const DERIVED_MONEY_AUDIT_POOL = "__derived-money__";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Absolute floor between two claim-gate polls. A measured accrual rate can
 *  shrink the claim interval without bound; this is the clamp that stops a bad
 *  rate read from turning the claim path into an RPC loop. */
export const CLAIM_POLL_FLOOR_MS = 60_000;

/** Transactions one live ENTER submits (wSOL-prep swap, token-prep swap, wSOL
 *  wrap, create position, add liquidity). Named so the reserve arithmetic below
 *  reads as "per transaction" rather than as a magic divisor. */
export const ENTRY_TRANSACTION_COUNT = 5;

/** Transactions a cycle must still be able to submit after sizing: a claim, its
 *  fee conversion, a settlement sale, wraps on both sides and the exit itself. */
export const GAS_RESERVE_TRANSACTION_COUNT = 6;

/** Which clamp produced the value. `derived` means the measurement bound it.
 *  Module-private because the only consumer is the label table below, a
 *  `Record<DerivationBinding, …>`, so a new member fails to compile; readers
 *  outside this module name the discriminator through `DerivedNumber["binding"]`. */
type DerivationBinding =
  | "derived"
  | "static-floor"
  | "static-ceiling"
  | "static-fallback"
  | "min-poll-floor"
  | "refused";

export interface DerivedNumber {
  readonly value: number;
  readonly binding: DerivationBinding;
  /** The inputs, in the units the value is in — shown in the audit row. */
  readonly detail: string;
  /** Why a fallback/refusal happened. Absent on a clean derivation. */
  readonly reason?: string;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function staticValue(binding: DerivationBinding, value: number, reason: string): DerivedNumber {
  return { value, binding, detail: `static ${value}`, reason };
}

/**
 * The smallest pending-fee balance that clears BOTH harvest-gate clauses
 * (`net >= minNet` and `txCost <= maxCostPct x net`), i.e. the balance at which
 * the gate starts approving. This is the identity the claim cadence should
 * follow: the interval is only a proxy for "when will there be enough to
 * claim".
 *
 * `null` on degenerate config: a non-positive `maxCostPct` makes the cost
 * clause unpassable (`cost > 0 x net` is true for any real cost), so there is
 * no balance to wait for and the caller must fall back rather than invent one.
 */
export function harvestGateFloorUsd(input: {
  readonly harvestMinNetUsd: number;
  readonly harvestMaxCostPct: number;
  readonly harvestTxCostUsdEst: number;
}): number | null {
  const minNet = finiteOrNull(input.harvestMinNetUsd);
  const maxCostPct = finiteOrNull(input.harvestMaxCostPct);
  const txCost = finiteOrNull(input.harvestTxCostUsdEst);
  if (minNet === null || maxCostPct === null || txCost === null) return null;
  if (!(maxCostPct > 0) || !(txCost >= 0) || !(minNet >= 0)) return null;
  return Math.max(minNet, txCost / maxCostPct);
}

/**
 * The position's measured fee rate in USD/ms, from the best evidence available.
 *
 * Two rules here, both from review of the first version:
 *
 * - **Never divide a claimed total by the position's whole age.** Live positions
 *   update `cumulativeFeesClaimedUsd` only after a successful claim, so between
 *   claims the numerator is constant while the denominator grows: the derived
 *   rate decays with nothing but waiting, and a cadence or dwell derived from it
 *   drifts in exactly the direction that hurts.
 * - **The first source is the accrual window, not the lifetime total.** Fees
 *   earned since the last claim over the time since the last claim is the current
 *   rate, and it is the balance the next claim is actually chasing.
 *
 * When the pending accrual is not measurable (live positions read it on-chain,
 * not in this synchronous path) the pool's measured fee APR applied to this
 * position's size is the fallback: forward-looking and never decayed by age. A
 * brand-new position has both from cycle one, so the derivation is not inert
 * exactly where compounding matters most.
 */
/** Shortest accrual window a pending-window fee rate may be divided by. One
 *  claim poll: anything shorter is the polling gap, and the quotient is the
 *  gap's reciprocal rather than a rate. */
const MIN_MEASURED_FEE_WINDOW_MS = 60_000;

export function measuredFeeRateUsdPerMs(input: {
  readonly pendingFeesUsd: number | null | undefined;
  readonly pendingWindowMs: number;
  readonly feeAprPct: number | null | undefined;
  readonly positionSizeUsd: number;
}): { readonly rate: number; readonly source: "pending-window" | "pool-apr" } | null {
  const pending = positiveFinite(input.pendingFeesUsd);
  const windowMs = positiveFinite(input.pendingWindowMs);
  // A window shorter than one poll is the gap between two reads, not accrual:
  // dividing by it reports an unbounded rate (a just-claimed position measured
  // 2,000 %/h on a 5 ms window), which would approve a compound on a losing
  // pool. Fall through to the pool's measured APR instead.
  if (pending !== null && windowMs !== null && windowMs >= MIN_MEASURED_FEE_WINDOW_MS) {
    const rate = positiveFinite(pending / windowMs);
    if (rate !== null) return { rate, source: "pending-window" };
  }
  const aprPct = positiveFinite(input.feeAprPct);
  const sizeUsd = positiveFinite(input.positionSizeUsd);
  if (aprPct === null || sizeUsd === null) return null;
  const rate = positiveFinite(((aprPct / 100) * sizeUsd) / (365 * DAY_MS));
  return rate === null ? null : { rate, source: "pool-apr" };
}

function positiveFinite(value: number | null | undefined): number | null {
  const n = finiteOrNull(value);
  return n !== null && n > 0 ? n : null;
}

/**
 * Time for this position's measured rate to earn back one modeled round trip —
 * the identity of `breakEvenHoldMs` (`roundTrip x age / accrued`) expressed as a
 * RATE, so a stale accrued total cannot inflate it. `null` when either side is
 * unmeasurable; the caller keeps its static dwell then, never zero.
 */
export function roundTripDwellMs(input: {
  readonly roundTripCostUsd: number;
  readonly feeRateUsdPerMs: number | null;
}): number | null {
  const cost = positiveFinite(input.roundTripCostUsd);
  const rate = positiveFinite(input.feeRateUsdPerMs);
  if (cost === null || rate === null) return null;
  return positiveFinite(cost / rate);
}

/**
 * Claim cadence derived from the position's measured fee rate: the time for
 * pending fees to reach the harvest-gate floor. The configured
 * `feeClaimIntervalMs` no longer sets the cadence — it is the ceiling (never
 * wait longer than the operator allowed) and the fallback when no rate is
 * measurable.
 *
 * Rationale: the fixed cadence and the harvest gate were two policies on one
 * question. A pool accruing the floor every four minutes was claiming on the
 * operator's 24h grid (missing compounding), and a thin pool claiming every 5
 * minutes burned tx cost on every gate rejection.
 */
export function deriveClaimIntervalMs(input: {
  readonly gateFloorUsd: number | null;
  readonly feeRateUsdPerMs: number | null;
  readonly configuredMs: number;
  readonly pollFloorMs?: number | undefined;
}): DerivedNumber {
  const configured = finiteOrNull(input.configuredMs);
  if (configured === null || configured < 0) {
    return staticValue("refused", 0, "FEE_CLAIM_INTERVAL_MS unusable, no cadence to fall back to");
  }
  const gateFloorUsd = finiteOrNull(input.gateFloorUsd);
  if (gateFloorUsd === null) {
    return staticValue(
      "refused",
      configured,
      "harvest-gate floor is not derivable (HARVEST_MAX_COST_PCT <= 0 or a non-finite cost) — keeping the configured cadence",
    );
  }
  const rate = positiveFinite(input.feeRateUsdPerMs);
  if (rate === null) {
    return staticValue(
      "static-fallback",
      configured,
      "no measured fee rate yet (nothing claimed and no measured pool APR) — the configured cadence is the unknown-rate fallback",
    );
  }
  const waitMs = gateFloorUsd / rate;
  if (!Number.isFinite(waitMs) || waitMs < 0) {
    return staticValue("refused", configured, "measured fee rate did not yield a finite wait");
  }
  const detail =
    `floor $${gateFloorUsd.toFixed(4)} / measured $${(rate * DAY_MS).toFixed(4)}/day ` +
    `= ${Math.round(waitMs)}ms`;
  return clampClaimWait(waitMs, input, detail);
}

/** The clamps a derived claim wait may never cross. */
function clampClaimWait(
  waitMs: number,
  input: { readonly configuredMs: number; readonly pollFloorMs?: number | undefined },
  detail: string,
): DerivedNumber {
  const configured = Math.max(0, finiteOrNull(input.configuredMs) ?? 0);
  const floorMs = Math.min(
    Math.max(0, finiteOrNull(input.pollFloorMs) ?? CLAIM_POLL_FLOOR_MS),
    configured,
  );
  if (waitMs < floorMs) return { value: floorMs, binding: "min-poll-floor", detail };
  if (waitMs > configured) return { value: configured, binding: "static-ceiling", detail };
  return { value: waitMs, binding: "derived", detail };
}

/**
 * ENTER minimum expected net, derived as ONE modeled round trip: the expected
 * profit is a point estimate priced by the same cost model, so requiring only
 * `> $0` admits entries whose whole margin sits inside the model's own error.
 *
 * `EXPECTED_PROFIT_MIN_NET_USD` used to accept only values in [-5, 0], i.e. it
 * could loosen the gate and never tighten it. Now the derived round trip is the
 * floor and the configured value can only raise it.
 */
export function deriveExpectedProfitMinNetUsd(input: {
  readonly positionSizeUsd: number;
  readonly holdingDays: number;
  readonly costs: CloseCostKnobs;
  readonly configuredUsd: number;
}): DerivedNumber {
  const configured = Math.max(0, finiteOrNull(input.configuredUsd) ?? 0);
  const sizeUsd = finiteOrNull(input.positionSizeUsd);
  const holdingDays = finiteOrNull(input.holdingDays);
  if (sizeUsd === null || !(sizeUsd > 0) || holdingDays === null || !(holdingDays > 0)) {
    return staticValue(
      "refused",
      configured,
      "entry size or holding period unusable — the gate cannot price a round trip",
    );
  }
  const roundTripUsd = economicExitRoundTripCostUsd({
    positionSizeUsd: sizeUsd,
    ageMs: holdingDays * DAY_MS,
    costs: input.costs,
  });
  if (!Number.isFinite(roundTripUsd) || roundTripUsd < 0) {
    return staticValue("refused", configured, "round-trip cost did not price to a finite number");
  }
  const detail =
    `one round trip on $${sizeUsd.toFixed(2)} over ${holdingDays.toFixed(2)}d` +
    ` = $${roundTripUsd.toFixed(4)} (swap ${input.costs.swapCostPct * 100}%/leg, ` +
    `harvest $${input.costs.harvestCostUsd}, tx $${input.costs.txCostUsd})`;
  if (roundTripUsd > configured) return { value: roundTripUsd, binding: "derived", detail };
  return { value: configured, binding: "static-floor", detail };
}

/**
 * Minimum dwell before a position may be rebalanced, derived from the same
 * break-even identity the economic-exit maturity uses: the time an earning rate
 * needs to cover one modeled round trip. The configured
 * `minRebalanceIntervalMs` is the floor (never rebalance faster than the
 * operator allowed) and the fallback when the rate is unmeasurable.
 *
 * The input is a RATE, not `accruedFees / age`: a claimed total only moves on a
 * claim, so that quotient decays while the position keeps earning and would
 * suppress rebalances past their real break-even.
 *
 * Volatility EXITS deliberately keep the static dwell: a derived maturity must
 * never be able to postpone a capital-protection exit.
 */
export function deriveRebalanceIntervalMs(input: {
  readonly roundTripCostUsd: number;
  readonly feeRateUsdPerMs: number | null;
  readonly configuredMs: number;
}): DerivedNumber {
  const configured = finiteOrNull(input.configuredMs);
  if (configured === null || configured < 0) {
    return staticValue("refused", 0, "MIN_REBALANCE_INTERVAL_MS unusable");
  }
  const measured = roundTripDwellMs({
    roundTripCostUsd: input.roundTripCostUsd,
    feeRateUsdPerMs: input.feeRateUsdPerMs,
  });
  if (measured === null) {
    return staticValue(
      "static-fallback",
      configured,
      "break-even hold unmeasurable (no fee rate and no round-trip cost) — the configured dwell is the conservative answer",
    );
  }
  const detail =
    `round trip $${input.roundTripCostUsd.toFixed(4)} / measured ` +
    `$${((input.feeRateUsdPerMs ?? 0) * DAY_MS).toFixed(4)}/day = ${Math.round(measured)}ms`;
  if (measured > configured) return { value: measured, binding: "derived", detail };
  return { value: configured, binding: "static-floor", detail };
}

/**
 * Median of a measured sample, or null when the sample holds no positive
 * finite value. Deliberately NOT a mean: a single priority-fee spike must not
 * move a reserve that every entry reads.
 */
export function medianMeasured(samples: readonly number[]): number | null {
  const usable = samples.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (usable.length === 0) return null;
  const mid = Math.floor(usable.length / 2);
  return usable.length % 2 === 0 ? (usable[mid - 1]! + usable[mid]!) / 2 : usable[mid]!;
}

/**
 * The SOL reserves derived from the measured cost of the transactions the
 * engine has actually submitted, with the static value as a floor.
 *
 * Both samples arrive in LAMPORTS, normalised at the SOL price that applied when
 * each was recorded — a historical USD figure divided by today's price would
 * rewrite the measured native fee every time SOL moves. Rates are therefore
 * price-independent: the reserve only rises when the chain actually charged more.
 *
 * - `solMinEntryLamports`: what one live ENTER really consumed (rent + wrap +
 *   gas + priority fee), measured on-chain as the entry overhead of recent
 *   entries. The static 0.18 SOL was itself set from one such audit; this makes
 *   it follow the measurement instead of freezing it.
 * - `solGasReserveLamports`: the fee-only per-transaction cost measured from
 *   confirmed prep swaps, times the transactions a cycle still has to submit.
 *   RENT IS EXCLUDED from this sample by construction: a prep receipt measures a
 *   swap, not a position rent lock, so the reserve cannot silently grow into a
 *   rent buffer and starve deployable SOL. The configured literal is strictly a
 *   FALLBACK here: once a measured fee exists it sets the reserve (a measured
 *   105k lamports/tx reserve is the true spend, not the old 20M static guess).
 *
 * Both fail closed to the static fallback with a reason when there is no sample
 * or the measurement is degenerate (the entry reserve additionally keeps the
 * static value as a floor).
 */
export interface DerivedSolReserves {
  readonly minEntry: DerivedNumber;
  readonly gasReserve: DerivedNumber;
}

export function deriveSolReserves(input: {
  readonly entryOverheadLamportsSamples: readonly number[];
  readonly prepTxFeeLamportsSamples: readonly number[];
  readonly configuredMinEntryLamports: number;
  readonly configuredGasReserveLamports: number;
  /** Recorded samples that could not be priced. Named in the fallback reason so
   *  "no sample exists" and "every sample was unpriceable" stay distinguishable. */
  readonly unpricedEntryOverheadCount?: number | undefined;
  readonly unpricedPrepFeeCount?: number | undefined;
}): DerivedSolReserves {
  const staticEntry = Math.max(0, finiteOrNull(input.configuredMinEntryLamports) ?? 0);
  const staticGas = Math.max(0, finiteOrNull(input.configuredGasReserveLamports) ?? 0);

  const overheadLamports = medianMeasured(input.entryOverheadLamportsSamples);
  const unpricedEntry = Math.max(0, input.unpricedEntryOverheadCount ?? 0);
  const minEntry: DerivedNumber =
    overheadLamports === null
      ? staticValue(
          "static-fallback",
          staticEntry,
          unpricedEntry > 0
            ? `${unpricedEntry} recorded entry overhead(s) carry no usable SOL price, so none could be normalised to lamports — the audited static floor stands`
            : "no measured entry overhead yet (no live entry in the sample) — the audited static floor stands",
        )
      : (() => {
          const measured = Math.ceil(overheadLamports);
          const detail =
            `median measured entry overhead ${measured} lamports over ` +
            `${input.entryOverheadLamportsSamples.length} entr(ies)`;
          if (measured > staticEntry)
            return { value: measured, binding: "derived" as const, detail };
          return { value: staticEntry, binding: "static-floor" as const, detail };
        })();

  const prepFeeLamports = medianMeasured(input.prepTxFeeLamportsSamples);
  const unpricedPrep = Math.max(0, input.unpricedPrepFeeCount ?? 0);
  const gasReserve: DerivedNumber =
    prepFeeLamports === null
      ? staticValue(
          "static-fallback",
          staticGas,
          unpricedPrep > 0
            ? `${unpricedPrep} recorded prep-transaction fee(s) carry no usable SOL price, so none could be normalised to lamports — the static gas reserve stands`
            : "no measured prep-transaction fee yet — the static gas reserve stands",
        )
      : (() => {
          const perTx = Math.ceil(prepFeeLamports);
          const measured = perTx * GAS_RESERVE_TRANSACTION_COUNT;
          const detail =
            `median measured tx fee ${perTx} lamports/tx x ` +
            `${GAS_RESERVE_TRANSACTION_COUNT} txs (rent excluded by sample)`;
          // The static gas reserve is a fallback, not a floor: a measured
          // reserve lower than 20M lamports is the real per-tx spend.
          return { value: Math.max(1, measured), binding: "derived" as const, detail };
        })();

  return { minEntry, gasReserve };
}

export interface DerivedMoneySnapshot {
  /** The cycle's claim cadence for a position with no measurement of its own. */
  readonly claimInterval: DerivedNumber;
  readonly expectedProfitMinNet: DerivedNumber;
  readonly rebalanceInterval: DerivedNumber;
  readonly solMinEntry: DerivedNumber;
  readonly solGasReserve: DerivedNumber;
  /** T1-12 measured receipt-shortfall swap-cost derivation (present when a
   *  Tier 0 profile is active; legacy snapshots omit it). */
  readonly tier1SwapCost?: ReceiptSwapCostDerivation | undefined;
}

/** Human labels, exhaustive by type: a new binding has to be added here. */
const BINDING_LABEL: Readonly<Record<DerivationBinding, string>> = {
  derived: "measured",
  "static-floor": "static floor",
  "static-ceiling": "static ceiling",
  "static-fallback": "static fallback",
  "min-poll-floor": "poll floor",
  refused: "refused",
};

function bindingText(n: DerivedNumber): string {
  const label = BINDING_LABEL[n.binding];
  return n.reason === undefined ? label : `${label}: ${n.reason}`;
}

/**
 * The one audit row per cycle (AX-DERIVE), in the style of `[capital-policy]`:
 * every derived value names its inputs and the clamp that bound it, and every
 * refusal names what was missing. A derived number is never silent.
 */
export function formatDerivedMoneyAuditRow(snapshot: DerivedMoneySnapshot): string {
  const swapCost =
    snapshot.tier1SwapCost === undefined
      ? ""
      : `; T1-12 swap cost ${snapshot.tier1SwapCost.value}` +
        ` (${snapshot.tier1SwapCost.binding} — ${snapshot.tier1SwapCost.detail})`;
  return (
    `[derived-money] claim interval ${Math.round(snapshot.claimInterval.value)}ms` +
    ` (${bindingText(snapshot.claimInterval)} — ${snapshot.claimInterval.detail});` +
    ` ENTER min net $${snapshot.expectedProfitMinNet.value.toFixed(4)}` +
    ` (${bindingText(snapshot.expectedProfitMinNet)} — ${snapshot.expectedProfitMinNet.detail});` +
    ` rebalance dwell ${Math.round(snapshot.rebalanceInterval.value)}ms` +
    ` (${bindingText(snapshot.rebalanceInterval)} — ${snapshot.rebalanceInterval.detail});` +
    ` SOL reserves entry ${snapshot.solMinEntry.value} / gas ${snapshot.solGasReserve.value} lamports` +
    ` (entry ${bindingText(snapshot.solMinEntry)} — ${snapshot.solMinEntry.detail};` +
    ` gas ${bindingText(snapshot.solGasReserve)} — ${snapshot.solGasReserve.detail})` +
    swapCost
  );
}
