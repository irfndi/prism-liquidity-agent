/**
 * Read-only capital-policy, derived-money and ticket-sizing derivations over
 * the live runtime (#889). Each derivation is a module function over the
 * narrow runtime view it reads, so the runtime's exposed field set carries
 * state and wiring instead of derived accessors. Every read is live (config
 * reads per call) so a SIGHUP hot reload moves the numbers at the next call.
 */
import {
  type CapitalFixedOverhead,
  type CapitalPolicy,
  deriveCapitalPolicy,
  openExposureUsd,
  resolvePolicyEntryCeilingUsd,
} from "../capital-policy.js";
import { dynamicMinEntrySizeUsd, effectiveMinEntrySizeUsd } from "../entry-sizing.js";
import { laneMaxSizeUsdKernel, maxEntrySizeUsdKernel } from "../blood-ticket-cap-kernels.js";
import { SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS } from "../constants.js";
import { closeCostKnobsFromConfig } from "../close-costs.js";
import {
  deriveExpectedProfitMinNetUsd,
  harvestGateFloorUsd,
  type DerivedMoneySnapshot,
  type DerivedNumber,
} from "../derived-money-path.js";
import { resolveCycleSolPriceUsd } from "../entry-sol-budget.js";
import type { CloseCostKnobs } from "../hold-policy.js";
import type { AppConfig } from "../config-service.js";
import type { PositionRecord } from "../db-service.js";
import { resolveExpectedProfitHoldingDays } from "./paper-economics.js";

const LAMPORTS_PER_SOL = 1_000_000_000;

/** The read view is the config-bearing runtime (structural, so `LiveProgramRuntime` satisfies it). */
interface ConfigView {
  readonly config: AppConfig;
}

/** State the capital-policy derivation prices the measured overhead against. */
interface CapitalPolicyView extends ConfigView {
  readonly entrySolPriceUsd: number;
  readonly liveCycleSolPriceUsd: number | null;
}

/** State the cycle equity and slot gates measure. */
interface EquityView extends CapitalPolicyView {
  readonly paperCashUsd: number;
  readonly paperRentLockedUsd: number;
  readonly lastWalletBalanceUsd: number;
  readonly trackedPositions: ReadonlyMap<string, PositionRecord>;
}

/** The runtime's per-cycle derived money-path state. */
interface DerivedMoneyState {
  readonly costs: CloseCostKnobs;
  /** Smallest pending-fee balance that clears both harvest-gate clauses. */
  readonly gateFloorUsd: number | null;
  readonly holdingDays: number;
}

/**
 * AX-CAP: measure the fixed per-entry overhead from the engine's own executor
 * budgets rather than a magic constant. Rent lock and wrap buffer are the
 * configured lamport reservations; the entry transaction buffer is the base +
 * priority fee allowance the live executor already requires. Every lamport
 * figure is priced at the cycle's validated SOL price — when no live price is
 * available the overhead is UNMEASURED and the policy refuses, rather than
 * pricing a zero overhead and admitting dust.
 */
function measureFixedEntryOverheadUsd(rt: CapitalPolicyView): CapitalFixedOverhead {
  // Same price precedence as every other money path: a dynamic cycle price
  // first, and — in PAPER only — the explicit fixture. Live with no dynamic
  // price yields 0 and the components come back null, so the policy refuses
  // instead of pricing overhead the executor would not actually charge.
  const solPriceUsd = resolveCycleSolPriceUsd({
    paperTrading: rt.config.paperTrading,
    entrySolPriceUsd: rt.entrySolPriceUsd,
    liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
    paperFallbackSolPriceUsd: rt.config.solPriceUsd,
  });
  const toUsd = (lamports: number): number | null =>
    solPriceUsd !== null && Number.isFinite(solPriceUsd) && solPriceUsd > 0
      ? (lamports / LAMPORTS_PER_SOL) * solPriceUsd
      : null;
  return {
    rentUsd: toUsd(rt.config.paperRentLockLamports ?? 45_000_000),
    entryTxUsd: toUsd(Number(SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS)),
    wrapUsd: toUsd(rt.config.solWrapBufferLamports ?? 50_000_000),
    prepSlippagePct: rt.config.capitalPrepSlippagePct ?? 0.005,
  };
}

export function entryFloorUsd(rt: ConfigView): number {
  return rt.config.entrySizeFloorUsd;
}

