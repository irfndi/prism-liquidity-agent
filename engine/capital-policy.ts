/** @file Derived capital policy (AX-CAP).
 *
 * The sizing constants were a count times a flat ticket: `MAX_OPEN_POSITIONS`
 * (3) x `MAX_ENTRY_SIZE_USD` ($500) deploys $1,500 whether the wallet holds
 * $5k or $500k. A count multiplied by a fixed ticket is not a capital policy —
 * it is a coincidence that happens to look like one at one equity level.
 *
 * This module derives the four numbers that actually constitute a policy, per
 * cycle, from live equity and MEASURED fixed entry overhead:
 *
 *   ticket          = clamp(equity x perPositionPct, minTicketFloor, staticCeiling)
 *   deployedCeiling = equity x deployedPct
 *   maxPositions    = clamp(floor(deployedCeiling / ticket), 1, staticMaxPositions)
 *   minTicketFloor  = fixedOverhead x multiple / (1 - prepSlippagePct)
 *
 * Every pre-existing constant survives as a clamp or a safety ceiling; nothing
 * is removed. With the percentage knobs unset the policy reports `"off"` and
 * every caller keeps today's static value, so the default profile is
 * bit-identical to the pre-AX-CAP engine.
 *
 * The floor algebra is self-consistent rather than circular: at the floor, the
 * total ENTRY overhead (fixed + `prepSlippagePct` of the ticket) equals
 * `multiple` x fixed overhead exactly. Solving for the ticket gives
 * `fixed x multiple / (1 - prepSlippagePct)`, so the fixed term never has to be
 * evaluated at a size it would itself determine.
 *
 * Pure and kernelisable: no I/O, no Effect, arithmetic in one place, so a
 * Lean/TLA+ twin can pin monotonicity (`equity` up never lowers `ticket` or
 * `deployedCeiling`) without re-deriving the formula. The integer micro-USD
 * projection helpers at the bottom feed the Blood `capital-policy` kernel
 * (`engine/capital-policy-kernels.ts`) while this float derivation stays the
 * synchronous source of truth for every existing caller.
 *
 * Degenerate inputs fail closed LOUDLY. Zero or negative equity, an unmeasured
 * overhead component, or a ticket the static ceiling holds below the overhead
 * floor all produce `status: "refused"` with a reason — never a tiny trade.
 */

import type {
  CapitalPolicyIntegerBinding,
  CapitalPolicyIntegerInput,
  CapitalPolicyIntegerRefusalCode,
  CapitalPolicyIntegerResult,
} from "./capital-policy-integer.js";

/**
 * Sentinel pool address for the per-cycle `[capital-policy]` audit row. Never
 * a valid base58 mint/pool, so it cannot collide with a real pool or be
 * attributed to one.
 */
export const CAPITAL_POLICY_AUDIT_POOL = "__capital-policy__";

/** Which clamp produced the ticket (the reason it landed where it did). */
type CapitalPolicyBinding = "per-position-pct" | "min-ticket-floor" | "static-ticket-ceiling";

/**
 * - `off`     — the policy is not configured; callers keep the static values.
 * - `derived` — every field below is a live, usable number.
 * - `refused` — degenerate input; callers must keep static values AND record
 *               the refusal reason. Never substitute a fallback ticket here.
 */
type CapitalPolicyStatus = "off" | "derived" | "refused";

/**
 * Default overhead multiple when the knob is absent. 2x, not 5x, because the
 * multiple is already applied to a round trip's worth of fixed cost: at the
 * shipped lamport budgets (0.045 SOL rent + 0.05 SOL tx buffer + 0.05 SOL wrap)
 * and a $200 SOL, the fixed term is ~$29, so 2x lands the floor near $58 — the
 * middle of the $25–100 band that ran PF 1.03 on-chain. 5x would push the floor
 * past $145, above every measured profitable band.
 */
const DEFAULT_CAPITAL_OVERHEAD_MULTIPLE = 2;

/**
 * Measured per-entry fixed overhead components, in USD. Every component is
 * `null` when it could not be measured; a `null` refuses the policy rather
 * than defaulting to zero (a zero overhead floor admits dust tickets, which is
 * the exact failure this module exists to prevent).
 */
export interface CapitalFixedOverhead {
  /** Refundable rent locked by position/bin-array/ATA accounts. */
  readonly rentUsd: number | null | undefined;
  /** Base fee + priority fee of the entry transaction. */
  readonly entryTxUsd: number | null | undefined;
  /** Native SOL wrap/unwrap cost of the wSOL leg. */
  readonly wrapUsd: number | null | undefined;
  /** Entry-prep swap slippage/impact, as a fraction of the ticket. */
  readonly prepSlippagePct: number | null | undefined;
}

