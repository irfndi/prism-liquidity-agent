/**
 * Opt-in client for the Blood kernel host's persistent NDJSON worker mode
 * (`prism-blood-kernels serve`).
 *
 * The flag stays default-off so production behavior is unchanged: with
 * `PRISM_BLOOD_KERNEL_WORKER` unset/false, callers take their existing
 * in-process TypeScript path. When enabled, one `serve` process is started
 * lazily and reused across requests; each request carries an id and a
 * timeout, a crashed worker fails its pending requests and is restarted on
 * the next call, and `runBloodKernelWithFallback` falls back to the
 * in-process computation when the worker is unavailable or returns an error.
 *
 * Guardrail: this client is for pure integer decision kernels only. Keys,
 * signing, settlement, RPC auth/TLS and SQLite ledger writes stay in TS.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodChildEnv, type BloodPassEnvRejection } from "./blood-custody.js";
import {
  BLOOD_KERNEL_MAX_FRAME_BYTES,
  BloodKernelWorkerError,
  validateWorkerBatchResponse,
  validateWorkerSingleResponse,
  workerBatchResponseSchema,
  workerResponseSchema,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
  type BloodKernelWorkerErrorCode,
  type WorkerBatchResponse,
  type WorkerResponse,
} from "./blood-kernel-protocol.js";
import {
  bloodSidecarSupervisorEnabled,
  BloodSidecarSupervisor,
  type BloodSidecarSupervisorStatus,
} from "./blood-sidecar-supervisor.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

export {
  BloodKernelWorkerError,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
  type BloodKernelWorkerErrorCode,
} from "./blood-kernel-protocol.js";

const logger = createLogger("BloodKernelWorker");

export const BLOOD_KERNEL_WORKER_FLAG = "PRISM_BLOOD_KERNEL_WORKER";
export const BLOOD_KERNEL_SHADOW_FLAG = "PRISM_BLOOD_KERNEL_SHADOW";
const DEFAULT_REQUEST_TIMEOUT_MS = 2_000;
const DEFAULT_MAX_STDERR_BYTES = 2_048;
const DEFAULT_MISMATCH_LOG_INTERVAL_MS = 60_000;
const SHADOW_LATENCY_RING_SIZE = 1_024;
const FAMILY_LATENCY_RING_SIZE = 256;

type PendingOutcome =
  | { readonly kind: "single"; readonly raw: string }
  | { readonly kind: "batch"; readonly results: readonly BloodKernelBatchOutcome[] };

interface PendingRequest {
  readonly family: string;
  readonly kind: "single" | "batch";
  readonly expectedFamilies: readonly string[] | null;
  readonly resolve: (outcome: PendingOutcome) => void;
  readonly reject: (error: BloodKernelWorkerError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface BloodKernelWorkerOptions {
  /** Explicit binary path; defaults to the shared Blood binary resolution. */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly maxStderrBytes?: number | undefined;
  /** Called with the worker's capped stderr tail when it fails/crashes. */
  readonly onStderr?: ((tail: string) => void) | undefined;
}

function flagEnabled(env: Readonly<Record<string, string | undefined>>, key: string): boolean {
  const raw = env[key];
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on";
}

function noteChildEnvRejections(rejected: readonly BloodPassEnvRejection[]): void {
  if (rejected.length === 0) return;
  logger.warn(JSON.stringify({ event: "blood_child_env_rejected", rejected }));
}

/** True only when the worker flag explicitly opts in (`1`, `true`, or `on`). */
export function bloodKernelWorkerEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return flagEnabled(env, BLOOD_KERNEL_WORKER_FLAG);
}

/** True only when the shadow comparison flag explicitly opts in (`1`, `true`, or `on`). */
export function bloodKernelShadowEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return flagEnabled(env, BLOOD_KERNEL_SHADOW_FLAG);
}

/**
 * Persistent `prism-blood-kernels serve` client. One process is spawned on
 * first use; crashed workers are replaced on the next request. Pending
 * requests are bounded by `requestTimeoutMs`.
 */
export class BloodKernelWorker {
  private readonly binary: string | null;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly requestTimeoutMs: number;
  private readonly maxStderrBytes: number;
  private readonly onStderr: ((tail: string) => void) | undefined;
  private readonly supervisor: BloodSidecarSupervisor | null;

  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = "";
  private stderrTail = "";
  private nextId = 1;
  private pending = new Map<string, PendingRequest>();
  private spawnedOnce = false;
  private closed = false;
  private restartCount = 0;

