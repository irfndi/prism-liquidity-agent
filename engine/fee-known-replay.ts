/**
 * Frozen TypeScript replay projection of the retired `hasMeasuredFees`
 * predicate. The live path is Blood primary (`strategy-guards` `fee_known`
 * through `engine/blood-policy-kernels.ts` `feeKnownKernel`); this copy is
 * used for offline replay, fixture generation, parity cross-checks, tests and
 * synthetic/offline metric construction that does not pass a kernel verdict.
 */
export function measuredFeesReplay(provenance: string | null | undefined): boolean {
  return provenance === "datapi";
}

import type { PoolMetrics } from "./types.js";

/**
 * Read the kernel-provided `feesMeasured` verdict off metrics; synthetic or
 * legacy rows without the verdict fall back to the frozen replay projection.
 */
export function feesMeasuredOf(metrics: Pick<PoolMetrics, "provenance" | "feesMeasured">): boolean {
  return metrics.feesMeasured ?? measuredFeesReplay(metrics.provenance);
}
