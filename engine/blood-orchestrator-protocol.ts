// oxlint-disable anti-slop/no-known-value-widening -- mode result literals are pinned by the BloodOrchestratorModeResult interface.
/**
 * Orchestrator-v1 NDJSON wire contract for the Blood-hosted shadow tick
 * scheduler (`prism-blood-kernels orchestrate`). Additive to the kernel
 * worker `serve` protocol: one JSON object per line over the child's stdio.
 *
 * Default-off: the supervisor only spawns the child when
 * `PRISM_BLOOD_ORCHESTRATOR=shadow` (shadow-compare, TS authoritative) or
 * `PRISM_BLOOD_ORCHESTRATOR=primary` (slice S5: the decision assemblies and
 * scheduler plan drive the canary paper tick, TS oracle retained as the
 * fallback); with the flag unset nothing changes.
 * Keys, signing, tx submission, RPC/TLS, HTTPS feeds and the SQLite ledger
 * writer stay TypeScript; Blood receives a redacted input document and
 * returns a decision document.
 */
import { z } from "zod";
import type { JsonValue } from "./types.js";

const BLOOD_ORCHESTRATOR_FLAG = "PRISM_BLOOD_ORCHESTRATOR";
export const BLOOD_ORCHESTRATOR_PROTOCOL_VERSION = 1;

export type BloodOrchestratorMode = "off" | "shadow" | "primary";

export interface BloodOrchestratorModeResult {
  readonly mode: BloodOrchestratorMode;
  readonly issues: readonly string[];
}

/** `shadow` opts into shadow comparison; `primary` (slice S5) makes the Blood
 *  assemblies authoritative on the canary paper service; anything else stays off. */
export function bloodOrchestratorModeFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): BloodOrchestratorModeResult {
  const raw = env[BLOOD_ORCHESTRATOR_FLAG];
  if (raw === undefined) return { mode: "off", issues: [] } satisfies BloodOrchestratorModeResult;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "" || normalized === "0" || normalized === "false" || normalized === "off") {
    return { mode: "off", issues: [] } satisfies BloodOrchestratorModeResult;
  }
  if (normalized === "shadow")
    return { mode: "shadow", issues: [] } satisfies BloodOrchestratorModeResult;
  if (normalized === "primary")
    return { mode: "primary", issues: [] } satisfies BloodOrchestratorModeResult;
  return {
    mode: "off",
    issues: [
      `${BLOOD_ORCHESTRATOR_FLAG}=${JSON.stringify(raw)} is not an allowed mode (allowed: "shadow", "primary"); staying off`,
    ],
  } satisfies BloodOrchestratorModeResult;
}

const versionSchema = z.literal(BLOOD_ORCHESTRATOR_PROTOCOL_VERSION);

const orchestratorReadySchema = z.object({
  type: z.literal("orchestrator_ready"),
  v: versionSchema,
  mode: z.literal("shadow"),
  capabilities: z.object({ tls: z.literal("disabled") }),
  stateVersion: z.number().int().positive(),
});

const schedulerConfigSchema = z.object({
  type: z.literal("scheduler_config"),
  v: versionSchema,
  scanIntervalMs: z.number().int().positive(),
  firstTickAtMs: z.number().int().nonnegative(),
  resumeSeq: z.number().int().nonnegative(),
  riskSubTickMs: z.number().int().nonnegative(),
  ledgerPath: z.string().min(1).optional(),
});

const batchItemSchema = z.object({
  key: z.string(),
  family: z.string(),
  args: z.string(),
});

const orchestratorTickReasonSchema = z.enum(["startup", "interval", "risk_subtick"]);
export type BloodOrchestratorTickReason = z.infer<typeof orchestratorTickReasonSchema>;

const batchResultSchema = z.object({
  key: z.string(),
  family: z.string(),
  ok: z.boolean(),
  result: z.string().optional(),
});

const scheduleKindSchema = z.enum(["stop", "run_interval", "risk_subtick", "sleep_to_interval"]);

const tickScheduleSchema = z.object({
  kind: scheduleKindSchema,
  wakeAtMs: z.number().int(),
  nextStartAtMs: z.number().int(),
  runRiskSubTick: z.boolean(),
  heartbeatStale: z.boolean(),
  heartbeatAgeMs: z.number().int(),
  overrun: z.boolean(),
  cyclesPerDayMicro: z.number().int().nonnegative(),
});