export interface CapitalPolicyInput {
  /**
   * The operator switch. `true` means "the policy is supposed to be running",
   * so a missing or invalid percentage is a CONFIGURATION ERROR to refuse —
   * not the documented "off" state. Without this, an enabled policy with a
   * non-numeric percentage falls back to the static limits and enters anyway,
   * which is the fail-open this module exists to prevent.
   */
  readonly enabled?: boolean | null | undefined;
  /** Total equity (wallet + open position marks); null/NaN = unmeasured. */
  readonly equityUsd: number | null | undefined;
  /** Fraction of equity per position; 0/absent/null = policy off. */
  readonly perPositionPct: number | null | undefined;
  /** Fraction of equity allowed deployed at once; 0/absent/null = policy off. */
  readonly deployedPct: number | null | undefined;
  readonly overhead: CapitalFixedOverhead | null | undefined;
  /** Overhead multiple behind the floor; absent = DEFAULT_CAPITAL_OVERHEAD_MULTIPLE. */
  readonly overheadMultiple?: number | null | undefined;
  /** Static dust/min-ticket floor the derived floor is raised from. */
  readonly staticMinTicketUsd?: number | null | undefined;
  /** MAX_ENTRY_SIZE_USD — the absolute per-ticket safety ceiling. */
  readonly staticTicketCeilingUsd: number | null | undefined;
  /** MAX_OPEN_POSITIONS — the absolute position-count safety ceiling. */
  readonly staticMaxPositions: number | null | undefined;
}

/**
 * The derived-capital record. `ticketUsd`, `deployedCeilingUsd`,
 * `maxPositions` and `minTicketUsd` are non-null only under `"derived"`.
 */
export interface CapitalPolicy {
  readonly status: CapitalPolicyStatus;
  readonly enabled: boolean;
  readonly equityUsd: number | null;
  readonly perPositionPct: number | null;
  readonly deployedPct: number | null;
  readonly overheadMultiple: number | null;
  /** rent + entryTx + wrap: the fixed, non-refundable-per-entry cost basis. */
  readonly fixedOverheadUsd: number | null;
  readonly prepSlippagePct: number | null;
  readonly ticketUsd: number | null;
  readonly deployedCeilingUsd: number | null;
  readonly maxPositions: number | null;
  readonly minTicketUsd: number | null;
  readonly binding: CapitalPolicyBinding | null;
  /** Machine-readable refusal code, or null when anything but `"refused"`. */
  readonly refusalCode: string | null;
  /** Human sentence explaining a refusal, or null. */
  readonly reason: string | null;
}

function positiveFinite(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value > 0;
}

function finiteAtLeast(value: number | null | undefined, min: number): value is number {
  return value != null && Number.isFinite(value) && value >= min;
}

function nonNegativeFinite(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value >= 0 ? value : null;
}

function offPolicy(partial: {
  readonly enabled: boolean;
  readonly equityUsd: number | null;
  readonly perPositionPct: number | null;
  readonly deployedPct: number | null;
  readonly overheadMultiple: number | null;
}): CapitalPolicy {
  return {
    status: "off",
    enabled: false,
    equityUsd: partial.equityUsd,
    perPositionPct: partial.perPositionPct,
    deployedPct: partial.deployedPct,
    overheadMultiple: partial.overheadMultiple,
    fixedOverheadUsd: null,
    prepSlippagePct: null,
    ticketUsd: null,
    deployedCeilingUsd: null,
    maxPositions: null,
    minTicketUsd: null,
    binding: null,
    refusalCode: null,
    reason: null,
  };
}

function refusal(
  partial: Pick<
    CapitalPolicy,
    | "enabled"
    | "equityUsd"
    | "perPositionPct"
    | "deployedPct"
    | "overheadMultiple"
    | "fixedOverheadUsd"
    | "prepSlippagePct"
  >,
  refusalCode: string,
  reason: string,
): CapitalPolicy {
  return {
    status: "refused",
    ...partial,
    ticketUsd: null,
    deployedCeilingUsd: null,
    maxPositions: null,
    minTicketUsd: null,
    binding: null,
    refusalCode,
    reason,
  };
}

/**
 * Sum of the measured fixed overhead components, or `null` when any one of
 * them is unmeasured. Missing is not zero: an unmeasured rent lock silently
 * priced at 0 would lower the floor to the dust level.
 */
function resolveFixedOverheadUsd(overhead: CapitalFixedOverhead | null | undefined): number | null {
  if (overhead == null) return null;
  const rent = nonNegativeFinite(overhead.rentUsd);
  const entryTx = nonNegativeFinite(overhead.entryTxUsd);
  const wrap = nonNegativeFinite(overhead.wrapUsd);
  if (rent === null || entryTx === null || wrap === null) return null;
  return rent + entryTx + wrap;
}

/** Validated inputs: every field the arithmetic needs, already proven usable. */
interface ResolvedCapitalInputs {
  readonly equityUsd: number;
  readonly perPositionPct: number;
  readonly deployedPct: number;
  readonly overheadMultiple: number;
  readonly prepSlippagePct: number;
  readonly fixedOverheadUsd: number;
  readonly staticFloorUsd: number;
  readonly ceilingUsd: number;
  readonly maxPositionsCap: number;
}