// AX-DERIVE: the ENTER floor is one modeled round trip on the candidate
// ticket (read live, like every other config accessor here), so a SIGHUP
// reload moves it at the next call. Read per call, never memoized: the
// derivation is a few multiplications.
// AX-DERIVE: the cycle's derived money-path inputs and snapshot. Seeded at
// startup so a read before the first refresh (startup, doctor, harnesses) sees
// the static fallbacks rather than undefined; `refreshDerivedMoney` republishes
// them with measurements at cycle start and when the SOL price lands.
function seedStaticDerived(value: number, reason: string): DerivedNumber {
  return {
    value,
    binding: "static-fallback",
    detail: `static ${value}`,
    reason,
  };
}

export function initialDerivedMoney(config: AppConfig): DerivedMoneyState {
  return {
    costs: closeCostKnobsFromConfig(config),
    gateFloorUsd: harvestGateFloorUsd({
      harvestMinNetUsd: config.harvestMinNetUsd,
      harvestMaxCostPct: config.harvestMaxCostPct,
      harvestTxCostUsdEst: config.harvestTxCostUsdEst,
    }),
    holdingDays: 0,
  };
}

export function initialDerivedMoneySnapshot(config: AppConfig): DerivedMoneySnapshot {
  return {
    claimInterval: seedStaticDerived(
      config.feeClaimIntervalMs,
      "not refreshed yet — the configured cadence stands",
    ),
    expectedProfitMinNet: seedStaticDerived(
      config.expectedProfitMinNetUsd ?? 0,
      "not refreshed yet — the configured allowance stands",
    ),
    rebalanceInterval: seedStaticDerived(
      config.minRebalanceIntervalMs,
      "not refreshed yet — the configured dwell stands",
    ),
    solMinEntry: seedStaticDerived(config.solMinEntryLamports ?? 0, "not refreshed yet"),
    solGasReserve: seedStaticDerived(config.solGasReserveLamports ?? 0, "not refreshed yet"),
  };
}

// ONE holding-days identity: the ENTER gate and the audit row must price the
// same window, so both call `resolveExpectedProfitHoldingDays`.
export function derivedHoldingDays(rt: ConfigView): number {
  return resolveExpectedProfitHoldingDays(rt.config);
}

export function expectedProfitMinNetUsdFor(
  rt: ConfigView,
  input: {
    readonly sizeUsd: number;
    readonly holdingDays: number;
  },
): DerivedNumber {
  return deriveExpectedProfitMinNetUsd({
    positionSizeUsd: input.sizeUsd,
    holdingDays: input.holdingDays,
    costs: closeCostKnobsFromConfig(rt.config),
    configuredUsd: rt.config.expectedProfitMinNetUsd ?? 0,
  });
}

// AX-CAP: derived fresh on every call, deliberately NOT memoized. Equity
// alone does not identify a policy — the measured overhead depends on the
// cycle SOL price (populated after the first wallet reconcile) and a SIGHUP
// hot reload can change any of the knobs at a cycle boundary. Caching on
// equity pins an "overhead-unmeasured" refusal for the whole cycle after the
// price lands, and pins stale tickets across a reload. The derivation is a
// handful of arithmetic operations, so recomputing is the cheap correct
// answer.
export function capitalPolicyFor(rt: CapitalPolicyView, equityUsd: number): CapitalPolicy {
  return deriveCapitalPolicy({
    // The switch is passed SEPARATELY from the percentages: an enabled policy
    // with a missing or non-numeric percentage must refuse, not quietly fall
    // back to the static limits.
    enabled: rt.config.capitalPolicyEnabled === true,
    equityUsd,
    perPositionPct: rt.config.capitalPerPositionPct,
    deployedPct: rt.config.capitalDeployedPct,
    overhead: measureFixedEntryOverheadUsd(rt),
    overheadMultiple: rt.config.capitalOverheadMultiple,
    staticMinTicketUsd: Math.max(entryFloorUsd(rt), rt.config.minEntrySizeUsd ?? 0),
    staticTicketCeilingUsd: rt.config.maxEntrySizeUsd,
    staticMaxPositions: rt.config.maxOpenPositions,
  });
}

/** Equity for the slot gates: cash ledger + open marks, exactly as the risk
 *  gates compute their portfolio value. */
export function currentEquityUsd(rt: EquityView): number {
  return (
    (rt.config.paperTrading
      ? Math.max(rt.paperCashUsd, 0) + rt.paperRentLockedUsd
      : rt.lastWalletBalanceUsd) + openExposureUsd(rt.trackedPositions.values())
  );
}