// The ledger read model mirrors the orchestrator-v1 camelCase convention (not
// the snake_case kernel documents) so the wire contract stays one casing.
const orchestratorLedgerInputsSchema = z.object({
  schemaVersion: z.number().int().nonnegative(),
  activePositions: z.number().int().nonnegative(),
  pendingClosePositions: z.number().int().nonnegative(),
  closedPositions: z.number().int().nonnegative(),
  realizedPnlUsdMicro: z.number().int(),
  lastHeartbeatAtMs: z.number().int().nonnegative().nullable(),
});

const tickSchedulerStateSchema = z.object({
  nextStartAtMs: z.number().int().nonnegative(),
  cycleInFlight: z.boolean(),
  trackedPositions: z.number().int().nonnegative(),
  lastHeartbeatAtMs: z.number().int().nonnegative().nullable(),
  cycleElapsedMs: z.number().int().nonnegative().nullable(),
  shuttingDown: z.boolean(),
});

const tickDecisionsSchema = z.object({
  type: z.literal("tick_decisions"),
  v: versionSchema,
  seq: z.number().int().nonnegative(),
  decisions: z.object({
    kind: z.literal("shadow"),
    reason: orchestratorTickReasonSchema,
    tickStartedAtMs: z.number().int().nonnegative(),
    kernelBatch: z.boolean(),
    schedule: tickScheduleSchema.optional(),
    ledgerInputs: orchestratorLedgerInputsSchema.optional(),
  }),
  batch: z.object({ results: z.array(batchResultSchema) }).optional(),
  nextState: z.object({
    v: z.number().int(),
    lastTickSeq: z.number().int().nonnegative(),
    lastCommittedSeq: z.number().int().nonnegative(),
    ticks: z.number().int().nonnegative(),
    cycles: z.number().int().nonnegative().optional(),
  }),
  nextStartAtMs: z.number().int(),
});

const candidateGateLegSchema = z.enum([
  "feeIlRatio",
  "volumeAuthenticity",
  "binUtilization",
  "tvlUsd",
]);

const candidateGateVerdictSchema = z.object({
  key: z.string(),
  fee_il_passes: z.boolean(),
  volume_auth_passes: z.boolean(),
  bin_utilization_passes: z.boolean(),
  tvl_passes: z.boolean(),
  passed: z.boolean(),
  failures: z.array(candidateGateLegSchema),
});

const candidateGateVerdictsSchema = z.object({
  type: z.literal("candidate_gate_verdicts"),
  v: versionSchema,
  seq: z.number().int().nonnegative(),
  results: z.array(candidateGateVerdictSchema),
});

/** Exit-ladder gate tags in live precedence order (the ladder's one vocabulary). */
export const EXIT_LADDER_GATE_TAGS = [
  "wave-riding",
  "volume-authenticity",
  "fee-decay",
  "fee-death",
  "fee-il",
  "yield-regression",
  "trailing-tp",
  "trailing-stop",
] as const;

const exitLadderGateSchema = z.enum(EXIT_LADDER_GATE_TAGS);

// The orchestrator child is untrusted: the verdict must be internally
// consistent (a HOLD carries no winner/confidence/fired gate, an EXIT's first
// firing gate is its winner and the confidence is a real ppm fraction) or the
// frame is rejected as a protocol error.
const exitLadderVerdictSchema = z
  .object({
    key: z.string(),
    winner: exitLadderGateSchema.nullable(),
    action: z.enum(["EXIT", "HOLD"]),
    confidence_ppm: z.number().int().min(0).max(1_000_000),
    fired: z.array(exitLadderGateSchema),
  })
  .refine(
    (verdict) =>
      verdict.winner === null
        ? verdict.action === "HOLD" && verdict.fired.length === 0 && verdict.confidence_ppm === 0
        : verdict.action === "EXIT" && verdict.fired[0] === verdict.winner,
    { message: "exit-ladder verdict is internally inconsistent" },
  );

const exitLadderVerdictsSchema = z.object({
  type: z.literal("exit_ladder_verdicts"),
  v: versionSchema,
  seq: z.number().int().nonnegative(),
  results: z.array(exitLadderVerdictSchema),
});

/** Deterministic capital-protection gate tags in live precedence order. */
export const DETERMINISTIC_EXIT_GATE_TAGS = [
  "lifecycle",
  "ta-exhaustion",
  "ta-profit-lock",
  "w15",
  "il-dominance",
  "loss-cap",
  "tremor",
  "thesis-break",
  "dust",
  "tvl-drop",
  "age",
] as const;

/** Outcome tags of the exit-ordering assembly: the bonus-stage stop and the
 *  scale-in rebalance beside both exit ladders. */
