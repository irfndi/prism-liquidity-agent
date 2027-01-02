#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { z } from "zod";
import { BLOOD_KERNEL_MAX_FRAME_BYTES } from "../../engine/blood-kernel-protocol.js";

const DEFAULT_OVERSIZE_BYTES = BLOOD_KERNEL_MAX_FRAME_BYTES + 16;

const requestSchema = z.object({
  id: z.string(),
  family: z.string().optional(),
  args: z.string().optional(),
  batch: z.array(z.object({ family: z.string(), args: z.string() })).optional(),
});

type WireRequest = z.infer<typeof requestSchema>;

interface BatchResult {
  family: string;
  ok: true;
  result: string;
  unexpected?: boolean;
}

interface SingleResponse {
  id: string;
  family: string;
  ok: true;
  result: string;
  unexpected?: boolean;
}

interface BatchResponse {
  id: string;
  ok: true;
  count: number;
  results: BatchResult[];
  unexpected?: boolean;
}

interface BatchFailureResponse {
  id: string;
  ok: false;
  count?: number;
  results: BatchResult[];
  error: { code: string; message: string };
  unexpected?: boolean;
}

type BatchDocument = BatchResponse | BatchFailureResponse;

function violationMode(): string {
  return process.env.PRISM_BLOOD_PROTOCOL_VIOLATION ?? "none";
}

function violationActive(): boolean {
  if (violationMode() === "none") return false;
  const statePath = process.env.PRISM_BLOOD_PROTOCOL_VIOLATION_STATE ?? "";
  if (statePath.length === 0) return true;
  if (existsSync(statePath) && readFileSync(statePath, "utf8") === "1") return false;
  writeFileSync(statePath, "1", "utf8");
  return true;
}

function oversizeBytes(): number {
  const raw = process.env.PRISM_BLOOD_PROTOCOL_OVERSIZE_BYTES ?? "";
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_OVERSIZE_BYTES;
  return Math.floor(parsed);
}

function writeLine(document: SingleResponse | BatchDocument): void {
  process.stdout.write(`${JSON.stringify(document)}\n`);
}

function writeTruncated(id: string): void {
  process.stdout.write(`{"id":${JSON.stringify(id)},"ok":true`, () => {
    // Let the parent's read loop observe the partial frame before the exit
    // event is delivered, so the truncation path is deterministic.
    setTimeout(() => process.exit(0), 25);
  });
}

function writeOversizedUnterminated(id: string): void {
  const padding = "x".repeat(oversizeBytes());
  process.stdout.write(
    `{"id":${JSON.stringify(id)},"family":"pad","ok":true,"result":"${padding}"`,
  );
}

function writeOversizedTerminated(id: string): void {
  const padding = "x".repeat(oversizeBytes());
  process.stdout.write(
    `{"id":${JSON.stringify(id)},"family":"pad","ok":true,"result":"${padding}"}\n`,
  );
}

function mutateBatchResults(results: BatchResult[], mode: string): void {
  const first = results[0];
  const second = results[1];
  switch (mode) {
    case "reordered":
      if (first !== undefined && second !== undefined) {
        results[0] = second;
        results[1] = first;
      }
      break;
    case "omitted-item":
      results.pop();
      break;
    case "extra-trailing-item":
      results.push({ family: "unexpected-extra", ok: true, result: "[]" });
      break;
    case "wrong-family":
      if (first !== undefined) first.family = "wrong-family";
      break;
    case "extra-item-field":
      if (first !== undefined) first.unexpected = true;
      break;
  }
}

function writeFrameViolation(id: string, active: boolean, mode: string): boolean {
  if (!active) return false;
  if (mode === "truncated-frame") {
    writeTruncated(id);
    return true;
  }
  if (mode === "oversized-frame") {
    writeOversizedUnterminated(id);
    return true;
  }
  if (mode === "oversized-line") {
    writeOversizedTerminated(id);
    return true;
  }
  return false;
}

function correlatedId(requestId: string, active: boolean, mode: string): string {
  if (active && mode === "unknown-id") return `unknown-${requestId}`;
  return requestId;
}

function declaredCount(length: number, active: boolean, mode: string): number {
  if (active && mode === "count-lie") return length + 1;
  return length;
}

function batchFailure(
  requestId: string,
  results: BatchResult[],
  mode: string,
): BatchFailureResponse | null {
  const error = { code: "batch_failed", message: "fixture batch failure" };
  if (mode === "failure-with-results") {
    return { id: requestId, ok: false, count: results.length, results, error };
  }
  if (mode === "failure-count-lie") {
    return { id: requestId, ok: false, count: results.length + 1, results: [], error };
  }
  return null;
}

function batchResponse(request: WireRequest, batch: NonNullable<WireRequest["batch"]>): void {
  const active = violationActive();
  const mode = violationMode();
  const results = batch.map((item) => ({ family: item.family, ok: true as const, result: "[]" }));
  if (active) mutateBatchResults(results, mode);
  if (writeFrameViolation(request.id, active, mode)) return;
  if (active) {
    const failure = batchFailure(correlatedId(request.id, active, mode), results, mode);
    if (failure !== null) {
      writeLine(failure);
      return;
    }
  }
  const response: BatchResponse = {
    id: correlatedId(request.id, active, mode),
    ok: true,
    count: declaredCount(results.length, active, mode),
    results,
  };
  if (active && mode === "extra-field") response.unexpected = true;
  writeLine(response);
  if (active && mode === "duplicate-id") writeLine(response);
}

function singleResponse(request: WireRequest, family: string): void {
  const active = violationActive();
  const mode = violationMode();
  if (writeFrameViolation(request.id, active, mode)) return;
  const response: SingleResponse = {
    id: correlatedId(request.id, active, mode),
    family: active && mode === "wrong-family" ? "wrong-family" : family,
    ok: true,
    result: "[]",
  };
  if (active && mode === "extra-field") response.unexpected = true;
  writeLine(response);
  if (active && mode === "duplicate-id") writeLine(response);
}

function malformedLine(): void {
  process.stdout.write(
    `${JSON.stringify({
      id: null,
      family: "",
      ok: false,
      error: { code: "malformed_json", message: "request is not a serve request" },
    })}\n`,
  );
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let request: WireRequest;
  try {
    request = requestSchema.parse(JSON.parse(trimmed));
  } catch {
    malformedLine();
    return;
  }
  if (request.batch !== undefined) {
    batchResponse(request, request.batch);
    return;
  }
  singleResponse(request, request.family ?? "");
});