  constructor(options: BloodKernelWorkerOptions = {}) {
    const env = options.env ?? process.env;
    this.env = env;
    this.binary = options.binary === undefined ? bloodBinaryPath(env) : options.binary;
    this.requestTimeoutMs = positiveDuration(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    this.maxStderrBytes = positiveDuration(options.maxStderrBytes, DEFAULT_MAX_STDERR_BYTES);
    this.onStderr = options.onStderr;
    this.supervisor = bloodSidecarSupervisorEnabled(env)
      ? new BloodSidecarSupervisor({
          binary: this.binary,
          env,
          requestTimeoutMs: this.requestTimeoutMs,
          maxStderrBytes: this.maxStderrBytes,
          onStderr: this.onStderr,
        })
      : null;
  }

  /** OS pid of the live worker, or null when none is running. */
  get activePid(): number | null {
    return this.supervisor === null ? (this.child?.pid ?? null) : this.supervisor.activePid;
  }

  /** Number of times a previously exited worker was replaced. */
  get restarts(): number {
    return this.supervisor === null ? this.restartCount : this.supervisor.restarts;
  }

  /** Read-only supervisor telemetry, or null when the supervisor flag is off. */
  supervisorStatus(): BloodSidecarSupervisorStatus | null {
    return this.supervisor === null ? null : this.supervisor.status();
  }

  get isRunning(): boolean {
    if (this.supervisor !== null) return this.supervisor.isRunning;
    return this.child !== null && this.child.exitCode === null;
  }

  /**
   * Send one kernel request and resolve with the family's raw output text
   * (a JSON document for the integer kernel families). Rejects with a typed
   * `BloodKernelWorkerError` on unavailability, timeout, crash, or kernel
   * error.
   */
  request(family: string, args: JsonValue): Promise<string> {
    if (this.supervisor !== null) return this.supervisor.request(family, args);
    const payload = JSON.stringify({ family, args: JSON.stringify(args) });
    return this.send(family, "single", payload).then((outcome) => {
      if (outcome.kind !== "single") {
        throw new BloodKernelWorkerError(
          "protocol_error",
          family,
          "batch response to a single request",
        );
      }
      return outcome.raw;
    });
  }

  /**
   * Send several kernel requests in one NDJSON round-trip. Results come back in
   * request order; one invalid item yields a typed per-item error without
   * failing the rest of the batch.
   */
  requestBatch(items: readonly BloodKernelBatchItem[]): Promise<BloodKernelBatchOutcome[]> {
    if (this.supervisor !== null) {
      return this.supervisor.requestBatch(items).then((outcomes) => [...outcomes]);
    }
    const batch = items.map((item) => ({
      family: item.family,
      args: JSON.stringify(item.args),
    }));
    const payload = JSON.stringify({ batch });
    return this.send(
      items[0]?.family ?? "batch",
      "batch",
      payload,
      items.map((item) => item.family),
    ).then((outcome) => {
      if (outcome.kind !== "batch") {
        throw new BloodKernelWorkerError(
          "protocol_error",
          "batch",
          "single response to a batch request",
        );
      }
      return [...outcome.results];
    });
  }

  private send(
    family: string,
    kind: "single" | "batch",
    payload: string,
    expectedFamilies: readonly string[] | null = null,
  ): Promise<PendingOutcome> {
    if (this.closed) {
      return Promise.reject(
        new BloodKernelWorkerError("unavailable", family, "Blood kernel worker is closed"),
      );
    }
    if (this.binary === null) {
      return Promise.reject(
        new BloodKernelWorkerError(
          "unavailable",
          family,
          "prism-blood-kernels binary not found; build it or set PRISM_BLOOD_BIN",
        ),
      );
    }
    const child = this.ensureChild();
    if (child === null) {
      return Promise.reject(
        new BloodKernelWorkerError("unavailable", family, "Blood kernel worker failed to start"),
      );
    }
    const id = String(this.nextId++);
    const line = `{"id":${JSON.stringify(id)},${payload.slice(1)}\n`;
    return new Promise<PendingOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BloodKernelWorkerError(
            "timeout",
            family,
            `Blood kernel request timed out after ${this.requestTimeoutMs}ms`,
          ),
        );
        this.failAll("timeout", "worker timed out on a request");
        this.killChild();
      }, this.requestTimeoutMs);
      this.pending.set(id, { family, kind, expectedFamilies, resolve, reject, timer });
      try {
        child.stdin.write(line);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.settlePending(id, new BloodKernelWorkerError("worker_crashed", family, message));
      }
    });
  }

  /** Stop the worker and fail any pending requests. */
  close(): void {
    this.closed = true;
    if (this.supervisor !== null) {
      this.supervisor.close();
      return;
    }
    this.failAll("unavailable", "Blood kernel worker was closed");
    this.killChild();
  }

  private ensureChild(): ChildProcessWithoutNullStreams | null {
    if (this.child !== null && this.child.exitCode === null) return this.child;
    if (this.binary === null) return null;
    if (this.spawnedOnce) this.restartCount += 1;
    this.spawnedOnce = true;
    this.stdoutBuffer = "";
    this.stderrTail = "";
    let child: ChildProcessWithoutNullStreams;
    try {
      const childEnv = bloodChildEnv(this.env);
      noteChildEnvRejections(childEnv.rejected);
      child = spawn(this.binary, ["serve"], {
        env: childEnv.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      this.stderrTail = error instanceof Error ? error.message : String(error);
      return null;
    }
    this.child = child;
    // An idle persistent worker must not keep a one-shot process alive: unref
    // the child and its stdio pipes so only pending request timers hold the
    // event loop. The daemon stays alive through its own servers.
    child.unref();
    unrefPipe(child.stdout);
    unrefPipe(child.stderr);
    child.stdout.setEncoding("utf8");
    // A retired child's buffered output must never settle or fail a live
    // child's requests, so every stream event is scoped to the current child.
    child.stdout.on("data", (chunk: string) => {
      if (this.child === child) this.onStdout(chunk);
    });
    // A child that closes stdout while still alive would otherwise leave the
    // partial frame buffered until the request timeout. Fail closed now; an
    // empty buffer stays with the exit handler so ordinary crashes still
    // report `worker_crashed`.
    child.stdout.on("end", () => {
      if (this.child !== child) return;
      if (this.stdoutBuffer.trim().length === 0) return;
      this.protocolError("worker stdout closed with a truncated response frame");
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (this.child === child) this.onStderrChunk(chunk);
    });
    child.stdin.on("error", (error: Error) => {
      if (this.child !== child) return;
      this.failAll("worker_crashed", `worker stdin failed: ${error.message}`);
    });
    child.on("error", (error: Error) => {
      if (this.child !== child) return;
      this.child = null;
      this.noteStderr(error.message);
      this.failAll("worker_crashed", `worker failed to start: ${error.message}`);
    });
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      // killChild()/protocolError() already failed the pending requests and
      // cleared the reference; a late exit from that retired child must not
      // reject a restarted worker's requests.
      if (this.child !== child) return;
      this.child = null;
      const detail = signal === null ? `exit ${code ?? "unknown"}` : `signal ${signal}`;
      const truncated = this.stdoutBuffer.trim().length > 0;
      this.stdoutBuffer = "";
      if (truncated) {
        this.failAll("protocol_error", "worker exited with a truncated response frame");
        return;
      }
      this.failAll("worker_crashed", `worker exited (${detail})`);
    });
    return child;
  }

  private onStderrChunk(chunk: string): void {
    this.noteStderr(chunk);
  }

  private noteStderr(chunk: string): void {
    this.stderrTail = `${this.stderrTail}${chunk}`;
    if (this.stderrTail.length > this.maxStderrBytes) {
      this.stderrTail = this.stderrTail.slice(this.stderrTail.length - this.maxStderrBytes);
    }
    this.onStderr?.(this.stderrTail);
  }

  private protocolError(message: string): void {
    this.stdoutBuffer = "";
    this.failAll("protocol_error", message);
    this.killChild();
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const frame = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (Buffer.byteLength(frame, "utf8") > BLOOD_KERNEL_MAX_FRAME_BYTES) {
        this.protocolError(`worker output line exceeded ${BLOOD_KERNEL_MAX_FRAME_BYTES} bytes`);
        return;
      }
      const line = frame.trim();
      if (line.length === 0) continue;
      this.handleLine(line);
    }
    if (Buffer.byteLength(this.stdoutBuffer, "utf8") > BLOOD_KERNEL_MAX_FRAME_BYTES) {
      this.protocolError(`worker output line exceeded ${BLOOD_KERNEL_MAX_FRAME_BYTES} bytes`);
    }
  }

  private handleLine(line: string): void {
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(line);
    } catch {
      this.noteStderr(`malformed worker response line: ${line.slice(0, 200)}`);
      this.protocolError("worker wrote malformed JSON");
      return;
    }
    const batch = workerBatchResponseSchema.safeParse(rawParsed);
    if (batch.success) {
      this.settleBatchResponse(batch.data);
      return;
    }
    const parsed = workerResponseSchema.safeParse(rawParsed);
    if (!parsed.success) {
      this.noteStderr(`invalid worker response: ${parsed.error.message}`);
      this.protocolError("worker response did not match the protocol schema");
      return;
    }
    this.settleResponse(parsed.data);
  }

  private failUncorrelated(response: WorkerResponse | WorkerBatchResponse): void {
    const detail =
      response.id === null ? "without a request id" : "with an unknown or duplicate request id";
    this.protocolError(`worker returned an uncorrelated response ${detail}`);
  }

  private settleResponse(response: WorkerResponse): void {
    if (response.id === null) {
      this.failUncorrelated(response);
      return;
    }
    const pending = this.pending.get(response.id);
    if (pending === undefined) {
      this.failUncorrelated(response);
      return;
    }
    if (pending.kind !== "single") {
      this.protocolError("worker answered a batch request with a single response");
      return;
    }
    const validationError = validateWorkerSingleResponse(response, pending.family);
    if (validationError !== null) {
      this.protocolError(`worker ${validationError}`);
      return;
    }
    if (response.ok) {
      this.settlePending(response.id, { kind: "single", raw: response.result ?? "" });
      return;
    }
    const error = response.error;
    this.settlePending(
      response.id,
      new BloodKernelWorkerError(
        "kernel_error",
        pending.family,
        error === undefined ? "Blood kernel request failed" : error.message,
        error === undefined ? "kernel_error" : error.code,
      ),
    );
  }

  private settleBatchResponse(response: WorkerBatchResponse): void {
    if (response.id === null) {
      this.failUncorrelated(response);
      return;
    }
    const pending = this.pending.get(response.id);
    if (pending === undefined) {
      this.failUncorrelated(response);
      return;
    }
    if (pending.kind !== "batch") {
      this.protocolError("worker answered a single request with a batch response");
      return;
    }
    const expectedFamilies = pending.expectedFamilies;
    if (expectedFamilies === null) {
      this.protocolError("worker batch request missing expected family metadata");
      return;
    }
    const validationError = validateWorkerBatchResponse(response, expectedFamilies);
    if (validationError !== null) {
      this.protocolError(`worker ${validationError}`);
      return;
    }
    if (!response.ok) {
      const error = response.error;
      this.settlePending(
        response.id,
        new BloodKernelWorkerError(
          "kernel_error",
          pending.family,
          error === undefined ? "Blood kernel batch failed" : error.message,
          error === undefined ? "kernel_error" : error.code,
        ),
      );
      return;
    }
    const results = response.results.map((item): BloodKernelBatchOutcome => {
      if (item.ok) return { family: item.family, ok: true, result: item.result ?? "" };
      const error = item.error;
      return {
        family: item.family,
        ok: false,
        error: {
          code: error?.code ?? "kernel_error",
          message: error?.message ?? "Blood kernel batch item failed",
        },
      };
    });
    this.settlePending(response.id, { kind: "batch", results });
  }

  private settlePending(id: string, outcome: PendingOutcome | BloodKernelWorkerError | null): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (outcome instanceof BloodKernelWorkerError) {
      pending.reject(outcome);
    } else {
      pending.resolve(outcome ?? { kind: "single", raw: "" });
    }
  }

  private failAll(code: BloodKernelWorkerErrorCode, message: string): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new BloodKernelWorkerError(code, pending.family, message));
    }
  }

  private killChild(): void {
    const child = this.child;
    this.child = null;
    if (child === null) return;
    try {
      child.kill("SIGKILL");
    } catch {
      // The worker is already gone; nothing left to reap.
    }
  }
}

