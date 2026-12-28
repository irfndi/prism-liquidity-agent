/**
 * Blood-primary `entry-band` OOR-side and `sol-bid` width subkernels.
 *
 * Both decisions dispatch through the shared primary batch path
 * (`runBloodEntryBatch`, worker invocation regardless of the opt-in flags) and
 * carry no TypeScript twin on the live path. The retained `request` builders
 * stay module-private; callers use the single-row kernel helpers below.
 */
import { z } from "zod";
import {
  runBloodEntryBatch,
  type BloodEntryBatchDeps,
  type BloodEntryKernelRequest,
} from "./blood-entry-kernels.js";

// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- generic batch result read-back mirrors blood-entry-kernels.
function readKey<T>(key: string): (result: Record<string, unknown>) => T {
  return (result) => {
    // SAFETY: the batch runner writes each key with the task's schema/fallback output.
    return result[key] as T;
  };
}

// ─── entry-band (OOR side) ──────────────────────────────────────────────────

type OorSideDecision = "above" | "below" | null;

interface OorSideRow {
  readonly name: string;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly activeBinId: number;
}

const oorSideOutputSchema = z
  .array(
    z.object({
      family: z.literal("oor_side"),
      name: z.string(),
      side: z.enum(["above", "below"]).nullable(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, OorSideDecision> = {};
    for (const row of rows) out[row.name] = row.side;
    return out;
  });

function oorSideRequest(
  key: string,
  rows: readonly OorSideRow[],
): BloodEntryKernelRequest<Record<string, OorSideDecision>> {
  // Worker-absent failure policy: fail safe — an unclassified position is
  // reported in-range (`null`), so an unavailable kernel never fabricates an
  // out-of-range exit or alert.
  const fallback: Record<string, OorSideDecision> = {};
  for (const row of rows) fallback[row.name] = null;
  return {
    key,
    task: {
      family: "entry-band",
      args: {
        cases: [],
        funded_bounds: [],
        oor_side: rows.map((row) => ({
          name: row.name,
          lower: row.lowerBinId,
          upper: row.upperBinId,
          active: row.activeBinId,
        })),
      },
      schema: oorSideOutputSchema,
      fallback: () => fallback,
      primary: true,
    },
    read: readKey<Record<string, OorSideDecision>>(key),
  };
}

function integerBin(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value);
}

/**
 * Blood-primary `classify_oor_side` verdict: which side of a range the active
 * bin sits on (`null` = in range). Non-integer bin ids and an unavailable
 * kernel both classify as in range, matching the retired TS predicate's
 * unknown-input behavior.
 */
export async function classifyOorSideKernel(
  lowerBinId: number,
  upperBinId: number,
  activeBinId: number,
  deps: BloodEntryBatchDeps = {},
): Promise<OorSideDecision> {
  if (!integerBin(lowerBinId) || !integerBin(upperBinId) || !integerBin(activeBinId)) {
    return null;
  }
  const request = oorSideRequest("oor-side", [
    { name: "side", lowerBinId, upperBinId, activeBinId },
  ]);
  const result = await runBloodEntryBatch([request], deps);
  return request.read(result)["side"] ?? null;
}

// ─── sol-bid (band width feasibility) ───────────────────────────────────────

interface SolBidWidthRow {
  readonly name: string;
  readonly requiredBinCount: number;
  readonly maxWidthBins: number;
}

const solBidWidthOutputSchema = z
  .array(
    z.object({
      family: z.string(),
      name: z.string(),
      verdict: z.boolean(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, boolean> = {};
    for (const row of rows) {
      if (row.family === "sol_bid_width") out[row.name] = row.verdict;
    }
    return out;
  });

function solBidWidthRequest(
  key: string,
  rows: readonly SolBidWidthRow[],
): BloodEntryKernelRequest<Record<string, boolean>> {
  // Worker-absent failure policy: fail closed — a band wider than the cap is
  // never admitted without the Blood `sol-bid` width verdict.
  const fallback: Record<string, boolean> = {};
  for (const row of rows) fallback[row.name] = false;
  return {
    key,
    task: {
      family: "sol-bid",
      args: {
        lane: [],
        width: rows.map((row) => ({
          name: row.name,
          required: row.requiredBinCount,
          max_width: row.maxWidthBins,
          expected_ok: false,
        })),
        entry: [],
        fill: [],
      },
      schema: solBidWidthOutputSchema,
      fallback: () => fallback,
      primary: true,
    },
    read: readKey<Record<string, boolean>>(key),
  };
}

/**
 * Blood-primary `sol_bid_width_ok` verdict: a positive required bin count that
 * fits the configured max width. Non-positive/non-integer widths and an
 * unavailable kernel fail closed (`false`).
 */
export async function solBidWidthOkKernel(
  requiredBinCount: number,
  maxWidthBins: number,
  deps: BloodEntryBatchDeps = {},
): Promise<boolean> {
  if (
    !integerBin(requiredBinCount) ||
    !integerBin(maxWidthBins) ||
    requiredBinCount <= 0 ||
    maxWidthBins < 0
  ) {
    return false;
  }
  const request = solBidWidthRequest("sol-bid-width", [
    { name: "width", requiredBinCount, maxWidthBins },
  ]);
  const result = await runBloodEntryBatch([request], deps);
  return request.read(result)["width"] === true;
}