/** The two absolute clamps, or null when either is unusable. */
function resolveStaticClamps(input: CapitalPolicyInput): {
  readonly ceilingUsd: number;
  readonly maxPositionsCap: number;
} | null {
  if (!finiteAtLeast(input.staticTicketCeilingUsd, 0)) return null;
  if (!finiteAtLeast(input.staticMaxPositions, 1)) return null;
  return {
    ceilingUsd: input.staticTicketCeilingUsd,
    maxPositionsCap: Math.floor(input.staticMaxPositions),
  };
}

type ResolvedCapitalResult =
  | { readonly ok: true; readonly value: ResolvedCapitalInputs }
  | { readonly ok: false; readonly code: string; readonly text: string };

function invalidResolved(code: string, text: string): ResolvedCapitalResult {
  return { ok: false, code, text };
}

/** Resolve + validate in one place, or name exactly what is wrong. */
function resolveCapitalInputs(
  input: CapitalPolicyInput,
  base: PolicyBase,
  fixedOverheadUsd: number | null,
  prepSlippagePct: number | null,
): ResolvedCapitalResult {
  if (base.equityUsd === null) {
    return invalidResolved(
      "equity-unmeasured",
      `capital policy cannot size on equity ${String(input.equityUsd)} — refusing rather than trading a fallback ticket`,
    );
  }
  if (fixedOverheadUsd === null) {
    return invalidResolved(
      "overhead-unmeasured",
      "capital policy cannot derive a ticket floor: a fixed overhead component " +
        "(rent, entry tx or wrap) is unmeasured",
    );
  }
  if (prepSlippagePct === null || prepSlippagePct >= 1) {
    return invalidResolved(
      "prep-slippage-invalid",
      `capital policy needs a prep slippage fraction in [0, 1), got ${String(input.overhead?.prepSlippagePct)}`,
    );
  }
  const clamps = resolveStaticClamps(input);
  if (clamps === null) {
    return invalidResolved(
      "static-clamps-unmeasured",
      "capital policy needs a static ticket ceiling and position cap, got " +
        `ceiling=${String(input.staticTicketCeilingUsd)} maxPositions=${String(input.staticMaxPositions)}`,
    );
  }
  return {
    ok: true,
    value: {
      equityUsd: base.equityUsd,
      perPositionPct: base.perPositionPct ?? 0,
      deployedPct: base.deployedPct ?? 0,
      overheadMultiple: base.overheadMultiple,
      prepSlippagePct,
      fixedOverheadUsd,
      staticFloorUsd: nonNegativeFinite(input.staticMinTicketUsd) ?? 0,
      ceilingUsd: clamps.ceilingUsd,
      maxPositionsCap: clamps.maxPositionsCap,
    },
  };
}

/** The floor algebra: fixed x multiple / (1 - prep slippage). */
function deriveMinTicketUsd(resolved: ResolvedCapitalInputs): number {
  const overheadFloor =
    (resolved.fixedOverheadUsd * resolved.overheadMultiple) / (1 - resolved.prepSlippagePct);
  return Math.max(resolved.staticFloorUsd, overheadFloor);
}

function bindingFor(
  rawTicketUsd: number,
  minTicketUsd: number,
  ceilingUsd: number,
): CapitalPolicyBinding {
  if (rawTicketUsd < minTicketUsd) return "min-ticket-floor";
  if (rawTicketUsd > ceilingUsd) return "static-ticket-ceiling";
  return "per-position-pct";
}

interface PolicyBase {
  readonly enabled: boolean;
  readonly equityUsd: number | null;
  readonly perPositionPct: number | null;
  readonly deployedPct: number | null;
  readonly overheadMultiple: number;
}

function resolvePolicyBase(input: CapitalPolicyInput): PolicyBase {
  return {
    enabled: input.enabled === true,
    equityUsd: positiveFinite(input.equityUsd) ? input.equityUsd : null,
    perPositionPct: positiveFinite(input.perPositionPct) ? input.perPositionPct : null,
    deployedPct: positiveFinite(input.deployedPct) ? input.deployedPct : null,
    overheadMultiple: positiveFinite(input.overheadMultiple)
      ? input.overheadMultiple
      : DEFAULT_CAPITAL_OVERHEAD_MULTIPLE,
  };
}

/**
 * Derive the cycle's capital policy. Pure; never throws.
 *
 * Returns `"off"` when both percentage knobs are unset so the caller keeps the
 * static constants, and `"refused"` (with a code and a reason) when the inputs
 * cannot support a real policy.
 */
