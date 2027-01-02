/**
 * Blood orchestrator glue for the tick scheduler and the S4a–S4h decision
 * assemblies (`PRISM_BLOOD_ORCHESTRATOR=shadow|primary`, default off).
 *
 * `shadow` (S1–S4): every Blood decision is compared with the TypeScript
 * oracle and discarded — the TypeScript loop is authoritative and its
 * behaviour never changes.
 *
 * `primary` (S5, policy-gated canary paper only): the orchestrated assemblies
 * and the scheduler plan drive the tick. The TypeScript oracle is retained as
 * the cross-check and the fallback — a Blood error, timeout, protocol
 * violation, child crash or oracle mismatch logs a warning, increments the
 * fallback counter and returns the TS verdict, never a hard stop. The scope
 * guard refuses `primary` whenever `paperTrading` is false (live cannot pick
 * it up), and rollback is one flag flip back to `shadow`/unset.
 *
 * Called from the TypeScript scheduler loop, the market-gate batch dispatch
 * and the heartbeat watch: anchors `tickStartedAtMs` before input preparation,
 * feeds the same market-scan admission batch the TS path dispatches on
 * refresh ticks, and attaches the scheduler state snapshot (pacing anchor,
 * cycle in-flight, tracked positions, heartbeat, overrun, shutdown) so the
 * Blood scheduler state machine answers with its next-wake plan. With the
 * flag unset no supervisor is created, no child is spawned and every hook is
 * a no-op.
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
import {
  BLOOD_ORCHESTRATOR_PRIMARY_LABELS,
  recordTerminalActionVerdict,
  resetTerminalActionProvenance,
  terminalActionProvenanceSnapshot,
  type AssemblyVerdict,
  type BloodDecisionAssembly,
  type BloodOrchestratorPrimaryLabel,
  type TerminalActionProvenanceSnapshot,
  type TerminalDecisionProvenance,
} from "../terminal-action-provenance.js";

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
  /** Primary mode: verdicts applied from Blood (oracle cross-checked). */
  readonly primaryDecisions: number;
  /** Primary mode: verdicts that fell back to the TS oracle (error/timeout/mismatch). */
  readonly fallbacks: number;
  /** Primary mode: per-label counters (the eight S4a–S4h assemblies plus `schedule`). */
  readonly primaryByLabel: BloodOrchestratorPrimaryCounters;
  /** F11: terminal-action verdict provenance counters (all modes). */
  readonly terminalActions: TerminalActionProvenanceSnapshot;
}

/** Primary-dispatch labels: the shared S4a–S4h assembly catalog plus the schedule resolver. */

type BloodOrchestratorPrimaryLabelCounters = {
  readonly decisions: number;
  readonly mismatches: number;
  readonly fallbacks: number;
};

type BloodOrchestratorPrimaryCounters = Readonly<
  Record<BloodOrchestratorPrimaryLabel, BloodOrchestratorPrimaryLabelCounters>
>;

type MutablePrimaryLabelCounters = Record<
  BloodOrchestratorPrimaryLabel,
  { decisions: number; mismatches: number; fallbacks: number }
>;

function emptyPrimaryByLabel(): MutablePrimaryLabelCounters {
  // SAFETY: every label in the shared catalog is written exactly once; the
  // catalog IS the key union.
  return Object.fromEntries(
    BLOOD_ORCHESTRATOR_PRIMARY_LABELS.map((label) => [
      label,
      { decisions: 0, mismatches: 0, fallbacks: 0 },
    ]),
  ) as MutablePrimaryLabelCounters;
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
  primaryDecisions: 0,
  fallbacks: 0,
  primaryByLabel: emptyPrimaryByLabel(),
  terminalActions: terminalActionProvenanceSnapshot(),
};

/** Any enabled orchestrator mode (shadow compare or primary apply). */
export function bloodOrchestratorEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return bloodOrchestratorModeFromEnv(env).mode !== "off";
}

/** Scope guard: `primary` is restricted to the canary paper service. */
function bloodOrchestratorPrimaryAllowed(input: {
  readonly mode: BloodOrchestratorMode;
  readonly paperTrading: boolean;
}): boolean {
  return input.mode === "primary" && input.paperTrading;
}

function primaryScopeRefused(
  mode: BloodOrchestratorMode,
  paperTrading: boolean | undefined,
): boolean {
  return (
    mode === "primary" &&
    !bloodOrchestratorPrimaryAllowed({ mode, paperTrading: paperTrading === true })
  );
}