interface UnrefablePipe {
  unref?: () => void;
}

/** Unref a stdio pipe when the runtime exposes it (Bun/Node Pipe). */
function unrefPipe(stream: Readable): void {
  // SAFETY: piped child stdio is Socket-backed at runtime and exposes unref();
  // the @types/node Readable declaration omits it.
  (stream as UnrefablePipe).unref?.();
}

/** Create an opt-in worker client; resolution can be overridden for tests. */
export function createBloodKernelWorker(options: BloodKernelWorkerOptions = {}): BloodKernelWorker {
  return new BloodKernelWorker(options);
}

export interface BloodKernelWithFallbackOptions<T> {
  readonly family: string;
  readonly args: JsonValue;
  readonly schema: z.ZodType<T>;
  readonly fallback: () => T;
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Opaque pool label used only to rate-limit redacted mismatch warnings. */
  readonly pool?: string | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly warn?: ((line: string) => void) | undefined;
  readonly mismatchLogIntervalMs?: number | undefined;
}

interface BloodKernelFamilyShadowState {
  calls: number;
  mismatches: number;
  fallbacks: number;
  domainRejections: number;
  lastMismatchAtMs: number | null;
  latencies: number[];
  latencyCursor: number;
}

interface BloodKernelShadowState {
  calls: number;
  mismatches: number;
  fallbacks: number;
  restarts: number;
  lastMismatchFamily: string | null;
  lastMismatchAtMs: number | null;
  loggedMismatches: number;
  suppressedMismatches: number;
  latencies: number[];
  latencyCursor: number;
  families: Map<string, BloodKernelFamilyShadowState>;
  generation: number;
  lastLogAtMs: Map<string, number>;
  suppressedSinceLog: Map<string, number>;
}

