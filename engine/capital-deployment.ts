/**
 * Capital deployment planner (PR-3, diagnostic-only).
 *
 * Pure arithmetic over the SAME entry-sizing primitives the live scan loop
 * uses (`computeEntrySizeUsd`, `computeSlotAwareEntrySizeUsd`,
 * `dynamicMaxEntrySizeUsd`, `effectiveEntryMinTicketUsd` in
 * `engine/entry-sizing.ts`) plus the per-pool allocation cap and the
 * reference pool TVL. It answers one question without changing any gate:
 * "at full slots, how much capital could these caps actually deploy, and
 * which cap binds first?"
 *
 * Semantics (mirrored, never re-derived differently):
 * - wallet-fraction mode: per-ticket = computeEntrySizeUsd (wallet fraction,
 *   TVL fraction, dynamic max ticket), then the per-pool allocation cap
 *   (equity × MAX_PER_POOL_ALLOCATION_PCT, the risk-gate headroom of a fresh
 *   pool) — the same final caps a finalized ENTER passes.
 * - slot-aware mode: per-ticket = computeSlotAwareEntrySizeUsd against the
 *   full slot count (structural, from-empty equal-slot budget).
 * - structural max deployed = slotsMax × per-ticket cap, capped at equity
 *   (a theoretical ceiling: sequential wallet-fraction shrinkage and real
 *   gate rejections only deploy less).
 * - unknown/invalid equity, cash, slots or reference TVL fail safe: caps
 *   that cannot be computed are null and `known` is false; this module
 *   never throws and never fabricates a size.
 */
import {
  ENTRY_SIZE_CAP_USD,
  ENTRY_SIZE_FLOOR_USD,
  ENTRY_SIZE_TVL_FRACTION,
  ENTRY_SIZE_WALLET_FRACTION,
  computeEntrySizeUsd,
  computeSlotAwareEntrySizeUsd,
  effectiveEntryMinTicketUsd,
} from "./entry-sizing.js";
import { maxEntrySizeUsdKernel } from "./blood-ticket-cap-kernels.js";
import { dynamicMaxEntrySizeUsd } from "./entry-sizing-replay.js";

export type CapitalDeploymentBinding =
  | "slots"
  | "per-ticket-cap"
  | "tvl-fraction"
  | "per-pool-allocation"
  | "equity-pct"
  | "wallet-fraction"
  | "unknown";

/** Structural deployment below this share of equity warns (diagnostic only). */
const STRUCTURAL_UNDER_DEPLOYMENT_THRESHOLD_PCT = 50;

export interface CapitalDeploymentPlanInput {
  /** Total equity (wallet + open positions); null/NaN = unknown. */
  readonly equityUsd: number | null | undefined;
  /** Liquid cash available to size entries; null/NaN = unknown. */
  readonly cashUsd: number | null | undefined;
  /** Already-deployed USD (informational; derived from equity − cash when omitted). */
  readonly deployedUsd?: number | null | undefined;
  readonly slotsMax: number | null | undefined;
  readonly slotsUsed?: number | null | undefined;
  /** "slot-aware" selects the equal-slot formula; anything else is wallet-fraction. */
  readonly entrySizingMode?: string | null | undefined;
  readonly minEntrySizeUsd?: number | null | undefined;
  readonly entrySizeFloorUsd?: number | null | undefined;
  readonly minEntrySizePct?: number | null | undefined;
  readonly maxEntrySizeUsd?: number | null | undefined;
  readonly maxEntrySizePct?: number | null | undefined;
  readonly walletFraction?: number | null | undefined;
  readonly tvlFraction?: number | null | undefined;
  /** Reference pool TVL (minimum admissible TVL or an observed pool TVL). */
  readonly poolTvlUsd?: number | null | undefined;
  readonly maxPerPoolAllocationPct?: number | null | undefined;
}