export function deriveCapitalPolicy(input: CapitalPolicyInput): CapitalPolicy {
  const base = resolvePolicyBase(input);
  const prepSlippagePct = nonNegativeFinite(input.overhead?.prepSlippagePct);
  const fixedOverheadUsd = resolveFixedOverheadUsd(input.overhead);

  // The switch is AUTHORITATIVE. With it off the policy is off, FULL STOP —
  // whatever the percentages say, including a half-set pair. Honouring them
  // would silently activate the policy; refusing on them would halt every
  // ENTER over a leftover value while the operator believes the policy is off.
  if (!base.enabled) return offPolicy(base);
  if (base.perPositionPct === null || base.deployedPct === null) {
    // The switch is ON, so a missing/invalid percentage is a configuration
    // error, not "off". Falling back to the static limits here would enter on
    // the very inputs the policy could not evaluate — the fail-open this
    // module exists to prevent.
    return refusal(
      {
        ...base,
        fixedOverheadUsd,
        prepSlippagePct,
      },
      "percentages-invalid",
      "capital policy is enabled but needs BOTH usable percentages (0 < pct <= 1); got " +
        `perPositionPct=${String(input.perPositionPct)} deployedPct=${String(input.deployedPct)} — refusing new entries rather than sizing on the static limits`,
    );
  }

  const resolved = resolveCapitalInputs(input, base, fixedOverheadUsd, prepSlippagePct);
  const refusalBase = { ...base, fixedOverheadUsd, prepSlippagePct };
  if (!resolved.ok) {
    return refusal(refusalBase, resolved.code, resolved.text);
  }
  return deriveFromResolved(base, refusalBase, resolved.value);
}

function deriveFromResolved(
  base: PolicyBase,
  refusalBase: Pick<
    CapitalPolicy,
    | "enabled"
    | "equityUsd"
    | "perPositionPct"
    | "deployedPct"
    | "overheadMultiple"
    | "fixedOverheadUsd"
    | "prepSlippagePct"
  >,
  v: ResolvedCapitalInputs,
): CapitalPolicy {
  const minTicketUsd = deriveMinTicketUsd(v);
  if (v.ceilingUsd < minTicketUsd) {
    return refusal(
      refusalBase,
      "ticket-below-overhead-floor",
      `static ticket ceiling $${v.ceilingUsd.toFixed(2)} is below the $${minTicketUsd.toFixed(2)} ` +
        `overhead floor (fixed $${v.fixedOverheadUsd.toFixed(2)} x ${v.overheadMultiple}); ` +
        "raise the ceiling or lower the multiple",
    );
  }

  const rawTicketUsd = v.equityUsd * v.perPositionPct;
  const ticketUsd = Math.min(Math.max(rawTicketUsd, minTicketUsd), v.ceilingUsd);
  const deployedCeilingUsd = v.equityUsd * v.deployedPct;
  if (deployedCeilingUsd < ticketUsd) {
    return refusal(
      refusalBase,
      "deployed-below-ticket",
      `deployed ceiling $${deployedCeilingUsd.toFixed(2)} cannot fund one $${ticketUsd.toFixed(2)} ticket`,
    );
  }

  return {
    status: "derived",
    ...base,
    fixedOverheadUsd: v.fixedOverheadUsd,
    prepSlippagePct: v.prepSlippagePct,
    ticketUsd,
    deployedCeilingUsd,
    maxPositions: Math.min(
      Math.max(Math.floor(deployedCeilingUsd / ticketUsd), 1),
      v.maxPositionsCap,
    ),
    minTicketUsd,
    binding: bindingFor(rawTicketUsd, minTicketUsd, v.ceilingUsd),
    refusalCode: null,
    reason: null,
  };
}

/** Why a request was allowed, or the code a skip carries. */
type CapitalPolicyCap = "ticket" | "deployment-headroom" | "none";

export type CapitalPolicyGateVerdict =
  | { readonly kind: "allow"; readonly sizeUsd: number; readonly cappedBy: CapitalPolicyCap }
  | { readonly kind: "skip"; readonly code: string; readonly reason: string };

/** Aggregate mark of every open position on every pool. */
export function openExposureUsd(positions: Iterable<{ readonly currentValueUsd: number }>): number {
  let total = 0;
  for (const position of positions) {
    if (Number.isFinite(position.currentValueUsd) && position.currentValueUsd > 0) {
      total += position.currentValueUsd;
    }
  }
  return total;
}

function policySkip(code: string, reason: string): CapitalPolicyGateVerdict {
  return { kind: "skip", code, reason };
}

/**
 * Whether a tracked position's mark can be TRUSTED for exposure maths. A
 * reconciled external position can sit at `currentValueUsd = 0` with no
 * deposited basis and no entry legs purely because its chain read failed; that
 * is a MISSING value, not a measured zero. Treating it as zero overstates the
 * deployment headroom by the whole position.
 */
function hasMeasuredMark(position: {
  readonly currentValueUsd: number;
  readonly depositedUsd?: number | null | undefined;
}): boolean {
  if (Number.isFinite(position.currentValueUsd) && position.currentValueUsd > 0) return true;
  return (
    position.depositedUsd != null &&
    Number.isFinite(position.depositedUsd) &&
    position.depositedUsd > 0
  );
}

