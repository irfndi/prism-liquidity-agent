/**
 * Pure read-only pool triage report.
 *
 * Takes one normalized `VenuePoolSnapshot` and states, in plain terms, what
 * kind of LP it is, which safety/measurement facts are missing, and which
 * venue mechanics the engine must not assume. It never invents values: any
 * unknown field stays null and adds an explicit warning.
 */
import { spacingBpsForKind, supportsNativeLimitOrders, type PoolKind } from "./pool-kind.js";
import type { VenueCapabilities, VenueId } from "./venue.js";
import { venueById } from "./venue.js";
import type {
  VenueLiquidityState,
  VenuePoolSafety,
  VenuePoolSnapshot,
  VenuePoolToken,
} from "./venue-model.js";
import { parseAtomicOrNull } from "./venue-model.js";

export interface VenueTriageReport {
  readonly venue: VenueId;
  readonly venueLabel: string;
  readonly poolAddress: string;
  readonly programId: string;
  readonly mechanics: {
    readonly pricingModel: VenueCapabilities["pricingModel"];
    readonly positionModel: VenueCapabilities["positionModel"];
    readonly feeAccounting: VenueCapabilities["feeAccounting"];
    readonly ranged: boolean;
    readonly atomicRebalance: boolean;
    readonly supportsLockOrVesting: boolean;
    readonly hasBinUtilization: boolean;
    readonly safetySource: VenueCapabilities["safetySource"];
  };
  readonly statsSource: VenuePoolSnapshot["statsSource"];
  readonly liquidityKind: VenueLiquidityState["kind"];
  /** True only when every safety field the engine's DLMM-style prefilter needs is present. */
  readonly safetyMetadataComplete: boolean;
  /** Native in-pool limit orders supported by this venue (DLMM Pro only today). */
  readonly supportsNativeLimitOrders: boolean;
  readonly tickSpacing: number | null;
  /** Spacing normalized to bps (binStep/tickSpacing semantics from pool-kind). */
  readonly spacingBps: number | null;
  /** Scheduled-fee time-weighted average over the hold horizon (DLMM Pro only). */
  readonly scheduledFeeAveragePct: number | null;
  readonly scheduledFeeHoldHorizonHours: number | null;
  /** Fail-closed ENTER eligibility (activation + circuit breaker), when modeled. */
  readonly poolEnterEligible: boolean | null;
  readonly warnings: ReadonlyArray<string>;
}

function poolKindForVenue(venue: VenueId): PoolKind {
  switch (venue) {
    case "meteora-dlmm":
      return "dlmm";
    case "meteora-dlmm-pro":
      return "dlmm_pro";
    case "orca-whirlpool":
      return "orca_whirlpool";
    case "raydium-clmm":
      return "raydium_clmm";
    case "raydium-amm-v4":
    case "raydium-cpmm":
    case "meteora-damm-v2":
      return "cpmm";
    case "robinhood-evm":
      return "uniswap_v3";
  }
}

function safetyFieldMissing(safety: VenuePoolSafety): boolean {
  return (
    safety.blacklisted === null ||
    safety.verifiedX === null ||
    safety.verifiedY === null ||
    safety.freezeDisabledX === null ||
    safety.freezeDisabledY === null
  );
}

function binsWarnings(liquidity: Extract<VenueLiquidityState, { kind: "bins" }>): string[] {
  return liquidity.reservesKnown ? [] : ["bin reserves were not fetched — bin metrics unknown"];
}

function tickWarnings(liquidity: Extract<VenueLiquidityState, { kind: "ticks" }>): string[] {
  const sqrtPrice = liquidity.sqrtPriceX96 ?? liquidity.sqrtPriceX64;
  if (sqrtPrice === null || sqrtPrice === undefined) {
    return ["tick pool sqrt price missing — mark unavailable"];
  }
  return parseAtomicOrNull(sqrtPrice) === null
    ? ["tick pool sqrt price is not a valid integer string — mark unavailable"]
    : [];
}

function constantProductWarnings(
  liquidity: Extract<VenueLiquidityState, { kind: "constant-product" }>,
): string[] {
  const warnings: string[] = [];
  if (
    parseAtomicOrNull(liquidity.reserveXAtomic) === null ||
    parseAtomicOrNull(liquidity.reserveYAtomic) === null
  ) {
    warnings.push("constant-product reserves missing or malformed — mark unavailable");
  }
  const lpSupply = parseAtomicOrNull(liquidity.lpSupplyAtomic);
  if (lpSupply === null || lpSupply <= 0n) {
    warnings.push("LP supply missing or non-positive — position share unavailable");
  }
  if (liquidity.locked === true) {
    warnings.push("pool reports locked state — verify withdrawability");
  }
  return warnings;
}

function liquidityWarnings(liquidity: VenueLiquidityState): string[] {
  if (liquidity.kind === "unknown") {
    return [`liquidity state unknown: ${liquidity.reason}`];
  }
  if (liquidity.kind === "bins") return binsWarnings(liquidity);
  if (liquidity.kind === "ticks") return tickWarnings(liquidity);
  return constantProductWarnings(liquidity);
}