/** Config-shaped view shared by harness, HTTP fallback, and doctor. */
export interface CapitalDeploymentConfigView {
  readonly entrySizingMode?: string | null | undefined;
  readonly minEntrySizeUsd?: number | null | undefined;
  readonly entrySizeFloorUsd?: number | null | undefined;
  readonly minEntrySizePct?: number | null | undefined;
  readonly maxEntrySizeUsd?: number | null | undefined;
  readonly maxEntrySizePct?: number | null | undefined;
  readonly entrySizeWalletFraction?: number | null | undefined;
  readonly entrySizeTvlFraction?: number | null | undefined;
  readonly maxPerPoolAllocationPct?: number | null | undefined;
  readonly minPoolTvlUsd?: number | null | undefined;
  readonly marketScanMinTvlUsd?: number | null | undefined;
  readonly marketScanEnabled?: boolean | null | undefined;
}

export interface CapitalDeploymentPlan {
  readonly known: boolean;
  readonly equityUsd: number | null;
  readonly cashUsd: number | null;
  readonly deployedUsd: number | null;
  readonly slotsMax: number | null;
  readonly slotsUsed: number | null;
  readonly slotsRemaining: number | null;
  readonly referencePoolTvlUsd: number | null;
  readonly entrySizingMode: "wallet-fraction" | "slot-aware";
  /** Effective minimum ticket: max(dust floor, MIN_ENTRY_SIZE_USD, equity × MIN_ENTRY_SIZE_PCT). */
  readonly minTicketUsd: number | null;
  /** Dynamic max ticket: min(MAX_ENTRY_SIZE_USD, equity × MAX_ENTRY_SIZE_PCT). */
  readonly maxTicketUsd: number | null;
  readonly staticMaxUsd: number | null;
  /** Binding per-ticket cap at the supplied cash/equity/reference TVL. */
  readonly perTicketCapUsd: number | null;
  readonly bindingConstraint: CapitalDeploymentBinding;
  readonly bindingConstraints: ReadonlyArray<CapitalDeploymentBinding>;
  readonly tvlFractionCapUsd: number | null;
  readonly walletFractionCapUsd: number | null;
  readonly perPoolAllocationCapUsd: number | null;
  readonly equityPctCapUsd: number | null;
  /** slotsMax × per-ticket cap, capped at equity (theoretical ceiling). */
  readonly structuralMaxDeployedUsd: number | null;
  readonly structuralDeploymentPct: number | null;
  /** Equity that would stay idle even at full slots under these caps. */
  readonly idleCashUnderCapsUsd: number | null;
  /** Room between the structural ceiling and what is already deployed. */
  readonly additionalCapacityUsd: number | null;
  /** Pool TVL at which the TVL fraction alone would fund the max ticket. */
  readonly tvlRequiredForMaxTicketUsd: number | null;
  readonly tvlRequiredForMinTicketUsd: number | null;
  /** @deprecated the idle-redeploy lane was removed; always null. The field
   *  stays in envelope v1 (which may only add fields) until a 2.0 bump. */
  readonly idleRedeployEnabled: null;
  readonly warnings: ReadonlyArray<string>;
}

interface NormalizedPlanInput {
  readonly equity: number | null;
  readonly cash: number | null;
  readonly deployedUsd: number | null;
  readonly slotsMax: number | null;
  readonly slotsUsed: number | null;
  readonly slotsRemaining: number | null;
  readonly poolTvl: number | null;
  readonly mode: "wallet-fraction" | "slot-aware";
  readonly walletFraction: number;
  readonly tvlFraction: number;
}

interface ResolvedCaps {
  readonly minTicketUsd: number | null;
  readonly maxTicketUsd: number | null;
  readonly staticMaxUsd: number | null;
  readonly walletFractionCapUsd: number | null;
  readonly tvlFractionCapUsd: number | null;
  readonly perPoolAllocationCapUsd: number | null;
  readonly equityPctCapUsd: number | null;
}

interface CapCandidate {
  readonly name: CapitalDeploymentBinding;
  readonly value: number;
}

interface BindingResolution {
  readonly binding: CapitalDeploymentBinding;
  readonly tied: ReadonlyArray<CapitalDeploymentBinding>;
}

interface BindingState {
  readonly bindingConstraint: CapitalDeploymentBinding;
  readonly bindingConstraints: ReadonlyArray<CapitalDeploymentBinding>;
}

interface PerTicketResolution extends BindingState {
  readonly perTicketCapUsd: number | null;
}

