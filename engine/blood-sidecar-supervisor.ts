/**
 * Opt-in host supervisor for the Blood DI sidecar
 * (`prism-blood-kernels serve`, `tls.Disabled` entrypoint).
 *
 * Default-off behind `PRISM_BLOOD_SIDECAR_SUPERVISOR` (`1`/`true`/`on`): with
 * the flag unset the existing `BloodKernelWorker` spawn path is unchanged.
 * When enabled it owns:
 *
 * - secret custody: the child receives only an allowlisted environment
 *   (`PATH`, locale, loader paths, plus explicit `PRISM_BLOOD_SIDECAR_PASS_ENV`
 *   names); secrets never go through argv, and their values are redacted from
 *   stderr tails and structured log lines;
 * - process lifecycle: spawn with a bounded readiness wait, EOF-driven clean
 *   shutdown, parent-exit orphan reaping, and binary re-resolution (a changed
 *   binary fingerprint retires an idle child so the next request uses it);
 * - bounded restart with exponential backoff and a circuit breaker, with all
 *   pending requests rejected on crash/timeout/protocol error;
 * - structured JSON log events carrying a supervisor correlation id and, where
 *   relevant, the request id/family;
 * - config validation and fail-closed capability selection (`tls.Disabled`,
 *   the only layer the kernel sidecar can boot with).
 *
 * The NDJSON protocol is unchanged: one request line per call, single and
 * batch shapes identical to the `BloodKernelWorker` wire contract.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { Readable } from "node:stream";
import { bloodBinaryPath } from "./blood-binary-path.js";
import {
  bloodChildEnv,
  bloodPassEnvRejectionIssue,
  isSecretBloodEnvKey,
  readBloodPassEnvKeys,
  type BloodPassEnvRejection,
} from "./blood-custody.js";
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
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const logger = createLogger("BloodSidecarSupervisor");

export const BLOOD_SIDECAR_SUPERVISOR_FLAG = "PRISM_BLOOD_SIDECAR_SUPERVISOR";
export const BLOOD_SIDECAR_TLS_CAPABILITY_KEY = "PRISM_BLOOD_SIDECAR_TLS";

const DEFAULT_REQUEST_TIMEOUT_MS = 2_000;
const DEFAULT_RESTART_BACKOFF_MS = 100;
const DEFAULT_MAX_RESTART_BACKOFF_MS = 5_000;
const DEFAULT_MAX_RESTARTS = 5;
const DEFAULT_CIRCUIT_RESET_MS = 30_000;
const DEFAULT_MAX_STDERR_BYTES = 2_048;
const DEFAULT_MAX_PENDING_REQUESTS = 64;
const DEFAULT_SHUTDOWN_GRACE_MS = 500;

/** Capability selection for the sidecar: plaintext-only, no network I/O. */
export interface BloodSidecarCapabilities {
  readonly tls: "disabled";
}

export interface BloodSidecarSupervisorConfig {
  readonly enabled: boolean;
  readonly requestTimeoutMs: number;
  readonly restartBackoffMs: number;
  readonly maxRestartBackoffMs: number;
  readonly maxRestarts: number;
  readonly circuitResetMs: number;
  readonly maxStderrBytes: number;
  readonly maxPendingRequests: number;
  readonly readinessTimeoutMs: number;
  readonly shutdownGraceMs: number;
  readonly passEnvKeys: readonly string[];
  readonly capabilities: BloodSidecarCapabilities;
}

/** Read-only supervisor telemetry surfaced through `/v1/capabilities`. */
export interface BloodSidecarSupervisorStatus {
  readonly correlationId: string;
  readonly circuitOpen: boolean;
  readonly restarts: number;
  readonly rejectedPending: number;
  readonly sidecarRssKb: number | null;
}

export interface BloodSidecarConfigResult {
  readonly config: BloodSidecarSupervisorConfig;
  readonly issues: readonly string[];
}

function flagEnabled(env: Readonly<Record<string, string | undefined>>, key: string): boolean {
  const raw = env[key];
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on";
}

/** True only when the supervisor flag explicitly opts in (`1`, `true`, or `on`). */
export function bloodSidecarSupervisorEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return flagEnabled(env, BLOOD_SIDECAR_SUPERVISOR_FLAG);
}

/**
 * Select the sidecar's capability layer. The kernel sidecar boots with the
 * fail-closed `tls.Disabled` layer only; any other requested value is refused
 * (fail-closed) and reported as a validation issue rather than enabled.
 */