const EXIT_ORDERING_OUTCOME_TAGS = [
  "bonus-stage",
  ...DETERMINISTIC_EXIT_GATE_TAGS,
  ...EXIT_LADDER_GATE_TAGS,
  "scale-in",
] as const;

/** Every outcome tag the exit-ordering assembly can carry. */
export type BloodOrchestratorExitOrderingOutcome = (typeof EXIT_ORDERING_OUTCOME_TAGS)[number];

/** Confidence the live exit ordering carries for each outcome tag, in ppm —
 *  the one tag → confidence table the wire verdict check and the TS oracle
 *  share (Blood mirrors it in `exit_ordering_kernels.blood`). */
export const EXIT_ORDERING_CONFIDENCE_PPM: Readonly<
  Record<(typeof EXIT_ORDERING_OUTCOME_TAGS)[number], number>
> = {
  "bonus-stage": 1_000_000,
  lifecycle: 1_000_000,
  "ta-exhaustion": 1_000_000,
  "ta-profit-lock": 1_000_000,
  w15: 1_000_000,
  "il-dominance": 1_000_000,
  "loss-cap": 1_000_000,
  tremor: 1_000_000,
  "thesis-break": 1_000_000,
  dust: 1_000_000,
  "tvl-drop": 850_000,
  age: 1_000_000,
  "wave-riding": 1_000_000,
  "volume-authenticity": 800_000,
  "fee-decay": 800_000,
  "fee-death": 700_000,
  "fee-il": 750_000,
  "yield-regression": 1_000_000,
  "trailing-tp": 1_000_000,
  "trailing-stop": 800_000,
  "scale-in": 1_000_000,
};

const deterministicExitGateSchema = z.enum(DETERMINISTIC_EXIT_GATE_TAGS);
const exitOrderingOutcomeSchema = z.enum(EXIT_ORDERING_OUTCOME_TAGS);

// The orchestrator child is untrusted: the verdict must be internally
// consistent (a HOLD carries no winner/confidence, an EXIT/REBALANCE winner
// carries its own confidence from the shared tag table and, for a gate tag,
// appears in the matching firing list) or the frame is rejected as a protocol
// error.
const exitOrderingVerdictSchema = z
  .object({
    key: z.string(),
    winner: exitOrderingOutcomeSchema.nullable(),
    action: z.enum(["EXIT", "REBALANCE", "HOLD"]),
    confidence_ppm: z.number().int().min(0).max(1_000_000),
    deterministic_fired: z.array(deterministicExitGateSchema),
    economic_fired: z.array(exitLadderGateSchema),
  })
  .refine(
    (verdict) => {
      if (verdict.winner === null) {
        return verdict.action === "HOLD" && verdict.confidence_ppm === 0;
      }
      if (verdict.confidence_ppm !== EXIT_ORDERING_CONFIDENCE_PPM[verdict.winner]) return false;
      if (verdict.winner === "scale-in") return verdict.action === "REBALANCE";
      if (verdict.action !== "EXIT") return false;
      if (verdict.winner === "bonus-stage") return true;
      return (
        verdict.deterministic_fired.some((gate) => gate === verdict.winner) ||
        verdict.economic_fired.some((gate) => gate === verdict.winner)
      );
    },
    { message: "exit-ordering verdict is internally inconsistent" },
  );

const exitOrderingVerdictsSchema = z.object({
  type: z.literal("exit_ordering_verdicts"),
  v: versionSchema,
  seq: z.number().int().nonnegative(),
  results: z.array(exitOrderingVerdictSchema),
});

const exitOrderingInputSchema = z.object({
  bonus_forced: z.boolean(),
  bonus_active: z.boolean(),
  maker_unwind_active: z.boolean(),
  pool_state_fresh: z.boolean(),
  scale_in: z.boolean(),
  lifecycle: z.boolean(),
  ta_exhaustion: z.boolean(),
  ta_profit_lock: z.boolean(),
  w15: z.boolean(),
  il_dominance: z.boolean(),
  loss_cap: z.boolean(),
  tremor: z.boolean(),
  thesis_break: z.boolean(),
  dust: z.boolean(),
  tvl_drop: z.boolean(),
  age: z.boolean(),
  wave_riding: z.boolean(),
  volume_auth: z.boolean(),
  fee_decay: z.boolean(),
  fee_death: z.boolean(),
  fee_il: z.boolean(),
  yield_regression: z.boolean(),
  trailing_tp: z.boolean(),
  trailing_stop: z.boolean(),
});

const exitLadderInputSchema = z.object({
  wave_riding: z.boolean(),
  volume_auth: z.boolean(),
  fee_decay: z.boolean(),
  fee_death: z.boolean(),
  fee_il: z.boolean(),
  yield_regression: z.boolean(),
  trailing_tp: z.boolean(),
  trailing_stop: z.boolean(),
});