const shadowState: BloodKernelShadowState = {
  calls: 0,
  mismatches: 0,
  fallbacks: 0,
  restarts: 0,
  lastMismatchFamily: null,
  lastMismatchAtMs: null,
  loggedMismatches: 0,
  suppressedMismatches: 0,
  latencies: [],
  latencyCursor: 0,
  families: new Map(),
  generation: 0,
  lastLogAtMs: new Map(),
  suppressedSinceLog: new Map(),
};

export interface BloodKernelFamilyStats {
  readonly calls: number;
  readonly mismatches: number;
  readonly fallbacks: number;
  /** Rows rejected before dispatch because an input sits outside the family's
   *  integer domain (a deterministic boundary, not a worker failure). */
  readonly domainRejections: number;
  readonly lastMismatchAt: string | null;
  readonly p95LatencyMs: number;
}

export interface BloodKernelShadowStats {
  readonly workerEnabled: boolean;
  readonly shadowEnabled: boolean;
  readonly calls: number;
  readonly mismatches: number;
  readonly fallbacks: number;
  readonly restarts: number;
  readonly lastMismatchFamily: string | null;
  readonly lastMismatchAt: string | null;
  readonly p95LatencyMs: number;
  readonly latencySamples: number;
  readonly loggedMismatches: number;
  readonly suppressedMismatches: number;
  /** True when `PRISM_BLOOD_SIDECAR_SUPERVISOR` opted into the DI sidecar supervisor. */
  readonly supervisorEnabled: boolean;
  /** Supervisor correlation id, or null when no supervisor worker exists yet. */
  readonly correlationId: string | null;
  /** True while the supervisor's restart circuit breaker refuses new spawns. */
  readonly circuitOpen: boolean;
  /**
   * Pending sidecar requests rejected in total (crash, timeout, protocol
   * error, kernel error reply, write failure, or close).
   */
  readonly rejectedPending: number;
  /** Live sidecar resident set size in KiB, or null when unreadable/not running. */
  readonly sidecarRssKb: number | null;
  /** Per-family counters keyed by native family name; absent families never ran. */
  readonly families: Readonly<Record<string, BloodKernelFamilyStats>>;
}

/** Clear the shadow comparison counters and latency samples. */
export function resetBloodKernelShadowStats(): void {
  shadowState.calls = 0;
  shadowState.mismatches = 0;
  shadowState.fallbacks = 0;
  shadowState.restarts = 0;
  shadowState.lastMismatchFamily = null;
  shadowState.lastMismatchAtMs = null;
  shadowState.loggedMismatches = 0;
  shadowState.suppressedMismatches = 0;
  shadowState.latencies = [];
  shadowState.latencyCursor = 0;
  shadowState.families.clear();
  shadowState.generation += 1;
  shadowState.lastLogAtMs.clear();
  shadowState.suppressedSinceLog.clear();
}

function familyShadowState(family: string): BloodKernelFamilyShadowState {
  let state = shadowState.families.get(family);
  if (state === undefined) {
    state = {
      calls: 0,
      mismatches: 0,
      fallbacks: 0,
      domainRejections: 0,
      lastMismatchAtMs: null,
      latencies: [],
      latencyCursor: 0,
    };
    shadowState.families.set(family, state);
  }
  return state;
}

function p95Of(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const p95Index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  const p95 = sorted.length === 0 ? 0 : (sorted[Math.max(0, p95Index)] ?? 0);
  return Math.round(p95 * 1_000) / 1_000;
}

function familyStatsOf(state: BloodKernelFamilyShadowState): BloodKernelFamilyStats {
  return {
    calls: state.calls,
    mismatches: state.mismatches,
    fallbacks: state.fallbacks,
    domainRejections: state.domainRejections,
    lastMismatchAt:
      state.lastMismatchAtMs === null ? null : new Date(state.lastMismatchAtMs).toISOString(),
    p95LatencyMs: p95Of(state.latencies),
  };
}

/** Record one row rejected before dispatch because an input is outside the
 *  family's integer domain. Kept separate from `fallbacks` (worker failures)
 *  so an explicit domain boundary is observable on its own. */
export function recordBloodKernelDomainRejection(family: string): void {
  familyShadowState(family).domainRejections += 1;
}

/**
 * Snapshot of the worker/shadow soak counters exposed through
 * `/v1/capabilities` so a canary watch can assert zero mismatches.
 */
type BloodSupervisorTelemetry = Pick<
  BloodKernelShadowStats,
  "supervisorEnabled" | "correlationId" | "circuitOpen" | "rejectedPending" | "sidecarRssKb"
>;

const SUPERVISOR_DISABLED: BloodSupervisorTelemetry = {
  supervisorEnabled: false,
  correlationId: null,
  circuitOpen: false,
  rejectedPending: 0,
  sidecarRssKb: null,
};

function bloodSupervisorTelemetry(
  env: Readonly<Record<string, string | undefined>>,
): BloodSupervisorTelemetry {
  if (!bloodSidecarSupervisorEnabled(env)) return SUPERVISOR_DISABLED;
  const status = sharedWorker?.supervisorStatus();
  if (status === null || status === undefined) {
    return { ...SUPERVISOR_DISABLED, supervisorEnabled: true };
  }
  return {
    supervisorEnabled: true,
    correlationId: status.correlationId,
    circuitOpen: status.circuitOpen,
    rejectedPending: status.rejectedPending,
    sidecarRssKb: status.sidecarRssKb,
  };
}

