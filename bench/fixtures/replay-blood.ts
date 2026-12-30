import type { QuantizedPoolContext } from "../../engine/cycle/quantized-pool-context.js";
import { decidePool, type DecidePoolResult } from "../../ops/backtest/replay/decide-pool.js";
import { bloodReplayDecideGuards } from "../../ops/backtest/replay/decide-guards-blood.js";
import { ReplayKernelSession } from "../../ops/backtest/replay/kernel-batch.js";

/** Test helper: evaluate the pure replay decision core through the batched Blood seam. */
export async function decidePoolBlood(context: QuantizedPoolContext): Promise<DecidePoolResult> {
  const session = new ReplayKernelSession();
  return session.run((resolver) => decidePool(context, bloodReplayDecideGuards(resolver)));
}