const candidateGateInputSchema = z.object({
  fee_il_known: z.boolean(),
  fee_il_ratio_ppm: z.number().int().nullable(),
  min_fee_il_ratio_ppm: z.number().int().nullable(),
  volume_auth_known: z.boolean(),
  volume_auth_milli: z.number().int().nullable(),
  min_volume_auth_milli: z.number().int().nullable(),
  bin_util_known: z.boolean(),
  bin_util_active: z.number().int().nullable(),
  bin_util_total: z.number().int().nullable(),
  bin_util_threshold_bps: z.number().int(),
  tvl_micro: z.number().int().nullable(),
  candidate_tvl_floor_micro: z.number().int().nullable(),
});

/** Shared ENTER quality gate tags in live precedence order (`checkEnterQualityGates`). */
export const ENTER_QUALITY_GATE_TAGS = [
  "runner-drift-gate",
  "regime-gate",
  "ta-gate",
  "drift-gate",
  "falling-knife-gate",
  "overextension-gate",
  "fee-il-gate",
  "fee-volatility-gate",
  "lvr-gate",
] as const;

const enterQualityGateSchema = z.enum(ENTER_QUALITY_GATE_TAGS);

// The orchestrator child is untrusted: the verdict must be internally
// consistent (a PASS carries no winner/fired gates, a REJECT's first firing
// gate is its winner) or the frame is rejected as a protocol error.
const enterQualityVerdictSchema = z
  .object({
    key: z.string(),
    winner: enterQualityGateSchema.nullable(),
    action: z.enum(["REJECT", "PASS"]),
    fired: z.array(enterQualityGateSchema),
  })
  .refine(
    (verdict) =>
      verdict.winner === null
        ? verdict.action === "PASS" && verdict.fired.length === 0
        : verdict.action === "REJECT" && verdict.fired[0] === verdict.winner,
    { message: "enter-quality verdict is internally inconsistent" },
  );

const enterQualityVerdictsSchema = z.object({
  type: z.literal("enter_quality_verdicts"),
  v: versionSchema,
  seq: z.number().int().nonnegative(),
  results: z.array(enterQualityVerdictSchema),
});

const enterQualityInputSchema = z.object({
  runner_drift: z.boolean(),
  regime: z.boolean(),
  ta: z.boolean(),
  drift: z.boolean(),
  falling_knife: z.boolean(),
  overextension: z.boolean(),
  fee_il: z.boolean(),
  fee_volatility: z.boolean(),
  lvr: z.boolean(),
});

/** Capacity-style ENTER skip gate tags in live precedence order
 *  (`runEnterQualityGates`). */
export const ENTER_SKIP_GATE_TAGS = [
  "sol-bid-band",
  "sibling-route",
  "dynamic-fee",
  "paper-quality",
  "paper-fee-il-memory",
  "bin-crowding",
] as const;

const enterSkipGateSchema = z.enum(ENTER_SKIP_GATE_TAGS);

// Same untrusted-child contract as the enter-quality verdict: a PROCEED
// carries no winner/fired gates, a SKIP's first firing gate is its winner.
const enterSkipVerdictSchema = z
  .object({
    key: z.string(),
    winner: enterSkipGateSchema.nullable(),
    action: z.enum(["SKIP", "PROCEED"]),
    fired: z.array(enterSkipGateSchema),
  })
  .refine(
    (verdict) =>
      verdict.winner === null
        ? verdict.action === "PROCEED" && verdict.fired.length === 0
        : verdict.action === "SKIP" && verdict.fired[0] === verdict.winner,
    { message: "enter-skip verdict is internally inconsistent" },
  )
  // The firing list must be a strictly ascending precedence subset: a gate
  // that outranks the winner earlier in the ladder is unreachable.
  .refine(
    (verdict) => {
      const ranks = verdict.fired.map((gate) => ENTER_SKIP_GATE_TAGS.indexOf(gate));
      return ranks.every((rank, index) => index === 0 || (ranks[index - 1] ?? -1) < rank);
    },
    { message: "enter-skip firing list is out of precedence order" },
  );

const enterSkipVerdictsSchema = z.object({
  type: z.literal("enter_skip_verdicts"),
  v: versionSchema,
  seq: z.number().int().nonnegative(),
  results: z.array(enterSkipVerdictSchema),
});

