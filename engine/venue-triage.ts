/**
 * Pure read-only pool triage report (milestone M1 of
 * docs/plan/2026-12-15-multi-venue-expansion.md).
 *
 * Takes one normalized `VenuePoolSnapshot` and states, in plain terms, what
 * kind of LP it is, which safety/measurement facts are missing, and which
 * venue mechanics the engine must not assume. It never invents values: any
 * unknown field stays null and adds an explicit warning.
 */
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
  readonly warnings: ReadonlyArray<string>;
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
  if (liquidity.sqrtPriceX64 === null) {
    return ["tick pool sqrt price missing — mark unavailable"];
  }
  return parseAtomicOrNull(liquidity.sqrtPriceX64) === null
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
  const warnings = [
    ...new Set([
      ...snapshot.warnings,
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
    warnings,
  };
}