function adverseSafetyFlagWarnings(safety: VenuePoolSafety): string[] {
  const warnings: string[] = [];
  if (safety.blacklisted === true) {
    warnings.push("venue data reports is_blacklisted=true — pool must not be admitted");
  }
  if (safety.verifiedX === false) {
    warnings.push("token X reports is_verified=false — not verified");
  }
  if (safety.verifiedY === false) {
    warnings.push("token Y reports is_verified=false — not verified");
  }
  if (safety.freezeDisabledX === false) {
    warnings.push("token X reports freeze_authority_disabled=false — freeze authority enabled");
  }
  if (safety.freezeDisabledY === false) {
    warnings.push("token Y reports freeze_authority_disabled=false — freeze authority enabled");
  }
  return warnings;
}

function safetyWarnings(snapshot: VenuePoolSnapshot, capabilities: VenueCapabilities): string[] {
  const warnings = adverseSafetyFlagWarnings(snapshot.safety);
  const safetyMissing = safetyFieldMissing(snapshot.safety);
  if (capabilities.safetySource !== "meteora-datapi" && safetyMissing) {
    warnings.push(
      "safety metadata incomplete for this venue — missing blacklist/verified/freeze fields; run the full on-chain + token-risk screen",
    );
  }
  if (snapshot.safety.hasWarning === true) {
    warnings.push("venue API flags this pool with a warning");
  }
  if (capabilities.safetySource !== "meteora-datapi" && snapshot.statsSource !== "unknown") {
    warnings.push(
      "non-Meteora stats provenance is not the engine's measured-fee trust tag; do not treat it as datapi",
    );
  }
  if (snapshot.statsSource === "unknown") {
    warnings.push("stats provenance unknown — fees/TVL/volume cannot drive gates");
  }
  return warnings;
}

function mechanicsWarnings(capabilities: VenueCapabilities): string[] {
  const warnings: string[] = [];
  if (capabilities.feeAccounting === "embedded-in-lp") {
    warnings.push(
      "fees are embedded in LP token redemption value — do not credit separate fee claims or base accrual on top",
    );
  }
  if (capabilities.supportsLockOrVesting) {
    warnings.push(
      "venue can carry locked/vesting liquidity — read the position's current lock state before relying on exit",
    );
  }
  if (!capabilities.ranged) {
    warnings.push("full-range venue — no range selection, out-of-range tracking, or rebalance");
  }
  if (capabilities.ranged && !capabilities.atomicRebalance) {
    warnings.push(
      "no atomic rebalance — close+reopen changes position identity and pays rent again",
    );
  }
  return warnings;
}

function tokenWarnings(token: VenuePoolToken): string[] {
  const warnings: string[] = [];
  if (token.decimals === null) {
    warnings.push("token decimals unknown — atomic-to-USD valuation unavailable");
  }
  if (token.priceUsd === null) {
    warnings.push("token USD price missing — valuation unavailable");
  }
  return warnings;
}

function activationWarnings(
  details: NonNullable<VenuePoolSnapshot["dlmmPro"]>,
  observedAt: number,
): string[] {
  if (details.isActive === null) {
    return ["DLMM Pro activation status unknown — deposits fail closed"];
  }
  if (!details.isActive) {
    return ["DLMM Pro pool is not active/activated — deposits fail closed"];
  }
  const activationTimeMs = details.activationTimeMs;
  if (activationTimeMs === null) {
    // The live payload exposes `pool_config.is_activated` + `created_at`; the
    // parser anchors an activated pool at creation, so a null timestamp means
    // activation cannot be proven and ENTER fails closed.
    return ["DLMM Pro activation time unknown — deposits fail closed"];
  }
  if (
    !Number.isFinite(activationTimeMs) ||
    Math.abs(activationTimeMs) > 8.64e15 ||
    Number.isNaN(new Date(activationTimeMs).getTime())
  ) {
    return ["DLMM Pro activation time invalid or out of range — deposits fail closed"];
  }
  if (observedAt < activationTimeMs) {
    return [
      `DLMM Pro pool activates at ${new Date(activationTimeMs).toISOString()} — deposits blocked until then`,
    ];
  }
  return [];
}

function breakerWarnings(details: NonNullable<VenuePoolSnapshot["dlmmPro"]>): string[] {
  if (details.circuitBreakerTripped === null || details.actionsDisabled === null) {
    return ["DLMM Pro circuit-breaker/action-disabled status unknown — ENTER fails closed"];
  }
  if (details.circuitBreakerTripped || details.actionsDisabled) {
    return [
      "DLMM Pro circuit breaker tripped or actions disabled — deposits blocked (capital protection)",
    ];
  }
  return [];
}

