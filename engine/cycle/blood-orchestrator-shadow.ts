/**
 * Shadow glue for the Blood-hosted tick scheduler
 * (`PRISM_BLOOD_ORCHESTRATOR=shadow`, default off).
 *
 * Called from the TypeScript scheduler loop, the market-gate batch dispatch
 * and the heartbeat watch: anchors `tickStartedAtMs` before input preparation,
 * feeds the same market-scan admission batch the TS path dispatches on
 * refresh ticks, and attaches the scheduler state snapshot (pacing anchor,
 * cycle in-flight, tracked positions, heartbeat, overrun, shutdown) so the
 * Blood scheduler state machine answers with its next-wake plan. Every Blood
 * decision is compared with the TypeScript oracle
 * (`engine/blood-orchestrator-scheduler.ts`) and any observed TS wait-loop
 * decision. Any Blood error, timeout, abort or mismatch is logged and
 * discarded — the TypeScript loop is authoritative and its behaviour never
 * changes. With the flag unset no supervisor is created, no child is spawned
 * and every hook is a no-op.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { JsonValue } from "../types.js";
import {
  planOrchestratorSchedule,
  type OrchestratorScheduleKind,
  type OrchestratorSchedulePlan,
} from "../blood-orchestrator-scheduler.js";
import {
  bloodOrchestratorModeFromEnv,
  type BloodOrchestratorBatchItem,
  type BloodOrchestratorLedgerInputs,
  type BloodOrchestratorMode,
  type BloodOrchestratorSchedule,
  type BloodOrchestratorSchedulerState,
  type BloodOrchestratorTickReason,
} from "../blood-orchestrator-protocol.js";
import {
  orchestratorLedgerInputsEqual,
  readOrchestratorLedgerInputs,
} from "../blood-orchestrator-ledger.js";
import {
  BloodOrchestratorSupervisor,
  type BloodOrchestratorSupervisorConfig,
  type BloodOrchestratorStatus,
} from "../blood-orchestrator-supervisor.js";
import {
  candidateGateWireInput,
  type CandidateGateInput,
  type CandidateGateLeg,
} from "../blood-candidate-gates.js";
import {
  exitLadderWireInput,
  type ExitLadderInput,
  type ExitLadderVerdict,
} from "../blood-exit-ladder.js";
import {
  exitOrderingWireInput,
  type ExitOrderingInput,
  type ExitOrderingVerdict,
} from "../blood-exit-ordering.js";
import {
  enterQualityWireInput,
  type EnterQualityGates,
  type EnterQualityVerdict,
} from "../blood-enter-quality.js";
import {
  enterSkipWireInput,
  type EnterSkipGates,
  type EnterSkipVerdict,
} from "../blood-enter-skip.js";
import {
  rebalanceLaneWireInput,
  type RebalanceLaneBranches,
  type RebalanceLaneVerdict,
} from "../blood-rebalance-lane.js";
import {
  launchLaneWireInput,
  type LaunchLaneBranches,
  type LaunchLaneVerdict,
} from "../blood-launch-lane.js";
import {
  weightedScoreWireInput,
  type WeightedScoreOrderingInput,
  type WeightedScoreVerdict,
} from "../blood-weighted-score.js";
import { createLogger } from "../logger.js";

const logger = createLogger("BloodOrchestratorShadow");
const MAX_PENDING_SHADOW_TICKS = 2;
const MAX_PENDING_LAUNCH_LANE_OBSERVATIONS = 32;
const MAX_PENDING_WEIGHTED_SCORE_OBSERVATIONS = 32;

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
  readonly oracleUnavailable: number;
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
  oracleUnavailable: 0,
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

/** Scheduler state snapshot captured from the TS loop for one shadow tick. */
interface BloodOrchestratorShadowScheduler {
  readonly cycleInFlight: boolean;
  readonly trackedPositions: number;
  readonly lastHeartbeatAtMs: number | null;
  readonly shuttingDown: boolean;
  readonly cycleElapsedMs?: number | null | undefined;
}

/** Observed TS wait-loop decision compared against the Blood plan. */
export interface BloodOrchestratorWaitStepObservation {
  readonly nowMs: number;
  readonly nextStartAtMs: number;
  readonly cycleInFlight: boolean;
  readonly trackedPositions: number;
  readonly shuttingDown: boolean;
  readonly action: OrchestratorScheduleKind;
  readonly wakeAtMs: number;
  readonly runRiskSubTick: boolean;
}

