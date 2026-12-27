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
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import type { JsonValue } from "./types.js";

export const BLOOD_KERNEL_WORKER_FLAG = "PRISM_BLOOD_KERNEL_WORKER";
const DEFAULT_REQUEST_TIMEOUT_MS = 2_000;
const DEFAULT_MAX_STDERR_BYTES = 2_048;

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

const workerResponseSchema = z.object({
  id: z.string().nullable(),
  family: z.string(),
  ok: z.boolean(),
  result: z.string().optional(),
  error: workerErrorSchema.optional(),
});

type WorkerResponse = z.infer<typeof workerResponseSchema>;

interface PendingRequest {
  readonly family: string;
  readonly resolve: (raw: string) => void;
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

/** True only when the worker flag explicitly opts in (`1`, `true`, or `on`). */
export function bloodKernelWorkerEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[BLOOD_KERNEL_WORKER_FLAG];
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on";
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
  }

  /** OS pid of the live worker, or null when none is running. */
  get activePid(): number | null {
    return this.child?.pid ?? null;
  }

  /** Number of times a previously exited worker was replaced. */
  get restarts(): number {
    return this.restartCount;
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null;
  }

  /**
   * Send one kernel request and resolve with the family's raw output text
   * (a JSON document for the integer kernel families). Rejects with a typed
   * `BloodKernelWorkerError` on unavailability, timeout, crash, or kernel
   * error.
   */
  request(family: string, args: JsonValue): Promise<string> {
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
    const line = `${JSON.stringify({ id, family, args: JSON.stringify(args) })}\n`;
    return new Promise<string>((resolve, reject) => {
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
      this.pending.set(id, { family, resolve, reject, timer });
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
      child = spawn(this.binary, ["serve"], {
        env: { ...this.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      this.stderrTail = error instanceof Error ? error.message : String(error);
      return null;
    }
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.onStderrChunk(chunk));
    child.stdin.on("error", (error: Error) => {
      this.failAll("worker_crashed", `worker stdin failed: ${error.message}`);
    });
    child.on("error", (error: Error) => {
      if (this.child === child) this.child = null;
      this.noteStderr(error.message);
      this.failAll("worker_crashed", `worker failed to start: ${error.message}`);
    });
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child === child) this.child = null;
      const detail = signal === null ? `exit ${code ?? "unknown"}` : `signal ${signal}`;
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

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.length === 0) continue;
      this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(line);
    } catch {
      this.noteStderr(`malformed worker response line: ${line.slice(0, 200)}`);
      this.failAll("protocol_error", "worker wrote malformed JSON");
      this.killChild();
      return;
    }
    const parsed = workerResponseSchema.safeParse(rawParsed);
    if (!parsed.success) {
      this.noteStderr(`invalid worker response shape: ${parsed.error.message}`);
      this.failAll("protocol_error", "worker response did not match the protocol schema");
      this.killChild();
      return;
    }
    this.settleResponse(parsed.data);
  }

  private failUncorrelated(response: WorkerResponse): void {
    const message = response.error?.message ?? "worker returned an uncorrelated response";
    this.failAll("protocol_error", message);
  }

  private settleResponse(response: WorkerResponse): void {
    if (response.id === null) {
      this.failUncorrelated(response);
      return;
    }
    const pending = this.pending.get(response.id);
    if (pending === undefined) return;
    if (response.ok) {
      this.settlePending(response.id, response.result ?? "");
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

  private settlePending(id: string, outcome: string | BloodKernelWorkerError | null): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (outcome instanceof BloodKernelWorkerError) {
      pending.reject(outcome);
    } else {
      pending.resolve(outcome ?? "");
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

/**
 * Dispatch a kernel through the persistent worker when the flag is enabled,
 * falling back to the existing in-process TS computation whenever the flag is
 * off, the binary is absent, or the worker errors/times out.
 */
export async function runBloodKernelWithFallback<T>(
  options: BloodKernelWithFallbackOptions<T>,
): Promise<T> {
  const env = options.env ?? process.env;
  if (!bloodKernelWorkerEnabled(env)) return options.fallback();
  const worker = options.worker ?? sharedWorkerFor(env);
  if (worker === null) return options.fallback();
  try {
    const raw = await worker.request(options.family, options.args);
    const parsed: unknown = JSON.parse(raw);
    return options.schema.parse(parsed);
  } catch {
    return options.fallback();
  }
}

function positiveDuration(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}