export function selectBloodSidecarCapabilities(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BloodSidecarCapabilities {
  const requested = env[BLOOD_SIDECAR_TLS_CAPABILITY_KEY];
  if (requested !== undefined && requested.trim().toLowerCase() !== "disabled") {
    return { tls: "disabled" };
  }
  return { tls: "disabled" };
}

interface NumericSpec {
  readonly key: string;
  readonly fallback: number;
  readonly min: number;
  readonly allowZero?: boolean;
}

function positiveIntEnv(
  env: Readonly<Record<string, string | undefined>>,
  spec: NumericSpec,
  issues: string[],
): number {
  const raw = env[spec.key];
  if (raw === undefined || raw.trim() === "") return spec.fallback;
  const parsed = Number(raw);
  const min = spec.allowZero === true ? 0 : spec.min;
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min) {
    issues.push(`${spec.key} must be an integer >= ${min}; using default ${spec.fallback}`);
    return spec.fallback;
  }
  return parsed;
}

function passEnvKeysFrom(env: Readonly<Record<string, string | undefined>>, issues: string[]) {
  const controlKey = "PRISM_BLOOD_SIDECAR_PASS_ENV";
  const selection = readBloodPassEnvKeys(env, controlKey);
  for (const rejection of selection.rejected) {
    issues.push(bloodPassEnvRejectionIssue(controlKey, rejection));
  }
  return selection.keys;
}

/**
 * Read and validate the supervisor configuration from env. Invalid values never
 * throw: each one becomes a redacted issue (the key name, never a value) and
 * the documented default is used so the sidecar stays fail-closed without
 * taking the engine down.
 */
export function readBloodSidecarSupervisorConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BloodSidecarConfigResult {
  const issues: string[] = [];
  const requestTimeoutMs = positiveIntEnv(
    env,
    { key: "PRISM_BLOOD_SIDECAR_REQUEST_TIMEOUT_MS", fallback: DEFAULT_REQUEST_TIMEOUT_MS, min: 1 },
    issues,
  );
  const restartBackoffMs = positiveIntEnv(
    env,
    { key: "PRISM_BLOOD_SIDECAR_RESTART_BACKOFF_MS", fallback: DEFAULT_RESTART_BACKOFF_MS, min: 0 },
    issues,
  );
  let maxRestartBackoffMs = positiveIntEnv(
    env,
    {
      key: "PRISM_BLOOD_SIDECAR_MAX_RESTART_BACKOFF_MS",
      fallback: DEFAULT_MAX_RESTART_BACKOFF_MS,
      min: 0,
    },
    issues,
  );
  if (maxRestartBackoffMs < restartBackoffMs) {
    issues.push(
      "PRISM_BLOOD_SIDECAR_MAX_RESTART_BACKOFF_MS is below the initial backoff; clamping to it",
    );
    maxRestartBackoffMs = restartBackoffMs;
  }
  const maxRestarts = positiveIntEnv(
    env,
    {
      key: "PRISM_BLOOD_SIDECAR_MAX_RESTARTS",
      fallback: DEFAULT_MAX_RESTARTS,
      min: 0,
      allowZero: true,
    },
    issues,
  );
  const circuitResetMs = positiveIntEnv(
    env,
    {
      key: "PRISM_BLOOD_SIDECAR_CIRCUIT_RESET_MS",
      fallback: DEFAULT_CIRCUIT_RESET_MS,
      min: 1,
    },
    issues,
  );
  const maxStderrBytes = positiveIntEnv(
    env,
    { key: "PRISM_BLOOD_SIDECAR_MAX_STDERR_BYTES", fallback: DEFAULT_MAX_STDERR_BYTES, min: 1 },
    issues,
  );
  const maxPendingRequests = positiveIntEnv(
    env,
    {
      key: "PRISM_BLOOD_SIDECAR_MAX_PENDING_REQUESTS",
      fallback: DEFAULT_MAX_PENDING_REQUESTS,
      min: 1,
    },
    issues,
  );
  const shutdownGraceMs = positiveIntEnv(
    env,
    { key: "PRISM_BLOOD_SIDECAR_SHUTDOWN_GRACE_MS", fallback: DEFAULT_SHUTDOWN_GRACE_MS, min: 0 },
    issues,
  );
  const requestedTls = env[BLOOD_SIDECAR_TLS_CAPABILITY_KEY];
  if (requestedTls !== undefined && requestedTls.trim().toLowerCase() !== "disabled") {
    issues.push(
      `${BLOOD_SIDECAR_TLS_CAPABILITY_KEY} only supports "disabled" until Blood TLS/crypto is audited; using disabled`,
    );
  }
  const passEnvKeys = passEnvKeysFrom(env, issues);
  return {
    issues,
    config: {
      enabled: bloodSidecarSupervisorEnabled(env),
      requestTimeoutMs,
      restartBackoffMs,
      maxRestartBackoffMs,
      maxRestarts,
      circuitResetMs,
      maxStderrBytes,
      maxPendingRequests,
      readinessTimeoutMs: requestTimeoutMs,
      shutdownGraceMs,
      passEnvKeys,
      capabilities: selectBloodSidecarCapabilities(env),
    },
  };
}