const enterSkipInputSchema = z.object({
  sol_bid_band: z.boolean(),
  sibling_route: z.boolean(),
  dynamic_fee: z.boolean(),
  paper_quality: z.boolean(),
  paper_fee_il_memory: z.boolean(),
  bin_crowding: z.boolean(),
});

/** Rebalance-lane branch tags in live precedence order (`decidePhase2Position`
 *  in `engine/cycle/live-rebalance-evaluation.ts`): the first firing branch
 *  returns its decision and ends the lane. The vocabulary is owned by the wire
 *  contract so the oracle, the Blood frame and the live chain cannot drift. */
export const REBALANCE_LANE_BRANCH_TAGS = [
  "bonus-stage-hold",
  "exit",
  "runner-reposition",
  "redistribution",
  "maker-unwind-place",
  "maker-unwind-hold",
  "maker-unwind-force-exit",
  "rebalance",
  "hold",
] as const;

/** Action each rebalance-lane branch decision carries — the one tag → action
 *  table the wire verdict check, the TS oracle and Blood mirror. */
export const REBALANCE_LANE_ACTIONS: Readonly<
  Record<(typeof REBALANCE_LANE_BRANCH_TAGS)[number], "EXIT" | "REBALANCE" | "HOLD">
> = {
  "bonus-stage-hold": "HOLD",
  exit: "EXIT",
  "runner-reposition": "REBALANCE",
  redistribution: "REBALANCE",
  "maker-unwind-place": "REBALANCE",
  "maker-unwind-hold": "HOLD",
  "maker-unwind-force-exit": "EXIT",
  rebalance: "REBALANCE",
  hold: "HOLD",
};

const rebalanceLaneBranchSchema = z.enum(REBALANCE_LANE_BRANCH_TAGS);

// Same untrusted-child contract as the enter-skip verdict: a NONE lane carries
// no winner/fired branches, a winning branch carries its own action from the
// shared tag table and appears first in the firing list.
const rebalanceLaneVerdictSchema = z
  .object({
    key: z.string(),
    winner: rebalanceLaneBranchSchema.nullable(),
    action: z.enum(["EXIT", "REBALANCE", "HOLD", "NONE"]),
    fired: z.array(rebalanceLaneBranchSchema),
  })
  .refine(
    (verdict) =>
      verdict.winner === null
        ? verdict.action === "NONE" && verdict.fired.length === 0
        : verdict.action === REBALANCE_LANE_ACTIONS[verdict.winner] &&
          verdict.fired[0] === verdict.winner,
    { message: "rebalance-lane verdict is internally inconsistent" },
  )
  // The firing list must be a strictly ascending precedence subset: a branch
  // that outranks the winner earlier in the lane is unreachable.
  .refine(
    (verdict) => {
      const ranks = verdict.fired.map((branch) => REBALANCE_LANE_BRANCH_TAGS.indexOf(branch));
      return ranks.every((rank, index) => index === 0 || (ranks[index - 1] ?? -1) < rank);
    },
    { message: "rebalance-lane firing list is out of precedence order" },
  );

const rebalanceLaneVerdictsSchema = z.object({
  type: z.literal("rebalance_lane_verdicts"),
  v: versionSchema,
  seq: z.number().int().nonnegative(),
  results: z.array(rebalanceLaneVerdictSchema),
});

const rebalanceLaneInputSchema = z.object({
  bonus_stage_hold: z.boolean(),
  exit: z.boolean(),
  runner_reposition: z.boolean(),
  redistribution: z.boolean(),
  maker_unwind_place: z.boolean(),
  maker_unwind_hold: z.boolean(),
  maker_unwind_force_exit: z.boolean(),
  rebalance: z.boolean(),
  hold: z.boolean(),
});

/** Launch-lane branch tags in live precedence order (`evaluateLaunchExit` and
 *  `maybeScaleInRunner` in `engine/cycle/live-exit-launch.ts`): the launch
 *  exit chain first (equity take-profit, then the launch-position exit reason
 *  chain timebox → volume-decay → drawdown → fee-il → stale-no-fee), then the
 *  runner scale-in branches when the launch exit did not fire. The vocabulary
 *  is owned by the wire contract so the oracle, the Blood frame and the live
 *  chain cannot drift. */
export const LAUNCH_LANE_BRANCH_TAGS = [
  "launch-tp",
  "timebox",
  "volume-decay",
  "drawdown",
  "fee-il",
  "stale-no-fee",
  "scale-in-runner",
  "scale-in-winner",
] as const;

/** Action each launch-lane branch decision carries — the one tag → action
 *  table the wire verdict check, the TS oracle and Blood mirror. */
