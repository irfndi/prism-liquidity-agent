/**
 * Shadow-parity Blood client for the `rebalance-count-cap` family
 * (`native/blood/rebalance_count_cap_kernels.blood`).
 *
 * The TypeScript kernel (`engine/rebalance-count-cap.ts`) stays the
 * production decision maker: this wrapper projects its integer inputs onto
 * the kernel document and dispatches the verdict through
 * `runBloodKernelWithFallback`, which is opt-in behind
 * `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`. With neither flag
 * set, or when the worker is absent, times out or returns a malformed row, the
 * TypeScript verdict is returned unchanged — the wrapper never changes what a
 * caller decides today.
 *
 * The kernel owns the integer predicate exactly: `blocked` iff the action code
 * is REBALANCE, the cap is positive, and the lifetime count is at or above it.
 * EXIT (and every other action) is never blocked.
 */
import { z } from "zod";
import { runBloodKernelWithFallback, type BloodKernelWorker } from "./blood-kernels-worker.js";
import {
  rebalanceCountCapReason,
  rebalanceCountCapVerdict,
  type RebalanceCountCapInput,
  type RebalanceCountCapVerdict,
} from "./rebalance-count-cap.js";
import type { JsonValue } from "./types.js";

const FAMILY = "rebalance-count-cap";
const ROW_NAME = "rebalance-count-cap";

interface RebalanceCountCapKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
  readonly warn?: ((line: string) => void) | undefined;
}

const rowSchema = z.object({
  name: z.string(),
  blocked: z.boolean(),
  action_code: z.number().int(),
  rebalance_count: z.number().int(),
  max_rebalances: z.number().int(),
});

/**
 * Response schema bound to the projected inputs: the kernel echoes the action
 * code and both integer inputs, so a response for a different projection is
 * malformed (falls back, never mislabelled as a mismatch). The verdict is
 * rebuilt from the fallback's audit fields plus the kernel's `blocked` bit, so
 * the shadow comparison compares the whole verdict object — only `blocked` can
 * disagree.
 */
function verdictSchemaFor(fallback: RebalanceCountCapVerdict): z.ZodType<RebalanceCountCapVerdict> {
  return z
    .array(rowSchema)
    .length(1)
    .transform((rows): RebalanceCountCapVerdict => {
      const row = rows[0];
      if (row === undefined || row.name !== ROW_NAME) {
        throw new Error("Blood rebalance-count-cap response has no matching row");
      }
      if (
        row.action_code !== fallback.actionCode ||
        row.rebalance_count !== fallback.rebalanceCount ||
        row.max_rebalances !== fallback.maxRebalances
      ) {
        throw new Error("Blood rebalance-count-cap echoed different integer inputs");
      }
      return {
        blocked: row.blocked,
        actionCode: fallback.actionCode,
        rebalanceCount: fallback.rebalanceCount,
        maxRebalances: fallback.maxRebalances,
        reason: row.blocked
          ? rebalanceCountCapReason(fallback.rebalanceCount, fallback.maxRebalances)
          : null,
      };
    });
}

/**
 * Decide one lifetime rebalance-cap verdict through the shared shadow/fallback
 * dispatch. The returned verdict comes from the kernel when it is enabled and
 * healthy, and from the TypeScript kernel otherwise.
 */
export async function evaluateRebalanceCountCapKernel(
  input: RebalanceCountCapInput,
  deps: RebalanceCountCapKernelDeps = {},
): Promise<RebalanceCountCapVerdict> {
  const fallback = rebalanceCountCapVerdict(input);
  const args: JsonValue = {
    cases: [
      {
        name: ROW_NAME,
        action_code: fallback.actionCode,
        rebalance_count: fallback.rebalanceCount,
        max_rebalances: fallback.maxRebalances,
        expected_blocked: fallback.blocked,
      },
    ],
  };
  return runBloodKernelWithFallback<RebalanceCountCapVerdict>({
    family: FAMILY,
    args,
    schema: verdictSchemaFor(fallback),
    fallback: () => fallback,
    worker: deps.worker,
    env: deps.env,
    pool: deps.pool,
    warn: deps.warn,
  });
}
