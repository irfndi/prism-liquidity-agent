/**
 * Blood-primary dispatch for the `exit-impact` kernel family (Phase 4 batch
 * 19): the AX-X exit-impact ENTER skip guard over the quantized 1e-12 USD
 * legs and the fractional-basis-point cap.
 *
 * The comparison dispatches through the shared primary batch path
 * (`runBloodKernelBatchPrimary`) regardless of the opt-in worker/shadow flags
 * and carries no TypeScript twin. The 1e-12 USD leg quantization
 * (`exitImpactLegsFixedUsd`) and the cap-to-1e-7-unit projection stay
 * TypeScript at the ingestion edge, matching the fixture oracle's units.
 *
 * Failure policy: fail CLOSED (block the ENTER) when the kernel cannot answer
 * or the quantized legs fall outside the kernel's JSON-safe integer domain. The
 * guard exists to keep an illiquid hot/launch ticket out; an unavailable
 * primary gate must never silently admit it. Quote-probe availability (Jupiter
 * transport errors, unpriceable legs) keeps its separate documented fail-OPEN
 * policy in `engine/exit-impact.ts` — an infra outage before the kernel is
 * reached does not dispatch.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const FAMILY = "exit-impact";
const ROW_NAME = "exit-impact";
const USD_FIXED_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const IMPACT_CAP_POW = 7;
const IMPACT_CAP_SCALE = 10n ** BigInt(IMPACT_CAP_POW);
const logger = createLogger("blood-exit-impact-kernels");

export interface ExitImpactKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
}

interface ExitImpactBlocksInput {
  readonly spotFixed: bigint | null;
  readonly quotedFixed: bigint | null;
  readonly maxPct: number | undefined;
  readonly enabled?: boolean | undefined;
}

type ExitImpactKernelOutcome =
  | { readonly status: "ok"; readonly blocked: boolean }
  | { readonly status: "unavailable"; readonly code: string; readonly message: string };

const rowSchema = z
  .array(z.object({ name: z.literal(ROW_NAME), blocked: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]?.blocked ?? false);

function decimalOf(value: number): { readonly digits: bigint; readonly exponent: number } | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (match === null) return null;
  const whole = match[1] ?? "";
  const frac = match[2] ?? "";
  const exp = match[3] === undefined ? 0 : Number(match[3]);
  const digits = BigInt(whole + frac);
  if (digits <= 0n) return null;
  return { digits, exponent: exp - frac.length };
}

function roundScaled(scaled: bigint, shift: number): bigint {
  if (shift >= 0) return scaled * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return (scaled + divisor / 2n) / divisor;
}

/** The fraction cap quantized exactly to integer 1e-7 units (half up). */
function impactCapUnits(maxPct: number): bigint | null {
  if (!Number.isFinite(maxPct) || maxPct < 0) return null;
  if (maxPct === 0) return 0n;
  const value = decimalOf(maxPct);
  if (value === null) return null;
  return roundScaled(value.digits, value.exponent + IMPACT_CAP_POW);
}

function unavailable(code: string, message: string): ExitImpactKernelOutcome {
  return { status: "unavailable", code, message };
}

const BLIND_OUTCOME: ExitImpactKernelOutcome = { status: "ok", blocked: false };

/** The production cap in 1e-7 fraction units, or null when off/blind. */
function capUnitsOrNull(maxPct: number | undefined): bigint | null {
  if (maxPct === undefined || !Number.isFinite(maxPct)) return null;
  const units = impactCapUnits(maxPct);
  return units !== null && units < IMPACT_CAP_SCALE ? units : null;
}

interface PricedLegs {
  readonly spot: bigint;
  readonly quoted: bigint;
}

/** Blind-domain legs (unpriceable, zero spot, premium) return null. */
function pricedLegs(spot: bigint | null, quoted: bigint | null): PricedLegs | null {
  if (spot === null || spot <= 0n) return null;
  if (quoted === null || quoted < 0n || quoted >= spot) return null;
  return { spot, quoted };
}

function inSafeIntegerDomain(legs: PricedLegs, capUnits: bigint): boolean {
  return legs.spot <= USD_FIXED_MAX && legs.quoted <= USD_FIXED_MAX && capUnits <= USD_FIXED_MAX;
}

/**
 * Evaluate the integer exit-impact guard as the PRIMARY computation through
 * the persistent Blood worker.
 *
 * Disabled gates, non-finite/undefined/negative caps, and unpriceable legs are
 * the gate's documented blind domain and resolve to `blocked: false` (the
 * caller treats them as fail-open, as before). One fixed leg outside the
 * JSON-safe integer domain, or any worker failure, resolves to `unavailable`;
 * the caller applies the fail-closed ENTER-skip policy. A cap at or above 100%
 * cannot be strictly exceeded by an impact of at most 100%, so it blocks
 * without dispatching.
 */
export async function evaluateExitImpactBlocksKernel(
  input: ExitImpactBlocksInput,
  deps: ExitImpactKernelDeps = {},
): Promise<ExitImpactKernelOutcome> {
  const capUnits = capUnitsOrNull(input.maxPct);
  const legs = pricedLegs(input.spotFixed, input.quotedFixed);
  if (input.enabled === false || capUnits === null || legs === null) return BLIND_OUTCOME;
  if (!inSafeIntegerDomain(legs, capUnits)) {
    return unavailable(
      "domain",
      "exit-impact legs outside the JSON-safe integer domain; fail-closed: skipping ENTER",
    );
  }
  const args: JsonValue = {
    live: [
      {
        name: ROW_NAME,
        spot_fixed: Number(legs.spot),
        quoted_fixed: Number(legs.quoted),
        cap_units: Number(capUnits),
      },
    ],
  };
  try {
    const [blocked] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args, schema: rowSchema }] as const,
      { worker: deps.worker, env: deps.env },
    );
    return { status: "ok", blocked };
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      `[exit-impact] Blood exit-impact kernel unavailable (${code}: ${message}) for ${deps.pool ?? "unknown"} — fail-closed: skipping ENTER`,
    );
    return unavailable(code, message);
  }
}