export const LAUNCH_LANE_ACTIONS: Readonly<
  Record<(typeof LAUNCH_LANE_BRANCH_TAGS)[number], "EXIT" | "REBALANCE">
> = {
  "launch-tp": "EXIT",
  timebox: "EXIT",
  "volume-decay": "EXIT",
  drawdown: "EXIT",
  "fee-il": "EXIT",
  "stale-no-fee": "EXIT",
  "scale-in-runner": "REBALANCE",
  "scale-in-winner": "REBALANCE",
};

const launchLaneBranchSchema = z.enum(LAUNCH_LANE_BRANCH_TAGS);

// Same untrusted-child contract as the rebalance-lane verdict: a NONE lane
// carries no winner/fired branches, a winning branch carries its own action
// from the shared tag table and appears first in the firing list.
const launchLaneVerdictSchema = z
  .object({
    key: z.string(),
    winner: launchLaneBranchSchema.nullable(),
    action: z.enum(["EXIT", "REBALANCE", "NONE"]),
    fired: z.array(launchLaneBranchSchema),
  })
  .refine(
    (verdict) =>
      verdict.winner === null
        ? verdict.action === "NONE" && verdict.fired.length === 0
        : verdict.action === LAUNCH_LANE_ACTIONS[verdict.winner] &&
          verdict.fired[0] === verdict.winner,
    { message: "launch-lane verdict is internally inconsistent" },
  )
  // The firing list must be a strictly ascending precedence subset: a branch
  // that outranks the winner earlier in the lane is unreachable.
  .refine(
    (verdict) => {
      const ranks = verdict.fired.map((branch) => LAUNCH_LANE_BRANCH_TAGS.indexOf(branch));
      return ranks.every((rank, index) => index === 0 || (ranks[index - 1] ?? -1) < rank);
    },
    { message: "launch-lane firing list is out of precedence order" },
  );

const launchLaneVerdictsSchema = z.object({
  type: z.literal("launch_lane_verdicts"),
  v: versionSchema,
  seq: z.number().int().nonnegative(),
  results: z.array(launchLaneVerdictSchema),
});

const launchLaneInputSchema = z.object({
  launch_tp: z.boolean(),
  timebox: z.boolean(),
  volume_decay: z.boolean(),
  drawdown: z.boolean(),
  fee_il: z.boolean(),
  stale_no_fee: z.boolean(),
  scale_in_runner: z.boolean(),
  scale_in_winner: z.boolean(),
});

/** Weighted-score ordering gate tags in live precedence order
 *  (`evaluateEnterCandidateVerdict` in `engine/cycle/decide-pool.ts`): a
 *  candidate-gate failure ends the composite ordering before the
 *  weighted-score leg is considered, and the weighted-score leg admits the
 *  candidate only on a strictly greater quantized ppm score. The vocabulary is
 *  owned by the wire contract so the oracle, the Blood frame and the live
 *  logic cannot drift. */
export const WEIGHTED_SCORE_GATES = ["candidate-gate", "weighted-score"] as const;

/** Action each weighted-score ordering gate carries — the one tag → action
 *  table the wire verdict check, the TS oracle and Blood mirror. */
export const WEIGHTED_SCORE_GATE_ACTIONS: Readonly<
  Record<(typeof WEIGHTED_SCORE_GATES)[number], "REJECT">
> = {
  "candidate-gate": "REJECT",
  "weighted-score": "REJECT",
};

const weightedScoreGateSchema = z.enum(WEIGHTED_SCORE_GATES);

// Same untrusted-child contract as the launch-lane verdict, tightened to the
// two-gate ordering: a PASS ordering carries no winner/fired gates, and a
// rejected ordering carries its own REJECT action from the shared tag table
// with the deciding gate as its ONLY firing gate — the live ordering is an
// `else if` (candidate-gate preempts the score leg), so a both-gates-fired
// list is unreachable.
const weightedScoreVerdictSchema = z
  .object({
    key: z.string(),
    winner: weightedScoreGateSchema.nullable(),
    action: z.enum(["REJECT", "PASS"]),
    fired: z.array(weightedScoreGateSchema),
  })
  .refine(
    (verdict) =>
      verdict.winner === null
        ? verdict.action === "PASS" && verdict.fired.length === 0
        : verdict.action === WEIGHTED_SCORE_GATE_ACTIONS[verdict.winner] &&
          verdict.fired.length === 1 &&
          verdict.fired[0] === verdict.winner,
    { message: "weighted-score verdict is internally inconsistent" },
  );

const weightedScoreVerdictsSchema = z.object({
  type: z.literal("weighted_score_verdicts"),
  v: versionSchema,
  seq: z.number().int().nonnegative(),
  results: z.array(weightedScoreVerdictSchema),
});

