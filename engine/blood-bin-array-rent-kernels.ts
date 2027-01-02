/**
 * Shadow-parity Blood client for the `bin-array-rent` entry gate family
 * (`native/blood/bin_array_rent_kernels.blood`).
 *
 * The TypeScript decision (`engine/entry-bin-array-rent.ts`) stays the
 * production decision maker: this wrapper projects its integer count onto the
 * kernel document and dispatches the verdict through
 * `runBloodKernelWithFallback`, which is opt-in behind
 * `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`. With neither flag
 * set, or when the worker is absent, times out or returns a malformed row, the
 * TypeScript verdict is returned unchanged — the wrapper never changes what a
 * caller decides today.
 *
 * The kernel owns the integer arithmetic exactly: one DLMM bin-array account
 * costs `DLMM_BIN_ARRAY_RENT_LAMPORTS` (71,437,440) of non-refundable rent and
 * the ENTER aborts iff the gate is enabled and the confirmed new-array count
 * is positive.
 */
import { z } from "zod";
import { runBloodKernelWithFallback, type BloodKernelWorker } from "./blood-kernels-worker.js";
import {
  DLMM_BIN_ARRAY_RENT_LAMPORTS,
  newBinArrayRentDecision,
  type NewBinArrayRentDecision,
} from "./entry-bin-array-rent.js";
import type { JsonValue } from "./types.js";

const FAMILY = "bin-array-rent";
const ROW_NAME = "bin-array-rent";

interface BinArrayRentKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
  readonly warn?: ((line: string) => void) | undefined;
}

interface BinArrayRentKernelVerdict {
  readonly abort: boolean;
  readonly rentLamports: number;
}

const verdictSchema = z
  .array(
    z.object({
      name: z.string(),
      abort: z.boolean(),
      rent_lamports: z.number().int(),
    }),
  )
  .length(1)
  .transform((rows): BinArrayRentKernelVerdict => {
    const row = rows[0];
    if (row === undefined || row.name !== ROW_NAME) {
      throw new Error("Blood bin-array-rent response has no matching row");
    }
    if (row.abort !== row.rent_lamports > 0) {
      throw new Error("Blood bin-array-rent returned an inconsistent abort/rent pair");
    }
    return { abort: row.abort, rentLamports: row.rent_lamports };
  });

/**
 * Decide one ENTER's new-bin-array rent abort through the shared
 * shadow/fallback dispatch. The returned verdict comes from the kernel when it
 * is enabled and healthy, and from the TypeScript decision otherwise.
 */
export async function evaluateNewBinArrayRentKernel(
  input: { readonly enabled: boolean; readonly newBinArrayCount: number },
  deps: BinArrayRentKernelDeps = {},
): Promise<BinArrayRentKernelVerdict> {
  const decision: NewBinArrayRentDecision = newBinArrayRentDecision({
    enabled: input.enabled,
    newBinArrayCount: input.newBinArrayCount,
    solPriceUsd: null,
  });
  const args: JsonValue = {
    cases: [
      {
        name: ROW_NAME,
        enabled: input.enabled,
        new_bin_array_count: decision.newBinArrayCount,
        expected_abort: false,
        expected_rent_lamports: 0,
      },
    ],
  };
  return runBloodKernelWithFallback<BinArrayRentKernelVerdict>({
    family: FAMILY,
    args,
    schema: verdictSchema,
    fallback: () => ({
      abort: decision.abort,
      rentLamports: decision.newBinArrayCount * DLMM_BIN_ARRAY_RENT_LAMPORTS,
    }),
    worker: deps.worker,
    env: deps.env,
    pool: deps.pool,
    warn: deps.warn,
  });
}