/** Count of tracked positions whose mark is missing rather than measured. */
function unmeasuredMarkCount(
  positions: Iterable<{
    readonly currentValueUsd: number;
    readonly depositedUsd?: number | null | undefined;
  }>,
): number {
  let count = 0;
  for (const position of positions) {
    if (!hasMeasuredMark(position)) count += 1;
  }
  return count;
}

/** The refusal / off / no-op guards, or null when the derived path applies. */
function capitalGateGuards(input: {
  readonly policy: CapitalPolicy;
  readonly requestedSizeUsd: number;
}): CapitalPolicyGateVerdict | null {
  const { policy } = input;
  if (policy.status === "off") {
    return { kind: "allow", sizeUsd: input.requestedSizeUsd, cappedBy: "none" };
  }
  if (policy.status === "refused") {
    return policySkip(
      `capital-policy-${policy.refusalCode ?? "refused"}`,
      `[capital-policy] no new capital deployed this cycle — policy refused (${policy.refusalCode ?? "unknown"}): ${policy.reason ?? "no reason recorded"}`,
    );
  }
  if (!(input.requestedSizeUsd > 0)) {
    return { kind: "allow", sizeUsd: input.requestedSizeUsd, cappedBy: "none" };
  }
  return null;
}

/** Two clamps, headroom FIRST so the reported cause is the one that bound. */
function clampToPolicyLimits(input: {
  readonly requestedSizeUsd: number;
  readonly ticketUsd: number;
  readonly headroomUsd: number;
  readonly minTicketUsd: number;
}): CapitalPolicyGateVerdict {
  const headroomCapped = Math.min(input.requestedSizeUsd, input.headroomUsd);
  const sizeUsd = Math.min(headroomCapped, input.ticketUsd);
  if (sizeUsd < input.minTicketUsd) {
    return policySkip(
      "capital-policy-deployment-ceiling",
      `[capital-policy] request $${input.requestedSizeUsd.toFixed(2)} leaves ` +
        `$${sizeUsd.toFixed(2)} below the $${input.minTicketUsd.toFixed(2)} minimum ticket after ` +
        "the ticket / deployment-headroom clamps",
    );
  }
  const cappedBy: CapitalPolicyCap =
    headroomCapped < input.requestedSizeUsd
      ? "deployment-headroom"
      : sizeUsd < headroomCapped
        ? "ticket"
        : "none";
  return { kind: "allow", sizeUsd, cappedBy };
}

/**
 * Final-size gate for EVERY ENTER lane, applied after proposal adjustments.
 *
 * Five things the derived policy must do to a finalized request, none of which
 * a per-lane check can be trusted to do consistently:
 *
 *  - a REFUSED policy blocks new entries. Falling back to the static limits on
 *    degenerate input is exactly the "tiny trade on unmeasured capital" case
 *    the refusal exists to prevent, and logging a refusal while still trading
 *    is not fail-closed. EXITs never pass through this gate.
 *  - an unmeasured MARK blocks new entries: the deployment headroom is derived
 *    from open marks, so a failed read must widen nothing.
 *  - the derived COUNT is enforced here too, so a lane with its own positional
 *    limit (hot-window) cannot exceed it.
 *  - the derived ticket is a CEILING, so launch / hot-window
 *    sizes are clamped by it too — not only the conservative lane that already
 *    consumes the ticket formula.
 *  - the deployment ceiling is measured against EXISTING exposure, not just the
 *    derived count. Retained marks can already be at or over the ceiling, and a
 *    count-only check would happily add another ticket on top.
 *
 * `"off"` is a no-op: the static limits keep governing, untouched.
 *
 * `mode: "top-up"` gates FRESH capital added to a position that already
 * exists (a launch scale-in REBALANCE carrying `rebalanceParams.topUp`).
 * It is the same two clamps with one difference each way:
 *  - the derived COUNT does not apply (the position already exists, so a
 *    top-up cannot breach it), and
 *  - the TICKET applies to the position's RESULTING size, not the increment,
 *    so `existingPositionValueUsd` is deducted from the ticket first. A
 *    position already at the ticket ceiling gets no top-up.
 * Without this arm a scale-in bypassed the policy entirely and sized off a
 * flat per-lane dollar cap.
 */
