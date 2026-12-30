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

const workerErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
});

export const workerResponseSchema = z.object({
  id: z.string().nullable(),
  family: z.string(),
  ok: z.boolean(),
  result: z.string().optional(),
  error: workerErrorSchema.optional(),
});

const workerBatchItemSchema = z.object({
  family: z.string(),
  ok: z.boolean(),
  result: z.string().optional(),
  error: workerErrorSchema.optional(),
});

export const workerBatchResponseSchema = z.object({
  id: z.string().nullable(),
  ok: z.boolean(),
  results: z.array(workerBatchItemSchema),
  count: z.number().optional(),
  error: workerErrorSchema.optional(),
});

export type WorkerResponse = z.infer<typeof workerResponseSchema>;
export type WorkerBatchResponse = z.infer<typeof workerBatchResponseSchema>;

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
