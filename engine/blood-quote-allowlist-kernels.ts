/**
 * Shadow-parity Blood client for the `quote-allowlist` entry gate kernel family
 * (`native/blood/quote_allowlist_kernels.blood`).
 *
 * `evaluateQuoteAllowlist` (`engine/quote-allowlist.ts`) stays the production
 * decision maker: this wrapper resolves the configured allowlist (absent = the
 * built-in default majors, empty = the gate is off) and dispatches the
 * fail-closed mint-set verdict through `runBloodKernelWithFallback`, which is
 * opt-in behind `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`. With
 * neither flag set, or when the worker is absent, times out or returns a
 * malformed row, the TypeScript verdict is returned unchanged.
 */
import { z } from "zod";
import { runBloodKernelWithFallback, type BloodKernelWorker } from "./blood-kernels-worker.js";
import {
  DEFAULT_ALLOWED_QUOTE_MINTS,
  evaluateQuoteAllowlist,
  type QuoteAllowlistInput,
} from "./quote-allowlist.js";
import type { JsonValue } from "./types.js";

const FAMILY = "quote-allowlist";
const ROW_NAME = "quote-allowlist";

export interface QuoteAllowlistKernelDecision {
  readonly allowed: boolean;
}

export interface QuoteAllowlistKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
  readonly warn?: ((line: string) => void) | undefined;
}

const decisionSchema = z
  .array(
    z.object({
      name: z.string(),
      allowed: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows): QuoteAllowlistKernelDecision => {
    const row = rows[0];
    if (row === undefined || row.name !== ROW_NAME) {
      throw new Error("Blood quote-allowlist response has no matching row");
    }
    return { allowed: row.allowed };
  });

function resolvedAllowlist(input: QuoteAllowlistInput): ReadonlyArray<string> {
  if (input.allowedQuoteMints === undefined) return DEFAULT_ALLOWED_QUOTE_MINTS;
  return [...input.allowedQuoteMints];
}

/**
 * Evaluate the `[quote-allowlist]` gate through the shared shadow/fallback
 * dispatch. The returned verdict comes from the `quote-allowlist` kernel when
 * it is enabled and healthy, and from `evaluateQuoteAllowlist` otherwise.
 */
export async function evaluateQuoteAllowlistKernel(
  input: QuoteAllowlistInput,
  deps: QuoteAllowlistKernelDeps = {},
): Promise<QuoteAllowlistKernelDecision> {
  const decision: QuoteAllowlistKernelDecision = {
    allowed: evaluateQuoteAllowlist(input).allowed,
  };
  const args: JsonValue = {
    cases: [
      {
        name: ROW_NAME,
        token_x: input.tokenX,
        token_y: input.tokenY,
        allowed_quote_mints: [...resolvedAllowlist(input)],
      },
    ],
  };
  return runBloodKernelWithFallback<QuoteAllowlistKernelDecision>({
    family: FAMILY,
    args,
    schema: decisionSchema,
    fallback: () => decision,
    worker: deps.worker,
    env: deps.env,
    pool: deps.pool,
    warn: deps.warn,
  });
}