const weightedScoreInputSchema = z.object({
  candidate_gate_passed: z.boolean(),
  entry_score_ppm: z.number().int().nullable(),
  threshold_ppm: z.number().int().nullable(),
});

const tickAbortedSchema = z.object({
  type: z.literal("tick_aborted"),
  v: versionSchema,
  seq: z.number().int().nonnegative(),
  reason: z.enum(["invalid_input", "kernel_error", "shutdown"]),
});

const bloodOrchestratorMessageSchema = z.discriminatedUnion("type", [
  orchestratorReadySchema,
  tickDecisionsSchema,
  candidateGateVerdictsSchema,
  exitLadderVerdictsSchema,
  exitOrderingVerdictsSchema,
  enterQualityVerdictsSchema,
  enterSkipVerdictsSchema,
  rebalanceLaneVerdictsSchema,
  launchLaneVerdictsSchema,
  weightedScoreVerdictsSchema,
  tickAbortedSchema,
]);

export type BloodOrchestratorReady = z.infer<typeof orchestratorReadySchema>;
export type BloodOrchestratorSchedulerConfig = z.infer<typeof schedulerConfigSchema>;
export type BloodOrchestratorTickDecisions = z.infer<typeof tickDecisionsSchema>;
export type BloodOrchestratorMessage = z.infer<typeof bloodOrchestratorMessageSchema>;
export type BloodOrchestratorBatchItem = z.infer<typeof batchItemSchema>;
export type BloodOrchestratorSchedulerState = z.infer<typeof tickSchedulerStateSchema>;
export type BloodOrchestratorSchedule = z.infer<typeof tickScheduleSchema>;
export type BloodOrchestratorCandidateGateInput = z.infer<typeof candidateGateInputSchema>;
export type BloodOrchestratorCandidateGateVerdicts = z.infer<typeof candidateGateVerdictsSchema>;
export type BloodOrchestratorExitLadderInput = z.infer<typeof exitLadderInputSchema>;
export type BloodOrchestratorExitLadderVerdicts = z.infer<typeof exitLadderVerdictsSchema>;
export type BloodOrchestratorExitOrderingInput = z.infer<typeof exitOrderingInputSchema>;
export type BloodOrchestratorExitOrderingVerdicts = z.infer<typeof exitOrderingVerdictsSchema>;
export type BloodOrchestratorEnterQualityInput = z.infer<typeof enterQualityInputSchema>;
export type BloodOrchestratorEnterQualityVerdicts = z.infer<typeof enterQualityVerdictsSchema>;
export type BloodOrchestratorEnterSkipInput = z.infer<typeof enterSkipInputSchema>;
export type BloodOrchestratorEnterSkipVerdicts = z.infer<typeof enterSkipVerdictsSchema>;
export type BloodOrchestratorRebalanceLaneInput = z.infer<typeof rebalanceLaneInputSchema>;
export type BloodOrchestratorRebalanceLaneVerdicts = z.infer<typeof rebalanceLaneVerdictsSchema>;
export type BloodOrchestratorLaunchLaneInput = z.infer<typeof launchLaneInputSchema>;
export type BloodOrchestratorLaunchLaneVerdicts = z.infer<typeof launchLaneVerdictsSchema>;
export type BloodOrchestratorWeightedScoreInput = z.infer<typeof weightedScoreInputSchema>;
export type BloodOrchestratorWeightedScoreVerdicts = z.infer<typeof weightedScoreVerdictsSchema>;

export interface BloodOrchestratorCandidateGateItem {
  readonly key: string;
  readonly input: BloodOrchestratorCandidateGateInput;
}
export interface BloodOrchestratorExitLadderItem {
  readonly key: string;
  readonly input: BloodOrchestratorExitLadderInput;
}
export interface BloodOrchestratorExitOrderingItem {
  readonly key: string;
  readonly input: BloodOrchestratorExitOrderingInput;
}
export interface BloodOrchestratorEnterQualityItem {
  readonly key: string;
  readonly input: BloodOrchestratorEnterQualityInput;
}
export interface BloodOrchestratorEnterSkipItem {
  readonly key: string;
  readonly input: BloodOrchestratorEnterSkipInput;
}
export interface BloodOrchestratorRebalanceLaneItem {
  readonly key: string;
  readonly input: BloodOrchestratorRebalanceLaneInput;
}
export interface BloodOrchestratorLaunchLaneItem {
  readonly key: string;
  readonly input: BloodOrchestratorLaunchLaneInput;
}
export interface BloodOrchestratorWeightedScoreItem {
  readonly key: string;
  readonly input: BloodOrchestratorWeightedScoreInput;
}
export type BloodOrchestratorLedgerInputs = z.infer<typeof orchestratorLedgerInputsSchema>;