export interface BloodSidecarSupervisorOptions {
  /** Explicit binary path; defaults to the shared `bloodBinaryPath` resolution. */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Test/tuning overrides merged over the env-derived validated config. */
  readonly config?: Partial<BloodSidecarSupervisorConfig> | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly maxStderrBytes?: number | undefined;
  readonly correlationId?: string | undefined;
  /** Structured log sink (one JSON line per event); defaults to the engine logger. */
  readonly log?: ((line: string) => void) | undefined;
  /** Called with the redacted, capped stderr tail on every stderr chunk. */
  readonly onStderr?: ((tail: string) => void) | undefined;
  readonly nowMs?: (() => number) | undefined;
}

type PendingOutcome =
  | { readonly kind: "single"; readonly raw: string }
  | { readonly kind: "batch"; readonly results: readonly BloodKernelBatchOutcome[] };

interface PendingRequest {
  readonly id: string;
  readonly family: string;
  readonly kind: "single" | "batch";
  readonly expectedFamilies: readonly string[] | null;
  readonly resolve: (outcome: PendingOutcome) => void;
  readonly reject: (error: BloodKernelWorkerError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface RestartWait {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const LIVE_CHILDREN = new Set<ChildProcessWithoutNullStreams>();
let exitReaperInstalled = false;

function reapAllLiveChildren(): void {
  for (const child of LIVE_CHILDREN) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
  LIVE_CHILDREN.clear();
}

function trackLiveChild(child: ChildProcessWithoutNullStreams): void {
  LIVE_CHILDREN.add(child);
  if (exitReaperInstalled) return;
  exitReaperInstalled = true;
  process.once("exit", reapAllLiveChildren);
}

function untrackLiveChild(child: ChildProcessWithoutNullStreams): void {
  LIVE_CHILDREN.delete(child);
}

function binaryFingerprint(binary: string): string | null {
  try {
    const stat = statSync(binary);
    return `${binary}|${stat.size}|${Math.floor(stat.mtimeMs)}`;
  } catch {
    return null;
  }
}

interface UnrefablePipe {
  unref?: () => void;
}

function unrefPipe(stream: Readable): void {
  // SAFETY: piped child stdio is Socket-backed at runtime and exposes unref();
  // the @types/node Readable declaration omits it.
  (stream as UnrefablePipe).unref?.();
}

function positiveDuration(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

/**
 * Supervised Blood kernel sidecar. One `serve` child is kept alive, with
 * bounded restart/backoff on crash, pending-request rejection and structured
 * lifecycle logs.
 */
export class BloodSidecarSupervisor {
  private readonly explicitBinary: string | null | undefined;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly config: BloodSidecarSupervisorConfig;
  private readonly requestTimeoutMs: number;
  private readonly maxStderrBytes: number;
  private readonly correlationIdValue: string;
  private readonly logSink: ((line: string) => void) | undefined;
  private readonly onStderr: ((tail: string) => void) | undefined;
  private readonly nowMs: () => number;
  private readonly secrets: readonly string[];

  private child: ChildProcessWithoutNullStreams | null = null;
  private childFingerprint: string | null = null;
  private stdoutBuffer = "";
  private stderrTail = "";
  private nextId = 1;
  private pending = new Map<string, PendingRequest>();
  private restartCount = 0;
  private rejectedPendingCount = 0;
  private consecutiveFailures = 0;
  private circuitOpenUntil: number | null = null;
  private restartWait: RestartWait | null = null;
  private acquisition: Promise<ChildProcessWithoutNullStreams> | null = null;
  private spawnedBefore = false;
  private closing = false;
  private closed = false;

  constructor(options: BloodSidecarSupervisorOptions = {}) {
    const env = options.env ?? process.env;
    this.env = env;
    this.explicitBinary = options.binary;
    const parsed = readBloodSidecarSupervisorConfig(env);
    const overrides = options.config ?? {};
    const merged: BloodSidecarSupervisorConfig = { ...parsed.config, ...overrides };
    const requestTimeoutMs = positiveDuration(
      options.requestTimeoutMs ?? merged.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    this.config = {
      ...merged,
      requestTimeoutMs,
      readinessTimeoutMs: positiveDuration(merged.readinessTimeoutMs, requestTimeoutMs),
      maxStderrBytes: positiveDuration(
        options.maxStderrBytes ?? merged.maxStderrBytes,
        DEFAULT_MAX_STDERR_BYTES,
      ),
      capabilities: selectBloodSidecarCapabilities(env),
    };
    this.requestTimeoutMs = this.config.requestTimeoutMs;
    this.maxStderrBytes = this.config.maxStderrBytes;
    this.correlationIdValue = options.correlationId ?? `blood-sidecar-${randomUUID()}`;
    this.logSink = options.log;
    this.onStderr = options.onStderr;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.secrets = collectSecretValues(env, this.config.passEnvKeys);
    if (parsed.issues.length > 0) {
      this.log("warn", "blood_sidecar_config_invalid", { issues: [...parsed.issues] });
    }
  }

  /** OS pid of the live sidecar, or null when none is running. */
  get activePid(): number | null {
    return this.child?.pid ?? null;
  }

  /** Number of times a previously exited sidecar was replaced. */
  get restarts(): number {
    return this.restartCount;
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null;
  }

  /** Validated effective configuration (env + overrides). */
  get activeConfig(): BloodSidecarSupervisorConfig {
    return this.config;
  }

  /** Stable correlation id stamped on every structured supervisor log line. */
  get correlationId(): string {
    return this.correlationIdValue;
  }

  /** True while the restart circuit breaker refuses new spawns. */
  get circuitOpen(): boolean {
    return this.circuitOpenUntil !== null && this.nowMs() < this.circuitOpenUntil;
  }

  /**
   * Pending requests rejected in total (crash, timeout, protocol error,
   * kernel error reply, write failure, or close).
   */
  get rejectedPending(): number {
    return this.rejectedPendingCount;
  }

  /** Resident set size of the live sidecar in KiB, or null when unreadable. */
  get sidecarRssKb(): number | null {
    return this.readChildRssKb();
  }

  /** Read-only telemetry snapshot for `/v1/capabilities`. */
  status(): BloodSidecarSupervisorStatus {
    return {
      correlationId: this.correlationIdValue,
      circuitOpen: this.circuitOpen,
      restarts: this.restartCount,
      rejectedPending: this.rejectedPendingCount,
      sidecarRssKb: this.readChildRssKb(),
    };
  }

  private readChildRssKb(): number | null {
    const child = this.liveChild();
    if (child === null || child.pid === undefined) return null;
    try {
      const statusText = readFileSync(`/proc/${child.pid}/status`, "utf8");
      const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(statusText);
      if (match === null) return null;
      const kb = Number(match[1]);
      return Number.isFinite(kb) ? kb : null;
    } catch {
      return null;
    }
  }

  /**
   * Send one kernel request and resolve with the family's raw output text.
   * Rejects with a typed `BloodKernelWorkerError` on unavailability, backoff
   * circuit open, timeout, crash, protocol error, or kernel error.
   */
  async request(family: string, args: JsonValue): Promise<string> {
    const payload = JSON.stringify({ family, args: JSON.stringify(args) });
    const outcome = await this.send(family, "single", payload);
    if (outcome.kind !== "single") {
      throw new BloodKernelWorkerError(
        "protocol_error",
        family,
        "batch response to a single request",
      );
    }
    return outcome.raw;
  }

  /** Send several kernel requests in one NDJSON round-trip. */
  async requestBatch(items: readonly BloodKernelBatchItem[]): Promise<BloodKernelBatchOutcome[]> {
    const batch = items.map((item) => ({
      family: item.family,
      args: JSON.stringify(item.args),
    }));
    const payload = JSON.stringify({ batch });
    const outcome = await this.send(
      items[0]?.family ?? "batch",
      "batch",
      payload,
      items.map((item) => item.family),
    );
    if (outcome.kind !== "batch") {
      throw new BloodKernelWorkerError(
        "protocol_error",
        "batch",
        "single response to a batch request",
      );
    }
    return [...outcome.results];
  }

  /** Close the sidecar: reject pending requests, EOF stdin, then bounded kill. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    this.failAll("unavailable", "Blood kernel sidecar supervisor was closed");
    if (this.restartWait !== null) {
      clearTimeout(this.restartWait.timer);
      this.restartWait.resolve();
      this.restartWait = null;
    }
    const child = this.child;
    this.child = null;
    this.childFingerprint = null;
    if (child !== null) {
      untrackLiveChild(child);
      try {
        child.stdin.end();
      } catch {
        // stdin already gone.
      }
      const timer = setTimeout(() => {
        if (child.exitCode !== null) return;
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }, this.config.shutdownGraceMs);
      child.once("exit", () => clearTimeout(timer));
    }
    this.log("info", "blood_sidecar_close", { pid: child?.pid ?? null });
  }

  private resolveBinary(): string | null {
    if (this.explicitBinary !== undefined) {
      if (this.explicitBinary === null) return null;
      return existsSync(this.explicitBinary) ? this.explicitBinary : null;
    }
    return bloodBinaryPath(this.env);
  }

  private liveChild(): ChildProcessWithoutNullStreams | null {
    const child = this.child;
    if (child === null || child.exitCode !== null) return null;
    return child;
  }

  private acquireChild(): Promise<ChildProcessWithoutNullStreams> {
    if (this.closed) {
      return Promise.reject(
        new BloodKernelWorkerError("unavailable", "sidecar", "Blood kernel sidecar is closed"),
      );
    }
    const binary = this.resolveBinary();
    if (binary === null) {
      return Promise.reject(
        new BloodKernelWorkerError(
          "unavailable",
          "sidecar",
          "prism-blood-kernels binary not found; build it or set PRISM_BLOOD_BIN",
        ),
      );
    }
    const live = this.liveChild();
    if (live !== null && !this.retireIfBinaryChanged(binary, live)) {
      return Promise.resolve(live);
    }
    if (this.acquisition !== null) return this.acquisition;
    const acquisition = this.openChild(binary).finally(() => {
      if (this.acquisition === acquisition) this.acquisition = null;
    });
    this.acquisition = acquisition;
    return acquisition;
  }

  private retireIfBinaryChanged(binary: string, live: ChildProcessWithoutNullStreams): boolean {
    const fingerprint = binaryFingerprint(binary);
    const changed =
      fingerprint !== null &&
      this.childFingerprint !== null &&
      fingerprint !== this.childFingerprint;
    if (!changed || this.pending.size > 0) return false;
    this.log("info", "blood_sidecar_binary_update", { pid: live.pid ?? null });
    this.retireChild(live);
    return true;
  }

  private async openChild(binary: string): Promise<ChildProcessWithoutNullStreams> {
    const now = this.nowMs();
    if (this.circuitOpenUntil !== null) {
      if (now < this.circuitOpenUntil) {
        throw new BloodKernelWorkerError(
          "unavailable",
          "sidecar",
          "Blood kernel sidecar restart circuit is open after repeated crashes",
        );
      }
      this.circuitOpenUntil = null;
      this.consecutiveFailures = 0;
    }
    const wait = this.restartWait;
    if (wait !== null) {
      await wait.promise;
      if (this.restartWait === wait) this.restartWait = null;
    }
    if (this.closed) {
      throw new BloodKernelWorkerError("unavailable", "sidecar", "Blood kernel sidecar is closed");
    }
    const existing = this.liveChild();
    if (existing !== null) return existing;
    return this.spawnChild(binary);
  }

  private spawnChild(binary: string): Promise<ChildProcessWithoutNullStreams> {
    const fingerprint = binaryFingerprint(binary);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(binary, ["serve"], { env: this.childEnv(), stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.recordCrash(`spawn failed: ${message}`);
      return Promise.reject(
        new BloodKernelWorkerError("unavailable", "sidecar", `sidecar failed to start: ${message}`),
      );
    }
    this.child = child;
    this.childFingerprint = fingerprint;
    this.stdoutBuffer = "";
    this.stderrTail = "";
    if (this.spawnedBefore) this.restartCount += 1;
    this.spawnedBefore = true;
    trackLiveChild(child);
    this.log("info", "blood_sidecar_spawn", { pid: child.pid ?? null });
    // An idle persistent sidecar must not keep a one-shot process alive: unref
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
      this.protocolError(
        "sidecar stdout closed with a truncated response frame",
        "truncated_frame",
      );
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (this.child === child) this.noteStderr(chunk);
    });
    child.stdin.on("error", (error: Error) => {
      if (this.child !== child) return;
      const message = this.redact(`sidecar stdin failed: ${error.message}`);
      this.log("warn", "blood_sidecar_stdin_error", { pid: child.pid ?? null, detail: message });
      this.failAll("worker_crashed", message);
    });
    child.on("error", (error: Error) => {
      // A late error from a retired child must not be attributed to the
      // replacement or open the restart circuit for it.
      if (this.child !== child) return;
      this.child = null;
      this.childFingerprint = null;
      untrackLiveChild(child);
      const message = this.redact(error.message);
      this.failAll("worker_crashed", `sidecar failed to start: ${message}`);
      this.recordCrash(`spawn error: ${message}`);
    });
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      this.handleChildExit(child, code, signal);
    });
    return new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.log("error", "blood_sidecar_readiness_timeout", { pid: child.pid ?? null });
        reject(
          new BloodKernelWorkerError(
            "unavailable",
            "sidecar",
            `sidecar was not ready within ${this.config.readinessTimeoutMs}ms`,
          ),
        );
      }, this.config.readinessTimeoutMs);
      const onSpawn = (): void => {
        clearTimeout(timer);
        this.log("info", "blood_sidecar_ready", { pid: child.pid ?? null });
        resolve(child);
      };
      const onError = (error: Error): void => {
        clearTimeout(timer);
        reject(
          new BloodKernelWorkerError(
            "unavailable",
            "sidecar",
            `sidecar failed to start: ${this.redact(error.message)}`,
          ),
        );
      };
      if (child.pid !== undefined) {
        onSpawn();
        return;
      }
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
  }

  private handleChildExit(
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.child !== child) return;
    this.child = null;
    this.childFingerprint = null;
    untrackLiveChild(child);
    const detail = signal === null ? `exit ${code ?? "unknown"}` : `signal ${signal}`;
    this.log("warn", "blood_sidecar_exit", {
      pid: child.pid ?? null,
      exitCode: code,
      signal,
      stderrTail: this.stderrTail.length === 0 ? undefined : this.redact(this.stderrTail),
    });
    const truncated = this.stdoutBuffer.trim().length > 0;
    this.stdoutBuffer = "";
    if (truncated) {
      this.log("error", "blood_sidecar_protocol_error", { reason: "truncated_frame" });
      this.failAll("protocol_error", "sidecar exited with a truncated response frame");
    } else {
      this.failAll("worker_crashed", `Blood kernel sidecar exited (${detail})`);
    }
    if (this.closing) return;
    this.recordCrash(truncated ? "protocol_error" : detail);
  }

  private retireChild(child: ChildProcessWithoutNullStreams): void {
    if (this.child === child) {
      this.child = null;
      this.childFingerprint = null;
    }
    untrackLiveChild(child);
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }

  private recordCrash(detail: string): void {
    if (this.closing || this.closed) return;
    this.consecutiveFailures += 1;
    const attempt = this.consecutiveFailures;
    if (attempt > this.config.maxRestarts) {
      this.circuitOpenUntil = this.nowMs() + this.config.circuitResetMs;
      this.log("error", "blood_sidecar_circuit_open", {
        attempts: attempt,
        maxRestarts: this.config.maxRestarts,
        resetInMs: this.config.circuitResetMs,
        detail,
      });
      return;
    }
    const delayMs = Math.min(
      this.config.restartBackoffMs * 2 ** (attempt - 1),
      this.config.maxRestartBackoffMs,
    );
    this.log("warn", "blood_sidecar_restart_scheduled", { attempt, delayMs, detail });
    if (this.restartWait !== null) {
      clearTimeout(this.restartWait.timer);
      this.restartWait.resolve();
      this.restartWait = null;
    }
    let resolveWait: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    const timer = setTimeout(() => {
      if (this.restartWait?.promise === promise) this.restartWait = null;
      resolveWait();
    }, delayMs);
    this.restartWait = { promise, resolve: resolveWait, timer };
  }

  private async send(
    family: string,
    kind: "single" | "batch",
    payload: string,
    expectedFamilies: readonly string[] | null = null,
  ): Promise<PendingOutcome> {
    if (this.closed) {
      return Promise.reject(
        new BloodKernelWorkerError("unavailable", family, "Blood kernel sidecar is closed"),
      );
    }
    if (this.pending.size >= this.config.maxPendingRequests) {
      return Promise.reject(
        new BloodKernelWorkerError(
          "unavailable",
          family,
          `Blood kernel sidecar has ${this.pending.size} pending requests (limit ${this.config.maxPendingRequests})`,
        ),
      );
    }
    try {
      const child = await this.acquireChild();
      return await this.dispatch(child, family, kind, payload, expectedFamilies);
    } catch (error) {
      if (error instanceof BloodKernelWorkerError) {
        throw new BloodKernelWorkerError(error.code, family, error.message, error.workerCode);
      }
      throw new BloodKernelWorkerError(
        "unavailable",
        family,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private dispatch(
    child: ChildProcessWithoutNullStreams,
    family: string,
    kind: "single" | "batch",
    payload: string,
    expectedFamilies: readonly string[] | null,
  ): Promise<PendingOutcome> {
    if (this.closed) {
      return Promise.reject(
        new BloodKernelWorkerError("unavailable", family, "Blood kernel sidecar is closed"),
      );
    }
    if (child.exitCode !== null || this.child !== child) {
      return Promise.reject(
        new BloodKernelWorkerError("worker_crashed", family, "Blood kernel sidecar exited"),
      );
    }
    const id = String(this.nextId++);
    const line = `{"id":${JSON.stringify(id)},${payload.slice(1)}\n`;
    return new Promise<PendingOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.rejectedPendingCount += 1;
        this.log("warn", "blood_sidecar_request_timeout", { requestId: id, family });
        reject(
          new BloodKernelWorkerError(
            "timeout",
            family,
            `Blood kernel request timed out after ${this.requestTimeoutMs}ms`,
          ),
        );
        this.failAll("timeout", "sidecar timed out on a request");
        this.killChild();
      }, this.requestTimeoutMs);
      this.pending.set(id, { id, family, kind, expectedFamilies, resolve, reject, timer });
      try {
        child.stdin.write(line, (error) => {
          if (error === undefined || error === null) return;
          const pending = this.pending.get(id);
          if (pending === undefined) return;
          this.pending.delete(id);
          clearTimeout(pending.timer);
          const message = this.redact(`sidecar write failed: ${error.message}`);
          this.rejectedPendingCount += 1;
          this.log("warn", "blood_sidecar_write_error", { requestId: id, family });
          pending.reject(new BloodKernelWorkerError("worker_crashed", family, message));
        });
      } catch (error) {
        const message = this.redact(error instanceof Error ? error.message : String(error));
        this.settlePending(id, new BloodKernelWorkerError("worker_crashed", family, message));
      }
    });
  }

  private killChild(): void {
    const child = this.child;
    if (child === null) return;
    try {
      child.kill("SIGKILL");
    } catch {
      // The exit event never arrives if the handle is already gone.
      this.handleChildExit(child, null, null);
    }
  }

  private protocolError(message: string, reason: string): void {
    this.stdoutBuffer = "";
    this.log("error", "blood_sidecar_protocol_error", { reason });
    this.failAll("protocol_error", message);
    const child = this.child;
    if (child !== null) {
      this.retireChild(child);
      this.recordCrash("protocol_error");
    }
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const frame = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (Buffer.byteLength(frame, "utf8") > BLOOD_KERNEL_MAX_FRAME_BYTES) {
        this.protocolError(
          `sidecar output line exceeded ${BLOOD_KERNEL_MAX_FRAME_BYTES} bytes`,
          "oversized_frame",
        );
        return;
      }
      const line = frame.trim();
      if (line.length === 0) continue;
      this.handleLine(line);
    }
    if (Buffer.byteLength(this.stdoutBuffer, "utf8") > BLOOD_KERNEL_MAX_FRAME_BYTES) {
      this.protocolError(
        `sidecar output line exceeded ${BLOOD_KERNEL_MAX_FRAME_BYTES} bytes`,
        "oversized_frame",
      );
    }
  }

  private handleLine(line: string): void {
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(line);
    } catch {
      this.noteStderr(`malformed sidecar response line: ${line.slice(0, 200)}`);
      this.protocolError("sidecar wrote malformed JSON", "malformed_json");
      return;
    }
    const batch = workerBatchResponseSchema.safeParse(rawParsed);
    if (batch.success) {
      this.settleBatchResponse(batch.data);
      return;
    }
    const parsed = workerResponseSchema.safeParse(rawParsed);
    if (!parsed.success) {
      this.noteStderr(`invalid sidecar response: ${parsed.error.message}`);
      this.protocolError("sidecar response did not match the protocol schema", "schema_mismatch");
      return;
    }
    this.settleResponse(parsed.data);
  }

  private settleResponse(response: WorkerResponse): void {
    if (response.id === null) {
      this.protocolError(
        "sidecar returned an uncorrelated response without a request id",
        "uncorrelated_response",
      );
      return;
    }
    const pending = this.pending.get(response.id);
    if (pending === undefined) {
      this.protocolError(
        "sidecar returned an uncorrelated response with an unknown or duplicate request id",
        "uncorrelated_response",
      );
      return;
    }
    if (pending.kind !== "single") {
      this.protocolError(
        "sidecar answered a batch request with a single response",
        "response_kind_mismatch",
      );
      return;
    }
    const validationError = validateWorkerSingleResponse(response, pending.family);
    if (validationError !== null) {
      this.protocolError(`sidecar ${validationError}`, "response_shape_mismatch");
      return;
    }
    this.noteHealthy();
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
      this.protocolError(
        "sidecar returned an uncorrelated response without a request id",
        "uncorrelated_response",
      );
      return;
    }
    const pending = this.pending.get(response.id);
    if (pending === undefined) {
      this.protocolError(
        "sidecar returned an uncorrelated response with an unknown or duplicate request id",
        "uncorrelated_response",
      );
      return;
    }
    if (pending.kind !== "batch") {
      this.protocolError(
        "sidecar answered a single request with a batch response",
        "response_kind_mismatch",
      );
      return;
    }
    const expectedFamilies = pending.expectedFamilies;
    if (expectedFamilies === null) {
      this.protocolError(
        "sidecar batch request missing expected family metadata",
        "response_shape_mismatch",
      );
      return;
    }
    const validationError = validateWorkerBatchResponse(response, expectedFamilies);
    if (validationError !== null) {
      this.protocolError(`sidecar ${validationError}`, "response_shape_mismatch");
      return;
    }
    this.noteHealthy();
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

  private noteHealthy(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = null;
  }

  private settlePending(id: string, outcome: PendingOutcome | BloodKernelWorkerError): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (outcome instanceof BloodKernelWorkerError) {
      this.rejectedPendingCount += 1;
      pending.reject(outcome);
    } else pending.resolve(outcome);
  }

  private failAll(code: BloodKernelWorkerErrorCode, message: string): void {
    if (this.pending.size === 0) return;
    const count = this.pending.size;
    this.rejectedPendingCount += count;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new BloodKernelWorkerError(code, pending.family, message));
    }
    this.log("warn", "blood_sidecar_pending_rejected", { count, code });
  }

  private noteStderr(chunk: string): void {
    this.stderrTail = `${this.stderrTail}${chunk}`;
    if (this.stderrTail.length > this.maxStderrBytes) {
      this.stderrTail = this.stderrTail.slice(this.stderrTail.length - this.maxStderrBytes);
    }
    this.onStderr?.(this.redact(this.stderrTail));
  }

  private childEnv(): Readonly<Record<string, string>> {
    const { env, rejected } = bloodChildEnv(this.env, {
      passEnvKeys: this.config.passEnvKeys,
    });
    this.noteChildEnvRejections(rejected);
    return env;
  }

  private noteChildEnvRejections(rejected: readonly BloodPassEnvRejection[]): void {
    if (rejected.length === 0) return;
    this.log("warn", "blood_sidecar_child_env_rejected", {
      rejected: rejected.map(({ key, reason }) => ({ key, reason })),
    });
  }

  private redact(text: string): string {
    let out = text;
    for (const secret of this.secrets) {
      out = out.split(secret).join("[REDACTED]");
    }
    return out;
  }

  private log(
    level: "info" | "warn" | "error",
    event: string,
    data: Readonly<Record<string, JsonValue | undefined>> = {},
  ): void {
    const line = this.redact(
      JSON.stringify({ level, event, correlationId: this.correlationIdValue, ...data }),
    );
    if (this.logSink !== undefined) {
      this.logSink(line);
      return;
    }
    if (level === "error") logger.error(line);
    else if (level === "warn") logger.warn(line);
    else logger.info(line);
  }
}

function collectSecretValues(
  env: Readonly<Record<string, string | undefined>>,
  passEnvKeys: readonly string[],
): string[] {
  const names = new Set<string>(passEnvKeys);
  for (const key of Object.keys(env)) {
    if (isSecretBloodEnvKey(key)) names.add(key);
  }
  const values = new Set<string>();
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && value.length >= 4) values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}
