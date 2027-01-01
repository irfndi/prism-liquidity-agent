/**
 * Shadow glue for the Blood-hosted tick scheduler
 * (`PRISM_BLOOD_ORCHESTRATOR=shadow`, default off).
 *
 * Called from the TypeScript scheduler loop and from the market-gate batch
 * dispatch: anchors `tickStartedAtMs` before input preparation, feeds the same
 * market-scan admission batch the TS path dispatches on refresh ticks, and
 * compares the Blood decisions with the TS decisions. Any Blood error,
 * timeout, abort or mismatch is logged and discarded — the TypeScript loop is
 * authoritative and its behaviour never changes. With the flag unset no
 * supervisor is created, no child is spawned and every hook is a no-op.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { JsonValue } from "../types.js";
import {
  bloodOrchestratorModeFromEnv,
  type BloodOrchestratorBatchItem,
  type BloodOrchestratorMode,
  type BloodOrchestratorTickReason,
} from "../blood-orchestrator-protocol.js";
import {
  BloodOrchestratorSupervisor,
  type BloodOrchestratorSupervisorConfig,
  type BloodOrchestratorStatus,
} from "../blood-orchestrator-supervisor.js";
import { createLogger } from "../logger.js";

const logger = createLogger("BloodOrchestratorShadow");
const MAX_PENDING_SHADOW_TICKS = 2;

export interface BloodOrchestratorShadowBatch {
  readonly items: readonly (BloodOrchestratorBatchItem & {
    readonly parse: (raw: string) => JsonValue;
  })[];
  readonly tsResult: Readonly<Record<string, JsonValue>>;
}

export interface BloodOrchestratorShadowStats {
  readonly enabled: boolean;
  readonly mode: BloodOrchestratorMode;
  readonly ticks: number;
  readonly mismatches: number;
  readonly aborts: number;
  readonly p95TickMs: number;
  readonly sidecarRssKb: number | null;
  readonly circuitOpen: boolean;
  readonly restarts: number;
  readonly rejectedPending: number;
}

const DISABLED_STATS: BloodOrchestratorShadowStats = {
  enabled: false,
  mode: "off",
  ticks: 0,
  mismatches: 0,
  aborts: 0,
  p95TickMs: 0,
  sidecarRssKb: null,
  circuitOpen: false,
  restarts: 0,
  rejectedPending: 0,
};

export function bloodOrchestratorShadowEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return bloodOrchestratorModeFromEnv(env).mode === "shadow";
}

const jsonValueSchema = z.json();

function canonicalJson(value: JsonValue): string {
  const array = z.array(jsonValueSchema).safeParse(value);
  if (array.success) {
    const items: JsonValue[] = array.data;
    return `[${items.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = z.record(z.string(), jsonValueSchema).safeParse(value);
  if (record.success) {
    const data: Record<string, JsonValue> = record.data;
    const entries = Object.keys(data)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(data[key] ?? null)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function configDigestOf(input: {
  readonly scanIntervalMs: number;
  readonly riskSubTickMs: number;
  readonly resumeSeq: number;
}): string {
  return createHash("sha256")
    .update(`${input.scanIntervalMs}|${input.riskSubTickMs}|${input.resumeSeq}`)
    .digest("hex")
    .slice(0, 16);
}

interface CapturedTick {
  readonly tickStartedAtMs: number;
  readonly reason: BloodOrchestratorTickReason;
  batch: BloodOrchestratorShadowBatch | null;
}

interface BloodOrchestratorShadowOptions {
  readonly supervisor: BloodOrchestratorSupervisor;
  readonly scanIntervalMs: number;
  readonly riskSubTickMs: number;
  readonly resumeSeq: number;
  readonly stateVersion?: number;
  readonly nowMs?: (() => number) | undefined;
}

class BloodOrchestratorShadow {
  private readonly supervisor: BloodOrchestratorSupervisor;
  private configDigest: string;
  private readonly stateVersion: number;
  private readonly digestResumeSeq: number;
  private scanIntervalMs: number;
  private riskSubTickMs: number;
  private seq: number;
  private current: CapturedTick | null = null;
  private chain: Promise<void> = Promise.resolve();
  private pendingTicks = 0;
  private mismatchCount = 0;
  private closing = false;

  constructor(options: BloodOrchestratorShadowOptions) {
    this.supervisor = options.supervisor;
    this.seq = options.resumeSeq;
    this.stateVersion = options.stateVersion ?? 1;
    this.digestResumeSeq = options.resumeSeq;
    this.scanIntervalMs = options.scanIntervalMs;
    this.riskSubTickMs = options.riskSubTickMs;
    this.configDigest = configDigestOf({
      scanIntervalMs: options.scanIntervalMs,
      riskSubTickMs: options.riskSubTickMs,
      resumeSeq: options.resumeSeq,
    });
  }

  /** Anchor the tick start before any input preparation runs. */
  beginTick(input: {
    readonly tickStartedAtMs: number;
    readonly reason: BloodOrchestratorTickReason;
  }): void {
    this.current = {
      tickStartedAtMs: input.tickStartedAtMs,
      reason: input.reason,
      batch: null,
    };
  }

  /** Attach the market-scan admission batch the TS path dispatched this tick. */
  captureBatch(prepare: () => BloodOrchestratorShadowBatch): void {
    if (this.current === null) return;
    const batch = prepare();
    if (batch.items.length === 0) return;
    this.current.batch = batch;
  }

  /** Apply a hot-reloaded cadence; the next tick restarts the child with it. */
  updateCadence(input: { readonly scanIntervalMs: number; readonly riskSubTickMs: number }): void {
    if (
      input.scanIntervalMs === this.scanIntervalMs &&
      input.riskSubTickMs === this.riskSubTickMs
    ) {
      return;
    }
    this.scanIntervalMs = input.scanIntervalMs;
    this.riskSubTickMs = input.riskSubTickMs;
    this.configDigest = configDigestOf({
      scanIntervalMs: this.scanIntervalMs,
      riskSubTickMs: this.riskSubTickMs,
      resumeSeq: this.digestResumeSeq,
    });
    this.supervisor.reconfigureCadence(this.scanIntervalMs, this.riskSubTickMs);
  }

  /**
   * Complete one schedule round-trip: send `tick_inputs` (with the captured
   * batch when TS dispatched one), validate cadence, compare decisions, and
   * acknowledge. Never throws; failures are logged and discarded.
   */
  finishTick(): Promise<void> {
    const tick = this.current;
    this.current = null;
    if (tick === null) return Promise.resolve();
    if (this.closing || this.pendingTicks >= MAX_PENDING_SHADOW_TICKS) {
      tick.batch = null;
      if (!this.closing) {
        logger.warn("Blood orchestrator shadow tick dropped (queue full; TS path authoritative)", {
          pendingTicks: this.pendingTicks,
        });
      }
      return Promise.resolve();
    }
    this.pendingTicks += 1;
    const run = this.chain.then(() => this.dispatch(tick));
    this.chain = run
      .catch(() => undefined)
      .finally(() => {
        this.pendingTicks = Math.max(0, this.pendingTicks - 1);
      });
    return run;
  }

  private async dispatch(tick: CapturedTick): Promise<void> {
    if (this.closing) return;
    this.seq += 1;
    const seq = this.seq;
    try {
      const decisions = await this.supervisor.runTick({
        seq,
        reason: tick.reason,
        tickStartedAtMs: tick.tickStartedAtMs,
        configDigest: this.configDigest,
        state: {
          stateVersion: this.stateVersion,
          previousSeq: seq - 1,
        },
        batch:
          tick.batch === null
            ? undefined
            : {
                items: tick.batch.items.map(({ key, family, args }) => ({ key, family, args })),
              },
      });
      if (tick.batch !== null) this.compareBatch(tick.batch, decisions.batch?.results ?? []);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("Blood orchestrator shadow tick failed (TS path authoritative)", {
        seq,
        error: detail,
      });
    }
  }

  // oxlint-disable-next-line complexity -- bounded batch comparison over keys, parse, and TS oracle decisions.
  private compareBatch(
    batch: BloodOrchestratorShadowBatch,
    results: ReadonlyArray<{ key: string; ok: boolean; result?: string | undefined }>,
  ): void {
    if (results.length !== batch.items.length) {
      this.recordMismatch("batch result count differs from the request count");
      return;
    }
    for (let index = 0; index < batch.items.length; index += 1) {
      const item = batch.items[index];
      const result = results[index];
      if (item === undefined || result === undefined) {
        this.recordMismatch("batch result missing an index");
        return;
      }
      if (result.key !== item.key) {
        this.recordMismatch(`batch result key ${result.key} !== ${item.key}`);
        return;
      }
      if (!result.ok || result.result === undefined) {
        this.recordMismatch(`batch item ${item.key} was not ok`);
        return;
      }
      let bloodValue: JsonValue;
      try {
        bloodValue = item.parse(result.result);
      } catch {
        this.recordMismatch(`batch item ${item.key} result did not parse`);
        return;
      }
      const tsValue = batch.tsResult[item.key];
      if (tsValue === undefined || canonicalJson(bloodValue) !== canonicalJson(tsValue)) {
        this.recordMismatch(`batch item ${item.key} decisions differ from the TS path`);
        return;
      }
    }
  }

  private recordMismatch(detail: string): void {
    this.mismatchCount += 1;
    this.supervisor.recordMismatch();
    logger.warn("Blood orchestrator shadow mismatch (TS path authoritative)", {
      detail,
      mismatches: this.mismatchCount,
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    this.current = null;
    await this.supervisor.close();
  }

  status(): BloodOrchestratorStatus {
    return this.supervisor.status();
  }
}

let activeShadow: BloodOrchestratorShadow | null = null;

export function startBloodOrchestratorShadow(options: {
  readonly scanIntervalMs: number;
  readonly riskSubTickMs?: number | undefined;
  readonly firstTickAtMs?: number | undefined;
  readonly resumeSeq?: number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly binary?: string | null | undefined;
  readonly config?: Partial<BloodOrchestratorSupervisorConfig> | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly log?: ((line: string) => void) | undefined;
}): BloodOrchestratorShadow | null {
  const env = options.env ?? process.env;
  const modeResult = bloodOrchestratorModeFromEnv(env);
  for (const issue of modeResult.issues) logger.warn(issue);
  if (modeResult.mode !== "shadow") return null;
  const riskSubTickMs = options.riskSubTickMs ?? 0;
  const resumeSeq = options.resumeSeq ?? 0;
  const supervisor = new BloodOrchestratorSupervisor({
    binary: options.binary,
    env,
    scanIntervalMs: options.scanIntervalMs,
    riskSubTickMs,
    firstTickAtMs: options.firstTickAtMs ?? 0,
    resumeSeq,
    config: options.config,
    nowMs: options.nowMs,
    log: options.log,
  });
  activeShadow = new BloodOrchestratorShadow({
    supervisor,
    scanIntervalMs: options.scanIntervalMs,
    riskSubTickMs,
    resumeSeq,
  });
  return activeShadow;
}

export function captureBloodOrchestratorShadowBatch(
  prepare: () => BloodOrchestratorShadowBatch,
): void {
  activeShadow?.captureBatch(prepare);
}

export function updateBloodOrchestratorShadowCadence(input: {
  readonly scanIntervalMs: number;
  readonly riskSubTickMs: number;
}): void {
  activeShadow?.updateCadence(input);
}

export async function stopBloodOrchestratorShadow(): Promise<void> {
  const shadow = activeShadow;
  activeShadow = null;
  if (shadow !== null) await shadow.close();
}

export function bloodOrchestratorShadowStats(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BloodOrchestratorShadowStats {
  const mode = bloodOrchestratorModeFromEnv(env).mode;
  if (mode !== "shadow") return DISABLED_STATS;
  if (activeShadow === null) {
    return {
      ...DISABLED_STATS,
      enabled: true,
      mode,
    };
  }
  const status = activeShadow.status();
  return {
    enabled: true,
    mode,
    ticks: status.ticks,
    mismatches: status.mismatches,
    aborts: status.aborts,
    p95TickMs: status.p95TickMs,
    sidecarRssKb: status.sidecarRssKb,
    circuitOpen: status.circuitOpen,
    restarts: status.restarts,
    rejectedPending: status.rejectedPending,
  };
}