export function evaluateCapitalPolicyGate(input: {
  readonly policy: CapitalPolicy;
  readonly requestedSizeUsd: number;
  readonly existingExposureUsd: number;
  /** Tracked positions, for the count cap and the measured-mark check. */
  readonly tracked?: ReadonlyArray<{
    readonly currentValueUsd: number;
    readonly depositedUsd?: number | null | undefined;
  }>;
  /** `"enter"` (default) counts a new position; `"top-up"` adds to one. */
  readonly mode?: "enter" | "top-up";
  /** Top-up mode only: the marked value of the position being topped up. */
  readonly existingPositionValueUsd?: number | null | undefined;
}): CapitalPolicyGateVerdict {
  const guard = capitalGateGuards(input);
  if (guard !== null) return guard;
  const trackedGuard = capitalGateTrackedGuards(input);
  if (trackedGuard !== null) return trackedGuard;
  const headroom = capitalGateHeadroom(input);
  if (headroom.kind === "skip") return headroom;
  return clampToPolicyLimits({
    requestedSizeUsd: input.requestedSizeUsd,
    ticketUsd: capitalGateTicketUsd(input),
    headroomUsd: headroom.headroomUsd,
    minTicketUsd: headroom.minTicketUsd,
  });
}

/** The measured-mark and derived-count guards over the tracked set. */
function capitalGateTrackedGuards(input: {
  readonly policy: CapitalPolicy;
  readonly tracked?: ReadonlyArray<{
    readonly currentValueUsd: number;
    readonly depositedUsd?: number | null | undefined;
  }>;
  readonly mode?: "enter" | "top-up";
}): CapitalPolicyGateVerdict | null {
  if (input.tracked === undefined) return null;
  const unmeasured = unmeasuredMarkCount(input.tracked);
  if (unmeasured > 0) {
    return policySkip(
      "capital-policy-exposure-unmeasured",
      `[capital-policy] ${unmeasured} tracked position(s) have no measured mark — deployment headroom is unknown, so no new capital is committed`,
    );
  }
  // A top-up adds to a position that already exists, so the count cannot rise.
  if (input.mode === "top-up") return null;
  const maxPositions = input.policy.maxPositions ?? 0;
  if (input.tracked.length >= maxPositions) {
    return policySkip(
      "capital-policy-position-cap",
      `[capital-policy] derived position cap reached (${input.tracked.length}/${maxPositions})`,
    );
  }
  return null;
}

type GateHeadroom =
  | { readonly kind: "ok"; readonly headroomUsd: number; readonly minTicketUsd: number }
  | { readonly kind: "skip"; readonly code: string; readonly reason: string };

/** Deployment headroom left by existing exposure, or the skip when it is gone. */
function capitalGateHeadroom(input: {
  readonly policy: CapitalPolicy;
  readonly existingExposureUsd: number;
}): GateHeadroom {
  const minTicketUsd = input.policy.minTicketUsd ?? 0;
  const ceilingUsd = input.policy.deployedCeilingUsd ?? 0;
  const exposureUsd = Math.max(0, input.existingExposureUsd);
  const headroomUsd = ceilingUsd - exposureUsd;
  if (headroomUsd >= minTicketUsd) return { kind: "ok", headroomUsd, minTicketUsd };
  return {
    kind: "skip",
    code: "capital-policy-deployment-ceiling",
    reason:
      `[capital-policy] deployment ceiling reached — $${Math.max(0, headroomUsd).toFixed(2)} of ` +
      `$${ceilingUsd.toFixed(2)} headroom cannot fund the $${minTicketUsd.toFixed(2)} minimum ticket ` +
      `(open exposure $${exposureUsd.toFixed(2)})`,
  };
}

/**
 * The ticket the request is measured against. A top-up is measured against the
 * position's RESULTING size, so the marked value being topped up comes off the
 * ticket first — a position already at the ceiling gets no room.
 */
function capitalGateTicketUsd(input: {
  readonly policy: CapitalPolicy;
  readonly mode?: "enter" | "top-up";
  readonly existingPositionValueUsd?: number | null | undefined;
}): number {
  const ticketUsd = input.policy.ticketUsd ?? 0;
  if (input.mode !== "top-up") return ticketUsd;
  const positionValueUsd = Math.max(0, nonNegativeFinite(input.existingPositionValueUsd) ?? 0);
  return Math.max(0, ticketUsd - positionValueUsd);
}

function usdText(value: number | null): string {
  return `$${(value ?? 0).toFixed(2)}`;
}

function pctText(value: number | null): string {
  return `${((value ?? 0) * 100).toFixed(2)}%`;
}

function formatDerivedAuditRow(policy: CapitalPolicy): string {
  return (
    `[capital-policy] equity ${usdText(policy.equityUsd)} x ${pctText(policy.perPositionPct)}` +
    ` = ticket ${usdText(policy.ticketUsd)} (bound: ${policy.binding ?? "unknown"});` +
    ` floor ${usdText(policy.minTicketUsd)} = fixed overhead ${usdText(policy.fixedOverheadUsd)}` +
    ` x ${policy.overheadMultiple} with ${pctText(policy.prepSlippagePct)} prep slippage;` +
    ` deployed ceiling ${usdText(policy.deployedCeilingUsd)}` +
    ` = equity x ${pctText(policy.deployedPct)} -> ${policy.maxPositions ?? 0} positions`
  );
}