class BloodOrchestratorProtocolError extends Error {
  readonly reason: string;

  constructor(message: string, reason = "protocol_error") {
    super(message);
    this.name = "BloodOrchestratorProtocolError";
    this.reason = reason;
  }
}

interface BloodOrchestratorTickInputsOutbound {
  readonly type: "tick_inputs";
  readonly v: 1;
  readonly seq: number;
  readonly reason: BloodOrchestratorTickReason;
  readonly tickStartedAtMs: number;
  readonly configDigest: string;
  readonly state: Readonly<Record<string, JsonValue>>;
  readonly scheduler?: BloodOrchestratorSchedulerState | undefined;
  readonly batch?: { readonly items: readonly BloodOrchestratorBatchItem[] } | undefined;
}

export type BloodOrchestratorWireMessage =
  | BloodOrchestratorSchedulerConfig
  | BloodOrchestratorTickInputsOutbound
  | { type: "tick_applied"; v: 1; seq: number; applied: boolean }
  | { type: "tick_rejected"; v: 1; seq: number; reason: string }
  | {
      type: "candidate_gate_inputs";
      v: 1;
      seq: number;
      items: readonly BloodOrchestratorCandidateGateItem[];
    }
  | {
      type: "exit_ladder_inputs";
      v: 1;
      seq: number;
      ladderItems: readonly BloodOrchestratorExitLadderItem[];
    }
  | {
      type: "exit_ordering_inputs";
      v: 1;
      seq: number;
      orderingItems: readonly BloodOrchestratorExitOrderingItem[];
    }
  | {
      type: "enter_quality_inputs";
      v: 1;
      seq: number;
      qualityItems: readonly BloodOrchestratorEnterQualityItem[];
    }
  | {
      type: "enter_skip_inputs";
      v: 1;
      seq: number;
      skipItems: readonly BloodOrchestratorEnterSkipItem[];
    }
  | {
      type: "rebalance_lane_inputs";
      v: 1;
      seq: number;
      laneItems: readonly BloodOrchestratorRebalanceLaneItem[];
    }
  | {
      type: "launch_lane_inputs";
      v: 1;
      seq: number;
      launchItems: readonly BloodOrchestratorLaunchLaneItem[];
    }
  | {
      type: "weighted_score_inputs";
      v: 1;
      seq: number;
      weightedItems: readonly BloodOrchestratorWeightedScoreItem[];
    }
  | { type: "shutdown"; v: 1; reason: string; drainDeadlineMs: number };

export function encodeBloodOrchestratorLine(message: BloodOrchestratorWireMessage): string {
  return `${JSON.stringify(message)}\n`;
}

export function parseBloodOrchestratorLine(line: string): BloodOrchestratorMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new BloodOrchestratorProtocolError(
      "orchestrator line is not valid JSON",
      "malformed_json",
    );
  }
  const result = bloodOrchestratorMessageSchema.safeParse(parsed);
  if (!result.success) {
    throw new BloodOrchestratorProtocolError(
      `orchestrator line failed the v1 schema: ${result.error.issues[0]?.message ?? "invalid"}`,
      "protocol_error",
    );
  }
  return result.data;
}

/** Build the wire config from the supervisor's resolved cadence. */
export function buildSchedulerConfig(input: {
  readonly scanIntervalMs: number;
  readonly firstTickAtMs: number;
  readonly resumeSeq: number;
  readonly riskSubTickMs: number;
  readonly ledgerPath?: string | null | undefined;
}): BloodOrchestratorSchedulerConfig {
  // An empty path is normalized to absent here; Blood rejects an empty
  // `ledgerPath` on the wire as `invalid_input`, so only this builder can send it.
  const ledgerPath =
    input.ledgerPath === undefined || input.ledgerPath === null || input.ledgerPath.length === 0
      ? undefined
      : input.ledgerPath;
  const config: BloodOrchestratorSchedulerConfig = {
    type: "scheduler_config",
    v: BLOOD_ORCHESTRATOR_PROTOCOL_VERSION,
    scanIntervalMs: input.scanIntervalMs,
    firstTickAtMs: input.firstTickAtMs,
    resumeSeq: input.resumeSeq,
    riskSubTickMs: input.riskSubTickMs,
  };
  if (ledgerPath !== undefined) config.ledgerPath = ledgerPath;
  return schedulerConfigSchema.parse(config);
}
