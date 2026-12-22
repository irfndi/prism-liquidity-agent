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
 * Pure and kernelisable: no imports, no I/O, no Effect, arithmetic in one
 * place, so a Lean/TLA+ twin can pin monotonicity (`equity` up never lowers
 * `ticket` or `deployedCeiling`) without re-deriving the formula.
 *
 * Degenerate inputs fail closed LOUDLY. Zero or negative equity, an unmeasured
 * overhead component, or a ticket the static ceiling holds below the overhead
 * floor all produce `status: "refused"` with a reason — never a tiny trade.
 */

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
  readonly equityUsd: number | null;
  readonly perPositionPct: number | null;
  readonly deployedPct: number | null;
  readonly overheadMultiple: number | null;
}): CapitalPolicy {
  return {
    status: "off",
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
  readonly equityUsd: number | null;
  readonly perPositionPct: number | null;
  readonly deployedPct: number | null;
  readonly overheadMultiple: number;
}

function resolvePolicyBase(input: CapitalPolicyInput): PolicyBase {
  return {
    equityUsd: positiveFinite(input.equityUsd) ? input.equityUsd : null,
    perPositionPct: positiveFinite(input.perPositionPct) ? input.perPositionPct : null,
    deployedPct: positiveFinite(input.deployedPct) ? input.deployedPct : null,
    overheadMultiple: positiveFinite(input.overheadMultiple)
      ? input.overheadMultiple
      : DEFAULT_CAPITAL_OVERHEAD_MULTIPLE,
  };
}

function partialPercentagesRefusal(input: CapitalPolicyInput, base: PolicyBase): CapitalPolicy {
  return refusal(
    {
      ...base,
      fixedOverheadUsd: resolveFixedOverheadUsd(input.overhead),
      prepSlippagePct: nonNegativeFinite(input.overhead?.prepSlippagePct),
    },
    "partial-percentages",
    "capital policy needs both per-position and deployed percentages, got " +
      `perPositionPct=${String(input.perPositionPct)} deployedPct=${String(input.deployedPct)}`,
  );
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

  // Both knobs unset is the documented "policy off" state, not a misconfig:
  // it must reproduce today's static behavior exactly.
  if (base.perPositionPct === null && base.deployedPct === null) return offPolicy(base);
  if (base.perPositionPct === null || base.deployedPct === null) {
    return partialPercentagesRefusal(input, base);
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

/** The refusal / off / no-op guards, or null when the derived path applies. */
function capitalGateGuards(input: {
  readonly policy: CapitalPolicy;
  readonly requestedSizeUsd: number;
}): CapitalPolicyGateVerdict | null {
  const { policy } = input;
  if (policy.status === "off")
    return { kind: "allow", sizeUsd: input.requestedSizeUsd, cappedBy: "none" };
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

function deploymentHeadroomVerdict(
  policy: CapitalPolicy,
  existingExposureUsd: number,
  minTicketUsd: number,
): CapitalPolicyGateVerdict | null {
  const ceilingUsd = policy.deployedCeilingUsd ?? 0;
  const headroomUsd = ceilingUsd - Math.max(0, existingExposureUsd);
  if (headroomUsd >= minTicketUsd) return null;
  return policySkip(
    "capital-policy-deployment-ceiling",
    `[capital-policy] deployment ceiling reached — $${Math.max(0, headroomUsd).toFixed(2)} of ` +
      `$${ceilingUsd.toFixed(2)} headroom cannot fund the $${minTicketUsd.toFixed(2)} minimum ticket ` +
      `(open exposure $${Math.max(0, existingExposureUsd).toFixed(2)})`,
  );
}

function cappedSizeVerdict(input: {
  readonly requestedSizeUsd: number;
  readonly ticketUsd: number;
  readonly headroomUsd: number;
  readonly minTicketUsd: number;
}): CapitalPolicyGateVerdict {
  const ticketCapped = Math.min(input.requestedSizeUsd, input.ticketUsd);
  const sizeUsd = Math.min(ticketCapped, input.headroomUsd);
  if (sizeUsd < input.minTicketUsd) {
    return policySkip(
      "capital-policy-deployment-ceiling",
      `[capital-policy] request $${input.requestedSizeUsd.toFixed(2)} leaves ` +
        `$${sizeUsd.toFixed(2)} below the $${input.minTicketUsd.toFixed(2)} minimum ticket after ` +
        "the deployment-ceiling clamp",
    );
  }
  if (ticketCapped < input.requestedSizeUsd) return { kind: "allow", sizeUsd, cappedBy: "ticket" };
  if (sizeUsd < ticketCapped) return { kind: "allow", sizeUsd, cappedBy: "deployment-headroom" };
  return { kind: "allow", sizeUsd, cappedBy: "none" };
}

/**
 * Final-size gate for EVERY ENTER lane, applied after proposal adjustments.
 *
 * Three things the derived policy must do to a finalized request, none of which
 * a per-lane check can be trusted to do consistently:
 *
 *  - a REFUSED policy blocks new entries. Falling back to the static limits on
 *    degenerate input is exactly the "tiny trade on unmeasured capital" case
 *    the refusal exists to prevent, and logging a refusal while still trading
 *    is not fail-closed. EXITs never pass through this gate.
 *  - the derived ticket is a CEILING, so launch / hot-window / idle-redeploy
 *    sizes are clamped by it too — not only the conservative lane that already
 *    consumes the ticket formula.
 *  - the deployment ceiling is measured against EXISTING exposure, not just the
 *    derived count. Retained marks can already be at or over the ceiling, and a
 *    count-only check would happily add another ticket on top.
 *
 * `"off"` is a no-op: the static limits keep governing, untouched.
 */
export function evaluateCapitalPolicyGate(input: {
  readonly policy: CapitalPolicy;
  readonly requestedSizeUsd: number;
  readonly existingExposureUsd: number;
}): CapitalPolicyGateVerdict {
  const guard = capitalGateGuards(input);
  if (guard !== null) return guard;
  const minTicketUsd = input.policy.minTicketUsd ?? 0;
  const headroomVerdict = deploymentHeadroomVerdict(
    input.policy,
    input.existingExposureUsd,
    minTicketUsd,
  );
  if (headroomVerdict !== null) return headroomVerdict;
  return cappedSizeVerdict({
    requestedSizeUsd: input.requestedSizeUsd,
    ticketUsd: input.policy.ticketUsd ?? 0,
    headroomUsd: (input.policy.deployedCeilingUsd ?? 0) - Math.max(0, input.existingExposureUsd),
    minTicketUsd,
  });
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
      "[capital-policy] off — no capital percentages configured, " +
      "static MAX_ENTRY_SIZE_USD x MAX_OPEN_POSITIONS applies"
    );
  }
  if (policy.status === "refused") {
    return `[capital-policy] refused (${policy.refusalCode ?? "unknown"}) — ${policy.reason ?? "no reason recorded"}`;
  }
  return formatDerivedAuditRow(policy);
}