/** Resolve the enabled orchestrator mode for a start, honouring the paper guard. */
function resolveStartMode(
  env: Readonly<Record<string, string | undefined>>,
  paperTrading: boolean | undefined,
): "shadow" | "primary" | null {
  const modeResult = bloodOrchestratorModeFromEnv(env);
  for (const issue of modeResult.issues) logger.warn(issue);
  if (modeResult.mode === "off") return null;
  if (primaryScopeRefused(modeResult.mode, paperTrading)) {
    logger.warn(
      "PRISM_BLOOD_ORCHESTRATOR=primary refused: paperTrading is false (canary paper only); falling back to the TypeScript path",
      { paperTrading: paperTrading === true },
    );
    return null;
  }
  return modeResult.mode;
}

const jsonValueSchema = z.json();

type JsonComparable =
  | JsonValue
  | CandidateGateDecision
  | ExitLadderVerdict
  | ExitOrderingVerdict
  | EnterQualityVerdict
  | EnterSkipVerdict
  | RebalanceLaneVerdict
  | LaunchLaneVerdict
  | WeightedScoreVerdict
  | OrchestratorSchedulePlan;

function canonicalJson(value: JsonComparable): string {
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
interface BloodOrchestratorWaitStepObservation {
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

/** Applied candidate-gate verdict (Blood-derived in primary mode). */
export interface CandidateGateDecision {
  readonly passed: boolean;
  readonly failures: readonly CandidateGateLeg[];
}

/** One live candidate-gate verdict observed for shadow comparison. */
export interface BloodOrchestratorCandidateGateObservation {
  readonly input: CandidateGateInput;
  readonly tsVerdict: CandidateGateDecision;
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
  readonly mode: "shadow" | "primary";
  readonly scanIntervalMs: number;
  readonly riskSubTickMs: number;
  readonly resumeSeq: number;
  readonly ledgerPath: string | null;
  readonly stateVersion?: number;
  readonly nowMs?: (() => number) | undefined;
}

class BloodOrchestratorShadow {
  private readonly supervisor: BloodOrchestratorSupervisor;
  private readonly mode: "shadow" | "primary";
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
  private primaryDecisionCount = 0;
  private primaryFallbackCount = 0;
  private readonly primaryLabelCounts = emptyPrimaryByLabel();
  private closing = false;

  constructor(options: BloodOrchestratorShadowOptions) {
    this.supervisor = options.supervisor;
    this.mode = options.mode;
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
    if (this.mode !== "shadow" || this.closing) return Promise.resolve();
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
    if (this.mode !== "shadow" || this.closing) return Promise.resolve();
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
    if (this.mode !== "shadow" || this.closing) return Promise.resolve();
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
    if (this.mode !== "shadow" || this.closing) return Promise.resolve();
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
    if (this.mode !== "shadow" || this.closing) return Promise.resolve();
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
    if (this.mode !== "shadow" || this.closing) return Promise.resolve();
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
    if (this.mode !== "shadow" || this.closing) return Promise.resolve();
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
    if (this.mode !== "shadow" || this.closing) return Promise.resolve();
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

  private recordTerminalVerdict(
    assembly: BloodDecisionAssembly,
    provenance: TerminalDecisionProvenance,
    verdict: AssemblyVerdict,
  ): void {
    recordTerminalActionVerdict({ assembly, provenance, verdict });
  }

  /**
   * Run one primary-mode Blood round-trip on the serialized supervisor chain.
   * Never rejects: any request error (timeout, crash, protocol violation) or
   * oracle mismatch logs a warning, increments the fallback counter and returns
   * the TS oracle verdict. Per-label counters (#1406) and terminal-action
   * provenance (F11) are recorded on every path; `schedule` counts per label
   * but is not an assembly verdict, so it records no terminal action.
   */
  private primaryDispatch<T>(
    label: BloodOrchestratorPrimaryLabel,
    fallback: T,
    record: ((provenance: TerminalDecisionProvenance, value: T) => void) | undefined,
    attempt: () => Promise<{ readonly value: T } | { readonly mismatch: string }>,
  ): Promise<T> {
    if (this.mode !== "primary" || this.closing) {
      record?.("ts-only", fallback);
      return Promise.resolve(fallback);
    }
    const run = this.chain.then(async () => {
      if (this.closing) {
        record?.("ts-only", fallback);
        return fallback;
      }
      const counts = this.primaryLabelCounts[label];
      try {
        const outcome = await attempt();
        if ("mismatch" in outcome) {
          this.recordMismatch(outcome.mismatch);
          this.primaryFallbackCount += 1;
          counts.mismatches += 1;
          counts.fallbacks += 1;
          record?.("blood-fallback", fallback);
          logger.warn(
            "Blood orchestrator primary verdict differs from the TS oracle — falling back to TS",
            {
              label,
              detail: outcome.mismatch,
              fallbacks: this.primaryFallbackCount,
              labelFallbacks: counts.fallbacks,
            },
          );
          return fallback;
        }
        this.primaryDecisionCount += 1;
        counts.decisions += 1;
        record?.("blood-primary", outcome.value);
        return outcome.value;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.primaryFallbackCount += 1;
        counts.fallbacks += 1;
        record?.("blood-fallback", fallback);
        logger.warn("Blood orchestrator primary request failed — falling back to TS", {
          label,
          error: detail,
          fallbacks: this.primaryFallbackCount,
          labelFallbacks: counts.fallbacks,
        });
        return fallback;
      }
    });
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** F11 recorder passed to the eight orchestrated assembly dispatches. */
  private assemblyRecorder(
    assembly: BloodDecisionAssembly,
  ): (provenance: TerminalDecisionProvenance, verdict: AssemblyVerdict) => void {
    return (provenance, verdict) => this.recordTerminalVerdict(assembly, provenance, verdict);
  }

  /** Primary-mode candidate-gate verdict (TS oracle fallback). */
  resolveCandidateGate(
    observation: BloodOrchestratorCandidateGateObservation,
  ): Promise<CandidateGateDecision> {
    const tsVerdict: CandidateGateDecision = {
      passed: observation.tsVerdict.passed,
      failures: [...observation.tsVerdict.failures],
    };
    if (this.mode !== "primary") {
      void this.observeCandidateGate(observation);
      this.recordTerminalVerdict("candidate-gate", "ts-only", tsVerdict);
      return Promise.resolve(tsVerdict);
    }
    const input = observation.input;
    return this.primaryDispatch(
      "candidate-gate",
      tsVerdict,
      this.assemblyRecorder("candidate-gate"),
      async () => {
        const verdicts = await this.supervisor.runCandidateGate([
          { key: CANDIDATE_GATE_KEY, input: candidateGateWireInput(input) },
        ]);
        const result = verdicts.results[0];
        if (result === undefined || result.key !== CANDIDATE_GATE_KEY) {
          return { mismatch: "Blood candidate-gate verdict missing or key mismatch" };
        }
        const mapped: CandidateGateDecision = {
          passed: result.passed,
          failures: [...result.failures],
        };
        if (canonicalJson(mapped) !== canonicalJson(tsVerdict)) {
          return {
            mismatch: `Blood candidate-gate verdict differs from the TS verdict (passed ${String(mapped.passed)} vs ${String(tsVerdict.passed)}, failures [${mapped.failures.join(",")}] vs [${tsVerdict.failures.join(",")}])`,
          };
        }
        return { value: mapped };
      },
    );
  }

  /** Primary-mode exit-ladder verdict (TS oracle fallback). */
  resolveExitLadder(
    observation: BloodOrchestratorExitLadderObservation,
  ): Promise<ExitLadderVerdict> {
    const tsVerdict: ExitLadderVerdict = {
      winner: observation.tsVerdict.winner,
      action: observation.tsVerdict.action,
      confidencePpm: observation.tsVerdict.confidencePpm,
      fired: [...observation.tsVerdict.fired],
    };
    if (this.mode !== "primary") {
      void this.observeExitLadder(observation);
      this.recordTerminalVerdict("exit-ladder", "ts-only", tsVerdict);
      return Promise.resolve(tsVerdict);
    }
    const input: ExitLadderInput = { gates: { ...observation.input.gates } };
    return this.primaryDispatch(
      "exit-ladder",
      tsVerdict,
      this.assemblyRecorder("exit-ladder"),
      async () => {
        const verdicts = await this.supervisor.runExitLadder([
          { key: EXIT_LADDER_KEY, input: exitLadderWireInput(input) },
        ]);
        const result = verdicts.results[0];
        if (result === undefined || result.key !== EXIT_LADDER_KEY) {
          return { mismatch: "Blood exit-ladder verdict missing or key mismatch" };
        }
        const mapped: ExitLadderVerdict = {
          winner: result.winner,
          action: result.action,
          confidencePpm: result.confidence_ppm,
          fired: [...result.fired],
        };
        if (canonicalJson(mapped) !== canonicalJson(tsVerdict)) {
          return {
            mismatch: `Blood exit-ladder verdict differs from the TS verdict (winner ${String(mapped.winner)} vs ${String(tsVerdict.winner)}, action ${mapped.action} vs ${tsVerdict.action}, confidence ${mapped.confidencePpm} vs ${tsVerdict.confidencePpm}, fired [${mapped.fired.join(",")}] vs [${tsVerdict.fired.join(",")}])`,
          };
        }
        return { value: mapped };
      },
    );
  }

  /** Primary-mode exit-ordering verdict (TS oracle fallback). */
  resolveExitOrdering(
    observation: BloodOrchestratorExitOrderingObservation,
  ): Promise<ExitOrderingVerdict> {
    const tsVerdict: ExitOrderingVerdict = {
      winner: observation.tsVerdict.winner,
      action: observation.tsVerdict.action,
      confidencePpm: observation.tsVerdict.confidencePpm,
      deterministicFired: [...observation.tsVerdict.deterministicFired],
      economicFired: [...observation.tsVerdict.economicFired],
    };
    if (this.mode !== "primary") {
      void this.observeExitOrdering(observation);
      this.recordTerminalVerdict("exit-ordering", "ts-only", tsVerdict);
      return Promise.resolve(tsVerdict);
    }
    const input: ExitOrderingInput = {
      ...observation.input,
      deterministic: { ...observation.input.deterministic },
      economic: { ...observation.input.economic },
    };
    return this.primaryDispatch(
      "exit-ordering",
      tsVerdict,
      this.assemblyRecorder("exit-ordering"),
      async () => {
        const verdicts = await this.supervisor.runExitOrdering([
          { key: EXIT_ORDERING_KEY, input: exitOrderingWireInput(input) },
        ]);
        const result = verdicts.results[0];
        if (result === undefined || result.key !== EXIT_ORDERING_KEY) {
          return { mismatch: "Blood exit-ordering verdict missing or key mismatch" };
        }
        const mapped: ExitOrderingVerdict = {
          winner: result.winner,
          action: result.action,
          confidencePpm: result.confidence_ppm,
          deterministicFired: [...result.deterministic_fired],
          economicFired: [...result.economic_fired],
        };
        if (canonicalJson(mapped) !== canonicalJson(tsVerdict)) {
          return {
            mismatch: `Blood exit-ordering verdict differs from the TS verdict (winner ${String(mapped.winner)} vs ${String(tsVerdict.winner)}, action ${mapped.action} vs ${tsVerdict.action}, confidence ${mapped.confidencePpm} vs ${tsVerdict.confidencePpm}, deterministic [${mapped.deterministicFired.join(",")}] vs [${tsVerdict.deterministicFired.join(",")}], economic [${mapped.economicFired.join(",")}] vs [${tsVerdict.economicFired.join(",")}])`,
          };
        }
        return { value: mapped };
      },
    );
  }

  /** Primary-mode enter-quality verdict (TS oracle fallback). */
  resolveEnterQuality(
    observation: BloodOrchestratorEnterQualityObservation,
  ): Promise<EnterQualityVerdict> {
    const tsVerdict: EnterQualityVerdict = {
      winner: observation.tsVerdict.winner,
      action: observation.tsVerdict.action,
      fired: [...observation.tsVerdict.fired],
    };
    if (this.mode !== "primary") {
      void this.observeEnterQuality(observation);
      this.recordTerminalVerdict("enter-quality", "ts-only", tsVerdict);
      return Promise.resolve(tsVerdict);
    }
    const input: EnterQualityGates = { ...observation.input };
    return this.primaryDispatch(
      "enter-quality",
      tsVerdict,
      this.assemblyRecorder("enter-quality"),
      async () => {
        const verdicts = await this.supervisor.runEnterQuality([
          { key: ENTER_QUALITY_KEY, input: enterQualityWireInput(input) },
        ]);
        const result = verdicts.results[0];
        if (result === undefined || result.key !== ENTER_QUALITY_KEY) {
          return { mismatch: "Blood enter-quality verdict missing or key mismatch" };
        }
        const mapped: EnterQualityVerdict = {
          winner: result.winner,
          action: result.action,
          fired: [...result.fired],
        };
        if (canonicalJson(mapped) !== canonicalJson(tsVerdict)) {
          return {
            mismatch: `Blood enter-quality verdict differs from the TS verdict (winner ${String(mapped.winner)} vs ${String(tsVerdict.winner)}, action ${mapped.action} vs ${tsVerdict.action}, fired [${mapped.fired.join(",")}] vs [${tsVerdict.fired.join(",")}])`,
          };
        }
        return { value: mapped };
      },
    );
  }

  /** Primary-mode enter-skip verdict (TS oracle fallback). */
  resolveEnterSkip(observation: BloodOrchestratorEnterSkipObservation): Promise<EnterSkipVerdict> {
    const tsVerdict: EnterSkipVerdict = {
      winner: observation.tsVerdict.winner,
      action: observation.tsVerdict.action,
      fired: [...observation.tsVerdict.fired],
    };
    if (this.mode !== "primary") {
      void this.observeEnterSkip(observation);
      this.recordTerminalVerdict("enter-skip", "ts-only", tsVerdict);
      return Promise.resolve(tsVerdict);
    }
    const input: EnterSkipGates = { ...observation.input };
    return this.primaryDispatch(
      "enter-skip",
      tsVerdict,
      this.assemblyRecorder("enter-skip"),
      async () => {
        const verdicts = await this.supervisor.runEnterSkip([
          { key: ENTER_SKIP_KEY, input: enterSkipWireInput(input) },
        ]);
        const result = verdicts.results[0];
        if (result === undefined || result.key !== ENTER_SKIP_KEY) {
          return { mismatch: "Blood enter-skip verdict missing or key mismatch" };
        }
        const mapped: EnterSkipVerdict = {
          winner: result.winner,
          action: result.action,
          fired: [...result.fired],
        };
        if (canonicalJson(mapped) !== canonicalJson(tsVerdict)) {
          return {
            mismatch: `Blood enter-skip verdict differs from the TS verdict (winner ${String(mapped.winner)} vs ${String(tsVerdict.winner)}, action ${mapped.action} vs ${tsVerdict.action}, fired [${mapped.fired.join(",")}] vs [${tsVerdict.fired.join(",")}])`,
          };
        }
        return { value: mapped };
      },
    );
  }

  /** Primary-mode rebalance-lane verdict (TS oracle fallback). */
  resolveRebalanceLane(
    observation: BloodOrchestratorRebalanceLaneObservation,
  ): Promise<RebalanceLaneVerdict> {
    const tsVerdict: RebalanceLaneVerdict = {
      winner: observation.tsVerdict.winner,
      action: observation.tsVerdict.action,
      fired: [...observation.tsVerdict.fired],
    };
    if (this.mode !== "primary") {
      void this.observeRebalanceLane(observation);
      this.recordTerminalVerdict("rebalance-lane", "ts-only", tsVerdict);
      return Promise.resolve(tsVerdict);
    }
    const input: RebalanceLaneBranches = { ...observation.input };
    return this.primaryDispatch(
      "rebalance-lane",
      tsVerdict,
      this.assemblyRecorder("rebalance-lane"),
      async () => {
        const verdicts = await this.supervisor.runRebalanceLane([
          { key: REBALANCE_LANE_KEY, input: rebalanceLaneWireInput(input) },
        ]);
        const result = verdicts.results[0];
        if (result === undefined || result.key !== REBALANCE_LANE_KEY) {
          return { mismatch: "Blood rebalance-lane verdict missing or key mismatch" };
        }
        const mapped: RebalanceLaneVerdict = {
          winner: result.winner,
          action: result.action,
          fired: [...result.fired],
        };
        if (canonicalJson(mapped) !== canonicalJson(tsVerdict)) {
          return {
            mismatch: `Blood rebalance-lane verdict differs from the TS verdict (winner ${String(mapped.winner)} vs ${String(tsVerdict.winner)}, action ${mapped.action} vs ${tsVerdict.action}, fired [${mapped.fired.join(",")}] vs [${tsVerdict.fired.join(",")}])`,
          };
        }
        return { value: mapped };
      },
    );
  }

  /** Primary-mode launch-lane verdict (TS oracle fallback). */
  resolveLaunchLane(
    observation: BloodOrchestratorLaunchLaneObservation,
  ): Promise<LaunchLaneVerdict> {
    const tsVerdict: LaunchLaneVerdict = {
      winner: observation.tsVerdict.winner,
      action: observation.tsVerdict.action,
      fired: [...observation.tsVerdict.fired],
    };
    if (this.mode !== "primary") {
      void this.observeLaunchLane(observation);
      this.recordTerminalVerdict("launch-lane", "ts-only", tsVerdict);
      return Promise.resolve(tsVerdict);
    }
    const input: LaunchLaneBranches = { ...observation.input };
    return this.primaryDispatch(
      "launch-lane",
      tsVerdict,
      this.assemblyRecorder("launch-lane"),
      async () => {
        const verdicts = await this.supervisor.runLaunchLane([
          { key: LAUNCH_LANE_KEY, input: launchLaneWireInput(input) },
        ]);
        const result = verdicts.results[0];
        if (result === undefined || result.key !== LAUNCH_LANE_KEY) {
          return { mismatch: "Blood launch-lane verdict missing or key mismatch" };
        }
        const mapped: LaunchLaneVerdict = {
          winner: result.winner,
          action: result.action,
          fired: [...result.fired],
        };
        if (canonicalJson(mapped) !== canonicalJson(tsVerdict)) {
          return {
            mismatch: `Blood launch-lane verdict differs from the TS verdict (winner ${String(mapped.winner)} vs ${String(tsVerdict.winner)}, action ${mapped.action} vs ${tsVerdict.action}, fired [${mapped.fired.join(",")}] vs [${tsVerdict.fired.join(",")}])`,
          };
        }
        return { value: mapped };
      },
    );
  }

  /** Primary-mode weighted-score ordering verdict (TS oracle fallback). */
  resolveWeightedScore(
    observation: BloodOrchestratorWeightedScoreObservation,
  ): Promise<WeightedScoreVerdict> {
    const tsVerdict: WeightedScoreVerdict = {
      winner: observation.tsVerdict.winner,
      action: observation.tsVerdict.action,
      fired: [...observation.tsVerdict.fired],
    };
    if (this.mode !== "primary") {
      void this.observeWeightedScore(observation);
      this.recordTerminalVerdict("weighted-score", "ts-only", tsVerdict);
      return Promise.resolve(tsVerdict);
    }
    const input: WeightedScoreOrderingInput = { ...observation.input };
    return this.primaryDispatch(
      "weighted-score",
      tsVerdict,
      this.assemblyRecorder("weighted-score"),
      async () => {
        const verdicts = await this.supervisor.runWeightedScore([
          { key: WEIGHTED_SCORE_KEY, input: weightedScoreWireInput(input) },
        ]);
        const result = verdicts.results[0];
        if (result === undefined || result.key !== WEIGHTED_SCORE_KEY) {
          return { mismatch: "Blood weighted-score verdict missing or key mismatch" };
        }
        const mapped: WeightedScoreVerdict = {
          winner: result.winner,
          action: result.action,
          fired: [...result.fired],
        };
        if (canonicalJson(mapped) !== canonicalJson(tsVerdict)) {
          return {
            mismatch: `Blood weighted-score verdict differs from the TS verdict (winner ${String(mapped.winner)} vs ${String(tsVerdict.winner)}, action ${mapped.action} vs ${tsVerdict.action}, fired [${mapped.fired.join(",")}] vs [${tsVerdict.fired.join(",")}])`,
          };
        }
        return { value: mapped };
      },
    );
  }

  /**
   * Primary-mode next-wake plan: sends one scheduler tick round-trip and applies
   * the Blood schedule plan when it matches the TS oracle, else falls back to
   * the TS plan. In shadow mode the TS plan is returned and the round-trip is
   * observed as before.
   */
  resolveSchedule(input: {
    readonly nowMs: number;
    readonly nextStartAtMs: number;
    readonly cycleInFlight: boolean;
    readonly trackedPositions: number;
    readonly shuttingDown: boolean;
  }): Promise<OrchestratorSchedulePlan> {
    const tsPlan = planOrchestratorSchedule({
      nowMs: input.nowMs,
      scanIntervalMs: this.scanIntervalMs,
      riskSubTickMs: this.riskSubTickMs,
      nextStartAtMs: input.nextStartAtMs,
      cycleInFlight: input.cycleInFlight,
      trackedPositions: input.trackedPositions,
      lastHeartbeatAtMs: null,
      cycleElapsedMs: null,
      shuttingDown: input.shuttingDown,
    });
    if (this.mode !== "primary") {
      this.observeWaitStep({
        ...input,
        action: tsPlan.kind,
        wakeAtMs: tsPlan.wakeAtMs,
        runRiskSubTick: tsPlan.runRiskSubTick,
      });
      return Promise.resolve(tsPlan);
    }
    return this.primaryDispatch("schedule", tsPlan, undefined, async () => {
      this.seq += 1;
      const seq = this.seq;
      const decisions = await this.supervisor.runTick({
        seq,
        reason: "risk_subtick",
        tickStartedAtMs: input.nowMs,
        configDigest: this.configDigest,
        state: {
          stateVersion: this.stateVersion,
          previousSeq: seq - 1,
        },
        scheduler: {
          nextStartAtMs: input.nextStartAtMs,
          cycleInFlight: input.cycleInFlight,
          trackedPositions: input.trackedPositions,
          lastHeartbeatAtMs: null,
          cycleElapsedMs: null,
          shuttingDown: input.shuttingDown,
        },
        expectedNextStartAtMs: input.nextStartAtMs,
      });
      const blood = decisions.decisions.schedule;
      if (blood === undefined) {
        return { mismatch: "Blood tick_decisions omitted the scheduler schedule plan" };
      }
      const mapped: OrchestratorSchedulePlan = {
        kind: blood.kind,
        wakeAtMs: blood.wakeAtMs,
        nextStartAtMs: blood.nextStartAtMs,
        runRiskSubTick: blood.runRiskSubTick,
        heartbeatStale: blood.heartbeatStale,
        heartbeatAgeMs: blood.heartbeatAgeMs,
        overrun: blood.overrun,
        cyclesPerDayMicro: blood.cyclesPerDayMicro,
      };
      if (canonicalJson(mapped) !== canonicalJson(tsPlan)) {
        return {
          mismatch: `Blood scheduler plan differs from the TS scheduler oracle (kind ${mapped.kind} vs ${tsPlan.kind}, wakeAtMs ${mapped.wakeAtMs} vs ${tsPlan.wakeAtMs}, runRiskSubTick ${String(mapped.runRiskSubTick)} vs ${String(tsPlan.runRiskSubTick)})`,
        };
      }
      return { value: mapped };
    });
  }

  /** Queue one wait-loop wake decision for shadow comparison. */
  observeWaitStep(input: BloodOrchestratorWaitStepObservation): void {
    if (this.mode !== "shadow") return;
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
    if (this.mode !== "shadow") return;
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

  /** Primary mode: verdicts applied from Blood (oracle cross-checked). */
  primaryDecisions(): number {
    return this.primaryDecisionCount;
  }

  /** Primary mode: verdicts that fell back to the TS oracle. */
  primaryFallbacks(): number {
    return this.primaryFallbackCount;
  }

  /** Primary mode: per-label applied verdict/mismatch/fallback counters. */
  primaryByLabelCounters(): BloodOrchestratorPrimaryCounters {
    const counts = this.primaryLabelCounts;
    // SAFETY: every label in the shared catalog is read exactly once; the
    // catalog IS the key union.
    return Object.fromEntries(
      BLOOD_ORCHESTRATOR_PRIMARY_LABELS.map((label) => [label, { ...counts[label] }]),
    ) as BloodOrchestratorPrimaryCounters;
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
  readonly paperTrading?: boolean | undefined;
}): BloodOrchestratorShadow | null {
  const env = options.env ?? process.env;
  const mode = resolveStartMode(env, options.paperTrading);
  if (mode === null) return null;
  // F11: a new orchestrator session reports a fresh provenance window.
  resetTerminalActionProvenance();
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
    mode,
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

export function observeBloodOrchestratorHeartbeat(input: {
  readonly nowMs: number;
  readonly lastHeartbeatAtMs: number;
  readonly stale: boolean;
}): void {
  activeShadow?.observeHeartbeat(input);
}

/**
 * Resolve one candidate-gate verdict: Blood-derived in primary mode (TS oracle
 * cross-checked, fallback on error/mismatch), the TS verdict otherwise.
 */
export function resolveBloodOrchestratorCandidateGate(
  observation: BloodOrchestratorCandidateGateObservation,
): Promise<CandidateGateDecision> {
  if (activeShadow === null) {
    recordTerminalActionVerdict({
      assembly: "candidate-gate",
      provenance: "ts-only",
      verdict: observation.tsVerdict,
    });
    return Promise.resolve({
      passed: observation.tsVerdict.passed,
      failures: [...observation.tsVerdict.failures],
    });
  }
  return activeShadow.resolveCandidateGate(observation);
}

export function resolveBloodOrchestratorExitLadder(
  observation: BloodOrchestratorExitLadderObservation,
): Promise<ExitLadderVerdict> {
  if (activeShadow === null) {
    recordTerminalActionVerdict({
      assembly: "exit-ladder",
      provenance: "ts-only",
      verdict: observation.tsVerdict,
    });
    return Promise.resolve(snapshotExitLadder(observation.tsVerdict));
  }
  return activeShadow.resolveExitLadder(observation);
}

export function resolveBloodOrchestratorExitOrdering(
  observation: BloodOrchestratorExitOrderingObservation,
): Promise<ExitOrderingVerdict> {
  if (activeShadow === null) {
    recordTerminalActionVerdict({
      assembly: "exit-ordering",
      provenance: "ts-only",
      verdict: observation.tsVerdict,
    });
    return Promise.resolve(snapshotExitOrdering(observation.tsVerdict));
  }
  return activeShadow.resolveExitOrdering(observation);
}

export function resolveBloodOrchestratorEnterQuality(
  observation: BloodOrchestratorEnterQualityObservation,
): Promise<EnterQualityVerdict> {
  if (activeShadow === null) {
    recordTerminalActionVerdict({
      assembly: "enter-quality",
      provenance: "ts-only",
      verdict: observation.tsVerdict,
    });
    return Promise.resolve(snapshotFiredVerdict(observation.tsVerdict));
  }
  return activeShadow.resolveEnterQuality(observation);
}

export function resolveBloodOrchestratorEnterSkip(
  observation: BloodOrchestratorEnterSkipObservation,
): Promise<EnterSkipVerdict> {
  if (activeShadow === null) {
    recordTerminalActionVerdict({
      assembly: "enter-skip",
      provenance: "ts-only",
      verdict: observation.tsVerdict,
    });
    return Promise.resolve(snapshotFiredVerdict(observation.tsVerdict));
  }
  return activeShadow.resolveEnterSkip(observation);
}

export function resolveBloodOrchestratorRebalanceLane(
  observation: BloodOrchestratorRebalanceLaneObservation,
): Promise<RebalanceLaneVerdict> {
  if (activeShadow === null) {
    recordTerminalActionVerdict({
      assembly: "rebalance-lane",
      provenance: "ts-only",
      verdict: observation.tsVerdict,
    });
    return Promise.resolve(snapshotFiredVerdict(observation.tsVerdict));
  }
  return activeShadow.resolveRebalanceLane(observation);
}

export function resolveBloodOrchestratorLaunchLane(
  observation: BloodOrchestratorLaunchLaneObservation,
): Promise<LaunchLaneVerdict> {
  if (activeShadow === null) {
    recordTerminalActionVerdict({
      assembly: "launch-lane",
      provenance: "ts-only",
      verdict: observation.tsVerdict,
    });
    return Promise.resolve(snapshotFiredVerdict(observation.tsVerdict));
  }
  return activeShadow.resolveLaunchLane(observation);
}

export function resolveBloodOrchestratorWeightedScore(
  observation: BloodOrchestratorWeightedScoreObservation,
): Promise<WeightedScoreVerdict> {
  if (activeShadow === null) {
    recordTerminalActionVerdict({
      assembly: "weighted-score",
      provenance: "ts-only",
      verdict: observation.tsVerdict,
    });
    return Promise.resolve(snapshotFiredVerdict(observation.tsVerdict));
  }
  return activeShadow.resolveWeightedScore(observation);
}

function snapshotExitLadder(verdict: ExitLadderVerdict): ExitLadderVerdict {
  return {
    winner: verdict.winner,
    action: verdict.action,
    confidencePpm: verdict.confidencePpm,
    fired: [...verdict.fired],
  };
}

function snapshotExitOrdering(verdict: ExitOrderingVerdict): ExitOrderingVerdict {
  return {
    winner: verdict.winner,
    action: verdict.action,
    confidencePpm: verdict.confidencePpm,
    deterministicFired: [...verdict.deterministicFired],
    economicFired: [...verdict.economicFired],
  };
}

function snapshotFiredVerdict<
  TBranch extends string,
  TAction extends string,
  TVerdict extends {
    readonly winner: TBranch | null;
    readonly action: TAction;
    readonly fired: readonly TBranch[];
  },
>(verdict: TVerdict): TVerdict {
  return { ...verdict, fired: [...verdict.fired] };
}

export interface BloodOrchestratorScheduleRequest {
  readonly nowMs: number;
  readonly nextStartAtMs: number;
  readonly cycleInFlight: boolean;
  readonly trackedPositions: number;
  readonly shuttingDown: boolean;
  readonly scanIntervalMs: number;
  readonly riskSubTickMs: number;
}

/** Resolve the next-wake plan: Blood-derived in primary mode, TS otherwise. */
export function resolveBloodOrchestratorSchedule(
  input: BloodOrchestratorScheduleRequest,
): Promise<OrchestratorSchedulePlan> {
  if (activeShadow === null) {
    return Promise.resolve(
      planOrchestratorSchedule({
        nowMs: input.nowMs,
        scanIntervalMs: input.scanIntervalMs,
        riskSubTickMs: input.riskSubTickMs,
        nextStartAtMs: input.nextStartAtMs,
        cycleInFlight: input.cycleInFlight,
        trackedPositions: input.trackedPositions,
        lastHeartbeatAtMs: null,
        cycleElapsedMs: null,
        shuttingDown: input.shuttingDown,
      }),
    );
  }
  return activeShadow.resolveSchedule({
    nowMs: input.nowMs,
    nextStartAtMs: input.nextStartAtMs,
    cycleInFlight: input.cycleInFlight,
    trackedPositions: input.trackedPositions,
    shuttingDown: input.shuttingDown,
  });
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
  if (mode === "off") {
    // TS-only counters still accumulate with the orchestrator off; report the
    // live snapshot rather than the module-load zeros.
    return { ...DISABLED_STATS, terminalActions: terminalActionProvenanceSnapshot() };
  }
  if (activeShadow === null) {
    return {
      ...DISABLED_STATS,
      // Shadow keeps the historical "flag configured" meaning; primary only
      // reports enabled once the supervisor actually runs (paper guard passed).
      enabled: mode === "shadow",
      mode,
      terminalActions: terminalActionProvenanceSnapshot(),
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
    primaryDecisions: activeShadow.primaryDecisions(),
    fallbacks: activeShadow.primaryFallbacks(),
    primaryByLabel: activeShadow.primaryByLabelCounters(),
    terminalActions: terminalActionProvenanceSnapshot(),
  };
}
