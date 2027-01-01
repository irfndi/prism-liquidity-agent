/**
 * Supervisor for the Blood-hosted shadow tick scheduler
 * (`prism-blood-kernels orchestrate`, orchestrator protocol v1).
 *
 * Default-off behind `PRISM_BLOOD_ORCHESTRATOR=shadow`: with the flag unset no
 * child is spawned and the TypeScript loop is byte-identical. When enabled it
 * owns the child lifecycle (allowlisted environment, readiness, restart with
 * exponential backoff and a circuit breaker, request timeouts, redacted
 * stderr, orphan reaping) and drives one serial `tick_inputs` round-trip per
 * supervisor wake-up. The TypeScript supervisor remains the sole owner of
 * secrets, signing, tx submission, RPC/TLS, HTTPS feeds and the SQLite ledger
 * writer; Blood receives a redacted input document and returns a decision
 * document. The child boots with the fail-closed `tls.Disabled` layer.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Readable } from "node:stream";
import { bloodBinaryPath } from "./blood-binary-path.js";
import {
  BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
  bloodOrchestratorModeFromEnv,
  buildSchedulerConfig,
  encodeBloodOrchestratorLine,
  parseBloodOrchestratorLine,
  type BloodOrchestratorBatchItem,
  type BloodOrchestratorCandidateGateItem,
  type BloodOrchestratorCandidateGateVerdicts,
  type BloodOrchestratorExitLadderItem,
  type BloodOrchestratorExitLadderVerdicts,
  type BloodOrchestratorEnterQualityItem,
  type BloodOrchestratorEnterQualityVerdicts,
  type BloodOrchestratorEnterSkipItem,
  type BloodOrchestratorEnterSkipVerdicts,
  type BloodOrchestratorRebalanceLaneItem,
  type BloodOrchestratorRebalanceLaneVerdicts,
  type BloodOrchestratorLaunchLaneItem,
  type BloodOrchestratorLaunchLaneVerdicts,
  type BloodOrchestratorWeightedScoreItem,
  type BloodOrchestratorWeightedScoreVerdicts,
  type BloodOrchestratorExitOrderingItem,
  type BloodOrchestratorExitOrderingVerdicts,
  type BloodOrchestratorMode,
  type BloodOrchestratorReady,
  type BloodOrchestratorSchedulerState,
  type BloodOrchestratorTickDecisions,
  type BloodOrchestratorTickReason,
} from "./blood-orchestrator-protocol.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const logger = createLogger("BloodOrchestratorSupervisor");

const BLOOD_ORCHESTRATOR_REQUEST_TIMEOUT_ENV = "PRISM_BLOOD_ORCHESTRATOR_REQUEST_TIMEOUT_MS";
const BLOOD_ORCHESTRATOR_RESTART_BACKOFF_ENV = "PRISM_BLOOD_ORCHESTRATOR_RESTART_BACKOFF_MS";
const BLOOD_ORCHESTRATOR_MAX_RESTART_BACKOFF_ENV =
  "PRISM_BLOOD_ORCHESTRATOR_MAX_RESTART_BACKOFF_MS";
const BLOOD_ORCHESTRATOR_MAX_RESTARTS_ENV = "PRISM_BLOOD_ORCHESTRATOR_MAX_RESTARTS";
const BLOOD_ORCHESTRATOR_CIRCUIT_RESET_ENV = "PRISM_BLOOD_ORCHESTRATOR_CIRCUIT_RESET_MS";
const BLOOD_ORCHESTRATOR_SHUTDOWN_GRACE_ENV = "PRISM_BLOOD_ORCHESTRATOR_SHUTDOWN_GRACE_MS";
const BLOOD_SIDECAR_PASS_ENV = "PRISM_BLOOD_SIDECAR_PASS_ENV";

const DEFAULT_REQUEST_TIMEOUT_MS = 2_000;
const DEFAULT_RESTART_BACKOFF_MS = 100;
const DEFAULT_MAX_RESTART_BACKOFF_MS = 5_000;
const DEFAULT_MAX_RESTARTS = 5;
const DEFAULT_CIRCUIT_RESET_MS = 30_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 500;
const DEFAULT_MAX_STDERR_BYTES = 2_048;
const MAX_OUTPUT_FRAME_BYTES = 4 * 1024 * 1024;

const DEFAULT_CHILD_ENV_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "LD_LIBRARY_PATH",
  "TMPDIR",
] as const;

const SECRET_ENV_KEY_RE = /(?:KEY|SECRET|TOKEN|PASS|PRIVATE|MNEMONIC|SEED|AUTH)/i;

type BloodOrchestratorErrorCode =
  | "disabled"
  | "unavailable"
  | "timeout"
  | "worker_crashed"
  | "protocol_error"
  | "kernel_error"
  | "invalid_input"
  | "cadence_mismatch";

class BloodOrchestratorError extends Error {
  readonly code: BloodOrchestratorErrorCode;
  readonly seq: number | null;

  constructor(code: BloodOrchestratorErrorCode, message: string, seq: number | null = null) {
    super(message);
    this.name = "BloodOrchestratorError";
    this.code = code;
    this.seq = seq;
  }
}

export interface BloodOrchestratorSupervisorConfig {
  readonly mode: BloodOrchestratorMode;
  readonly scanIntervalMs: number;
  readonly riskSubTickMs: number;
  readonly firstTickAtMs: number;
  readonly resumeSeq: number;
  readonly requestTimeoutMs: number;
  readonly restartBackoffMs: number;
  readonly maxRestartBackoffMs: number;
  readonly maxRestarts: number;
  readonly circuitResetMs: number;
  readonly readinessTimeoutMs: number;
  readonly shutdownGraceMs: number;
  readonly maxStderrBytes: number;
  readonly passEnvKeys: readonly string[];
  readonly ledgerPath: string | null;
}

interface BloodOrchestratorConfigResult {
  readonly config: BloodOrchestratorSupervisorConfig;
  readonly issues: readonly string[];
}

export interface BloodOrchestratorStatus {
  readonly enabled: boolean;
  readonly mode: BloodOrchestratorMode;
  readonly circuitOpen: boolean;
  readonly restarts: number;
  readonly rejectedPending: number;
  readonly ticks: number;
  readonly aborts: number;
  readonly mismatches: number;
  readonly p95TickMs: number;
  readonly sidecarRssKb: number | null;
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
  const raw = env[BLOOD_SIDECAR_PASS_ENV];
  if (raw === undefined || raw.trim() === "") return [];
  const keys: string[] = [];
  for (const part of raw.split(",")) {
    const key = part.trim();
    if (key.length === 0) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      issues.push(`PRISM_BLOOD_SIDECAR_PASS_ENV entry ${JSON.stringify(key)} is not an env name`);
      continue;
    }
    keys.push(key);
  }
  return keys;
}

function readBloodOrchestratorConfig(
  env: Readonly<Record<string, string | undefined>>,
  cadence: { readonly scanIntervalMs: number; readonly riskSubTickMs?: number | undefined },
): BloodOrchestratorConfigResult {
  const issues: string[] = [];
  const modeResult = bloodOrchestratorModeFromEnv(env);
  issues.push(...modeResult.issues);
  const scanIntervalMs =
    Number.isInteger(cadence.scanIntervalMs) && cadence.scanIntervalMs > 0
      ? cadence.scanIntervalMs
      : 60_000;
  if (scanIntervalMs !== cadence.scanIntervalMs) {
    issues.push("scanIntervalMs must be a positive integer; using 60000");
  }
  const requestedRiskSubTick = cadence.riskSubTickMs ?? 0;
  const riskSubTickMs =
    Number.isInteger(requestedRiskSubTick) &&
    requestedRiskSubTick >= 0 &&
    requestedRiskSubTick < scanIntervalMs
      ? requestedRiskSubTick
      : 0;
  const requestTimeoutMs = positiveIntEnv(
    env,
    {
      key: BLOOD_ORCHESTRATOR_REQUEST_TIMEOUT_ENV,
      fallback: DEFAULT_REQUEST_TIMEOUT_MS,
      min: 1,
    },
    issues,
  );
  const restartBackoffMs = positiveIntEnv(
    env,
    { key: BLOOD_ORCHESTRATOR_RESTART_BACKOFF_ENV, fallback: DEFAULT_RESTART_BACKOFF_MS, min: 0 },
    issues,
  );
  let maxRestartBackoffMs = positiveIntEnv(
    env,
    {
      key: BLOOD_ORCHESTRATOR_MAX_RESTART_BACKOFF_ENV,
      fallback: DEFAULT_MAX_RESTART_BACKOFF_MS,
      min: 0,
    },
    issues,
  );
  if (maxRestartBackoffMs < restartBackoffMs) {
    issues.push(
      "PRISM_BLOOD_ORCHESTRATOR_MAX_RESTART_BACKOFF_MS is below the initial backoff; clamping",
    );
    maxRestartBackoffMs = restartBackoffMs;
  }
  const maxRestarts = positiveIntEnv(
    env,
    {
      key: BLOOD_ORCHESTRATOR_MAX_RESTARTS_ENV,
      fallback: DEFAULT_MAX_RESTARTS,
      min: 0,
      allowZero: true,
    },
    issues,
  );
  const circuitResetMs = positiveIntEnv(
    env,
    { key: BLOOD_ORCHESTRATOR_CIRCUIT_RESET_ENV, fallback: DEFAULT_CIRCUIT_RESET_MS, min: 1 },
    issues,
  );
  const shutdownGraceMs = positiveIntEnv(
    env,
    { key: BLOOD_ORCHESTRATOR_SHUTDOWN_GRACE_ENV, fallback: DEFAULT_SHUTDOWN_GRACE_MS, min: 0 },
    issues,
  );
  return {
    issues,
    config: {
      mode: modeResult.mode,
      scanIntervalMs,
      riskSubTickMs,
      firstTickAtMs: 0,
      resumeSeq: 0,
      requestTimeoutMs,
      restartBackoffMs,
      maxRestartBackoffMs,
      maxRestarts,
      circuitResetMs,
      readinessTimeoutMs: requestTimeoutMs,
      shutdownGraceMs,
      maxStderrBytes: DEFAULT_MAX_STDERR_BYTES,
      passEnvKeys: passEnvKeysFrom(env, issues),
      ledgerPath: null,
    },
  };
}

export interface BloodOrchestratorSupervisorOptions {
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly scanIntervalMs: number;
  readonly riskSubTickMs?: number | undefined;
  readonly firstTickAtMs?: number | undefined;
  readonly resumeSeq?: number | undefined;
  readonly ledgerPath?: string | null | undefined;
  readonly config?: Partial<BloodOrchestratorSupervisorConfig> | undefined;
  readonly correlationId?: string | undefined;
  readonly log?: ((line: string) => void) | undefined;
  readonly nowMs?: (() => number) | undefined;
}

type PendingKind =
  | "ready"
  | "tick"
  | "decision"
  | "ladder"
  | "ordering"
  | "quality"
  | "skip"
  | "lane"
  | "launch"
  | "weighted"
  | "shutdown";
type PendingMessage =
  | { readonly kind: "ready"; readonly ready: BloodOrchestratorReady }
  | { readonly kind: "tick"; readonly decisions: BloodOrchestratorTickDecisions }
  | { readonly kind: "decision"; readonly verdicts: BloodOrchestratorCandidateGateVerdicts }
  | { readonly kind: "ladder"; readonly verdicts: BloodOrchestratorExitLadderVerdicts }
  | { readonly kind: "ordering"; readonly verdicts: BloodOrchestratorExitOrderingVerdicts }
  | { readonly kind: "quality"; readonly verdicts: BloodOrchestratorEnterQualityVerdicts }
  | { readonly kind: "skip"; readonly verdicts: BloodOrchestratorEnterSkipVerdicts }
  | { readonly kind: "lane"; readonly verdicts: BloodOrchestratorRebalanceLaneVerdicts }
  | { readonly kind: "launch"; readonly verdicts: BloodOrchestratorLaunchLaneVerdicts }
  | { readonly kind: "weighted"; readonly verdicts: BloodOrchestratorWeightedScoreVerdicts }
  | { readonly kind: "shutdown"; readonly done: true };

interface PendingRequest {
  readonly kind: PendingKind;
  readonly seq: number | null;
  readonly resolve: (message: PendingMessage) => void;
  readonly reject: (error: BloodOrchestratorError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ResumeWait {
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

interface UnrefablePipe {
  unref?: () => void;
}

function unrefPipe(stream: Readable): void {
  // SAFETY: piped child stdio is Socket-backed at runtime and exposes unref().
  (stream as UnrefablePipe).unref?.();
}

function positiveDuration(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function p95Of(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const p95Index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  const p95 = sorted.length === 0 ? 0 : (sorted[Math.max(0, p95Index)] ?? 0);
  return Math.round(p95 * 1_000) / 1_000;
}

function collectSecretValues(
  env: Readonly<Record<string, string | undefined>>,
  passEnvKeys: readonly string[],
): string[] {
  const values = new Set<string>();
  for (const key of passEnvKeys) {
    const value = env[key];
    if (value !== undefined && value.length >= 4) values.add(value);
  }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value.length < 4) continue;
    if (SECRET_ENV_KEY_RE.test(key)) values.add(value);
  }
  return [...values];
}

/** One supervised `prism-blood-kernels orchestrate` child. */
export class BloodOrchestratorSupervisor {
  private readonly explicitBinary: string | null | undefined;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private config: BloodOrchestratorSupervisorConfig;
  private readonly correlationIdValue: string;
  private readonly logSink: ((line: string) => void) | undefined;
  private readonly nowMs: () => number;
  private readonly secrets: readonly string[];
  private readonly onStderr: ((tail: string) => void) | undefined;

  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = "";
  private stderrTail = "";
  private pending: PendingRequest | null = null;
  private restartWait: ResumeWait | null = null;
  private acquisition: Promise<void> | null = null;
  private ready = false;
  private spawnedBefore = false;
  private restartCount = 0;
  private rejectedPendingCount = 0;
  private consecutiveFailures = 0;
  private circuitOpenUntil: number | null = null;
  private closing = false;
  private closed = false;
  private lastCommittedSeq: number;
  private decisionSeq = 0;
  private tickCount = 0;
  private abortCount = 0;
  private mismatchCount = 0;
  private latencies: number[] = [];

