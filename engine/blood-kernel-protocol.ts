/**
 * Shared NDJSON protocol types for the persistent Blood kernel host
 * (`prism-blood-kernels serve`). Shared by the default in-process
 * `BloodKernelWorker` client and the opt-in sidecar supervisor so both speak
 * exactly the same wire contract.
 */
import { z } from "zod";
import type { JsonValue } from "./types.js";

export type BloodKernelWorkerErrorCode =
  | "disabled"
  | "unavailable"
  | "timeout"
  | "worker_crashed"
  | "protocol_error"
  | "kernel_error";

export class BloodKernelWorkerError extends Error {
  readonly code: BloodKernelWorkerErrorCode;
  readonly family: string;
  readonly workerCode: string | null;

  constructor(
    code: BloodKernelWorkerErrorCode,
    family: string,
    message: string,
    workerCode: string | null = null,
  ) {
    super(message);
    this.name = "BloodKernelWorkerError";
    this.code = code;
    this.family = family;
    this.workerCode = workerCode;
  }
}

/**
 * Hard cap for one NDJSON response frame (single or batch). Real kernel
 * payloads are far smaller; a larger line means a desynchronized or hostile
 * child, so the client fails closed instead of buffering without bound.
 */
export const BLOOD_KERNEL_MAX_FRAME_BYTES = 4 * 1024 * 1024;

const workerErrorSchema = z
  .object({
    code: z.string(),
    message: z.string(),
  })
  .strict();

export const workerResponseSchema = z.object({
  id: z.string().nullable(),
  family: z.string(),
  ok: z.boolean(),
  result: z.string().optional(),
  error: workerErrorSchema.optional(),
});

const workerBatchItemSchema = z
  .object({
    family: z.string(),
    ok: z.boolean(),
    result: z.string().optional(),
    error: workerErrorSchema.optional(),
  })
  .strict();

// Envelope schemas deliberately do NOT use `.strict()`: additive top-level
// metadata from a newer Blood release must not fail every request closed. The
// required correlation fields are still schema-required and then validated
// explicitly (id/count/order/family/outcome variant).
export const workerBatchResponseSchema = z.object({
  id: z.string().nullable(),
  ok: z.boolean(),
  results: z.array(workerBatchItemSchema),
  count: z.number().int().nonnegative().optional(),
  error: workerErrorSchema.optional(),
});

export type WorkerResponse = z.infer<typeof workerResponseSchema>;
export type WorkerBatchResponse = z.infer<typeof workerBatchResponseSchema>;

function validateOutcomeVariant(
  outcome: {
    readonly ok: boolean;
    readonly result?: string | undefined;
    readonly error?: { readonly code: string; readonly message: string } | undefined;
  },
  subject: string,
): string | null {
  if (outcome.ok) {
    if (outcome.error !== undefined) return `${subject} success carries an error field`;
    if (outcome.result === undefined) return `${subject} success omits the result field`;
    return null;
  }
  if (outcome.result !== undefined) return `${subject} failure carries a result field`;
  if (outcome.error === undefined) return `${subject} failure omits the error field`;
  return null;
}

export function validateWorkerSingleResponse(
  response: WorkerResponse,
  expectedFamily: string,
): string | null {
  if (response.family !== expectedFamily) {
    return `single response family mismatch: expected ${JSON.stringify(expectedFamily)}, got ${JSON.stringify(response.family)}`;
  }
  return validateOutcomeVariant(response, "single response");
}

function validateBatchEnvelope(response: WorkerBatchResponse): string | null {
  if (!response.ok) {
    if (response.error === undefined) return "batch response failure omits the error field";
    if (response.results.length > 0) return "batch response failure carries results";
    if (response.count !== undefined && response.count !== response.results.length) {
      return `batch response failure declared count mismatch: count ${response.count} but ${response.results.length} result(s)`;
    }
    return null;
  }
  if (response.error !== undefined) return "batch response success carries an error field";
  if (response.count !== undefined && response.count !== response.results.length) {
    return `batch response declared count mismatch: count ${response.count} but ${response.results.length} result(s)`;
  }
  return null;
}

function validateBatchItem(
  item: WorkerBatchResponse["results"][number],
  expectedFamily: string,
  index: number,
): string | null {
  if (item.family !== expectedFamily) {
    return `batch response family mismatch at index ${index}: expected ${JSON.stringify(expectedFamily)}, got ${JSON.stringify(item.family)}`;
  }
  return validateOutcomeVariant(item, `batch response item ${index}`);
}

function validateBatchResults(
  results: WorkerBatchResponse["results"],
  expectedFamilies: readonly string[],
): string | null {
  if (results.length !== expectedFamilies.length) {
    return `batch response count mismatch: expected ${expectedFamilies.length} item(s), got ${results.length}`;
  }
  for (let index = 0; index < expectedFamilies.length; index += 1) {
    const expected = expectedFamilies[index] ?? "";
    const item = results[index];
    if (item === undefined) return `batch response omits item at index ${index}`;
    const itemError = validateBatchItem(item, expected, index);
    if (itemError !== null) return itemError;
  }
  return null;
}

export function validateWorkerBatchResponse(
  response: WorkerBatchResponse,
  expectedFamilies: readonly string[],
): string | null {
  const envelopeError = validateBatchEnvelope(response);
  if (envelopeError !== null) return envelopeError;
  if (!response.ok) return null;
  return validateBatchResults(response.results, expectedFamilies);
}

/** One item of a batch request; `args` is the family's fixture document. */
export interface BloodKernelBatchItem {
  readonly family: string;
  readonly args: JsonValue;
}

/** Per-item outcome of a batch request, in the order the items were sent. */
export type BloodKernelBatchOutcome =
  | { readonly family: string; readonly ok: true; readonly result: string }
  | {
      readonly family: string;
      readonly ok: false;
      readonly error: { readonly code: string; readonly message: string };
    };