interface StructuralResolution extends BindingState {
  readonly structuralMaxDeployedUsd: number | null;
  readonly structuralDeploymentPct: number | null;
  readonly idleCashUnderCapsUsd: number | null;
  readonly additionalCapacityUsd: number | null;
}

interface SizingContext {
  readonly input: CapitalDeploymentPlanInput;
  readonly normalized: NormalizedPlanInput;
  readonly caps: ResolvedCaps;
  readonly cash: number;
  readonly slotsMax: number;
  readonly maxTicketUsd: number;
}

interface WarningArgs {
  readonly known: boolean;
  readonly equity: number | null;
  readonly slotsMax: number | null;
  readonly caps: ResolvedCaps;
  readonly perTicketCapUsd: number | null;
  readonly structuralMaxDeployedUsd: number | null;
  readonly structuralDeploymentPct: number | null;
  readonly idleCashUnderCapsUsd: number | null;
  readonly bindingConstraint: CapitalDeploymentBinding;
  readonly tvlRequiredForMaxTicketUsd: number | null;
  readonly tvlRequiredForMinTicketUsd: number | null;
  readonly referencePoolTvlUsd: number | null;
  readonly tvlFraction: number;
}

function positiveFiniteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

function nonNegativeFiniteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value >= 0 ? value : null;
}

function finiteSlotsOrNull(value: number | null | undefined): number | null {
  const raw = nonNegativeFiniteOrNull(value);
  return raw === null ? null : Math.floor(raw);
}