  constructor(options: BloodOrchestratorSupervisorOptions) {
    const env = options.env ?? process.env;
    this.env = env;
    this.explicitBinary = options.binary;
    const parsed = readBloodOrchestratorConfig(env, {
      scanIntervalMs: options.scanIntervalMs,
      riskSubTickMs: options.riskSubTickMs,
    });
    const overrides = options.config ?? {};
    const merged: BloodOrchestratorSupervisorConfig = { ...parsed.config, ...overrides };
    this.config = {
      ...merged,
      firstTickAtMs: options.firstTickAtMs ?? merged.firstTickAtMs,
      resumeSeq: options.resumeSeq ?? merged.resumeSeq,
      ledgerPath: options.ledgerPath ?? merged.ledgerPath,
      requestTimeoutMs: positiveDuration(merged.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS),
      readinessTimeoutMs: positiveDuration(merged.readinessTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS),
      shutdownGraceMs: positiveDuration(merged.shutdownGraceMs, DEFAULT_SHUTDOWN_GRACE_MS),
    };
    this.correlationIdValue = options.correlationId ?? `blood-orchestrator-${randomUUID()}`;
    this.logSink = options.log;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.secrets = collectSecretValues(env, this.config.passEnvKeys);
    this.lastCommittedSeq = this.config.resumeSeq;
    if (parsed.issues.length > 0) {
      this.log("warn", "blood_orchestrator_config_invalid", { issues: [...parsed.issues] });
    }
  }