export function bloodKernelShadowStats(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BloodKernelShadowStats {
  const sorted = [...shadowState.latencies].sort((a, b) => a - b);
  const supervisor = bloodSupervisorTelemetry(env);
  const families: Record<string, BloodKernelFamilyStats> = {};
  for (const name of [...shadowState.families.keys()].sort()) {
    const state = shadowState.families.get(name);
    if (state !== undefined) families[name] = familyStatsOf(state);
  }
  return {
    workerEnabled: bloodKernelWorkerEnabled(env),
    shadowEnabled: bloodKernelShadowEnabled(env),
    calls: shadowState.calls,
    mismatches: shadowState.mismatches,
    fallbacks: shadowState.fallbacks,
    restarts: Math.max(shadowState.restarts, sharedWorker?.restarts ?? 0),
    lastMismatchFamily: shadowState.lastMismatchFamily,
    lastMismatchAt:
      shadowState.lastMismatchAtMs === null
        ? null
        : new Date(shadowState.lastMismatchAtMs).toISOString(),
    p95LatencyMs: p95Of(sorted),
    latencySamples: sorted.length,
    loggedMismatches: shadowState.loggedMismatches,
    suppressedMismatches: shadowState.suppressedMismatches,
    ...supervisor,
    families,
  };
}

let sharedWorker: BloodKernelWorker | null = null;
let sharedWorkerBinary: string | null = null;

function sharedWorkerFor(
  env: Readonly<Record<string, string | undefined>>,
): BloodKernelWorker | null {
  const binary = bloodBinaryPath(env);
  if (binary === null) return null;
  if (sharedWorker === null || sharedWorkerBinary !== binary) {
    sharedWorker?.close();
    sharedWorker = createBloodKernelWorker({ binary, env });
    sharedWorkerBinary = binary;
  }
  return sharedWorker;
}

function parseBloodResult<T>(raw: string, schema: z.ZodType<T>): T {
  const parsed: unknown = JSON.parse(raw);
  return schema.parse(parsed);
}

const jsonValueSchema = z.json();

function canonicalJsonText(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonText(item)).join(",")}]`;
  }
  const record = z.record(z.string(), jsonValueSchema).safeParse(value);
  if (record.success) {
    const keys = Object.keys(record.data).sort();
    const fields = keys.map(
      (key) => `${JSON.stringify(key)}:${canonicalJsonText(record.data[key] ?? null)}`,
    );
    return `{${fields.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function normalizeForCompare<T>(value: T): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) return "undefined";
  return canonicalJsonText(jsonValueSchema.parse(JSON.parse(encoded)));
}

function digestJson(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function safeLabel(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  return cleaned.length === 0 ? "unknown" : cleaned;
}

function recordAggregateLatency(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  if (shadowState.latencies.length < SHADOW_LATENCY_RING_SIZE) {
    shadowState.latencies.push(ms);
    return;
  }
  shadowState.latencies[shadowState.latencyCursor] = ms;
  shadowState.latencyCursor = (shadowState.latencyCursor + 1) % SHADOW_LATENCY_RING_SIZE;
}

function recordFamilyLatency(family: string, ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  const state = familyShadowState(family);
  if (state.latencies.length < FAMILY_LATENCY_RING_SIZE) {
    state.latencies.push(ms);
    return;
  }
  state.latencies[state.latencyCursor] = ms;
  state.latencyCursor = (state.latencyCursor + 1) % FAMILY_LATENCY_RING_SIZE;
}

function recordLatency(family: string, ms: number): void {
  recordAggregateLatency(ms);
  recordFamilyLatency(family, ms);
}

function logShadowMismatch<T>(
  options: BloodKernelWithFallbackOptions<T>,
  bloodDigest: string,
  tsDigest: string,
  nowMs: number,
): void {
  const interval = positiveDuration(
    options.mismatchLogIntervalMs,
    DEFAULT_MISMATCH_LOG_INTERVAL_MS,
  );
  const safeFamily = safeLabel(options.family);
  const safePool = options.pool === undefined ? null : safeLabel(options.pool);
  const key = `${safeFamily}|${safePool ?? ""}`;
  const lastLogAt = shadowState.lastLogAtMs.get(key);
  const suppressed = shadowState.suppressedSinceLog.get(key) ?? 0;
  if (lastLogAt !== undefined && nowMs - lastLogAt < interval) {
    shadowState.suppressedSinceLog.set(key, suppressed + 1);
    shadowState.suppressedMismatches += 1;
    return;
  }
  shadowState.lastLogAtMs.set(key, nowMs);
  shadowState.suppressedSinceLog.set(key, 0);
  shadowState.loggedMismatches += 1;
  const line = JSON.stringify({
    level: "warn",
    event: "blood_kernel_shadow_mismatch",
    family: safeFamily,
    pool: safePool,
    totalMismatches: shadowState.mismatches,
    suppressedSinceLastLog: suppressed,
    bloodDigest,
    tsDigest,
    message: `Blood kernel shadow result differs from the TypeScript oracle for ${safeFamily}`,
  });
  const sink = options.warn ?? ((text: string) => logger.warn(text));
  sink(line);
}

function compareShadowResult<T>(
  options: BloodKernelWithFallbackOptions<T>,
  raw: string,
  workerEnabled: boolean,
  generation: number,
): T {
  const tsValue = options.fallback();
  const current = shadowState.generation === generation;
  let bloodValue: T;
  try {
    bloodValue = parseBloodResult(raw, options.schema);
  } catch {
    if (current) {
      shadowState.fallbacks += 1;
      familyShadowState(options.family).fallbacks += 1;
    }
    return tsValue;
  }
  const bloodText = normalizeForCompare(bloodValue);
  const oracleText = normalizeForCompare(tsValue);
  if (bloodText === oracleText) {
    return workerEnabled ? bloodValue : tsValue;
  }
  const nowMs = options.nowMs?.() ?? Date.now();
  if (current) {
    shadowState.mismatches += 1;
    shadowState.lastMismatchFamily = options.family;
    shadowState.lastMismatchAtMs = nowMs;
    const familyState = familyShadowState(options.family);
    familyState.mismatches += 1;
    familyState.lastMismatchAtMs = nowMs;
  }
  logShadowMismatch(options, digestJson(bloodText), digestJson(oracleText), nowMs);
  return tsValue;
}

async function runShadowComparison<T>(
  options: BloodKernelWithFallbackOptions<T>,
  workerEnabled: boolean,
  worker: BloodKernelWorker | null,
): Promise<T> {
  const generation = shadowState.generation;
  shadowState.calls += 1;
  familyShadowState(options.family).calls += 1;
  if (worker === null) {
    shadowState.fallbacks += 1;
    familyShadowState(options.family).fallbacks += 1;
    return options.fallback();
  }
  const started = performance.now();
  let raw: string | null = null;
  try {
    raw = await worker.request(options.family, options.args);
  } catch {
    raw = null;
  }
  const current = shadowState.generation === generation;
  if (current) shadowState.restarts = Math.max(shadowState.restarts, worker.restarts);
  if (raw === null) {
    if (current) {
      shadowState.fallbacks += 1;
      familyShadowState(options.family).fallbacks += 1;
    }
    return options.fallback();
  }
  if (current) recordLatency(options.family, performance.now() - started);
  return compareShadowResult(options, raw, workerEnabled, generation);
}

/** Outcome of a primary (no TypeScript twin) Blood kernel dispatch. */
export type BloodKernelPrimaryOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: BloodKernelWorkerErrorCode | "malformed_result";
      readonly message: string;
    };

