/**
 * Blood-primary dispatch for the `copy-signal` kernel family
 * (`blizz_verdict_disqualifies`, `blizz_boost_included` and
 * `copy_signal_v2_follower_action`).
 *
 * All three policy predicates dispatch through the shared primary batch path
 * (`runBloodKernelBatchPrimary`) regardless of the opt-in worker/shadow flags
 * and carry no TypeScript twin on the live paths. Envelope parsing, Ed25519
 * signature verification, feed health, expiry/replay guards, confidence,
 * weight clamping and the float `effectiveCapUsd` sizing stay TypeScript.
 *
 * Failure policy per gate:
 *  - `blizz_verdict_disqualifies` — fail OPEN (`false`): an unavailable kernel
 *    never disqualifies a wallet, matching the overlay's "only a KNOWN
 *    `do_not_copy` removes a wallet" rule.
 *  - `blizz_boost_included` — fail OPEN to `allowlisted`: unknown/unavailable
 *    verdicts keep the legacy boost baseline (the overlay's documented
 *    fail-open transport policy).
 *  - `copy_signal_v2_follower_action` — fail OPEN to `action: null` (local
 *    engine continues unimpeded); local EXIT stays sovereign in the host
 *    before dispatch, so an unavailable kernel can never downgrade it.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

type BlizzVerdictCode = "copy_small" | "copy_buys_set_stops" | "watch" | "do_not_copy" | "no_data";
type CopySignalV2Action = "ENTER" | "HOLD" | "REBALANCE" | "EXIT";

const FAMILY = "copy-signal";
const ROW_NAME = "policy";
const logger = createLogger("blood-copy-signal-kernels");

export interface CopySignalKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const verdictRowSchema = z
  .tuple([
    z.object({
      family: z.literal("blizz_verdict"),
      name: z.string(),
      verdict: z.boolean(),
    }),
  ])
  .transform(([row]) => row.verdict);

const boostRowSchema = z
  .tuple([
    z.object({
      family: z.literal("blizz_boost"),
      name: z.string(),
      verdict: z.boolean(),
    }),
  ])
  .transform(([row]) => row.verdict);

const actionRowSchema = z
  .tuple([
    z.object({
      family: z.literal("follower_action"),
      name: z.string(),
      verdict: z.number().int().min(0).max(4),
    }),
  ])
  .transform(([row]) => row.verdict);

/** Blizz verdict string -> integer code the kernel's table uses (0 = unknown). */
function blizzVerdictCodeNumber(code: BlizzVerdictCode | null | undefined): number {
  switch (code) {
    case "copy_small":
      return 1;
    case "copy_buys_set_stops":
      return 2;
    case "watch":
      return 3;
    case "do_not_copy":
      return 4;
    case "no_data":
      return 5;
    default:
      return 0;
  }
}

function actionCode(action: CopySignalV2Action | null | undefined): number {
  switch (action) {
    case "ENTER":
      return 1;
    case "HOLD":
      return 2;
    case "REBALANCE":
      return 3;
    case "EXIT":
      return 4;
    default:
      return 0;
  }
}

function actionFromCode(code: number): CopySignalV2Action | null {
  switch (code) {
    case 1:
      return "ENTER";
    case 2:
      return "HOLD";
    case 3:
      return "REBALANCE";
    case 4:
      return "EXIT";
    default:
      return null;
  }
}

async function dispatch<T>(
  args: JsonValue,
  schema: z.ZodType<T>,
  deps: CopySignalKernelDeps,
): Promise<T | null> {
  try {
    const [row] = await runBloodKernelBatchPrimary([{ family: FAMILY, args, schema }] as const, {
      worker: deps.worker,
      env: deps.env,
    });
    return row;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      `[${FAMILY}] Blood copy-signal kernel unavailable (${code}: ${message}) — applying the documented fail-open policy`,
    );
    return null;
  }
}

/**
 * `blizz_verdict_disqualifies`: only `do_not_copy` disqualifies; unknown codes
 * fail open. Kernel loss fails OPEN (`false`).
 */
export async function isBlizzDisqualifiedKernel(
  code: BlizzVerdictCode | null | undefined,
  deps: CopySignalKernelDeps = {},
): Promise<boolean> {
  const verdict = await dispatch(
    {
      blizz_verdict: [
        {
          name: ROW_NAME,
          code: blizzVerdictCodeNumber(code),
          expected_disqualifies: false,
        },
      ],
      blizz_boost: [],
      follower_action: [],
    },
    verdictRowSchema,
    deps,
  );
  return verdict ?? false;
}

/**
 * `blizz_boost_included`: allowlisted AND not disqualified. Kernel loss fails
 * OPEN to `allowlisted` (the legacy boost baseline).
 */
export async function blizzBoostIncludedKernel(
  allowlisted: boolean,
  code: BlizzVerdictCode | null | undefined,
  deps: CopySignalKernelDeps = {},
): Promise<boolean> {
  const included = await dispatch(
    {
      blizz_verdict: [],
      blizz_boost: [
        {
          name: ROW_NAME,
          allowlisted,
          code: blizzVerdictCodeNumber(code),
          expected_included: false,
        },
      ],
      follower_action: [],
    },
    boostRowSchema,
    deps,
  );
  return included ?? allowlisted;
}

/**
 * `copy_signal_v2_follower_action`: local EXIT is sovereign, an invalid signal
 * fails open to `null` unless local EXIT, valid creator actions 1..4 map
 * through, every other code is `null`. Kernel loss fails OPEN to `null` (or
 * `EXIT` when local EXIT is sovereign).
 */
export async function copySignalFollowerActionKernel(
  input: {
    readonly localExit: boolean;
    readonly validSignal: boolean;
    readonly creatorAction: CopySignalV2Action | null | undefined;
  },
  deps: CopySignalKernelDeps = {},
): Promise<CopySignalV2Action | null> {
  const code = await dispatch(
    {
      blizz_verdict: [],
      blizz_boost: [],
      follower_action: [
        {
          name: ROW_NAME,
          local_exit: input.localExit,
          valid_signal: input.validSignal,
          creator_action: actionCode(input.creatorAction),
          expected_action_code: 0,
        },
      ],
    },
    actionRowSchema,
    deps,
  );
  if (code === null) return input.localExit ? "EXIT" : null;
  return actionFromCode(code);
}