interface ObservedAction {
  readonly kind: OrchestratorScheduleKind;
  readonly wakeAtMs: number;
  readonly runRiskSubTick: boolean;
}

const CANDIDATE_GATE_KEY = "candidate-gate";
const EXIT_LADDER_KEY = "exit-ladder";
const EXIT_ORDERING_KEY = "exit-ordering";
const ENTER_QUALITY_KEY = "enter-quality";
const ENTER_SKIP_KEY = "enter-skip";
const REBALANCE_LANE_KEY = "rebalance-lane";
const LAUNCH_LANE_KEY = "launch-lane";
const WEIGHTED_SCORE_KEY = "weighted-score";

/** One live candidate-gate verdict observed for shadow comparison. */
export interface BloodOrchestratorCandidateGateObservation {
  readonly input: CandidateGateInput;
  readonly tsVerdict: {
    readonly passed: boolean;
    readonly failures: readonly CandidateGateLeg[];
  };
}

/** One live exit-ladder verdict observed for shadow comparison. */
export interface BloodOrchestratorExitLadderObservation {
  readonly input: ExitLadderInput;
  readonly tsVerdict: ExitLadderVerdict;
}

/** One live exit-ordering verdict observed for shadow comparison. */
export interface BloodOrchestratorExitOrderingObservation {
  readonly input: ExitOrderingInput;
  readonly tsVerdict: ExitOrderingVerdict;
}

/** One live enter-quality verdict observed for shadow comparison. */
export interface BloodOrchestratorEnterQualityObservation {
  readonly input: EnterQualityGates;
  readonly tsVerdict: EnterQualityVerdict;
}

/** One live enter-skip ladder verdict observed for shadow comparison. */
export interface BloodOrchestratorEnterSkipObservation {
  readonly input: EnterSkipGates;
  readonly tsVerdict: EnterSkipVerdict;
}

/** One live rebalance-lane verdict observed for shadow comparison. */
export interface BloodOrchestratorRebalanceLaneObservation {
  readonly input: RebalanceLaneBranches;
  readonly tsVerdict: RebalanceLaneVerdict;
}

/** One live launch-lane verdict observed for shadow comparison. */
export interface BloodOrchestratorLaunchLaneObservation {
  readonly input: LaunchLaneBranches;
  readonly tsVerdict: LaunchLaneVerdict;
}

/** One live weighted-score ordering verdict observed for shadow comparison. */
export interface BloodOrchestratorWeightedScoreObservation {
  readonly input: WeightedScoreOrderingInput;
  readonly tsVerdict: WeightedScoreVerdict;
}

interface CapturedTick {
  readonly tickStartedAtMs: number;
  readonly reason: BloodOrchestratorTickReason;
  batch: BloodOrchestratorShadowBatch | null;
  readonly scheduler: BloodOrchestratorSchedulerState | null;
  readonly observed: ObservedAction | null;
}

interface BloodOrchestratorShadowOptions {
  readonly supervisor: BloodOrchestratorSupervisor;
  readonly scanIntervalMs: number;
  readonly riskSubTickMs: number;
  readonly resumeSeq: number;
  readonly ledgerPath: string | null;
  readonly stateVersion?: number;
  readonly nowMs?: (() => number) | undefined;
}

class BloodOrchestratorShadow {
  private readonly supervisor: BloodOrchestratorSupervisor;
  private readonly ledgerPath: string | null;
  private configDigest: string;
  private readonly stateVersion: number;
  private readonly digestResumeSeq: number;
  private scanIntervalMs: number;
  private riskSubTickMs: number;
  private seq: number;
  private current: {
    tickStartedAtMs: number;
    reason: BloodOrchestratorTickReason;
    batch: BloodOrchestratorShadowBatch | null;
  } | null = null;
  private chain: Promise<void> = Promise.resolve();
  private pendingTicks = 0;
  private pendingLaunchLaneObservations = 0;
  private pendingWeightedScoreObservations = 0;
  private mismatchCount = 0;
  private oracleUnavailableCount = 0;
  private closing = false;