/**
 * The one audit row per cycle. Names every input (equity, percentages,
 * measured overhead, which clamp bound) and every output, so a derived number
 * is never silent. Refusals name the reason instead of the values.
 */
export function formatCapitalPolicyAuditRow(policy: CapitalPolicy): string {
  if (policy.status === "off") {
    return (
      "[capital-policy] off — the derived capital policy is switched off " +
      "(configured percentages have no effect while it is), so the static " +
      "MAX_ENTRY_SIZE_USD x MAX_OPEN_POSITIONS limits apply"
    );
  }
  if (policy.status === "refused") {
    return `[capital-policy] refused (${policy.refusalCode ?? "unknown"}) — ${policy.reason ?? "no reason recorded"}`;
  }
  return formatDerivedAuditRow(policy);
}

/**
 * Entry ceiling for the conservative lane while a derived policy is live.
 *
 * `MAX_ENTRY_SIZE_PCT` is a FIXED fraction of equity (default 5 %), a constant
 * that cannot adapt; the derived ticket is
 * `clamp(equity x perPositionPct, overheadFloor, staticCeiling)` and therefore
 * sits at or ABOVE the overhead floor by construction. Wiring them with a
 * `min(...)` made the two contradict each other wherever
 * `overheadFloor > equity x MAX_ENTRY_SIZE_PCT`: on a $127 book at the shipped
 * 5 % default that is a $6.35 ceiling against a $43.72 floor, so every ENTER was
 * refused at [entry-size] and the policy could only ever shrink a trade, never
 * size one at its own ticket (measured, HOME-363: 30 consecutive refusals and
 * 0 entries in a 22-minute arm).
 *
 * A DERIVED policy therefore governs the ceiling: its per-position percentage is
 * the operator's sizing input and its overhead floor is the measured one, both
 * already clamped by `MAX_ENTRY_SIZE_USD`. `off` and `refused` leave the
 * percentage ceiling untouched — a policy with no ticket to offer must never
 * widen a request.
 */
export function resolvePolicyEntryCeilingUsd(input: {
  readonly policy: CapitalPolicy;
  readonly percentageCeilingUsd: number;
}): number {
  // Infinity is the documented "percentage ceiling off" value from
  // `dynamicMaxEntrySizeUsd` and must pass through untouched; NaN/invalid is the
  // fail-closed empty ceiling.
  const percentage = Number.isNaN(input.percentageCeilingUsd)
    ? 0
    : Math.max(0, input.percentageCeilingUsd);
  if (input.policy.status !== "derived") return percentage;
  const ticketUsd = input.policy.ticketUsd;
  if (ticketUsd == null || !Number.isFinite(ticketUsd) || ticketUsd <= 0) return percentage;
  return ticketUsd;
}

// ─── Integer micro-USD / bps kernel projection (Blood `capital-policy`) ─────

function exactMicro(value: number | null | undefined): bigint | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const scaled = value * 1_000_000;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded)) return null;
  if (Math.abs(scaled - rounded) > 1e-6) return null;
  return BigInt(rounded);
}

function exactBps(value: number | null | undefined): bigint | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const scaled = value * 10_000;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded)) return null;
  if (Math.abs(scaled - rounded) > 1e-6) return null;
  return BigInt(rounded);
}

function microToUsd(micro: bigint): number {
  return Number(micro) / 1_000_000;
}

const INTEGER_BINDING_BY_CODE: Record<0 | 1 | 2 | 3, CapitalPolicyBinding | null> = {
  0: null,
  1: "per-position-pct",
  2: "min-ticket-floor",
  3: "static-ticket-ceiling",
};

const INTEGER_REFUSAL_FLOAT_CODE: Record<CapitalPolicyIntegerRefusalCode, string> = {
  "overhead-unknown": "overhead-unmeasured",
  "equity-invalid": "equity-unmeasured",
  "overhead-invalid": "overhead-unmeasured",
  "overhead-multiple-invalid": "overhead-multiple-invalid",
  "prep-slippage-invalid": "prep-slippage-invalid",
  "percentages-invalid": "percentages-invalid",
  "static-clamps-invalid": "static-clamps-unmeasured",
  "static-floor-invalid": "static-floor-invalid",
  "ceiling-below-floor": "ticket-below-overhead-floor",
  "deployed-below-ticket": "deployed-below-ticket",
};

function integerRefusalReason(code: CapitalPolicyIntegerRefusalCode): string {
  if (code === "ceiling-below-floor") {
    return "static ticket ceiling is below the derived overhead/static floor; raise the ceiling or lower the multiple";
  }
  if (code === "deployed-below-ticket") {
    return "deployed ceiling cannot fund one ticket";
  }
  if (code === "percentages-invalid") {
    return "capital policy is enabled but needs BOTH usable percentages (0 < pct <= 1)";
  }
  if (code === "prep-slippage-invalid") {
    return "capital policy needs a prep slippage fraction in [0, 1)";
  }
  return `capital policy refused by the integer kernel (${code})`;
}

