/**
 * Blood-primary `fee-il` EXIT dispatch for the live and launch paths.
 *
 * Both helpers read the quantized integer model (`PoolMetrics.feeIlModel` /
 * `QuantizedPoolFacts.feeIlModel`) and apply the gate's failure policy: an
 * unavailable kernel or a missing legacy model fails SAFE (no exit), while a
 * present-but-out-of-domain model fires the exit (exit sovereignty — see
 * `engine/blood-fee-il-kernels.ts`).
 */
import type { PoolMetrics } from "../types.js";
import {
  evaluateFeeIlExitKernel,
  evaluateFeeIlExitKernelVerdict,
  type FeeIlExitKernelVerdict,
} from "../blood-fee-il-kernels.js";
import { feeIlExitGateFlags } from "./decide-pool.js";
import type { QuantizedPoolContext } from "./quantized-pool-context.js";

/** Live `[fee-il]` EXIT verdict for one quantized position context. Carries
 *  the domain-rejection provenance so the audit reason cannot claim a
 *  below-floor ratio when the kernel fired protectively off-grid. */
export function evaluateLiveFeeIlExit(
  context: QuantizedPoolContext,
): Promise<FeeIlExitKernelVerdict> {
  const flags = feeIlExitGateFlags(context);
  return evaluateFeeIlExitKernelVerdict({
    model: context.pool.feeIlModel,
    feesMeasured: flags.feesMeasured,
    mature: flags.mature,
    binUtilizationKnown: flags.binUtilizationKnown,
    ilProtectionEnabled: context.policy.ilProtectionEnabled,
    minFeeIlRatioPpb: 0n,
    candidateThresholdPpb: 0n,
    label: context.pool.address,
  });
}

/** Launch-lane fee/IL rule: mature by construction (timebox owns the
 *  downside), gated on fresh measured datapi fees. */
export function evaluateLaunchFeeIlExit(
  metrics: PoolMetrics,
  feesMeasured: boolean,
): Promise<boolean> {
  return evaluateFeeIlExitKernel({
    model: metrics.feeIlModel,
    feesMeasured,
    mature: true,
    binUtilizationKnown: metrics.binUtilizationKnown,
    ilProtectionEnabled: true,
    minFeeIlRatioPpb: 0n,
    candidateThresholdPpb: 0n,
    label: metrics.pool.address,
  });
}