export function capitalPolicyForCycle(rt: EquityView): CapitalPolicy {
  return capitalPolicyFor(rt, currentEquityUsd(rt));
}

export function effectiveMaxOpenPositions(rt: EquityView): number {
  return capitalPolicyForCycle(rt).maxPositions ?? rt.config.maxOpenPositions;
}

export function capitalMinTicketUsd(rt: EquityView): number {
  return capitalPolicyForCycle(rt).minTicketUsd ?? 0;
}

// AX-X min ticket (0/absent = off): finalized sizes below this are skipped,
// never raised. The static floor can be raised dynamically by a percentage of
// current equity; the dust floor still wins. Effective floor also bounds
// SOL-budget resizes below. AX-CAP raises it again to the measured-overhead
// floor when the derived policy is live (a clamp: never lowers the floor).
export function minEntrySizeUsdFor(rt: EquityView, equityUsd: number): number {
  return Math.max(
    effectiveMinEntrySizeUsd(
      entryFloorUsd(rt),
      dynamicMinEntrySizeUsd({
        equityUsd,
        minEntrySizeUsd: rt.config.minEntrySizeUsd,
        minEntrySizePct: rt.config.minEntrySizePct,
      }),
    ),
    capitalPolicyFor(rt, equityUsd).minTicketUsd ?? 0,
  );
}

// AX-CAP ticket ceiling: a DERIVED policy supplies the ticket itself (its
// per-position percentage against its measured-overhead floor), because the
// static percentage ceiling is a fixed fraction that falls below that floor on
// a small book and then refuses every entry. Off/refused keeps the percentage
// ceiling exactly as before.
export async function maxEntrySizeUsdFor(rt: EquityView, equityUsd: number): Promise<number> {
  return resolvePolicyEntryCeilingUsd({
    policy: capitalPolicyFor(rt, equityUsd),
    percentageCeilingUsd: await maxEntrySizeUsdKernel({
      equityUsd,
      maxEntrySizeUsd: rt.config.maxEntrySizeUsd,
      maxEntrySizePct: rt.config.maxEntrySizePct,
    }),
  });
}

// GLOBAL percentage ceiling: the un-derived growth control. A DERIVED policy
// already owns per-position sizing — its `perPositionPct` IS that percentage
// and its `minTicketUsd` is the measured-overhead floor — so re-applying the
// static percentage afterwards re-imposed the exact contradiction the derived
// ticket resolves: on a $127 book the shared execution tail clamped a $43.72
// policy ticket down to 5 % of equity ($6.35) and the capital-policy gate then
// refused that size as below its own floor, refusing every ENTER for the whole
// arm (HOME-363: 0 entries in 22 minutes).
export function percentageEntryCeilingPctFor(
  rt: CapitalPolicyView,
  equityUsd: number,
): number | undefined {
  return capitalPolicyFor(rt, equityUsd).status === "derived"
    ? undefined
    : rt.config.maxEntrySizePct;
}

// AX-CAP stage 2: lane ceilings get the same treatment as the ticket — a
// fraction of equity where configured. They stay the operator's deliberate
// choice of bet size, so the static dollar cap is the default and the
// percentage only replaces it when set.
//
// Deliberately NOT clamped by the derived ticket here: every lane ENTER and
// every scale-in top-up already passes the shared capital-policy gate, which
// owns the ticket and the deployment headroom.
function laneCeiling(
  equityUsd: number,
  staticUsd: number | null | undefined,
  pct: number | null | undefined,
): Promise<number> {
  return laneMaxSizeUsdKernel({ equityUsd, staticUsd, pct });
}

// The `?? default` terms are the exact fallbacks each lane used at its own
// call site before, kept here so an unset optional key still means "the
// documented default" and never "a zero cap".
export function launchPositionMaxSizeUsdFor(rt: ConfigView, equityUsd: number): Promise<number> {
  return laneCeiling(
    equityUsd,
    rt.config.launchPositionMaxSizeUsd ?? 100,
    rt.config.launchPositionMaxSizePct,
  );
}

export function runnerMaxSizeUsdFor(rt: ConfigView, equityUsd: number): Promise<number> {
  return laneCeiling(
    equityUsd,
    rt.config.marketScanMintAuthorityRunnerMaxSizeUsd ?? 25,
    rt.config.marketScanMintAuthorityRunnerMaxSizePct,
  );
}