export interface BloodKernelPrimaryOptions<T> {
  readonly family: string;
  readonly args: JsonValue;
  readonly schema: z.ZodType<T>;
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/**
 * Dispatch a kernel to the persistent Blood worker with NO TypeScript
 * fallback: the worker is the primary computation regardless of
 * `PRISM_BLOOD_KERNEL_WORKER`, and the caller owns the failure policy from the
 * returned outcome. Calls and failures are recorded in the same soak counters
 * as the shadow path (a failed primary evaluation counts as a `fallback`) so
 * `/v1/capabilities` and `bun run blood:probe` keep visibility for retired
 * families.
 */
function notePrimaryFailure(family: string, current: boolean): void {
  if (!current) return;
  shadowState.fallbacks += 1;
  familyShadowState(family).fallbacks += 1;
}

function workerFailureOutcome(error: Error): BloodKernelPrimaryOutcome<never> {
  if (error instanceof BloodKernelWorkerError) {
    return { ok: false, code: error.code, message: error.message };
  }
  return { ok: false, code: "worker_crashed", message: error.message };
}

export async function runBloodKernelPrimary<T>(
  options: BloodKernelPrimaryOptions<T>,
): Promise<BloodKernelPrimaryOutcome<T>> {
  const worker = options.worker ?? sharedWorkerFor(options.env ?? process.env);
  const generation = shadowState.generation;
  shadowState.calls += 1;
  familyShadowState(options.family).calls += 1;
  if (worker === null) {
    notePrimaryFailure(options.family, shadowState.generation === generation);
    return {
      ok: false,
      code: "unavailable",
      message: "prism-blood-kernels binary not found; build it or set PRISM_BLOOD_BIN",
    };
  }
  const started = performance.now();
  let raw: string;
  try {
    raw = await worker.request(options.family, options.args);
  } catch (error) {
    const current = shadowState.generation === generation;
    notePrimaryFailure(options.family, current);
    if (current) shadowState.restarts = Math.max(shadowState.restarts, worker.restarts);
    return workerFailureOutcome(error instanceof Error ? error : new Error(String(error)));
  }
  if (shadowState.generation === generation) {
    shadowState.restarts = Math.max(shadowState.restarts, worker.restarts);
    recordLatency(options.family, performance.now() - started);
  }
  try {
    return { ok: true, value: parseBloodResult(raw, options.schema) };
  } catch (error) {
    notePrimaryFailure(options.family, shadowState.generation === generation);
    return {
      ok: false,
      code: "malformed_result",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

async function runWorkerOrFallback<T>(
  options: BloodKernelWithFallbackOptions<T>,
  worker: BloodKernelWorker | null,
): Promise<T> {
  if (worker === null) return options.fallback();
  try {
    return parseBloodResult(await worker.request(options.family, options.args), options.schema);
  } catch {
    return options.fallback();
  }
}

/**
 * Dispatch a kernel through the persistent worker when the flag is enabled,
 * falling back to the existing in-process TS computation whenever the flag is
 * off, the binary is absent, or the worker errors/times out.
 *
 * With `PRISM_BLOOD_KERNEL_SHADOW=1` the Blood result is also computed beside
 * the TypeScript oracle and compared: mismatches are counted and logged
 * (redacted, rate-limited per family/pool), and the TypeScript value is
 * returned. The shadow mode is independent of the worker flag, and when the
 * worker flag is off it never changes the returned value.
 */
export async function runBloodKernelWithFallback<T>(
  options: BloodKernelWithFallbackOptions<T>,
): Promise<T> {
  const env = options.env ?? process.env;
  const workerEnabled = bloodKernelWorkerEnabled(env);
  const shadowEnabled = bloodKernelShadowEnabled(env);
  if (!workerEnabled && !shadowEnabled) return options.fallback();

  const worker = options.worker ?? sharedWorkerFor(env);
  if (!shadowEnabled) return runWorkerOrFallback(options, worker);
  return runShadowComparison(options, workerEnabled, worker);
}

function positiveDuration(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

/** One kernel task whose family is Blood-primary (no in-process TS mirror). */
export interface BloodKernelPrimaryTask<T> {
  readonly family: string;
  readonly args: JsonValue;
  readonly schema: z.ZodType<T>;
}

export interface BloodKernelBatchPrimaryOptions {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

// oxlint-disable-next-line complexity -- primary batch handles worker failures, counters, and per-item decode.
async function runPrimaryBatch(
  tasks: readonly BloodKernelPrimaryTask<unknown>[],
  options: BloodKernelBatchPrimaryOptions,
): Promise<unknown[]> {
  if (tasks.length === 0) return [];
  const env = options.env ?? process.env;
  const worker = options.worker ?? sharedWorkerFor(env);
  const firstFamily = tasks[0]?.family ?? "batch";
  shadowState.calls += tasks.length;
  for (const task of tasks) familyShadowState(task.family).calls += 1;
  if (worker === null) {
    shadowState.fallbacks += tasks.length;
    for (const task of tasks) familyShadowState(task.family).fallbacks += 1;
    throw new BloodKernelWorkerError(
      "unavailable",
      firstFamily,
      "prism-blood-kernels binary not found; build it or set PRISM_BLOOD_BIN",
    );
  }
  const generation = shadowState.generation;
  const started = performance.now();
  let outcomes: readonly BloodKernelBatchOutcome[];
  try {
    outcomes = await worker.requestBatch(
      tasks.map((task) => ({ family: task.family, args: task.args })),
    );
  } catch (error) {
    if (shadowState.generation === generation) {
      shadowState.fallbacks += tasks.length;
      for (const task of tasks) familyShadowState(task.family).fallbacks += 1;
      shadowState.restarts = Math.max(shadowState.restarts, worker.restarts);
    }
    if (error instanceof BloodKernelWorkerError) throw error;
    throw new BloodKernelWorkerError(
      "worker_crashed",
      firstFamily,
      error instanceof Error ? error.message : String(error),
    );
  }
  if (shadowState.generation === generation) {
    shadowState.restarts = Math.max(shadowState.restarts, worker.restarts);
  }
  const elapsed = performance.now() - started;
  const values: unknown[] = [];
  let failure: BloodKernelWorkerError | null = null;
  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index];
    if (task === undefined) continue;
    const outcome = outcomes[index];
    if (outcome === undefined || !outcome.ok) {
      const message =
        outcome === undefined
          ? "Blood kernel batch response omitted an item"
          : outcome.error.message;
      const code = outcome === undefined ? "protocol_error" : outcome.error.code;
      failure ??= new BloodKernelWorkerError("kernel_error", task.family, message, code);
      if (shadowState.generation === generation) {
        shadowState.fallbacks += 1;
        familyShadowState(task.family).fallbacks += 1;
      }
      values.push(undefined);
      continue;
    }
    try {
      values.push(parseBloodResult(outcome.result, task.schema));
      if (shadowState.generation === generation) recordFamilyLatency(task.family, elapsed);
    } catch (error) {
      if (shadowState.generation === generation) {
        shadowState.fallbacks += 1;
        familyShadowState(task.family).fallbacks += 1;
      }
      failure ??= new BloodKernelWorkerError(
        "protocol_error",
        task.family,
        error instanceof Error ? error.message : String(error),
      );
      values.push(undefined);
    }
  }
  if (shadowState.generation === generation) recordAggregateLatency(elapsed);
  if (failure !== null) throw failure;
  return values;
}

/**
 * Dispatch a batch of Blood-primary kernel tasks. Primary families have no
 * in-process TypeScript mirror: the persistent worker is always used regardless
 * of the opt-in flags, and a missing binary, worker error, timeout, typed
 * per-item error, or unparseable result rejects with a typed
 * `BloodKernelWorkerError` so the caller can apply its fail-closed policy.
 * Every execution is recorded in the soak counters.
 */
export async function runBloodKernelBatchPrimary<
  T extends readonly BloodKernelPrimaryTask<unknown>[],
>(
  tasks: T,
  options: BloodKernelBatchPrimaryOptions = {},
): Promise<{ -readonly [K in keyof T]: T[K] extends BloodKernelPrimaryTask<infer U> ? U : never }> {
  const list: readonly BloodKernelPrimaryTask<unknown>[] = tasks;
  const values = await runPrimaryBatch(list, options);
  // SAFETY: runPrimaryBatch returns one parsed value per task in order.
  return values as {
    -readonly [K in keyof T]: T[K] extends BloodKernelPrimaryTask<infer U> ? U : never;
  };
}

/** One kernel evaluation inside a batched fallback request. */
export interface BloodKernelBatchFallbackTask<T> {
  readonly family: string;
  readonly args: JsonValue;
  readonly schema: z.ZodType<T>;
  readonly fallback: () => T;
  /**
   * Blood-primary family: dispatch through the worker regardless of the
   * opt-in worker/shadow flags, and use `fallback` as the worker-unavailable
   * failure policy instead of a TypeScript oracle.
   */
  readonly primary?: boolean | undefined;
}

export interface BloodKernelBatchFallbackOptions {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Opaque pool label used only to rate-limit redacted mismatch warnings. */
  readonly pool?: string | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly warn?: ((line: string) => void) | undefined;
  readonly mismatchLogIntervalMs?: number | undefined;
}

function logPrimaryFallback(
  family: string,
  options: BloodKernelBatchFallbackOptions,
  nowMs: number,
): void {
  const key = `primary|${safeLabel(family)}`;
  const interval = positiveDuration(
    options.mismatchLogIntervalMs,
    DEFAULT_MISMATCH_LOG_INTERVAL_MS,
  );
  const lastLogAt = shadowState.lastLogAtMs.get(key);
  if (lastLogAt !== undefined && nowMs - lastLogAt < interval) return;
  shadowState.lastLogAtMs.set(key, nowMs);
  const line = JSON.stringify({
    level: "warn",
    event: "blood_kernel_primary_fallback",
    family: safeLabel(family),
    pool: options.pool === undefined ? null : safeLabel(options.pool),
    message: `Blood primary kernel unavailable for ${safeLabel(family)}; applying the family's documented worker-absent failure policy`,
  });
  const sink = options.warn ?? ((text: string) => logger.warn(text));
  sink(line);
}

/**
 * Batched twin of `runBloodKernelWithFallback`: evaluates several kernel
 * requests in ONE NDJSON round-trip through the persistent worker, falling
 * back per item to the in-process TS oracle on any worker error, timeout,
 * typed per-item error, unparseable result, or shadow mismatch. With both
 * flags off the worker is never started and every fallback is returned —
 * except for `primary` tasks, which always dispatch and use their `fallback`
 * as the worker-unavailable failure policy.
 */
// oxlint-disable-next-line complexity -- batched fallback handles flags, errors, shadow, and per-item decode.
export async function runBloodKernelBatchWithFallback(
  tasks: readonly BloodKernelBatchFallbackTask<unknown>[],
  options: BloodKernelBatchFallbackOptions = {},
): Promise<readonly unknown[]> {
  if (tasks.length === 0) return [];
  const env = options.env ?? process.env;
  const workerEnabled = bloodKernelWorkerEnabled(env);
  const shadowEnabled = bloodKernelShadowEnabled(env);
  const flagsOn = workerEnabled || shadowEnabled;
  const hasPrimary = tasks.some((task) => task.primary === true);
  if (!flagsOn && !hasPrimary) return tasks.map((task) => task.fallback());

  const dispatchIndexes: number[] = [];
  tasks.forEach((task, index) => {
    if (task.primary === true || flagsOn) dispatchIndexes.push(index);
  });

  const generation = shadowState.generation;
  const worker = options.worker ?? sharedWorkerFor(env);
  if (worker === null) {
    const current = shadowState.generation === generation;
    tasks.forEach((task, index) => {
      if (!dispatchIndexes.includes(index)) return;
      if (task.primary === true) {
        if (current) {
          shadowState.fallbacks += 1;
          familyShadowState(task.family).fallbacks += 1;
        }
        logPrimaryFallback(task.family, options, options.nowMs?.() ?? Date.now());
      } else if (shadowEnabled && current) {
        shadowState.fallbacks += 1;
        familyShadowState(task.family).fallbacks += 1;
      }
    });
    return tasks.map((task) => task.fallback());
  }

  const started = performance.now();
  let outcomes: readonly BloodKernelBatchOutcome[] | null = null;
  try {
    outcomes = await worker.requestBatch(
      dispatchIndexes.map((index) => {
        const task = tasks[index]!;
        return { family: task.family, args: task.args };
      }),
    );
  } catch {
    outcomes = null;
  }
  const current = shadowState.generation === generation;
  if (shadowEnabled && current) {
    shadowState.restarts = Math.max(shadowState.restarts, worker.restarts);
  }
  if (outcomes === null) {
    dispatchIndexes.forEach((index) => {
      const task = tasks[index]!;
      if (task.primary === true) {
        if (current) {
          shadowState.fallbacks += 1;
          familyShadowState(task.family).fallbacks += 1;
        }
        logPrimaryFallback(task.family, options, options.nowMs?.() ?? Date.now());
      } else if (shadowEnabled && current) {
        shadowState.fallbacks += 1;
        familyShadowState(task.family).fallbacks += 1;
      }
    });
    return tasks.map((task) => task.fallback());
  }
  const results = outcomes;
  const outcomeByTask = new Map<number, BloodKernelBatchOutcome>();
  dispatchIndexes.forEach((taskIndex, resultIndex) => {
    const outcome = results[resultIndex];
    if (outcome !== undefined) outcomeByTask.set(taskIndex, outcome);
  });

  if (shadowEnabled && current) {
    shadowState.calls += dispatchIndexes.length;
    for (const index of dispatchIndexes) familyShadowState(tasks[index]!.family).calls += 1;
    const elapsed = performance.now() - started;
    recordAggregateLatency(elapsed);
    for (const index of dispatchIndexes) recordFamilyLatency(tasks[index]!.family, elapsed);
  }

  // oxlint-disable-next-line complexity -- per-item outcome, decode, and reset-generation checks.
  return tasks.map((task, index) => {
    const outcome = outcomeByTask.get(index);
    if (task.primary === true) {
      if (outcome === undefined || !outcome.ok) {
        if (current) {
          shadowState.fallbacks += 1;
          familyShadowState(task.family).fallbacks += 1;
        }
        logPrimaryFallback(task.family, options, options.nowMs?.() ?? Date.now());
        return task.fallback();
      }
      try {
        const bloodValue = parseBloodResult(outcome.result, task.schema);
        if (!shadowEnabled && current) {
          shadowState.calls += 1;
          familyShadowState(task.family).calls += 1;
          recordLatency(task.family, performance.now() - started);
        }
        return bloodValue;
      } catch {
        if (current) {
          shadowState.fallbacks += 1;
          familyShadowState(task.family).fallbacks += 1;
        }
        logPrimaryFallback(task.family, options, options.nowMs?.() ?? Date.now());
        return task.fallback();
      }
    }
    if (!shadowEnabled) {
      if (outcome === undefined || !outcome.ok) return task.fallback();
      try {
        return parseBloodResult(outcome.result, task.schema);
      } catch {
        return task.fallback();
      }
    }
    const tsValue = task.fallback();
    if (outcome === undefined || !outcome.ok) {
      if (current) {
        shadowState.fallbacks += 1;
        familyShadowState(task.family).fallbacks += 1;
      }
      return tsValue;
    }
    let bloodValue: unknown;
    try {
      bloodValue = parseBloodResult(outcome.result, task.schema);
    } catch {
      if (current) {
        shadowState.fallbacks += 1;
        familyShadowState(task.family).fallbacks += 1;
      }
      return tsValue;
    }
    const bloodText = normalizeForCompare(bloodValue);
    const oracleText = normalizeForCompare(tsValue);
    if (bloodText === oracleText) return workerEnabled ? bloodValue : tsValue;
    const nowMs = options.nowMs?.() ?? Date.now();
    if (current) {
      shadowState.mismatches += 1;
      shadowState.lastMismatchFamily = task.family;
      shadowState.lastMismatchAtMs = nowMs;
      const familyState = familyShadowState(task.family);
      familyState.mismatches += 1;
      familyState.lastMismatchAtMs = nowMs;
    }
    logShadowMismatch(
      {
        family: task.family,
        args: task.args,
        schema: task.schema,
        fallback: () => tsValue,
        pool: options.pool,
        nowMs: options.nowMs,
        warn: options.warn,
        mismatchLogIntervalMs: options.mismatchLogIntervalMs,
      },
      digestJson(bloodText),
      digestJson(oracleText),
      nowMs,
    );
    return tsValue;
  });
}
