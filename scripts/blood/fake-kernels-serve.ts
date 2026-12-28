#!/usr/bin/env bun
// Test-only stand-in for the `prism-blood-kernels serve` NDJSON worker.
// Installed by bench/test-setup.ts via PRISM_BLOOD_BIN so program-loop tests
// exercise the Blood-primary market-gate / downtrend-guard path without a
// Blood toolchain. Only those two primary families are answered (from the
// frozen parity oracle); unknown families return a typed item error.
import { createInterface } from "node:readline";
import { z } from "zod";
import type { JsonValue } from "../../engine/types.js";
import { oraclePrimaryKernelOutputText } from "./oracle-primary-kernels.js";

const batchItemSchema = z.object({ family: z.string(), args: z.string() });
const requestSchema = z.object({
  id: z.string().nullable().optional(),
  family: z.string().optional(),
  args: z.string().optional(),
  batch: z.array(batchItemSchema).optional(),
});

type Request = z.infer<typeof requestSchema>;

interface WorkerErrorBody {
  readonly code: string;
  readonly message: string;
}

interface ItemOutcome {
  readonly family: string;
  readonly ok: boolean;
  readonly result?: string;
  readonly error?: WorkerErrorBody;
}

interface SingleResponse {
  readonly id: string | null;
  readonly family: string;
  readonly ok: boolean;
  readonly result?: string;
  readonly error?: WorkerErrorBody;
}

interface BatchResponse {
  readonly id: string | null;
  readonly ok: true;
  readonly count: number;
  readonly results: readonly ItemOutcome[];
}

type FakeResponse = SingleResponse | BatchResponse;

function evaluateItem(family: string, argsText: string): ItemOutcome {
  let args: JsonValue;
  try {
    args = z.json().parse(JSON.parse(argsText));
  } catch {
    return {
      family,
      ok: false,
      error: { code: "malformed_args", message: "args are not valid JSON" },
    };
  }
  const text = oraclePrimaryKernelOutputText(family, args);
  if (text === null) {
    return {
      family,
      ok: false,
      error: { code: "unknown_family", message: "unknown kernel family" },
    };
  }
  return { family, ok: true, result: text };
}

function handle(request: Request): FakeResponse {
  const id = request.id ?? null;
  if (request.batch !== undefined) {
    const results = request.batch.map((item) => evaluateItem(item.family, item.args));
    return { id, ok: true, count: results.length, results };
  }
  if (request.family !== undefined && request.args !== undefined) {
    const outcome = evaluateItem(request.family, request.args);
    if (outcome.ok) return { id, ...outcome };
    return {
      id,
      family: outcome.family,
      ok: false,
      error: outcome.error ?? { code: "kernel_error", message: "kernel failed" },
    };
  }
  return {
    id,
    family: "batch",
    ok: false,
    error: { code: "malformed_request", message: "missing family/args or batch" },
  };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let request: Request | null = null;
  try {
    const parsed = requestSchema.safeParse(JSON.parse(trimmed));
    if (parsed.success) request = parsed.data;
  } catch {
    request = null;
  }
  const response: FakeResponse =
    request !== null
      ? handle(request)
      : {
          id: null,
          family: "batch",
          ok: false,
          error: { code: "malformed_request", message: "request is not valid JSON" },
        };
  process.stdout.write(`${JSON.stringify(response)}\n`);
});