  constructor(options: BloodOrchestratorShadowOptions) {
    this.supervisor = options.supervisor;
    this.ledgerPath = options.ledgerPath;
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
   * batch when TS dispatched one and the scheduler state when provided),
   * validate cadence, compare decisions, and acknowledge. Never throws;
   * failures are logged and discarded.
   */
  finishTick(input?: {
    readonly scheduler?: BloodOrchestratorShadowScheduler | undefined;
  }): Promise<void> {
    const tick = this.current;
    this.current = null;
    if (tick === null) return Promise.resolve();
    const scheduler =
      input?.scheduler === undefined
        ? null
        : {
            nextStartAtMs: tick.tickStartedAtMs + this.scanIntervalMs,
            cycleInFlight: input.scheduler.cycleInFlight,
            trackedPositions: input.scheduler.trackedPositions,
            lastHeartbeatAtMs: input.scheduler.lastHeartbeatAtMs,
            cycleElapsedMs: input.scheduler.cycleElapsedMs ?? null,
            shuttingDown: input.scheduler.shuttingDown,
          };
    return this.enqueue({
      tickStartedAtMs: tick.tickStartedAtMs,
      reason: tick.reason,
      batch: tick.batch,
      scheduler,
      observed: null,
    });
  }

  /**
   * Queue one candidate-gate verdict for shadow comparison: the Blood assembly
   * answers from the same quantized operands the TS decision core used and the
   * verdict is diffed against the observed TS verdict (never applied).
   */
  observeCandidateGate(observation: BloodOrchestratorCandidateGateObservation): Promise<void> {
    if (this.closing) return Promise.resolve();
    const run = this.chain.then(() => this.dispatchCandidateGate(observation));
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Queue one exit-ladder verdict for shadow comparison: the Blood assembly
   * answers from the same per-gate firing verdicts the live exit chain used
   * and the ladder is diffed against the observed TS verdict (never applied).
   */
  observeExitLadder(observation: BloodOrchestratorExitLadderObservation): Promise<void> {
    if (this.closing) return Promise.resolve();
    const run = this.chain.then(() => this.dispatchExitLadder(observation));
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Queue one exit-ordering verdict for shadow comparison: the Blood assembly
   * answers from the same per-gate firing verdicts and decide flags the live
   * exit chain used and the assembled decision is diffed against the observed
   * TS verdict (never applied).
   */
  observeExitOrdering(observation: BloodOrchestratorExitOrderingObservation): Promise<void> {
    if (this.closing) return Promise.resolve();
    const run = this.chain.then(() => this.dispatchExitOrdering(observation));
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Queue one enter-quality verdict for shadow comparison: the Blood assembly
   * answers from the same per-gate firing verdicts the live ENTER quality gate
   * ladder used and the assembled verdict is diffed against the observed TS
   * verdict (never applied).
   */
  observeEnterQuality(observation: BloodOrchestratorEnterQualityObservation): Promise<void> {
    if (this.closing) return Promise.resolve();
    // Snapshot the gate map: the observation is compared on a later turn.
    const snapshot: BloodOrchestratorEnterQualityObservation = {
      input: { ...observation.input },
      tsVerdict: observation.tsVerdict,
    };
    const run = this.chain.then(() => this.dispatchEnterQuality(snapshot));
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Queue one enter-skip ladder verdict for shadow comparison: the Blood
   * assembly answers from the same per-gate firing verdicts the live
   * capacity-style ENTER skip ladder used and the assembled verdict is diffed
   * against the observed TS verdict (never applied).
   */
  observeEnterSkip(observation: BloodOrchestratorEnterSkipObservation): Promise<void> {
    if (this.closing) return Promise.resolve();
    // Snapshot the gate map: the observation is compared on a later turn.
    const snapshot: BloodOrchestratorEnterSkipObservation = {
      input: { ...observation.input },
      tsVerdict: observation.tsVerdict,
    };
    const run = this.chain.then(() => this.dispatchEnterSkip(snapshot));
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Queue one rebalance-lane verdict for shadow comparison: the Blood
   * assembly answers from the same per-branch firing verdicts the live
   * `decidePhase2Position` lane used and the assembled verdict is diffed
   * against the observed TS verdict (never applied).
   */
  observeRebalanceLane(observation: BloodOrchestratorRebalanceLaneObservation): Promise<void> {
    if (this.closing) return Promise.resolve();
    // Snapshot the branch map: the observation is compared on a later turn.
    const snapshot: BloodOrchestratorRebalanceLaneObservation = {
      input: { ...observation.input },
      tsVerdict: observation.tsVerdict,
    };
    const run = this.chain.then(() => this.dispatchRebalanceLane(snapshot));
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Queue one launch-lane verdict for shadow comparison: the Blood assembly
   * answers from the same per-branch firing verdicts the live launch lane used
   * and the assembled verdict is diffed against the observed TS verdict (never
   * applied).
   */
  observeLaunchLane(observation: BloodOrchestratorLaunchLaneObservation): Promise<void> {
    if (this.closing) return Promise.resolve();
    if (this.pendingLaunchLaneObservations >= MAX_PENDING_LAUNCH_LANE_OBSERVATIONS) {
      logger.warn(
        "Blood orchestrator shadow launch-lane observation dropped (queue full; TS path authoritative)",
        { pendingLaunchLaneObservations: this.pendingLaunchLaneObservations },
      );
      return Promise.resolve();
    }
    // Snapshot the branch map: the observation is compared on a later turn.
    const snapshot: BloodOrchestratorLaunchLaneObservation = {
      input: { ...observation.input },
      tsVerdict: observation.tsVerdict,
    };
    this.pendingLaunchLaneObservations += 1;
    const run = this.chain.then(() => this.dispatchLaunchLane(snapshot));
    this.chain = run
      .catch(() => undefined)
      .finally(() => {
        this.pendingLaunchLaneObservations = Math.max(0, this.pendingLaunchLaneObservations - 1);
      });
    return run;
  }

  /**
   * Queue one weighted-score ordering verdict for shadow comparison: the
   * Blood assembly answers from the same host-quantized ppm operands the live
   * `evaluateEnterCandidateVerdict` ordering used and the assembled verdict is
   * diffed against the observed TS verdict (never applied).
   */
  observeWeightedScore(observation: BloodOrchestratorWeightedScoreObservation): Promise<void> {
    if (this.closing) return Promise.resolve();
    if (this.pendingWeightedScoreObservations >= MAX_PENDING_WEIGHTED_SCORE_OBSERVATIONS) {
      logger.warn(
        "Blood orchestrator shadow weighted-score observation dropped (queue full; TS path authoritative)",
        { pendingWeightedScoreObservations: this.pendingWeightedScoreObservations },
      );
      return Promise.resolve();
    }
    // Snapshot the operands: the observation is compared on a later turn.
    const snapshot: BloodOrchestratorWeightedScoreObservation = {
      input: { ...observation.input },
      tsVerdict: observation.tsVerdict,
    };
    this.pendingWeightedScoreObservations += 1;
    const run = this.chain.then(() => this.dispatchWeightedScore(snapshot));
    this.chain = run
      .catch(() => undefined)
      .finally(() => {
        this.pendingWeightedScoreObservations = Math.max(
          0,
          this.pendingWeightedScoreObservations - 1,
        );
      });
    return run;
  }

  /** Queue one wait-loop wake decision for shadow comparison. */
  observeWaitStep(input: BloodOrchestratorWaitStepObservation): void {
    void this.enqueue({
      tickStartedAtMs: input.nowMs,
      reason: "risk_subtick",
      batch: null,
      scheduler: {
        nextStartAtMs: input.nextStartAtMs,
        cycleInFlight: input.cycleInFlight,
        trackedPositions: input.trackedPositions,
        lastHeartbeatAtMs: null,
        cycleElapsedMs: null,
        shuttingDown: input.shuttingDown,
      },
      observed: {
        kind: input.action,
        wakeAtMs: input.wakeAtMs,
        runRiskSubTick: input.runRiskSubTick,
      },
    });
  }

  /** Queue one heartbeat staleness observation for shadow comparison. */
  observeHeartbeat(input: {
    readonly nowMs: number;
    readonly lastHeartbeatAtMs: number;
    readonly stale: boolean;
  }): void {
    void this.enqueue({
      tickStartedAtMs: input.nowMs,
      reason: "risk_subtick",
      batch: null,
      scheduler: {
        nextStartAtMs: input.nowMs + this.scanIntervalMs,
        cycleInFlight: false,
        trackedPositions: 0,
        lastHeartbeatAtMs: input.lastHeartbeatAtMs,
        cycleElapsedMs: null,
        shuttingDown: false,
      },
      observed: null,
    });
  }

  private enqueue(tick: CapturedTick): Promise<void> {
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

  // oxlint-disable-next-line complexity -- dispatch + batch + schedule comparison over one tick.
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
        scheduler: tick.scheduler ?? undefined,
        expectedNextStartAtMs: tick.scheduler?.nextStartAtMs,
        batch:
          tick.batch === null
            ? undefined
            : {
                items: tick.batch.items.map(({ key, family, args }) => ({ key, family, args })),
              },
      });
      if (tick.batch !== null) this.compareBatch(tick.batch, decisions.batch?.results ?? []);
      if (tick.scheduler !== null) {
        this.compareSchedule(tick, decisions.decisions.schedule);
      }
      this.compareLedgerInputs(decisions.decisions.ledgerInputs);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("Blood orchestrator shadow tick failed (TS path authoritative)", {
        seq,
        error: detail,
      });
    }
  }

  // oxlint-disable-next-line complexity -- field-by-field schedule parity over the oracle plan.
  private compareSchedule(tick: CapturedTick, blood: BloodOrchestratorSchedule | undefined): void {
    const scheduler = tick.scheduler;
    if (scheduler === null) return;
    const plan: OrchestratorSchedulePlan = planOrchestratorSchedule({
      nowMs: tick.tickStartedAtMs,
      scanIntervalMs: this.scanIntervalMs,
      riskSubTickMs: this.riskSubTickMs,
      nextStartAtMs: scheduler.nextStartAtMs,
      cycleInFlight: scheduler.cycleInFlight,
      trackedPositions: scheduler.trackedPositions,
      lastHeartbeatAtMs: scheduler.lastHeartbeatAtMs,
      cycleElapsedMs: scheduler.cycleElapsedMs,
      shuttingDown: scheduler.shuttingDown,
    });
    if (tick.observed !== null) {
      const observed = tick.observed;
      if (
        observed.kind !== plan.kind ||
        observed.wakeAtMs !== plan.wakeAtMs ||
        observed.runRiskSubTick !== plan.runRiskSubTick
      ) {
        this.recordMismatch(
          `TS wait step (${observed.kind}@${observed.wakeAtMs}) differs from the scheduler oracle (${plan.kind}@${plan.wakeAtMs})`,
        );
        return;
      }
    }
    if (blood === undefined) {
      this.recordMismatch("Blood tick_decisions omitted the scheduler schedule plan");
      return;
    }
    if (
      blood.kind !== plan.kind ||
      blood.wakeAtMs !== plan.wakeAtMs ||
      blood.nextStartAtMs !== plan.nextStartAtMs ||
      blood.runRiskSubTick !== plan.runRiskSubTick ||
      blood.heartbeatStale !== plan.heartbeatStale ||
      blood.heartbeatAgeMs !== plan.heartbeatAgeMs ||
      blood.overrun !== plan.overrun ||
      blood.cyclesPerDayMicro !== plan.cyclesPerDayMicro
    ) {
      this.recordMismatch("Blood scheduler plan differs from the TS scheduler oracle");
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

  // oxlint-disable-next-line complexity -- one stateless round-trip plus the verdict diff.
  private async dispatchCandidateGate(
    observation: BloodOrchestratorCandidateGateObservation,
  ): Promise<void> {
    if (this.closing) return;
    try {
      const verdicts = await this.supervisor.runCandidateGate([
        { key: CANDIDATE_GATE_KEY, input: candidateGateWireInput(observation.input) },
      ]);
      const result = verdicts.results[0];
      if (result === undefined || result.key !== CANDIDATE_GATE_KEY) {
        this.recordMismatch("Blood candidate-gate verdict missing or key mismatch");
        return;
      }
      if (
        result.passed !== observation.tsVerdict.passed ||
        canonicalJson(result.failures) !== canonicalJson([...observation.tsVerdict.failures])
      ) {
        this.recordMismatch(
          `Blood candidate-gate verdict differs from the TS verdict (passed ${String(result.passed)} vs ${String(observation.tsVerdict.passed)}, failures [${result.failures.join(",")}] vs [${observation.tsVerdict.failures.join(",")}])`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("Blood orchestrator shadow candidate-gate eval failed (TS path authoritative)", {
        error: detail,
      });
    }
  }

  // oxlint-disable-next-line complexity -- one stateless round-trip plus the ladder diff.
  private async dispatchExitLadder(
    observation: BloodOrchestratorExitLadderObservation,
  ): Promise<void> {
    if (this.closing) return;
    try {
      const verdicts = await this.supervisor.runExitLadder([
        { key: EXIT_LADDER_KEY, input: exitLadderWireInput(observation.input) },
      ]);
      const result = verdicts.results[0];
      if (result === undefined || result.key !== EXIT_LADDER_KEY) {
        this.recordMismatch("Blood exit-ladder verdict missing or key mismatch");
        return;
      }
      const ts = observation.tsVerdict;
      if (
        result.winner !== ts.winner ||
        result.action !== ts.action ||
        result.confidence_ppm !== ts.confidencePpm ||
        canonicalJson(result.fired) !== canonicalJson([...ts.fired])
      ) {
        this.recordMismatch(
          `Blood exit-ladder verdict differs from the TS verdict (winner ${String(result.winner)} vs ${String(ts.winner)}, action ${result.action} vs ${ts.action}, confidence ${result.confidence_ppm} vs ${ts.confidencePpm}, fired [${result.fired.join(",")}] vs [${ts.fired.join(",")}])`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("Blood orchestrator shadow exit-ladder eval failed (TS path authoritative)", {
        error: detail,
      });
    }
  }

  // oxlint-disable-next-line complexity -- one stateless round-trip plus the ordering diff.
  private async dispatchExitOrdering(
    observation: BloodOrchestratorExitOrderingObservation,
  ): Promise<void> {
    if (this.closing) return;
    try {
      const verdicts = await this.supervisor.runExitOrdering([
        { key: EXIT_ORDERING_KEY, input: exitOrderingWireInput(observation.input) },
      ]);
      const result = verdicts.results[0];
      if (result === undefined || result.key !== EXIT_ORDERING_KEY) {
        this.recordMismatch("Blood exit-ordering verdict missing or key mismatch");
        return;
      }
      const ts = observation.tsVerdict;
      if (
        result.winner !== ts.winner ||
        result.action !== ts.action ||
        result.confidence_ppm !== ts.confidencePpm ||
        canonicalJson(result.deterministic_fired) !== canonicalJson([...ts.deterministicFired]) ||
        canonicalJson(result.economic_fired) !== canonicalJson([...ts.economicFired])
      ) {
        this.recordMismatch(
          `Blood exit-ordering verdict differs from the TS verdict (winner ${String(result.winner)} vs ${String(ts.winner)}, action ${result.action} vs ${ts.action}, confidence ${result.confidence_ppm} vs ${ts.confidencePpm}, deterministic [${result.deterministic_fired.join(",")}] vs [${ts.deterministicFired.join(",")}], economic [${result.economic_fired.join(",")}] vs [${ts.economicFired.join(",")}])`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("Blood orchestrator shadow exit-ordering eval failed (TS path authoritative)", {
        error: detail,
      });
    }
  }

  // oxlint-disable-next-line complexity -- one stateless round-trip plus the enter-quality diff.
  private async dispatchEnterQuality(
    observation: BloodOrchestratorEnterQualityObservation,
  ): Promise<void> {
    if (this.closing) return;
    try {
      const verdicts = await this.supervisor.runEnterQuality([
        { key: ENTER_QUALITY_KEY, input: enterQualityWireInput(observation.input) },
      ]);
      const result = verdicts.results[0];
      if (result === undefined || result.key !== ENTER_QUALITY_KEY) {
        this.recordMismatch("Blood enter-quality verdict missing or key mismatch");
        return;
      }
      const ts = observation.tsVerdict;
      if (
        result.winner !== ts.winner ||
        result.action !== ts.action ||
        canonicalJson(result.fired) !== canonicalJson([...ts.fired])
      ) {
        this.recordMismatch(
          `Blood enter-quality verdict differs from the TS verdict (winner ${String(result.winner)} vs ${String(ts.winner)}, action ${result.action} vs ${ts.action}, fired [${result.fired.join(",")}] vs [${ts.fired.join(",")}])`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("Blood orchestrator shadow enter-quality eval failed (TS path authoritative)", {
        error: detail,
      });
    }
  }

  // oxlint-disable-next-line complexity -- one stateless round-trip plus the enter-skip diff.
  private async dispatchEnterSkip(
    observation: BloodOrchestratorEnterSkipObservation,
  ): Promise<void> {
    if (this.closing) return;
    try {
      const verdicts = await this.supervisor.runEnterSkip([
        { key: ENTER_SKIP_KEY, input: enterSkipWireInput(observation.input) },
      ]);
      const result = verdicts.results[0];
      if (result === undefined || result.key !== ENTER_SKIP_KEY) {
        this.recordMismatch("Blood enter-skip verdict missing or key mismatch");
        return;
      }
      const ts = observation.tsVerdict;
      if (
        result.winner !== ts.winner ||
        result.action !== ts.action ||
        canonicalJson(result.fired) !== canonicalJson([...ts.fired])
      ) {
        this.recordMismatch(
          `Blood enter-skip verdict differs from the TS verdict (winner ${String(result.winner)} vs ${String(ts.winner)}, action ${result.action} vs ${ts.action}, fired [${result.fired.join(",")}] vs [${ts.fired.join(",")}])`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("Blood orchestrator shadow enter-skip eval failed (TS path authoritative)", {
        error: detail,
      });
    }
  }

  // oxlint-disable-next-line complexity -- one stateless round-trip plus the rebalance-lane diff.
  private async dispatchRebalanceLane(
    observation: BloodOrchestratorRebalanceLaneObservation,
  ): Promise<void> {
    if (this.closing) return;
    try {
      const verdicts = await this.supervisor.runRebalanceLane([
        { key: REBALANCE_LANE_KEY, input: rebalanceLaneWireInput(observation.input) },
      ]);
      const result = verdicts.results[0];
      if (result === undefined || result.key !== REBALANCE_LANE_KEY) {
        this.recordMismatch("Blood rebalance-lane verdict missing or key mismatch");
        return;
      }
      const ts = observation.tsVerdict;
      if (
        result.winner !== ts.winner ||
        result.action !== ts.action ||
        canonicalJson(result.fired) !== canonicalJson([...ts.fired])
      ) {
        this.recordMismatch(
          `Blood rebalance-lane verdict differs from the TS verdict (winner ${String(result.winner)} vs ${String(ts.winner)}, action ${result.action} vs ${ts.action}, fired [${result.fired.join(",")}] vs [${ts.fired.join(",")}])`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("Blood orchestrator shadow rebalance-lane eval failed (TS path authoritative)", {
        error: detail,
      });
    }
  }

  // oxlint-disable-next-line complexity -- one stateless round-trip plus the launch-lane diff.
  private async dispatchLaunchLane(
    observation: BloodOrchestratorLaunchLaneObservation,
  ): Promise<void> {
    if (this.closing) return;
    try {
      const verdicts = await this.supervisor.runLaunchLane([
        { key: LAUNCH_LANE_KEY, input: launchLaneWireInput(observation.input) },
      ]);
      const result = verdicts.results[0];
      if (result === undefined || result.key !== LAUNCH_LANE_KEY) {
        this.recordMismatch("Blood launch-lane verdict missing or key mismatch");
        return;
      }
      const ts = observation.tsVerdict;
      if (
        result.winner !== ts.winner ||
        result.action !== ts.action ||
        canonicalJson(result.fired) !== canonicalJson([...ts.fired])
      ) {
        this.recordMismatch(
          `Blood launch-lane verdict differs from the TS verdict (winner ${String(result.winner)} vs ${String(ts.winner)}, action ${result.action} vs ${ts.action}, fired [${result.fired.join(",")}] vs [${ts.fired.join(",")}])`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("Blood orchestrator shadow launch-lane eval failed (TS path authoritative)", {
        error: detail,
      });
    }
  }

  // oxlint-disable-next-line complexity -- one stateless round-trip plus the weighted-score diff.
  private async dispatchWeightedScore(
    observation: BloodOrchestratorWeightedScoreObservation,
  ): Promise<void> {
    if (this.closing) return;
    try {
      const verdicts = await this.supervisor.runWeightedScore([
        { key: WEIGHTED_SCORE_KEY, input: weightedScoreWireInput(observation.input) },
      ]);
      const result = verdicts.results[0];
      if (result === undefined || result.key !== WEIGHTED_SCORE_KEY) {
        this.recordMismatch("Blood weighted-score verdict missing or key mismatch");
        return;
      }
      const ts = observation.tsVerdict;
      if (
        result.winner !== ts.winner ||
        result.action !== ts.action ||
        canonicalJson(result.fired) !== canonicalJson([...ts.fired])
      ) {
        this.recordMismatch(
          `Blood weighted-score verdict differs from the TS verdict (winner ${String(result.winner)} vs ${String(ts.winner)}, action ${result.action} vs ${ts.action}, fired [${result.fired.join(",")}] vs [${ts.fired.join(",")}])`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("Blood orchestrator shadow weighted-score eval failed (TS path authoritative)", {
        error: detail,
      });
    }
  }

  // oxlint-disable-next-line complexity -- configured-path, oracle-read and field parity for one ledger read.
  private compareLedgerInputs(blood: BloodOrchestratorLedgerInputs | undefined): void {
    if (this.ledgerPath === null) {
      if (blood !== undefined) {
        this.recordMismatch("Blood returned ledger inputs although no ledger path was configured");
      }
      return;
    }
    const oracle = readOrchestratorLedgerInputs(this.ledgerPath);
    if (oracle === null) {
      if (blood !== undefined) {
        this.oracleUnavailableCount += 1;
        logger.warn("Blood orchestrator ledger oracle unavailable (Blood read succeeded)", {
          oracleUnavailable: this.oracleUnavailableCount,
        });
      }
      return;
    }
    if (blood === undefined) {
      this.recordMismatch("Blood returned no ledger inputs for the configured ledger");
      return;
    }
    if (!orchestratorLedgerInputsEqual(blood, oracle)) {
      this.recordMismatch("Blood ledger inputs differ from the TS ledger oracle");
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

  /** Count of ticks where Blood answered a ledger read the TS oracle could not repeat. */
  oracleUnavailable(): number {
    return this.oracleUnavailableCount;
  }
}

let activeShadow: BloodOrchestratorShadow | null = null;

export function startBloodOrchestratorShadow(options: {
  readonly scanIntervalMs: number;
  readonly riskSubTickMs?: number | undefined;
  readonly firstTickAtMs?: number | undefined;
  readonly resumeSeq?: number | undefined;
  readonly ledgerPath?: string | null | undefined;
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
  const ledgerPath = options.ledgerPath ?? options.config?.ledgerPath ?? null;
  const supervisor = new BloodOrchestratorSupervisor({
    binary: options.binary,
    env,
    scanIntervalMs: options.scanIntervalMs,
    riskSubTickMs,
    firstTickAtMs: options.firstTickAtMs ?? 0,
    resumeSeq,
    ledgerPath,
    config: options.config,
    nowMs: options.nowMs,
    log: options.log,
  });
  activeShadow = new BloodOrchestratorShadow({
    supervisor,
    scanIntervalMs: options.scanIntervalMs,
    riskSubTickMs,
    resumeSeq,
    ledgerPath,
  });
  return activeShadow;
}

export function captureBloodOrchestratorShadowBatch(
  prepare: () => BloodOrchestratorShadowBatch,
): void {
  activeShadow?.captureBatch(prepare);
}

export function observeBloodOrchestratorWaitStep(
  input: BloodOrchestratorWaitStepObservation,
): void {
  activeShadow?.observeWaitStep(input);
}

export function observeBloodOrchestratorCandidateGate(
  observation: BloodOrchestratorCandidateGateObservation,
): void {
  void activeShadow?.observeCandidateGate(observation);
}

export function observeBloodOrchestratorExitLadder(
  observation: BloodOrchestratorExitLadderObservation,
): void {
  void activeShadow?.observeExitLadder(observation);
}

export function observeBloodOrchestratorExitOrdering(
  observation: BloodOrchestratorExitOrderingObservation,
): void {
  void activeShadow?.observeExitOrdering(observation);
}

export function observeBloodOrchestratorEnterQuality(
  observation: BloodOrchestratorEnterQualityObservation,
): void {
  void activeShadow?.observeEnterQuality(observation);
}

export function observeBloodOrchestratorEnterSkip(
  observation: BloodOrchestratorEnterSkipObservation,
): void {
  void activeShadow?.observeEnterSkip(observation);
}

export function observeBloodOrchestratorRebalanceLane(
  observation: BloodOrchestratorRebalanceLaneObservation,
): void {
  void activeShadow?.observeRebalanceLane(observation);
}

export function observeBloodOrchestratorLaunchLane(
  observation: BloodOrchestratorLaunchLaneObservation,
): void {
  void activeShadow?.observeLaunchLane(observation);
}

export function observeBloodOrchestratorWeightedScore(
  observation: BloodOrchestratorWeightedScoreObservation,
): void {
  void activeShadow?.observeWeightedScore(observation);
}

export function observeBloodOrchestratorHeartbeat(input: {
  readonly nowMs: number;
  readonly lastHeartbeatAtMs: number;
  readonly stale: boolean;
}): void {
  activeShadow?.observeHeartbeat(input);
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
    oracleUnavailable: activeShadow.oracleUnavailable(),
  };
}