function effectiveFraction(value: number | null | undefined, fallback: number): number {
  return value != null && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Reference TVL for the structural ceiling: the minimum TVL a pool must
 * clear to be admissible. Market-scan pools must pass both the pre-filter
 * minimum and the market-gate minimum, so the effective floor is their max;
 * watchlist-only pools just use MIN_POOL_TVL_USD. 0/absent = no reference.
 */
function effectiveReferencePoolTvlUsd(input: {
  readonly minPoolTvlUsd?: number | null | undefined;
  readonly marketScanMinTvlUsd?: number | null | undefined;
  readonly marketScanEnabled?: boolean | null | undefined;
}): number | null {
  const preFilter = positiveFiniteOrNull(input.minPoolTvlUsd);
  if (input.marketScanEnabled !== true) return preFilter;
  const marketGate = positiveFiniteOrNull(input.marketScanMinTvlUsd);
  if (preFilter !== null && marketGate !== null) return Math.max(preFilter, marketGate);
  return marketGate ?? preFilter;
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function approxEqual(a: number, b: number): boolean {
  const scale = Math.max(1, Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= scale * 1e-9;
}

/**
 * Tie priority: the static per-ticket ceiling wins ties (at the exact TVL
 * where the TVL fraction reaches it, growing the pool cannot raise the
 * ticket further), then the specific fractional caps.
 */
const BINDING_PRIORITY: ReadonlyArray<CapitalDeploymentBinding> = [
  "per-ticket-cap",
  "tvl-fraction",
  "per-pool-allocation",
  "equity-pct",
  "wallet-fraction",
  "slots",
];

function bindingFromCandidates(candidates: ReadonlyArray<CapCandidate>): BindingResolution {
  const usable = candidates.filter((c) => Number.isFinite(c.value) && c.value >= 0);
  if (usable.length === 0) return { binding: "unknown", tied: [] };
  const minValue = usable.reduce((min, c) => Math.min(min, c.value), Number.POSITIVE_INFINITY);
  const tied = usable.filter((c) => approxEqual(c.value, minValue)).map((c) => c.name);
  const binding = BINDING_PRIORITY.find((name) => tied.includes(name)) ?? tied[0] ?? "unknown";
  return { binding, tied };
}

function resolveDeployedUsd(
  provided: number | null,
  equity: number | null,
  cash: number | null,
): number | null {
  if (provided !== null) return provided;
  return equity === null || cash === null ? null : Math.max(0, equity - cash);
}

function normalizeInput(input: CapitalDeploymentPlanInput): NormalizedPlanInput {
  const equity = positiveFiniteOrNull(input.equityUsd);
  const cash = nonNegativeFiniteOrNull(input.cashUsd);
  const providedDeployed = nonNegativeFiniteOrNull(input.deployedUsd);
  const slotsMax = finiteSlotsOrNull(input.slotsMax);
  const slotsUsed = finiteSlotsOrNull(input.slotsUsed);
  const slotsRemaining =
    slotsMax === null || slotsUsed === null ? null : Math.max(0, slotsMax - slotsUsed);
  return {
    equity,
    cash,
    deployedUsd: resolveDeployedUsd(providedDeployed, equity, cash),
    slotsMax,
    slotsUsed,
    slotsRemaining,
    poolTvl: positiveFiniteOrNull(input.poolTvlUsd),
    mode: input.entrySizingMode === "slot-aware" ? "slot-aware" : "wallet-fraction",
    walletFraction: effectiveFraction(input.walletFraction, ENTRY_SIZE_WALLET_FRACTION),
    tvlFraction: effectiveFraction(input.tvlFraction, ENTRY_SIZE_TVL_FRACTION),
  };
}

function resolveStaticMaxUsd(input: CapitalDeploymentPlanInput): number {
  return positiveFiniteOrNull(input.maxEntrySizeUsd) ?? ENTRY_SIZE_CAP_USD;
}

function resolveMinTicketUsd(
  input: CapitalDeploymentPlanInput,
  equity: number | null,
): number | null {
  if (equity === null) return null;
  return effectiveEntryMinTicketUsd({
    entrySizeFloorUsd: input.entrySizeFloorUsd ?? ENTRY_SIZE_FLOOR_USD,
    minEntrySizeUsd: input.minEntrySizeUsd,
    minEntrySizePct: input.minEntrySizePct,
    equityUsd: equity,
  });
}

async function resolveMaxTicketUsd(
  input: CapitalDeploymentPlanInput,
  equity: number | null,
): Promise<number | null> {
  if (equity === null) return null;
  return maxEntrySizeUsdKernel({
    equityUsd: equity,
    maxEntrySizeUsd: resolveStaticMaxUsd(input),
    maxEntrySizePct: input.maxEntrySizePct,
  });
}

function scaledCapOrNull(base: number | null, pct: number | null): number | null {
  return base === null || pct === null ? null : base * pct;
}

function resolveCaps(
  input: CapitalDeploymentPlanInput,
  normalized: NormalizedPlanInput,
  maxTicketUsd: number | null,
): ResolvedCaps {
  const staticMaxUsd = resolveStaticMaxUsd(input);
  const allocationPct = nonNegativeFiniteOrNull(input.maxPerPoolAllocationPct);
  const equityPct = positiveFiniteOrNull(input.maxEntrySizePct);
  const { equity, cash, poolTvl, walletFraction, tvlFraction } = normalized;
  return {
    minTicketUsd: resolveMinTicketUsd(input, equity),
    maxTicketUsd,
    staticMaxUsd,
    walletFractionCapUsd: cash === null ? null : cash * walletFraction,
    tvlFractionCapUsd: poolTvl === null ? null : poolTvl * tvlFraction,
    perPoolAllocationCapUsd: scaledCapOrNull(equity, allocationPct),
    equityPctCapUsd: scaledCapOrNull(equity, equityPct),
  };
}

function walletModePerTicket(args: {
  readonly cash: number;
  readonly poolTvl: number | null;
  readonly maxTicketUsd: number;
  readonly entrySizeFloorUsd: number | null | undefined;
  readonly walletFraction: number;
  readonly tvlFraction: number;
  readonly allocationCapUsd: number | null;
}): number {
  const raw = computeEntrySizeUsd({
    walletBalanceUsd: args.cash,
    // Unknown reference TVL = unbounded TVL share (mirrors the slot-aware
    // unbounded cap); never fabricate a TVL the caller did not supply.
    tvlUsd: args.poolTvl ?? Number.POSITIVE_INFINITY,
    maxSizeUsd: args.maxTicketUsd,
    floorUsd: args.entrySizeFloorUsd ?? ENTRY_SIZE_FLOOR_USD,
    walletFraction: args.walletFraction,
    tvlFraction: args.tvlFraction,
  });
  return args.allocationCapUsd === null ? raw : Math.min(raw, args.allocationCapUsd);
}

function candidate(
  name: CapitalDeploymentBinding,
  value: number | null,
): ReadonlyArray<CapCandidate> {
  return value === null ? [] : [{ name, value }];
}

function walletModeCandidates(caps: ResolvedCaps): ReadonlyArray<CapCandidate> {
  return [
    ...candidate("wallet-fraction", caps.walletFractionCapUsd),
    ...candidate("tvl-fraction", caps.tvlFractionCapUsd),
    ...candidate("per-pool-allocation", caps.perPoolAllocationCapUsd),
    ...candidate("equity-pct", caps.equityPctCapUsd),
    ...candidate("per-ticket-cap", caps.staticMaxUsd),
  ];
}

function slotAwareBinding(args: {
  readonly perTicketUsd: number;
  readonly caps: ResolvedCaps;
}): CapitalDeploymentBinding {
  const specific: ReadonlyArray<CapCandidate> = [
    ...candidate("tvl-fraction", args.caps.tvlFractionCapUsd),
    ...candidate("per-pool-allocation", args.caps.perPoolAllocationCapUsd),
    ...candidate("equity-pct", args.caps.equityPctCapUsd),
    ...candidate("per-ticket-cap", args.caps.maxTicketUsd),
  ];
  const tiedSpecific = specific.find((c) => approxEqual(c.value, args.perTicketUsd));
  // When no specific cap explains the size, the equal-slot budget did.
  return tiedSpecific?.name ?? "slots";
}

function buildSizingContext(
  input: CapitalDeploymentPlanInput,
  normalized: NormalizedPlanInput,
  caps: ResolvedCaps,
): SizingContext | null {
  const { equity, cash, slotsMax } = normalized;
  if (equity === null || cash === null || slotsMax === null) return null;
  if (caps.maxTicketUsd === null || !Number.isFinite(caps.maxTicketUsd)) return null;
  return { input, normalized, caps, cash, slotsMax, maxTicketUsd: caps.maxTicketUsd };
}

function emptyPerTicket(): PerTicketResolution {
  return { perTicketCapUsd: null, bindingConstraint: "unknown", bindingConstraints: [] };
}

function resolveSlotAwareSizing(ctx: SizingContext): PerTicketResolution {
  const raw = computeSlotAwareEntrySizeUsd({
    walletBalanceUsd: ctx.cash,
    remainingSlots: ctx.slotsMax,
    minTicketUsd: ctx.caps.minTicketUsd ?? 0,
    maxEntryUsd: ctx.maxTicketUsd,
    maxPoolAllocationUsd: ctx.caps.perPoolAllocationCapUsd ?? undefined,
    poolTvlUsd: ctx.normalized.poolTvl ?? undefined,
    tvlFraction: ctx.normalized.tvlFraction,
  });
  if (!Number.isFinite(raw) || raw < 0) return emptyPerTicket();
  const binding = slotAwareBinding({ perTicketUsd: raw, caps: ctx.caps });
  return { perTicketCapUsd: raw, bindingConstraint: binding, bindingConstraints: [binding] };
}

function resolveWalletModeSizing(ctx: SizingContext): PerTicketResolution {
  const raw = walletModePerTicket({
    cash: ctx.cash,
    poolTvl: ctx.normalized.poolTvl,
    maxTicketUsd: ctx.maxTicketUsd,
    entrySizeFloorUsd: ctx.input.entrySizeFloorUsd,
    walletFraction: ctx.normalized.walletFraction,
    tvlFraction: ctx.normalized.tvlFraction,
    allocationCapUsd: ctx.caps.perPoolAllocationCapUsd,
  });
  if (!Number.isFinite(raw) || raw < 0) return emptyPerTicket();
  const resolved = bindingFromCandidates(walletModeCandidates(ctx.caps));
  return {
    perTicketCapUsd: raw,
    bindingConstraint: resolved.binding,
    bindingConstraints: resolved.tied,
  };
}

function resolveStructuralBinding(args: {
  readonly slotsMax: number;
  readonly uncapped: number;
  readonly equity: number;
  readonly current: BindingState;
}): BindingState {
  if (args.slotsMax <= 0) return { bindingConstraint: "slots", bindingConstraints: ["slots"] };
  if (args.uncapped >= args.equity || args.current.bindingConstraints.includes("slots")) {
    return args.current;
  }
  // Finite slots jointly with the binding per-ticket cap strand the idle cash.
  return {
    bindingConstraint: args.current.bindingConstraint,
    bindingConstraints: [...args.current.bindingConstraints, "slots"],
  };
}

function emptyStructural(binding: BindingState): StructuralResolution {
  return {
    bindingConstraint: binding.bindingConstraint,
    bindingConstraints: binding.bindingConstraints,
    structuralMaxDeployedUsd: null,
    structuralDeploymentPct: null,
    idleCashUnderCapsUsd: null,
    additionalCapacityUsd: null,
  };
}

function resolveStructuralCeiling(args: {
  readonly equity: number | null;
  readonly slotsMax: number | null;
  readonly perTicketCapUsd: number | null;
  readonly deployedUsd: number | null;
  readonly bindingConstraint: CapitalDeploymentBinding;
  readonly bindingConstraints: ReadonlyArray<CapitalDeploymentBinding>;
}): StructuralResolution {
  const binding: BindingState = {
    bindingConstraint: args.bindingConstraint,
    bindingConstraints: args.bindingConstraints,
  };
  if (args.equity === null || args.slotsMax === null || args.perTicketCapUsd === null) {
    return emptyStructural(binding);
  }
  const uncapped = args.slotsMax * args.perTicketCapUsd;
  const structuralMaxDeployedUsd = Math.min(uncapped, args.equity);
  const structuralDeploymentPct = (structuralMaxDeployedUsd / args.equity) * 100;
  const idleCashUnderCapsUsd = Math.max(0, args.equity - structuralMaxDeployedUsd);
  const additionalCapacityUsd =
    args.deployedUsd === null ? null : Math.max(0, structuralMaxDeployedUsd - args.deployedUsd);
  const resolvedBinding = resolveStructuralBinding({
    slotsMax: args.slotsMax,
    uncapped,
    equity: args.equity,
    current: binding,
  });
  return {
    ...resolvedBinding,
    structuralMaxDeployedUsd,
    structuralDeploymentPct,
    idleCashUnderCapsUsd,
    additionalCapacityUsd,
  };
}

function tvlRequiredForMaxTicket(ticketUsd: number | null, tvlFraction: number): number | null {
  if (ticketUsd === null || tvlFraction <= 0) return null;
  return ticketUsd / tvlFraction;
}

function tvlRequiredForMinTicket(ticketUsd: number | null, tvlFraction: number): number | null {
  if (ticketUsd === null || ticketUsd <= 0 || tvlFraction <= 0) return null;
  return ticketUsd / tvlFraction;
}

function structuralWarning(args: WarningArgs): string | null {
  if (
    args.equity === null ||
    args.structuralDeploymentPct === null ||
    args.structuralMaxDeployedUsd === null ||
    args.idleCashUnderCapsUsd === null
  ) {
    return null;
  }
  if (args.structuralDeploymentPct >= STRUCTURAL_UNDER_DEPLOYMENT_THRESHOLD_PCT) return null;
  return (
    `Structural under-deployment: caps across ${args.slotsMax ?? 0} slot(s) deploy at most ` +
    `${usd(args.structuralMaxDeployedUsd)} (${args.structuralDeploymentPct.toFixed(1)}% of ${usd(args.equity)}); ` +
    `${usd(args.idleCashUnderCapsUsd)} would remain idle under caps (binding: ${args.bindingConstraint}). ` +
    "Diagnostic only — no risk gate is changed."
  );
}

function minTicketWarning(args: WarningArgs): string | null {
  const minTicketUsd = args.caps.minTicketUsd;
  if (args.perTicketCapUsd === null || minTicketUsd === null || minTicketUsd <= 0) return null;
  if (args.perTicketCapUsd >= minTicketUsd) return null;
  const tvlDetail =
    args.tvlRequiredForMinTicketUsd === null
      ? ""
      : ` (needs pool TVL >= ${usd(args.tvlRequiredForMinTicketUsd)} at the TVL fraction)`;
  return (
    `Per-ticket cap ${usd(args.perTicketCapUsd)} is below the effective minimum ticket ` +
    `${usd(minTicketUsd)}${tvlDetail} — entries at the reference TVL would be skipped at [min-ticket].`
  );
}

function tvlBandWarning(args: WarningArgs): string | null {
  if (
    args.structuralDeploymentPct === null ||
    args.structuralDeploymentPct >= STRUCTURAL_UNDER_DEPLOYMENT_THRESHOLD_PCT
  ) {
    return null;
  }
  if (args.caps.tvlFractionCapUsd === null || args.caps.maxTicketUsd === null) return null;
  if (args.caps.tvlFractionCapUsd >= args.caps.maxTicketUsd) return null;
  if (args.referencePoolTvlUsd === null || args.tvlRequiredForMaxTicketUsd === null) return null;
  return (
    `Ticket band requires higher TVL: a ${usd(args.caps.maxTicketUsd)} ticket needs pool TVL >= ` +
    `${usd(args.tvlRequiredForMaxTicketUsd)} at ENTRY_SIZE_TVL_FRACTION ${args.tvlFraction}; ` +
    `reference TVL ${usd(args.referencePoolTvlUsd)} caps tickets at ${usd(args.caps.tvlFractionCapUsd)} (binding: tvl-fraction).`
  );
}

function buildWarnings(args: WarningArgs): string[] {
  if (!args.known) {
    return [
      "Capital deployment plan unknown: equity/cash/slots unavailable or invalid — per-ticket and structural caps not computed (fail-safe nulls).",
    ];
  }
  const warnings: string[] = [];
  const generated = [structuralWarning(args), minTicketWarning(args), tvlBandWarning(args)];
  for (const warning of generated) {
    if (warning !== null) warnings.push(warning);
  }
  return warnings;
}

function resolvePerTicket(ctx: SizingContext | null): PerTicketResolution {
  if (ctx === null) return emptyPerTicket();
  return ctx.normalized.mode === "slot-aware"
    ? resolveSlotAwareSizing(ctx)
    : resolveWalletModeSizing(ctx);
}

/**
 * Compute the structural deployment ceiling for one config/equity snapshot.
 * Pure and total: invalid inputs yield `known: false` with null caps.
 */
function computeCapitalDeploymentPlan(
  input: CapitalDeploymentPlanInput,
  normalized: NormalizedPlanInput,
  maxTicketUsd: number | null,
): CapitalDeploymentPlan {
  const caps = resolveCaps(input, normalized, maxTicketUsd);
  const sizingContext = buildSizingContext(input, normalized, caps);
  const perTicket = resolvePerTicket(sizingContext);
  const known = sizingContext !== null && perTicket.perTicketCapUsd !== null;
  const structural = resolveStructuralCeiling({
    equity: normalized.equity,
    slotsMax: normalized.slotsMax,
    perTicketCapUsd: perTicket.perTicketCapUsd,
    deployedUsd: normalized.deployedUsd,
    bindingConstraint: perTicket.bindingConstraint,
    bindingConstraints: perTicket.bindingConstraints,
  });
  const tvlRequiredForMaxTicketUsd = tvlRequiredForMaxTicket(
    caps.maxTicketUsd,
    normalized.tvlFraction,
  );
  const tvlRequiredForMinTicketUsd = tvlRequiredForMinTicket(
    caps.minTicketUsd,
    normalized.tvlFraction,
  );
  const warnings = buildWarnings({
    known,
    equity: normalized.equity,
    slotsMax: normalized.slotsMax,
    caps,
    perTicketCapUsd: perTicket.perTicketCapUsd,
    structuralMaxDeployedUsd: structural.structuralMaxDeployedUsd,
    structuralDeploymentPct: structural.structuralDeploymentPct,
    idleCashUnderCapsUsd: structural.idleCashUnderCapsUsd,
    bindingConstraint: structural.bindingConstraint,
    tvlRequiredForMaxTicketUsd,
    tvlRequiredForMinTicketUsd,
    referencePoolTvlUsd: normalized.poolTvl,
    tvlFraction: normalized.tvlFraction,
  });

  return {
    known,
    equityUsd: normalized.equity,
    cashUsd: normalized.cash,
    deployedUsd: normalized.deployedUsd,
    slotsMax: normalized.slotsMax,
    slotsUsed: normalized.slotsUsed,
    slotsRemaining: normalized.slotsRemaining,
    referencePoolTvlUsd: normalized.poolTvl,
    entrySizingMode: normalized.mode,
    minTicketUsd: caps.minTicketUsd,
    maxTicketUsd: caps.maxTicketUsd,
    staticMaxUsd: caps.staticMaxUsd,
    perTicketCapUsd: perTicket.perTicketCapUsd,
    bindingConstraint: structural.bindingConstraint,
    bindingConstraints: structural.bindingConstraints,
    tvlFractionCapUsd: caps.tvlFractionCapUsd,
    walletFractionCapUsd: caps.walletFractionCapUsd,
    perPoolAllocationCapUsd: caps.perPoolAllocationCapUsd,
    equityPctCapUsd: caps.equityPctCapUsd,
    structuralMaxDeployedUsd: structural.structuralMaxDeployedUsd,
    structuralDeploymentPct: structural.structuralDeploymentPct,
    idleCashUnderCapsUsd: structural.idleCashUnderCapsUsd,
    additionalCapacityUsd: structural.additionalCapacityUsd,
    tvlRequiredForMaxTicketUsd,
    tvlRequiredForMinTicketUsd,
    idleRedeployEnabled: null,
    warnings,
  };
}

/**
 * Build a plan from an AppConfig-shaped view plus the caller's derived
 * equity/cash/slot figures. Shared by the harness read model, the HTTP
 * fallback snapshot, and doctor (which passes null equity live).
 */
function deploymentPlanInput(
  config: CapitalDeploymentConfigView,
  derived: {
    readonly equityUsd: number | null | undefined;
    readonly cashUsd: number | null | undefined;
    readonly deployedUsd?: number | null | undefined;
    readonly slotsMax: number | null | undefined;
    readonly slotsUsed?: number | null | undefined;
  },
): CapitalDeploymentPlanInput {
  return {
    equityUsd: derived.equityUsd,
    cashUsd: derived.cashUsd,
    deployedUsd: derived.deployedUsd,
    slotsMax: derived.slotsMax,
    slotsUsed: derived.slotsUsed,
    entrySizingMode: config.entrySizingMode,
    minEntrySizeUsd: config.minEntrySizeUsd,
    entrySizeFloorUsd: config.entrySizeFloorUsd,
    minEntrySizePct: config.minEntrySizePct,
    maxEntrySizeUsd: config.maxEntrySizeUsd,
    maxEntrySizePct: config.maxEntrySizePct,
    walletFraction: config.entrySizeWalletFraction,
    tvlFraction: config.entrySizeTvlFraction,
    poolTvlUsd: effectiveReferencePoolTvlUsd(config),
    maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
  };
}

export async function capitalDeploymentPlanFromConfig(
  config: CapitalDeploymentConfigView,
  derived: {
    readonly equityUsd: number | null | undefined;
    readonly cashUsd: number | null | undefined;
    readonly deployedUsd?: number | null | undefined;
    readonly slotsMax: number | null | undefined;
    readonly slotsUsed?: number | null | undefined;
  },
): Promise<CapitalDeploymentPlan> {
  const input = deploymentPlanInput(config, derived);
  const normalized = normalizeInput(input);
  const maxTicketUsd = await resolveMaxTicketUsd(input, normalized.equity);
  return computeCapitalDeploymentPlan(input, normalized, maxTicketUsd);
}

/**
 * Synchronous offline variant for the diagnostic doctor check (no Blood
 * worker round-trip, so `prism doctor --json` emits only its JSON report).
 */
export function capitalDeploymentPlanFromConfigReplay(
  config: CapitalDeploymentConfigView,
  derived: {
    readonly equityUsd: number | null | undefined;
    readonly cashUsd: number | null | undefined;
    readonly deployedUsd?: number | null | undefined;
    readonly slotsMax: number | null | undefined;
    readonly slotsUsed?: number | null | undefined;
  },
): CapitalDeploymentPlan {
  const input = deploymentPlanInput(config, derived);
  const normalized = normalizeInput(input);
  const maxTicketUsd =
    normalized.equity === null
      ? null
      : dynamicMaxEntrySizeUsd({
          equityUsd: normalized.equity,
          maxEntrySizeUsd: resolveStaticMaxUsd(input),
          maxEntrySizePct: input.maxEntrySizePct,
        });
  return computeCapitalDeploymentPlan(input, normalized, maxTicketUsd);
}
