/**
 * Frozen TypeScript replay oracle for the retired `ticket-sizing`
 * `entry_cap_micro` / `lane_cap_micro` outputs and the `policy-guards`
 * `active_depth_cap_cents` cap.
 *
 * The live path is Blood primary (`engine/blood-entry-kernels.ts`
 * `maxEntrySizeUsdKernel` / `laneMaxSizeUsdKernel` and
 * `engine/blood-policy-gates.ts` `activeDepthCapUsdKernel`); these copies are
 * kept for offline replay, fixture generation, parity cross-checks and tests.
 */
import { microUsdToUsd, usdToMicroUsdScaled } from "./fixed-usd.js";

const ENTRY_SIZE_CAP_USD = 500;
const ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION = 0.15;

function nonNegativeFinite(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) && value >= 0 ? value : 0;
}

function pctTermMicroUsd(equityUsd: number, pct: number): bigint | null {
  if (!(pct > 0) || !(equityUsd > 0)) return null;
  return usdToMicroUsdScaled(equityUsd, pct);
}

// oxlint-disable-next-line complexity -- frozen replay projection with input validation.
export function activeBandDepthCapUsd(
  activeBandDepthUsd: number | null | undefined,
  entrySizeActiveBinDepthFraction?: number | null,
): number | null {
  if (
    activeBandDepthUsd === undefined ||
    activeBandDepthUsd === null ||
    !Number.isFinite(activeBandDepthUsd) ||
    activeBandDepthUsd <= 0
  ) {
    return null;
  }
  const fraction =
    entrySizeActiveBinDepthFraction === undefined || entrySizeActiveBinDepthFraction === null
      ? ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION
      : Number.isFinite(entrySizeActiveBinDepthFraction) && entrySizeActiveBinDepthFraction > 0
        ? entrySizeActiveBinDepthFraction
        : 0;
  if (!(fraction > 0)) return null;
  const cap = activeBandDepthUsd * fraction;
  return Number.isFinite(cap) && cap > 0 ? cap : null;
}

export function dynamicMaxEntrySizeUsd(input: {
  readonly equityUsd: number | null | undefined;
  readonly maxEntrySizeUsd: number;
  readonly maxEntrySizePct?: number | null | undefined;
}): number {
  const staticMax =
    Number.isFinite(input.maxEntrySizeUsd) && input.maxEntrySizeUsd > 0
      ? input.maxEntrySizeUsd
      : ENTRY_SIZE_CAP_USD;
  const pct = nonNegativeFinite(input.maxEntrySizePct);
  const equity = nonNegativeFinite(input.equityUsd);
  const dynamicMaxMicro = pctTermMicroUsd(equity, pct);
  if (dynamicMaxMicro === null) return staticMax;
  return Math.min(staticMax, microUsdToUsd(dynamicMaxMicro));
}

export function dynamicLaneMaxUsd(input: {
  readonly equityUsd: number | null | undefined;
  readonly staticUsd: number | null | undefined;
  readonly pct?: number | null | undefined;
}): number {
  const staticUsd = nonNegativeFinite(input.staticUsd);
  const pct = nonNegativeFinite(input.pct);
  const equity = nonNegativeFinite(input.equityUsd);
  const scaledMicro = pctTermMicroUsd(equity, pct);
  if (scaledMicro === null) return staticUsd;
  return Math.min(staticUsd, microUsdToUsd(scaledMicro));
}