  get activePid(): number | null {
    return this.child?.pid ?? null;
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.ready;
  }

  get circuitOpen(): boolean {
    return this.circuitOpenUntil !== null && this.nowMs() < this.circuitOpenUntil;
  }

  status(): BloodOrchestratorStatus {
    return {
      enabled: this.config.mode === "shadow",
      mode: this.config.mode,
      circuitOpen: this.circuitOpen,
      restarts: this.restartCount,
      rejectedPending: this.rejectedPendingCount,
      ticks: this.tickCount,
      aborts: this.abortCount,
      mismatches: this.mismatchCount,
      p95TickMs: p95Of(this.latencies),
      sidecarRssKb: this.readChildRssKb(),
    };
  }

  /** Record a shadow decision mismatch against the TypeScript oracle. */
  recordMismatch(): void {
    this.mismatchCount += 1;
  }

  private readChildRssKb(): number | null {
    const child = this.liveChild();
    if (child === null || child.pid === undefined) return null;
    try {
      const statusText = readFileSync(`/proc/${child.pid}/status`, "utf8");
      const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(statusText);
      return match === null ? null : Number(match[1]);
    } catch {
      return null;
    }
  }

  private childEnv(): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {};
    for (const key of DEFAULT_CHILD_ENV_KEYS) {
      const value = this.env[key];
      if (value !== undefined) out[key] = value;
    }
    for (const key of this.config.passEnvKeys) {
      const value = this.env[key];
      if (value !== undefined) out[key] = value;
    }
    return out;
  }

  private redact(text: string): string {
    let out = text;
    for (const secret of this.secrets) {
      if (secret.length === 0) continue;
      out = out.split(secret).join("[redacted]");
    }
    return out;
  }

  private log(
    level: "info" | "warn" | "error",
    event: string,
    fields: Readonly<Record<string, JsonValue | undefined>>,
  ) {
    const line = JSON.stringify({
      level,
      event,
      correlationId: this.correlationIdValue,
      ...fields,
    });
    if (this.logSink !== undefined) {
      this.logSink(line);
      return;
    }
    if (level === "error") logger.error(line);
    else if (level === "warn") logger.warn(line);
    else logger.info(line);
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

  private recordCrash(detail: string): void {
    if (this.closing || this.closed) return;
    this.consecutiveFailures += 1;
    this.ready = false;
    if (this.consecutiveFailures > this.config.maxRestarts) {
      this.circuitOpenUntil = this.nowMs() + this.config.circuitResetMs;
      this.log("error", "blood_orchestrator_circuit_open", { detail });
      this.consecutiveFailures = 0;
      return;
    }
    const exponent = Math.max(0, this.consecutiveFailures - 1);
    const delay = Math.min(
      this.config.maxRestartBackoffMs,
      this.config.restartBackoffMs * 2 ** exponent,
    );
    if (delay <= 0) return;
    let resolveWait = (): void => {};
    const promise = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    const timer = setTimeout(() => {
      if (this.restartWait !== null) this.restartWait.resolve();
    }, delay);
    timer.unref?.();
    this.restartWait = {
      promise,
      timer,
      resolve: () => {
        clearTimeout(timer);
        if (this.restartWait === wait) this.restartWait = null;
        resolveWait();
      },
    };
    const wait = this.restartWait;
  }

  private failPending(error: BloodOrchestratorError): void {
    const pending = this.pending;
    if (pending === null) return;
    this.pending = null;
    clearTimeout(pending.timer);
    this.rejectedPendingCount += 1;
    pending.reject(error);
  }

  private retireChild(child: ChildProcessWithoutNullStreams | null): void {
    if (child === null) return;
    if (this.child === child) {
      this.child = null;
    }
    untrackLiveChild(child);
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }

  async start(): Promise<BloodOrchestratorReady> {
    if (this.closed) {
      throw new BloodOrchestratorError("unavailable", "Blood orchestrator is closed");
    }
    if (this.config.mode !== "shadow") {
      throw new BloodOrchestratorError("disabled", "Blood orchestrator flag is off");
    }
    if (this.ready && this.liveChild() !== null) {
      throw new BloodOrchestratorError("protocol_error", "Blood orchestrator is already started");
    }
    if (this.acquisition !== null) {
      await this.acquisition;
      return {
        type: "orchestrator_ready",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        mode: "shadow",
        capabilities: { tls: "disabled" },
        stateVersion: 1,
      };
    }
    const acquisition = this.openChild().finally(() => {
      if (this.acquisition === acquisition) this.acquisition = null;
    });
    this.acquisition = acquisition;
    await acquisition;
    return {
      type: "orchestrator_ready",
      v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
      mode: "shadow",
      capabilities: { tls: "disabled" },
      stateVersion: 1,
    };
  }

  /** Apply a hot-reloaded cadence; the next tick restarts the child with it. */
  reconfigureCadence(scanIntervalMs: number, riskSubTickMs: number): void {
    const nextInterval =
      Number.isInteger(scanIntervalMs) && scanIntervalMs > 0
        ? scanIntervalMs
        : this.config.scanIntervalMs;
    const nextRisk =
      Number.isInteger(riskSubTickMs) && riskSubTickMs >= 0 && riskSubTickMs < nextInterval
        ? riskSubTickMs
        : 0;
    if (nextInterval === this.config.scanIntervalMs && nextRisk === this.config.riskSubTickMs) {
      return;
    }
    this.config = { ...this.config, scanIntervalMs: nextInterval, riskSubTickMs: nextRisk };
    this.ready = false;
    this.retireChild(this.child);
    this.log("info", "blood_orchestrator_cadence_reconfigured", {
      scanIntervalMs: nextInterval,
      riskSubTickMs: nextRisk,
    });
  }

  private async openChild(): Promise<void> {
    const now = this.nowMs();
    if (this.circuitOpenUntil !== null) {
      if (now < this.circuitOpenUntil) {
        throw new BloodOrchestratorError(
          "unavailable",
          "Blood orchestrator restart circuit is open after repeated crashes",
        );
      }
      this.circuitOpenUntil = null;
      this.consecutiveFailures = 0;
    }
    const wait = this.restartWait;
    if (wait !== null) {
      await wait.promise;
    }
    if (this.closed) {
      throw new BloodOrchestratorError("unavailable", "Blood orchestrator is closed");
    }
    const binary = this.resolveBinary();
    if (binary === null) {
      throw new BloodOrchestratorError(
        "unavailable",
        "prism-blood-kernels binary not found; build it or set PRISM_BLOOD_BIN",
      );
    }
    const child = this.spawnChild(binary);
    await this.waitReady(child);
    this.ready = true;
    this.sendLine(
      buildSchedulerConfig({
        scanIntervalMs: this.config.scanIntervalMs,
        firstTickAtMs: this.config.firstTickAtMs,
        resumeSeq: this.lastCommittedSeq,
        riskSubTickMs: this.config.riskSubTickMs,
        ledgerPath: this.config.ledgerPath,
      }),
    );
  }

  private spawnChild(binary: string): ChildProcessWithoutNullStreams {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(binary, ["orchestrate"], {
        env: this.childEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.recordCrash(`spawn failed: ${message}`);
      throw new BloodOrchestratorError("unavailable", `orchestrator failed to start: ${message}`);
    }
    this.child = child;
    this.stdoutBuffer = "";
    this.stderrTail = "";
    this.ready = false;
    if (this.spawnedBefore) this.restartCount += 1;
    this.spawnedBefore = true;
    trackLiveChild(child);
    this.log("info", "blood_orchestrator_spawn", { pid: child.pid ?? null });
    child.unref();
    unrefPipe(child.stdout);
    unrefPipe(child.stderr);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.noteStderr(chunk));
    child.stdin.on("error", (error: Error) => {
      if (this.child !== child) return;
      const message = this.redact(`orchestrator stdin failed: ${error.message}`);
      this.failPending(new BloodOrchestratorError("worker_crashed", message));
    });
    child.on("error", (error: Error) => {
      if (this.child === child) {
        this.child = null;
        untrackLiveChild(child);
      }
      this.ready = false;
      this.failPending(new BloodOrchestratorError("worker_crashed", this.redact(error.message)));
      this.recordCrash(`spawn error: ${this.redact(error.message)}`);
    });
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = false;
      untrackLiveChild(child);
      const detail = signal === null ? `exit ${code ?? "unknown"}` : `signal ${signal}`;
      this.log("warn", "blood_orchestrator_exit", {
        pid: child.pid ?? null,
        exitCode: code,
        signal,
        stderrTail: this.stderrTail.length === 0 ? undefined : this.redact(this.stderrTail),
      });
      if (this.pending?.kind === "shutdown") {
        const pending = this.pending;
        this.pending = null;
        clearTimeout(pending.timer);
        pending.resolve({ kind: "shutdown", done: true });
        return;
      }
      this.failPending(
        new BloodOrchestratorError("worker_crashed", `Blood orchestrator exited (${detail})`),
      );
      if (!this.closing) this.recordCrash(detail);
    });
    return child;
  }

  private waitReady(child: ChildProcessWithoutNullStreams): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.kind !== "ready") return;
        this.pending = null;
        this.rejectedPendingCount += 1;
        this.recordCrash("readiness timeout");
        this.retireChild(child);
        reject(
          new BloodOrchestratorError(
            "timeout",
            `orchestrator was not ready within ${this.config.readinessTimeoutMs}ms`,
          ),
        );
      }, this.config.readinessTimeoutMs);
      this.pending = {
        kind: "ready",
        seq: null,
        timer,
        resolve: () => resolve(),
        reject: (error) => reject(error),
      };
    });
  }

  private noteStderr(chunk: string): void {
    const combined = `${this.stderrTail}${chunk}`;
    this.stderrTail =
      combined.length > this.config.maxStderrBytes
        ? combined.slice(combined.length - this.config.maxStderrBytes)
        : combined;
    this.onStderr?.(this.redact(this.stderrTail));
  }

  private protocolError(message: string): void {
    this.stdoutBuffer = "";
    this.failPending(new BloodOrchestratorError("protocol_error", message));
    this.retireChild(this.child);
    this.recordCrash("protocol_error");
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineAt = this.stdoutBuffer.indexOf("\n");
    while (newlineAt !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineAt);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineAt + 1);
      if (Buffer.byteLength(line, "utf8") > MAX_OUTPUT_FRAME_BYTES) {
        this.protocolError(`orchestrator output line exceeded ${MAX_OUTPUT_FRAME_BYTES} bytes`);
        return;
      }
      if (line.trim().length > 0) this.handleLine(line);
      newlineAt = this.stdoutBuffer.indexOf("\n");
    }
    if (Buffer.byteLength(this.stdoutBuffer, "utf8") > MAX_OUTPUT_FRAME_BYTES) {
      this.protocolError(`orchestrator output line exceeded ${MAX_OUTPUT_FRAME_BYTES} bytes`);
    }
  }

  // oxlint-disable-next-line complexity -- dispatch over ready/decisions/aborted plus protocol-failure cleanup.
  private handleLine(line: string): void {
    let message: ReturnType<typeof parseBloodOrchestratorLine>;
    try {
      message = parseBloodOrchestratorLine(line);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.failPending(new BloodOrchestratorError("protocol_error", detail));
      this.retireChild(this.child);
      this.recordCrash("protocol_error");
      return;
    }
    if (message.type === "orchestrator_ready") {
      if (message.capabilities.tls !== "disabled") {
        this.failPending(
          new BloodOrchestratorError("protocol_error", "orchestrator did not boot tls.Disabled"),
        );
        this.retireChild(this.child);
        return;
      }
      const pending = this.pending;
      if (pending?.kind === "ready") {
        this.pending = null;
        clearTimeout(pending.timer);
        pending.resolve({ kind: "ready", ready: message });
      }
      return;
    }
    if (message.type === "tick_decisions") {
      const pending = this.pending;
      if (pending?.kind === "tick") {
        this.pending = null;
        clearTimeout(pending.timer);
        pending.resolve({ kind: "tick", decisions: message });
      }
      return;
    }
    if (message.type === "candidate_gate_verdicts") {
      const pending = this.pending;
      if (pending?.kind === "decision") {
        this.pending = null;
        clearTimeout(pending.timer);
        pending.resolve({ kind: "decision", verdicts: message });
      }
      return;
    }
    if (message.type === "exit_ladder_verdicts") {
      const pending = this.pending;
      if (pending?.kind === "ladder") {
        this.pending = null;
        clearTimeout(pending.timer);
        pending.resolve({ kind: "ladder", verdicts: message });
      }
      return;
    }
    if (message.type === "exit_ordering_verdicts") {
      const pending = this.pending;
      if (pending?.kind === "ordering") {
        this.pending = null;
        clearTimeout(pending.timer);
        pending.resolve({ kind: "ordering", verdicts: message });
      }
      return;
    }
    if (message.type === "enter_quality_verdicts") {
      const pending = this.pending;
      if (pending?.kind === "quality") {
        this.pending = null;
        clearTimeout(pending.timer);
        pending.resolve({ kind: "quality", verdicts: message });
      }
      return;
    }
    if (message.type === "enter_skip_verdicts") {
      const pending = this.pending;
      if (pending?.kind === "skip") {
        this.pending = null;
        clearTimeout(pending.timer);
        pending.resolve({ kind: "skip", verdicts: message });
      }
      return;
    }
    if (message.type === "rebalance_lane_verdicts") {
      const pending = this.pending;
      if (pending?.kind === "lane") {
        this.pending = null;
        clearTimeout(pending.timer);
        pending.resolve({ kind: "lane", verdicts: message });
      }
      return;
    }
    if (message.type === "launch_lane_verdicts") {
      const pending = this.pending;
      if (pending?.kind === "launch") {
        this.pending = null;
        clearTimeout(pending.timer);
        pending.resolve({ kind: "launch", verdicts: message });
      }
      return;
    }
    if (message.type === "weighted_score_verdicts") {
      const pending = this.pending;
      if (pending?.kind === "weighted") {
        this.pending = null;
        clearTimeout(pending.timer);
        pending.resolve({ kind: "weighted", verdicts: message });
      }
      return;
    }
    if (message.type === "tick_aborted") {
      this.abortCount += 1;
      const code = message.reason === "kernel_error" ? "kernel_error" : "invalid_input";
      this.failPending(
        new BloodOrchestratorError(
          code,
          `orchestrator aborted tick: ${message.reason}`,
          message.seq,
        ),
      );
      if (message.seq === 0) {
        this.retireChild(this.child);
        this.recordCrash(`tick_aborted:${message.reason}`);
      }
    }
  }

  private sendLine(message: Parameters<typeof encodeBloodOrchestratorLine>[0]): void {
    const child = this.liveChild();
    if (child === null) {
      throw new BloodOrchestratorError("worker_crashed", "Blood orchestrator is not running");
    }
    child.stdin.write(encodeBloodOrchestratorLine(message));
  }

  private waitFor(
    kind:
      | "tick"
      | "decision"
      | "ladder"
      | "ordering"
      | "quality"
      | "skip"
      | "lane"
      | "launch"
      | "weighted",
    seq: number,
  ): Promise<PendingMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.kind !== kind || this.pending.seq !== seq) return;
        this.pending = null;
        this.rejectedPendingCount += 1;
        this.retireChild(this.child);
        this.recordCrash("request timeout");
        reject(
          new BloodOrchestratorError(
            "timeout",
            `orchestrator ${kind} ${seq} timed out after ${this.config.requestTimeoutMs}ms`,
            seq,
          ),
        );
      }, this.config.requestTimeoutMs);
      this.pending = {
        kind,
        seq,
        timer,
        resolve,
        reject,
      };
    });
  }

  private failDecision(
    code: BloodOrchestratorErrorCode,
    detail: string,
    seq: number,
    crashDetail: string,
  ): never {
    this.retireChild(this.child);
    this.recordCrash(crashDetail);
    throw new BloodOrchestratorError(code, detail, seq);
  }

  /**
   * Run one orchestrator tick: send `tick_inputs`, await `tick_decisions`,
   * validate seq + start-to-start cadence, acknowledge with `tick_applied`,
   * and return the decisions. Throws `BloodOrchestratorError` on abort,
   * timeout, crash, or protocol violation (fail closed; the TS path is
   * untouched).
   */
  // oxlint-disable-next-line complexity -- start/validate/send/ack with fail-closed checks at each boundary.
  async runTick(input: {
    readonly seq: number;
    readonly reason: BloodOrchestratorTickReason;
    readonly tickStartedAtMs: number;
    readonly configDigest: string;
    readonly state: Readonly<Record<string, JsonValue>>;
    readonly scheduler?: BloodOrchestratorSchedulerState | undefined;
    readonly expectedNextStartAtMs?: number | undefined;
    readonly batch?: { readonly items: readonly BloodOrchestratorBatchItem[] } | undefined;
  }): Promise<BloodOrchestratorTickDecisions> {
    if (!this.ready) await this.start();
    if (input.seq <= this.lastCommittedSeq) {
      throw new BloodOrchestratorError(
        "invalid_input",
        `orchestrator seq ${input.seq} is not after last committed seq ${this.lastCommittedSeq}`,
        input.seq,
      );
    }
    const started = performance.now();
    const pendingResponse = this.waitFor("tick", input.seq);
    const batch =
      input.batch !== undefined && input.batch.items.length > 0
        ? { items: [...input.batch.items] }
        : undefined;
    try {
      this.sendLine({
        type: "tick_inputs",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        seq: input.seq,
        reason: input.reason,
        tickStartedAtMs: input.tickStartedAtMs,
        configDigest: input.configDigest,
        state: input.state,
        scheduler: input.scheduler,
        batch,
      });
    } catch (error) {
      this.failPending(
        new BloodOrchestratorError("worker_crashed", "failed to send tick_inputs", input.seq),
      );
      throw error;
    }
    const message = await pendingResponse;
    if (message.kind !== "tick") {
      throw new BloodOrchestratorError("protocol_error", "unexpected orchestrator response");
    }
    const decisions = message.decisions;
    if (decisions.seq !== input.seq) {
      this.failDecision(
        "protocol_error",
        `orchestrator answered seq ${decisions.seq} for seq ${input.seq}`,
        input.seq,
        "protocol_error",
      );
    }
    const expectedNext =
      input.expectedNextStartAtMs ?? input.tickStartedAtMs + this.config.scanIntervalMs;
    if (decisions.nextStartAtMs !== expectedNext) {
      this.failDecision(
        "cadence_mismatch",
        `orchestrator nextStartAtMs ${decisions.nextStartAtMs} !== tickStartedAtMs + scanIntervalMs (${expectedNext})`,
        input.seq,
        "cadence_mismatch",
      );
    }
    if (decisions.decisions.tickStartedAtMs !== input.tickStartedAtMs) {
      this.failDecision(
        "protocol_error",
        "orchestrator decisions tickStartedAtMs does not echo the tick input",
        input.seq,
        "protocol_error",
      );
    }
    try {
      this.sendLine({
        type: "tick_applied",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        seq: input.seq,
        applied: true,
      });
    } catch {
      // The child exited between decisions and ack; the next start restarts it.
    }
    this.lastCommittedSeq = input.seq;
    this.tickCount += 1;
    this.latencies.push(performance.now() - started);
    if (this.latencies.length > 512) this.latencies.shift();
    return decisions;
  }

  /**
   * Run one stateless candidate-gate decision assembly round-trip: send
   * `candidate_gate_inputs`, await `candidate_gate_verdicts`, validate the seq
   * echo and the result count. Throws `BloodOrchestratorError` on abort,
   * timeout, crash, or protocol violation (fail closed; the TS path is
   * untouched).
   */
  async runCandidateGate(
    items: readonly BloodOrchestratorCandidateGateItem[],
  ): Promise<BloodOrchestratorCandidateGateVerdicts> {
    if (items.length === 0) {
      throw new BloodOrchestratorError(
        "invalid_input",
        "candidate-gate request must carry at least one item",
      );
    }
    if (!this.ready) await this.start();
    this.decisionSeq += 1;
    const seq = this.decisionSeq;
    const pendingResponse = this.waitFor("decision", seq);
    try {
      this.sendLine({
        type: "candidate_gate_inputs",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        seq,
        items: [...items],
      });
    } catch (error) {
      this.failPending(
        new BloodOrchestratorError("worker_crashed", "failed to send candidate_gate_inputs", seq),
      );
      throw error;
    }
    const message = await pendingResponse;
    if (message.kind !== "decision") {
      throw new BloodOrchestratorError("protocol_error", "unexpected orchestrator response");
    }
    const verdicts = message.verdicts;
    if (verdicts.seq !== seq) {
      this.failDecision(
        "protocol_error",
        `orchestrator answered candidate-gate seq ${verdicts.seq} for seq ${seq}`,
        seq,
        "protocol_error",
      );
    }
    if (verdicts.results.length !== items.length) {
      this.failDecision(
        "protocol_error",
        `orchestrator returned ${verdicts.results.length} candidate-gate verdicts for ${items.length} items`,
        seq,
        "protocol_error",
      );
    }
    return verdicts;
  }

  /**
   * Run one stateless exit-ladder decision assembly round-trip: send
   * `exit_ladder_inputs`, await `exit_ladder_verdicts`, validate the seq echo
   * and the result count. Throws `BloodOrchestratorError` on abort, timeout,
   * crash, or protocol violation (fail closed; the TS path is untouched).
   */
  async runExitLadder(
    items: readonly BloodOrchestratorExitLadderItem[],
  ): Promise<BloodOrchestratorExitLadderVerdicts> {
    if (items.length === 0) {
      throw new BloodOrchestratorError(
        "invalid_input",
        "exit-ladder request must carry at least one item",
      );
    }
    if (!this.ready) await this.start();
    this.decisionSeq += 1;
    const seq = this.decisionSeq;
    const pendingResponse = this.waitFor("ladder", seq);
    try {
      this.sendLine({
        type: "exit_ladder_inputs",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        seq,
        ladderItems: [...items],
      });
    } catch (error) {
      this.failPending(
        new BloodOrchestratorError("worker_crashed", "failed to send exit_ladder_inputs", seq),
      );
      throw error;
    }
    const message = await pendingResponse;
    if (message.kind !== "ladder") {
      throw new BloodOrchestratorError("protocol_error", "unexpected orchestrator response");
    }
    const verdicts = message.verdicts;
    if (verdicts.seq !== seq) {
      this.failDecision(
        "protocol_error",
        `orchestrator answered exit-ladder seq ${verdicts.seq} for seq ${seq}`,
        seq,
        "protocol_error",
      );
    }
    if (verdicts.results.length !== items.length) {
      this.failDecision(
        "protocol_error",
        `orchestrator returned ${verdicts.results.length} exit-ladder verdicts for ${items.length} items`,
        seq,
        "protocol_error",
      );
    }
    return verdicts;
  }

  /**
   * Run one stateless exit-ordering decision assembly round-trip: send
   * `exit_ordering_inputs`, await `exit_ordering_verdicts`, validate the seq
   * echo and the result count. Throws `BloodOrchestratorError` on abort,
   * timeout, crash, or protocol violation (fail closed; the TS path is
   * untouched).
   */
  async runExitOrdering(
    items: readonly BloodOrchestratorExitOrderingItem[],
  ): Promise<BloodOrchestratorExitOrderingVerdicts> {
    if (items.length === 0) {
      throw new BloodOrchestratorError(
        "invalid_input",
        "exit-ordering request must carry at least one item",
      );
    }
    if (!this.ready) await this.start();
    this.decisionSeq += 1;
    const seq = this.decisionSeq;
    const pendingResponse = this.waitFor("ordering", seq);
    try {
      this.sendLine({
        type: "exit_ordering_inputs",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        seq,
        orderingItems: [...items],
      });
    } catch (error) {
      this.failPending(
        new BloodOrchestratorError("worker_crashed", "failed to send exit_ordering_inputs", seq),
      );
      throw error;
    }
    const message = await pendingResponse;
    if (message.kind !== "ordering") {
      throw new BloodOrchestratorError("protocol_error", "unexpected orchestrator response");
    }
    const verdicts = message.verdicts;
    if (verdicts.seq !== seq) {
      this.failDecision(
        "protocol_error",
        `orchestrator answered exit-ordering seq ${verdicts.seq} for seq ${seq}`,
        seq,
        "protocol_error",
      );
    }
    if (verdicts.results.length !== items.length) {
      this.failDecision(
        "protocol_error",
        `orchestrator returned ${verdicts.results.length} exit-ordering verdicts for ${items.length} items`,
        seq,
        "protocol_error",
      );
    }
    return verdicts;
  }

  /**
   * Run one stateless enter-quality decision assembly round-trip: send
   * `enter_quality_inputs`, await `enter_quality_verdicts`, validate the seq
   * echo and the result count. Throws `BloodOrchestratorError` on abort,
   * timeout, crash, or protocol violation (fail closed; the TS path is
   * untouched).
   */
  async runEnterQuality(
    items: readonly BloodOrchestratorEnterQualityItem[],
  ): Promise<BloodOrchestratorEnterQualityVerdicts> {
    if (items.length === 0) {
      throw new BloodOrchestratorError(
        "invalid_input",
        "enter-quality request must carry at least one item",
      );
    }
    if (!this.ready) await this.start();
    this.decisionSeq += 1;
    const seq = this.decisionSeq;
    const pendingResponse = this.waitFor("quality", seq);
    try {
      this.sendLine({
        type: "enter_quality_inputs",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        seq,
        qualityItems: [...items],
      });
    } catch (error) {
      this.failPending(
        new BloodOrchestratorError("worker_crashed", "failed to send enter_quality_inputs", seq),
      );
      throw error;
    }
    const message = await pendingResponse;
    if (message.kind !== "quality") {
      throw new BloodOrchestratorError("protocol_error", "unexpected orchestrator response");
    }
    const verdicts = message.verdicts;
    if (verdicts.seq !== seq) {
      this.failDecision(
        "protocol_error",
        `orchestrator answered enter-quality seq ${verdicts.seq} for seq ${seq}`,
        seq,
        "protocol_error",
      );
    }
    if (verdicts.results.length !== items.length) {
      this.failDecision(
        "protocol_error",
        `orchestrator returned ${verdicts.results.length} enter-quality verdicts for ${items.length} items`,
        seq,
        "protocol_error",
      );
    }
    return verdicts;
  }

  /**
   * Run one stateless capacity-style ENTER skip ladder decision assembly
   * round-trip: send `enter_skip_inputs`, await `enter_skip_verdicts`,
   * validate the seq echo and the result count. Throws `BloodOrchestratorError`
   * on abort, timeout, crash, or protocol violation (fail closed; the TS path
   * is untouched).
   */
  async runEnterSkip(
    items: readonly BloodOrchestratorEnterSkipItem[],
  ): Promise<BloodOrchestratorEnterSkipVerdicts> {
    if (items.length === 0) {
      throw new BloodOrchestratorError(
        "invalid_input",
        "enter-skip request must carry at least one item",
      );
    }
    if (!this.ready) await this.start();
    this.decisionSeq += 1;
    const seq = this.decisionSeq;
    const pendingResponse = this.waitFor("skip", seq);
    try {
      this.sendLine({
        type: "enter_skip_inputs",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        seq,
        skipItems: [...items],
      });
    } catch (error) {
      this.failPending(
        new BloodOrchestratorError("worker_crashed", "failed to send enter_skip_inputs", seq),
      );
      throw error;
    }
    const message = await pendingResponse;
    if (message.kind !== "skip") {
      throw new BloodOrchestratorError("protocol_error", "unexpected orchestrator response");
    }
    const verdicts = message.verdicts;
    if (verdicts.seq !== seq) {
      this.failDecision(
        "protocol_error",
        `orchestrator answered enter-skip seq ${verdicts.seq} for seq ${seq}`,
        seq,
        "protocol_error",
      );
    }
    if (verdicts.results.length !== items.length) {
      this.failDecision(
        "protocol_error",
        `orchestrator returned ${verdicts.results.length} enter-skip verdicts for ${items.length} items`,
        seq,
        "protocol_error",
      );
    }
    return verdicts;
  }

  /**
   * Run one stateless rebalance-lane decision assembly round-trip: send
   * `rebalance_lane_inputs`, await `rebalance_lane_verdicts`, validate the seq
   * echo and the result count. Throws `BloodOrchestratorError` on abort,
   * timeout, crash, or protocol violation (fail closed; the TS path is
   * untouched).
   */
  async runRebalanceLane(
    items: readonly BloodOrchestratorRebalanceLaneItem[],
  ): Promise<BloodOrchestratorRebalanceLaneVerdicts> {
    if (items.length === 0) {
      throw new BloodOrchestratorError(
        "invalid_input",
        "rebalance-lane request must carry at least one item",
      );
    }
    if (!this.ready) await this.start();
    this.decisionSeq += 1;
    const seq = this.decisionSeq;
    const pendingResponse = this.waitFor("lane", seq);
    try {
      this.sendLine({
        type: "rebalance_lane_inputs",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        seq,
        laneItems: [...items],
      });
    } catch (error) {
      this.failPending(
        new BloodOrchestratorError("worker_crashed", "failed to send rebalance_lane_inputs", seq),
      );
      throw error;
    }
    const message = await pendingResponse;
    if (message.kind !== "lane") {
      throw new BloodOrchestratorError("protocol_error", "unexpected orchestrator response");
    }
    const verdicts = message.verdicts;
    if (verdicts.seq !== seq) {
      this.failDecision(
        "protocol_error",
        `orchestrator answered rebalance-lane seq ${verdicts.seq} for seq ${seq}`,
        seq,
        "protocol_error",
      );
    }
    if (verdicts.results.length !== items.length) {
      this.failDecision(
        "protocol_error",
        `orchestrator returned ${verdicts.results.length} rebalance-lane verdicts for ${items.length} items`,
        seq,
        "protocol_error",
      );
    }
    return verdicts;
  }

  /**
   * Run one stateless launch-lane decision assembly round-trip: send
   * `launch_lane_inputs`, await `launch_lane_verdicts`, validate the seq echo
   * and the result count. Throws `BloodOrchestratorError` on abort, timeout,
   * crash, or protocol violation (fail closed; the TS path is untouched).
   */
  async runLaunchLane(
    items: readonly BloodOrchestratorLaunchLaneItem[],
  ): Promise<BloodOrchestratorLaunchLaneVerdicts> {
    if (items.length === 0) {
      throw new BloodOrchestratorError(
        "invalid_input",
        "launch-lane request must carry at least one item",
      );
    }
    if (!this.ready) await this.start();
    this.decisionSeq += 1;
    const seq = this.decisionSeq;
    const pendingResponse = this.waitFor("launch", seq);
    try {
      this.sendLine({
        type: "launch_lane_inputs",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        seq,
        launchItems: [...items],
      });
    } catch (error) {
      this.failPending(
        new BloodOrchestratorError("worker_crashed", "failed to send launch_lane_inputs", seq),
      );
      throw error;
    }
    const message = await pendingResponse;
    if (message.kind !== "launch") {
      throw new BloodOrchestratorError("protocol_error", "unexpected orchestrator response");
    }
    const verdicts = message.verdicts;
    if (verdicts.seq !== seq) {
      this.failDecision(
        "protocol_error",
        `orchestrator answered launch-lane seq ${verdicts.seq} for seq ${seq}`,
        seq,
        "protocol_error",
      );
    }
    if (verdicts.results.length !== items.length) {
      this.failDecision(
        "protocol_error",
        `orchestrator returned ${verdicts.results.length} launch-lane verdicts for ${items.length} items`,
        seq,
        "protocol_error",
      );
    }
    return verdicts;
  }

  /**
   * Run one stateless weighted-score ordering decision assembly round-trip:
   * send `weighted_score_inputs`, await `weighted_score_verdicts`, validate
   * the seq echo and the result count. Throws `BloodOrchestratorError` on
   * abort, timeout, crash, or protocol violation (fail closed; the TS path is
   * untouched).
   */
  async runWeightedScore(
    items: readonly BloodOrchestratorWeightedScoreItem[],
  ): Promise<BloodOrchestratorWeightedScoreVerdicts> {
    if (items.length === 0) {
      throw new BloodOrchestratorError(
        "invalid_input",
        "weighted-score request must carry at least one item",
      );
    }
    if (!this.ready) await this.start();
    this.decisionSeq += 1;
    const seq = this.decisionSeq;
    const pendingResponse = this.waitFor("weighted", seq);
    try {
      this.sendLine({
        type: "weighted_score_inputs",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        seq,
        weightedItems: [...items],
      });
    } catch (error) {
      this.failPending(
        new BloodOrchestratorError("worker_crashed", "failed to send weighted_score_inputs", seq),
      );
      throw error;
    }
    const message = await pendingResponse;
    if (message.kind !== "weighted") {
      throw new BloodOrchestratorError("protocol_error", "unexpected orchestrator response");
    }
    const verdicts = message.verdicts;
    if (verdicts.seq !== seq) {
      this.failDecision(
        "protocol_error",
        `orchestrator answered weighted-score seq ${verdicts.seq} for seq ${seq}`,
        seq,
        "protocol_error",
      );
    }
    if (verdicts.results.length !== items.length) {
      this.failDecision(
        "protocol_error",
        `orchestrator returned ${verdicts.results.length} weighted-score verdicts for ${items.length} items`,
        seq,
        "protocol_error",
      );
    }
    return verdicts;
  }

  /** Send a `tick_rejected` acknowledgement (the TS apply path failed). */
  rejectTick(seq: number, reason: string): void {
    try {
      this.sendLine({
        type: "tick_rejected",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        seq,
        reason,
      });
    } catch {
      // Child already gone.
    }
  }

  /** Send `shutdown`, wait for the child to drain and exit, then bound-kill. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    if (this.restartWait !== null) this.restartWait.resolve();
    const child = this.child;
    if (child === null) {
      this.failPending(new BloodOrchestratorError("unavailable", "Blood orchestrator is closed"));
      return;
    }
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const grace = setTimeout(() => {
        this.retireChild(child);
        resolve();
      }, this.config.shutdownGraceMs);
      grace.unref?.();
      child.once("exit", () => {
        clearTimeout(grace);
        resolve();
      });
    });
    try {
      this.sendLine({
        type: "shutdown",
        v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
        reason: "supervisor_close",
        drainDeadlineMs: this.config.shutdownGraceMs,
      });
    } catch {
      // Child already gone.
    }
    await exited;
    this.failPending(new BloodOrchestratorError("unavailable", "Blood orchestrator closed"));
  }
}