function feeScheduleWarnings(details: NonNullable<VenuePoolSnapshot["dlmmPro"]>): string[] {
  if (details.feeSchedule === null) {
    return ["DLMM Pro scheduled fee schedule missing — expected fee over the hold horizon unknown"];
  }
  if (details.expectedAverageFeePct === null) {
    return [
      "DLMM Pro scheduled-fee average over the hold horizon unknown (activation time missing) — ENTER fails closed",
    ];
  }
  if (details.feeSchedule.mode === "fixed") return [];
  const feePctNow = details.feePctNow;
  // Compare the fee at evaluation time (not the original cliff): once the
  // schedule has decayed to its floor, feePctNow equals the average and no
  // cliff warning is warranted.
  if (feePctNow === null || feePctNow <= details.expectedAverageFeePct + 1e-9) {
    return [];
  }
  const horizonHours = details.holdHorizonMs / 3_600_000;
  return [
    `DLMM Pro scheduled fee is a cliff: ${feePctNow.toFixed(4)}% now vs ` +
      `${details.expectedAverageFeePct.toFixed(4)}% average over the ${horizonHours.toFixed(1)}h hold horizon`,
  ];
}

function dlmmProWarnings(snapshot: VenuePoolSnapshot): string[] {
  if (snapshot.venue !== "meteora-dlmm-pro") return [];
  const details = snapshot.dlmmPro;
  if (details === undefined) {
    return ["DLMM Pro scheduled-fee/activation/circuit-breaker state missing — ENTER fails closed"];
  }
  const warnings = [
    ...activationWarnings(details, snapshot.observedAt),
    ...breakerWarnings(details),
    ...feeScheduleWarnings(details),
  ];
  if (!details.poolEnterEligibility.eligible) {
    const reasons =
      details.poolEnterEligibility.reasons.length > 0
        ? details.poolEnterEligibility.reasons.join("; ")
        : "eligibility not confirmed";
    warnings.push(`DLMM Pro ENTER blocked: ${reasons}`);
  }
  return warnings;
}

function marketDataWarnings(snapshot: VenuePoolSnapshot): string[] {
  const warnings: string[] = [];
  if (snapshot.tvlUsd === null) warnings.push("TVL missing — liquidity gate unmeasurable");
  if (snapshot.fees24hUsd === null) warnings.push("24h fees missing — fee gates unmeasurable");
  if (snapshot.volume24hUsd === null) {
    warnings.push("24h volume missing — volume authenticity unmeasurable");
  }
  if (snapshot.feeRatePpm === null) warnings.push("fee tier missing");
  return warnings;
}

/** Build the read-only triage report from one normalized snapshot. */
export function buildVenueTriageReport(snapshot: VenuePoolSnapshot): VenueTriageReport {
  const capabilities = venueById(snapshot.venue);
  const kind = poolKindForVenue(snapshot.venue);
  const tickSpacing =
    snapshot.liquidity.kind === "ticks"
      ? snapshot.liquidity.tickSpacing
      : (snapshot.dlmmPro?.tickSpacing ?? null);
  const spacingBps = tickSpacing === null ? null : spacingBpsForKind(kind, tickSpacing);
  const dlmmPro = snapshot.dlmmPro;
  const warnings = [
    ...new Set([
      ...snapshot.warnings,
      ...dlmmProWarnings(snapshot),
      ...safetyWarnings(snapshot, capabilities),
      ...mechanicsWarnings(capabilities),
      ...tokenWarnings(snapshot.tokenX),
      ...tokenWarnings(snapshot.tokenY),
      ...marketDataWarnings(snapshot),
      ...liquidityWarnings(snapshot.liquidity),
    ]),
  ];

  return {
    venue: snapshot.venue,
    venueLabel: capabilities.label,
    poolAddress: snapshot.poolAddress,
    programId: snapshot.programId,
    mechanics: {
      pricingModel: capabilities.pricingModel,
      positionModel: capabilities.positionModel,
      feeAccounting: capabilities.feeAccounting,
      ranged: capabilities.ranged,
      atomicRebalance: capabilities.atomicRebalance,
      supportsLockOrVesting: capabilities.supportsLockOrVesting,
      hasBinUtilization: capabilities.hasBinUtilization,
      safetySource: capabilities.safetySource,
    },
    statsSource: snapshot.statsSource,
    liquidityKind: snapshot.liquidity.kind,
    safetyMetadataComplete: !safetyFieldMissing(snapshot.safety),
    supportsNativeLimitOrders: supportsNativeLimitOrders(kind),
    tickSpacing,
    spacingBps,
    scheduledFeeAveragePct: dlmmPro?.expectedAverageFeePct ?? null,
    scheduledFeeHoldHorizonHours:
      dlmmPro !== undefined && dlmmPro.holdHorizonMs > 0 ? dlmmPro.holdHorizonMs / 3_600_000 : null,
    poolEnterEligible: dlmmPro === undefined ? null : dlmmPro.poolEnterEligibility.eligible,
    warnings,
  };
}