interface ProjectedMoney {
  readonly equityMicro: bigint;
  readonly ceilingMicro: bigint;
  readonly fixedOverheadMicro: bigint;
  readonly staticFloorMicro: bigint;
}

interface ProjectedBps {
  readonly perPositionBps: bigint;
  readonly deployedBps: bigint;
  readonly overheadMultipleBps: bigint;
  readonly prepSlippageBps: bigint;
}

function projectMoneyOperands(
  input: CapitalPolicyInput,
  policy: CapitalPolicy,
): ProjectedMoney | null {
  const equityMicro = exactMicro(policy.equityUsd);
  const ceilingMicro = exactMicro(input.staticTicketCeilingUsd);
  const fixedOverheadMicro = exactMicro(policy.fixedOverheadUsd);
  const staticFloorMicro = exactMicro(nonNegativeFinite(input.staticMinTicketUsd) ?? 0);
  if (
    equityMicro === null ||
    ceilingMicro === null ||
    fixedOverheadMicro === null ||
    staticFloorMicro === null
  ) {
    return null;
  }
  return { equityMicro, ceilingMicro, fixedOverheadMicro, staticFloorMicro };
}

function projectBpsOperands(policy: CapitalPolicy): ProjectedBps | null {
  const perPositionBps = exactBps(policy.perPositionPct);
  const deployedBps = exactBps(policy.deployedPct);
  const overheadMultipleBps = exactBps(policy.overheadMultiple);
  const prepSlippageBps = exactBps(policy.prepSlippagePct);
  if (
    perPositionBps === null ||
    deployedBps === null ||
    overheadMultipleBps === null ||
    prepSlippageBps === null
  ) {
    return null;
  }
  return { perPositionBps, deployedBps, overheadMultipleBps, prepSlippageBps };
}

function projectedMaxPositions(value: number | null | undefined): bigint | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const floored = Math.floor(value);
  if (!Number.isSafeInteger(floored) || floored < 1) return null;
  return BigInt(floored);
}

/**
 * Float-edge projection of a DERIVED float policy onto the integer
 * micro-USD / basis-point kernel grid. Returns `null` when any operand is not
 * exactly representable on the grid — the caller then keeps the TypeScript
 * float result untouched.
 */
export function capitalPolicyIntegerInput(
  input: CapitalPolicyInput,
  policy: CapitalPolicy,
): CapitalPolicyIntegerInput | null {
  if (policy.status !== "derived") return null;
  const money = projectMoneyOperands(input, policy);
  if (money === null) return null;
  const bps = projectBpsOperands(policy);
  if (bps === null) return null;
  const staticMaxPositions = projectedMaxPositions(input.staticMaxPositions);
  if (staticMaxPositions === null) return null;
  return {
    enabled: policy.enabled,
    equityMicro: money.equityMicro,
    perPositionBps: bps.perPositionBps,
    deployedBps: bps.deployedBps,
    staticMaxPositions,
    staticCeilingMicro: money.ceilingMicro,
    fixedOverheadMicro: money.fixedOverheadMicro,
    overheadMultipleBps: bps.overheadMultipleBps,
    prepSlippageBps: bps.prepSlippageBps,
    overheadKnown: true,
    staticMinTicketFloorMicro: money.staticFloorMicro,
  };
}

/**
 * Integer-kernel result projected back to the `CapitalPolicy` contract with
 * the EXACT fail-closed refusal-code names and binding names the float path
 * uses (`status`, `binding`, `refusalCode`). Metadata fields come from the
 * already-validated float policy; money/count outputs come from the kernel.
 */
export function capitalPolicyFromInteger(
  basePolicy: CapitalPolicy,
  result: CapitalPolicyIntegerResult,
): CapitalPolicy {
  if (result.status === "off") return basePolicy;
  const meta = {
    enabled: basePolicy.enabled,
    equityUsd: basePolicy.equityUsd,
    perPositionPct: basePolicy.perPositionPct,
    deployedPct: basePolicy.deployedPct,
    overheadMultiple: basePolicy.overheadMultiple,
    fixedOverheadUsd: basePolicy.fixedOverheadUsd,
    prepSlippagePct: basePolicy.prepSlippagePct,
  };
  if (result.status === "refused") {
    const code = result.refusalCode ?? "deployed-below-ticket";
    return refusal(meta, INTEGER_REFUSAL_FLOAT_CODE[code], integerRefusalReason(code));
  }
  const binding: CapitalPolicyIntegerBinding | null = INTEGER_BINDING_BY_CODE[result.bindingCode];
  return {
    status: "derived",
    ...meta,
    ticketUsd: microToUsd(result.ticketMicro),
    deployedCeilingUsd: microToUsd(result.deployedCeilingMicro),
    maxPositions: Number(result.maxPositions),
    minTicketUsd: microToUsd(result.minTicketFloorMicro),
    binding,
    refusalCode: null,
    reason: null,
  };
}
