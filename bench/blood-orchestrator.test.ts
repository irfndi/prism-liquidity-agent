/**
 * Default-off Blood orchestrator shadow scheduler (`PRISM_BLOOD_ORCHESTRATOR=shadow`).
 *
 * Fake-child tests pin protocol framing, cadence validation, timeout/abort
 * fail-closed, crash/restart/circuit behaviour, and shadow decision parity.
 * Real-binary parity is covered by `scripts/blood/parity-orchestrator.ts`
 * (`bun run verify:blood`).
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bloodOrchestratorModeFromEnv,
  buildSchedulerConfig,
  parseBloodOrchestratorLine,
} from "../engine/blood-orchestrator-protocol.js";
import {
  orchestratorLedgerInputsEqual,
  readOrchestratorLedgerInputs,
} from "../engine/blood-orchestrator-ledger.js";
import { BloodOrchestratorSupervisor } from "../engine/blood-orchestrator-supervisor.js";
import {
  bloodOrchestratorEnabled,
  bloodOrchestratorShadowStats,
  captureBloodOrchestratorShadowBatch,
  observeBloodOrchestratorHeartbeat,
  resolveBloodOrchestratorCandidateGate,
  resolveBloodOrchestratorEnterQuality,
  resolveBloodOrchestratorEnterSkip,
  resolveBloodOrchestratorExitLadder,
  resolveBloodOrchestratorExitOrdering,
  resolveBloodOrchestratorLaunchLane,
  resolveBloodOrchestratorRebalanceLane,
  resolveBloodOrchestratorSchedule,
  resolveBloodOrchestratorWeightedScore,
  startBloodOrchestratorShadow,
  stopBloodOrchestratorShadow,
} from "../engine/cycle/blood-orchestrator-shadow.js";
import {
  candidateGateWireInput,
  evaluateCandidateGateOracle,
  type CandidateGateInput,
} from "../engine/blood-candidate-gates.js";
import {
  emptyExitLadderGates,
  evaluateExitLadderOracle,
  exitLadderWireInput,
  type ExitLadderInput,
} from "../engine/blood-exit-ladder.js";
import {
  emptyDeterministicExitGates,
  evaluateExitOrderingOracle,
  exitOrderingWireInput,
  type ExitOrderingInput,
} from "../engine/blood-exit-ordering.js";
import {
  emptyEnterQualityGates,
  enterQualityWireInput,
  evaluateEnterQualityOracle,
  type EnterQualityGates,
} from "../engine/blood-enter-quality.js";
import {
  emptyEnterSkipGates,
  enterSkipWireInput,
  evaluateEnterSkipOracle,
  type EnterSkipGates,
} from "../engine/blood-enter-skip.js";
import {
  emptyRebalanceLaneBranches,
  evaluateRebalanceLaneOracle,
  rebalanceLaneWireInput,
  type RebalanceLaneBranches,
} from "../engine/blood-rebalance-lane.js";
import {
  emptyLaunchLaneBranches,
  evaluateLaunchLaneOracle,
  launchLaneWireInput,
  type LaunchLaneBranches,
} from "../engine/blood-launch-lane.js";
import {
  evaluateWeightedScoreOracle,
  weightedScoreWireInput,
  type WeightedScoreOrderingInput,
} from "../engine/blood-weighted-score.js";
import {
  isHeartbeatStale,
  planOrchestratorSchedule,
  type OrchestratorScheduleInput,
} from "../engine/blood-orchestrator-scheduler.js";

const BLOOD_ORCHESTRATOR_FLAG = "PRISM_BLOOD_ORCHESTRATOR";

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "blood-orchestrator-"));
  childBinary = writeChild("fake-orchestrator", FAKE_CHILD);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeChild(name: string, source: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bun\n${source}\n`, "utf8");
  chmodSync(path, 0o755);
  return path;
}

function baseEnv(extra: Record<string, string> = {}) {
  return {
    PRISM_BLOOD_SIDECAR_PASS_ENV: "FAKE_ORCHESTRATOR_MODE",
    ...extra,
    PATH: process.env.PATH,
    HOME: process.env.HOME,
  };
}

const FAKE_CHILD = `
import { createInterface } from "node:readline";
const mode = process.env.FAKE_ORCHESTRATOR_MODE ?? "ok";
if (mode === "crash") process.exit(1);
const rl = createInterface({ input: process.stdin });
if (mode !== "no-ready") {
  process.stdout.write(JSON.stringify({ type: "orchestrator_ready", v: 1, mode: "shadow", capabilities: { tls: "disabled" }, stateVersion: 1 }) + "\\n");
}
let interval = 0;
let riskSubTick = 0;
function candidateVerdict(input) {
  const feeIlPasses = input.fee_il_ratio_ppm !== null && input.min_fee_il_ratio_ppm !== null && input.fee_il_ratio_ppm * 2 > input.min_fee_il_ratio_ppm * 3;
  const volumeAuthPasses = input.volume_auth_known && input.volume_auth_milli !== null && input.min_volume_auth_milli !== null && input.volume_auth_milli >= input.min_volume_auth_milli;
  const binUtilizationPasses = input.bin_util_known && input.bin_util_active !== null && input.bin_util_total !== null && input.bin_util_total > 0 && input.bin_util_active * 10000 > input.bin_util_threshold_bps * input.bin_util_total;
  const tvlPasses = input.tvl_micro !== null && input.candidate_tvl_floor_micro !== null && input.tvl_micro > input.candidate_tvl_floor_micro;
  const failures = [];
  if (input.fee_il_known && !feeIlPasses) failures.push("feeIlRatio");
  if (!input.volume_auth_known || !volumeAuthPasses) failures.push("volumeAuthenticity");
  if (!input.bin_util_known || !binUtilizationPasses) failures.push("binUtilization");
  if (!tvlPasses) failures.push("tvlUsd");
  const reportedFailures = mode === "candidate-mismatch" && failures.length === 0 ? ["tvlUsd"] : failures;
  return { fee_il_passes: feeIlPasses, volume_auth_passes: volumeAuthPasses, bin_utilization_passes: binUtilizationPasses, tvl_passes: tvlPasses, passed: reportedFailures.length === 0, failures: reportedFailures };
}
function exitLadderVerdict(input) {
  const gates = [
    ["wave-riding", input.wave_riding, 1000000],
    ["volume-authenticity", input.volume_auth, 800000],
    ["fee-decay", input.fee_decay, 800000],
    ["fee-death", input.fee_death, 700000],
    ["fee-il", input.fee_il, 750000],
    ["yield-regression", input.yield_regression, 1000000],
    ["trailing-tp", input.trailing_tp, 1000000],
    ["trailing-stop", input.trailing_stop, 800000],
  ];
  const all = gates.filter(([, fires]) => fires).map(([tag]) => tag);
  // Mismatch mode reports only the LAST firing gate: still a schema-valid
  // (internally consistent) verdict, wrong on the ladder's answer.
  const fired = mode === "ladder-mismatch" && all.length > 1 ? [all[all.length - 1]] : all;
  const winner = fired.length === 0 ? null : fired[0];
  const confidence = fired.length === 0 ? 0 : gates.find(([tag]) => tag === winner)[2];
  return { winner, action: winner === null ? "HOLD" : "EXIT", confidence_ppm: confidence, fired };
}
function exitOrderingVerdict(input) {
  const det = [
    ["lifecycle", input.lifecycle, 1000000],
    ["ta-exhaustion", input.ta_exhaustion, 1000000],
    ["ta-profit-lock", input.ta_profit_lock, 1000000],
    ["w15", input.w15, 1000000],
    ["il-dominance", input.il_dominance, 1000000],
    ["loss-cap", input.loss_cap, 1000000],
    ["tremor", input.tremor, 1000000],
    ["thesis-break", input.thesis_break, 1000000],
    ["dust", input.dust, 1000000],
    ["tvl-drop", input.tvl_drop, 850000],
    ["age", input.age, 1000000],
  ];
  const econ = [
    ["wave-riding", input.wave_riding, 1000000],
    ["volume-authenticity", input.volume_auth, 800000],
    ["fee-decay", input.fee_decay, 800000],
    ["fee-death", input.fee_death, 700000],
    ["fee-il", input.fee_il, 750000],
    ["yield-regression", input.yield_regression, 1000000],
    ["trailing-tp", input.trailing_tp, 1000000],
    ["trailing-stop", input.trailing_stop, 800000],
  ];
  const detFired = det.filter(([, fires]) => fires).map(([tag]) => tag);
  const econFired = econ.filter(([, fires]) => fires).map(([tag]) => tag);
  let winner = null;
  let action = "HOLD";
  let confidence = 0;
  if (input.bonus_forced) {
    winner = "bonus-stage";
    action = "EXIT";
    confidence = 1000000;
  } else if (detFired.length > 0) {
    winner = detFired[0];
    action = "EXIT";
    confidence = det.find(([tag]) => tag === winner)[2];
  } else if (!input.bonus_active && !input.maker_unwind_active) {
    const top = input.pool_state_fresh
      ? (econFired[0] ?? null)
      : input.trailing_tp
        ? "trailing-tp"
        : input.trailing_stop
          ? "trailing-stop"
          : null;
    if (top !== null) {
      winner = top;
      action = "EXIT";
      confidence = econ.find(([tag]) => tag === top)[2];
    } else if (input.scale_in) {
      winner = "scale-in";
      action = "REBALANCE";
      confidence = 1000000;
    }
  }
  if (mode === "ordering-mismatch" && winner !== null && winner !== "scale-in") {
    // Still schema-valid (HOLD carries no winner/confidence), wrong on the answer.
    return { winner: null, action: "HOLD", confidence_ppm: 0, deterministic_fired: detFired, economic_fired: econFired };
  }
  return { winner, action, confidence_ppm: confidence, deterministic_fired: detFired, economic_fired: econFired };
}
function enterQualityVerdict(input) {
  const gates = [
    ["runner-drift-gate", input.runner_drift],
    ["regime-gate", input.regime],
    ["ta-gate", input.ta],
    ["drift-gate", input.drift],
    ["falling-knife-gate", input.falling_knife],
    ["overextension-gate", input.overextension],
    ["fee-il-gate", input.fee_il],
    ["fee-volatility-gate", input.fee_volatility],
    ["lvr-gate", input.lvr],
  ];
  const fired = gates.filter(([, fires]) => fires).map(([tag]) => tag);
  if (mode === "quality-mismatch" && fired.length > 1) {
    // Still schema-valid (first firing gate is the winner), wrong on the answer.
    const last = fired[fired.length - 1];
    return { winner: last, action: "REJECT", fired: [last] };
  }
  const winner = fired.length === 0 ? null : fired[0];
  return { winner, action: winner === null ? "PASS" : "REJECT", fired };
}
function enterSkipVerdict(input) {
  const gates = [
    ["sol-bid-band", input.sol_bid_band],
    ["sibling-route", input.sibling_route],
    ["dynamic-fee", input.dynamic_fee],
    ["paper-quality", input.paper_quality],
    ["paper-fee-il-memory", input.paper_fee_il_memory],
    ["bin-crowding", input.bin_crowding],
  ];
  const fired = gates.filter(([, fires]) => fires).map(([tag]) => tag);
  if (mode === "skip-mismatch" && fired.length > 1) {
    // Still schema-valid (first firing gate is the winner), wrong on the answer.
    const last = fired[fired.length - 1];
    return { winner: last, action: "SKIP", fired: [last] };
  }
  const winner = fired.length === 0 ? null : fired[0];
  return { winner, action: winner === null ? "PROCEED" : "SKIP", fired };
}
function rebalanceLaneVerdict(input) {
  const branches = [
    ["bonus-stage-hold", input.bonus_stage_hold, "HOLD"],
    ["exit", input.exit, "EXIT"],
    ["runner-reposition", input.runner_reposition, "REBALANCE"],
    ["redistribution", input.redistribution, "REBALANCE"],
    ["maker-unwind-place", input.maker_unwind_place, "REBALANCE"],
    ["maker-unwind-hold", input.maker_unwind_hold, "HOLD"],
    ["maker-unwind-force-exit", input.maker_unwind_force_exit, "EXIT"],
    ["rebalance", input.rebalance, "REBALANCE"],
    ["hold", input.hold, "HOLD"],
  ];
  const fired = branches.filter(([, fires]) => fires);
  if (mode === "lane-mismatch" && fired.length > 1) {
    // Still schema-valid (the winner is the first firing branch of the list),
    // wrong on the answer.
    const [tag, , action] = fired[fired.length - 1];
    return { winner: tag, action, fired: [tag] };
  }
  if (fired.length === 0) return { winner: null, action: "NONE", fired: [] };
  const [tag, , action] = fired[0];
  return { winner: tag, action, fired: fired.map(([branchTag]) => branchTag) };
}
function launchLaneVerdict(input) {
  const branches = [
    ["launch-tp", input.launch_tp, "EXIT"],
    ["timebox", input.timebox, "EXIT"],
    ["volume-decay", input.volume_decay, "EXIT"],
    ["drawdown", input.drawdown, "EXIT"],
    ["fee-il", input.fee_il, "EXIT"],
    ["stale-no-fee", input.stale_no_fee, "EXIT"],
    ["scale-in-runner", input.scale_in_runner, "REBALANCE"],
    ["scale-in-winner", input.scale_in_winner, "REBALANCE"],
  ];
  const fired = branches.filter(([, fires]) => fires);
  if (mode === "launch-mismatch" && fired.length > 1) {
    // Still schema-valid (the winner is the first firing branch of the list),
    // wrong on the answer.
    const [tag, , action] = fired[fired.length - 1];
    return { winner: tag, action, fired: [tag] };
  }
  if (fired.length === 0) return { winner: null, action: "NONE", fired: [] };
  const [tag, , action] = fired[0];
  return { winner: tag, action, fired: fired.map(([branchTag]) => branchTag) };
}
function weightedScoreVerdict(input) {
  if (!input.candidate_gate_passed) {
    return { winner: "candidate-gate", action: "REJECT", fired: ["candidate-gate"] };
  }
  if (
    input.entry_score_ppm === null ||
    input.threshold_ppm === null ||
    input.entry_score_ppm <= input.threshold_ppm
  ) {
    return { winner: "weighted-score", action: "REJECT", fired: ["weighted-score"] };
  }
  return { winner: null, action: "PASS", fired: [] };
}
let ledgerConfigured = false;
function plan(msg) {
  const s = msg.scheduler;
  const now = msg.tickStartedAtMs;
  const heartbeatAgeMs = s.lastHeartbeatAtMs === null ? 0 : now - s.lastHeartbeatAtMs;
  let heartbeatStale = false;
  if (s.lastHeartbeatAtMs !== null && interval > 0 && heartbeatAgeMs > interval * 3) heartbeatStale = true;
  if (mode === "bad-schedule") heartbeatStale = !heartbeatStale;
  const overrun = s.cycleElapsedMs !== null && s.cycleElapsedMs > interval;
  const base = { nextStartAtMs: s.nextStartAtMs, runRiskSubTick: false, heartbeatStale, heartbeatAgeMs, overrun, cyclesPerDayMicro: interval > 0 ? Math.floor(86400000000000 / interval) : 0 };
  if (s.shuttingDown) return { ...base, kind: "stop", wakeAtMs: now };
  const remaining = s.nextStartAtMs - now;
  if (remaining <= 0) return { ...base, kind: "run_interval", wakeAtMs: now };
  if (riskSubTick <= 0 || remaining <= riskSubTick) return { ...base, kind: "sleep_to_interval", wakeAtMs: s.nextStartAtMs };
  const wakeAtMs = now + riskSubTick;
  return { ...base, kind: "risk_subtick", wakeAtMs, runRiskSubTick: !s.cycleInFlight && s.trackedPositions > 0 && s.nextStartAtMs - wakeAtMs > 1000 };
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "scheduler_config") { interval = msg.scanIntervalMs; riskSubTick = msg.riskSubTickMs ?? 0; ledgerConfigured = typeof msg.ledgerPath === "string" && msg.ledgerPath.length > 0; return; }
  if (msg.type === "tick_inputs") {
    if (mode === "hang") return;
    if (mode === "abort") {
      process.stdout.write(JSON.stringify({ type: "tick_aborted", v: 1, seq: msg.seq, reason: "invalid_input" }) + "\\n");
      return;
    }
    if (mode === "garbage") { process.stdout.write("not-json\\n"); return; }
    const hasBatch = msg.batch !== undefined;
    const results = hasBatch
      ? msg.batch.items.map((item) => ({ key: item.key, family: item.family, ok: true, result: JSON.stringify([{ name: "ok", key: item.key }]) }))
      : undefined;
    const schedule = msg.scheduler !== undefined && msg.scheduler !== null ? plan(msg) : undefined;
    const ledgerInputs = ledgerConfigured && process.env.FAKE_LEDGER_INPUTS !== undefined ? JSON.parse(process.env.FAKE_LEDGER_INPUTS) : undefined;
    const nextStartAtMs = msg.reason === "risk_subtick" && msg.scheduler !== undefined && msg.scheduler !== null
      ? msg.scheduler.nextStartAtMs
      : msg.tickStartedAtMs + interval + (mode === "bad-cadence" ? 1 : 0);
    process.stdout.write(JSON.stringify({
      type: "tick_decisions",
      v: 1,
      seq: msg.seq,
      decisions: { kind: "shadow", reason: msg.reason, tickStartedAtMs: msg.tickStartedAtMs, kernelBatch: hasBatch, ...(schedule === undefined ? {} : { schedule }), ...(ledgerInputs === undefined ? {} : { ledgerInputs }) },
      ...(hasBatch ? { batch: { results } } : {}),
      nextState: { v: 1, lastTickSeq: msg.seq, lastCommittedSeq: msg.seq - 1, ticks: 1 },
      nextStartAtMs,
    }) + "\\n");
    return;
  }
  if (msg.type === "candidate_gate_inputs") {
    if (mode === "candidate-hang") return;
    if (mode === "candidate-abort") {
      process.stdout.write(JSON.stringify({ type: "tick_aborted", v: 1, seq: msg.seq, reason: "invalid_input" }) + "\\n");
      return;
    }
    const results = msg.items.map((item) => ({ key: item.key, ...candidateVerdict(item.input) }));
    process.stdout.write(JSON.stringify({ type: "candidate_gate_verdicts", v: 1, seq: msg.seq, results }) + "\\n");
    return;
  }
  if (msg.type === "exit_ladder_inputs") {
    if (mode === "ladder-hang") return;
    if (mode === "ladder-abort") {
      process.stdout.write(JSON.stringify({ type: "tick_aborted", v: 1, seq: msg.seq, reason: "invalid_input" }) + "\\n");
      return;
    }
    const results = msg.ladderItems.map((item) => ({ key: item.key, ...exitLadderVerdict(item.input) }));
    process.stdout.write(JSON.stringify({ type: "exit_ladder_verdicts", v: 1, seq: msg.seq, results }) + "\\n");
    return;
  }
  if (msg.type === "exit_ordering_inputs") {
    if (mode === "ordering-hang") return;
    if (mode === "ordering-abort") {
      process.stdout.write(JSON.stringify({ type: "tick_aborted", v: 1, seq: msg.seq, reason: "invalid_input" }) + "\\n");
      return;
    }
    const results = msg.orderingItems.map((item) => ({ key: item.key, ...exitOrderingVerdict(item.input) }));
    process.stdout.write(JSON.stringify({ type: "exit_ordering_verdicts", v: 1, seq: msg.seq, results }) + "\\n");
    return;
  }
  if (msg.type === "enter_quality_inputs") {
    if (mode === "quality-hang") return;
    if (mode === "quality-abort") {
      process.stdout.write(JSON.stringify({ type: "tick_aborted", v: 1, seq: msg.seq, reason: "invalid_input" }) + "\\n");
      return;
    }
    const results = msg.qualityItems.map((item) => ({ key: item.key, ...enterQualityVerdict(item.input) }));
    process.stdout.write(JSON.stringify({ type: "enter_quality_verdicts", v: 1, seq: msg.seq, results }) + "\\n");
    return;
  }
  if (msg.type === "enter_skip_inputs") {
    if (mode === "skip-hang") return;
    if (mode === "skip-abort") {
      process.stdout.write(JSON.stringify({ type: "tick_aborted", v: 1, seq: msg.seq, reason: "invalid_input" }) + "\\n");
      return;
    }
    const results = msg.skipItems.map((item) => ({ key: item.key, ...enterSkipVerdict(item.input) }));
    process.stdout.write(JSON.stringify({ type: "enter_skip_verdicts", v: 1, seq: msg.seq, results }) + "\\n");
    return;
  }
  if (msg.type === "rebalance_lane_inputs") {
    if (mode === "lane-hang") return;
    if (mode === "lane-abort") {
      process.stdout.write(JSON.stringify({ type: "tick_aborted", v: 1, seq: msg.seq, reason: "invalid_input" }) + "\\n");
      return;
    }
    const results = msg.laneItems.map((item) => ({ key: item.key, ...rebalanceLaneVerdict(item.input) }));
    process.stdout.write(JSON.stringify({ type: "rebalance_lane_verdicts", v: 1, seq: msg.seq, results }) + "\\n");
    return;
  }
  if (msg.type === "launch_lane_inputs") {
    if (mode === "launch-hang") return;
    if (mode === "launch-abort") {
      process.stdout.write(JSON.stringify({ type: "tick_aborted", v: 1, seq: msg.seq, reason: "invalid_input" }) + "\\n");
      return;
    }
    const results = msg.launchItems.map((item) => ({ key: item.key, ...launchLaneVerdict(item.input) }));
    process.stdout.write(JSON.stringify({ type: "launch_lane_verdicts", v: 1, seq: msg.seq, results }) + "\\n");
    return;
  }
  if (msg.type === "weighted_score_inputs") {
    if (mode === "weighted-hang") return;
    if (mode === "weighted-abort") {
      process.stdout.write(JSON.stringify({ type: "tick_aborted", v: 1, seq: msg.seq, reason: "invalid_input" }) + "\\n");
      return;
    }
    const results = msg.weightedItems.map((item) => {
      const answer = weightedScoreVerdict(item.input);
      if (mode !== "weighted-mismatch") return { key: item.key, ...answer };
      const flipped = answer.action === "PASS"
        ? { winner: "weighted-score", action: "REJECT", fired: ["weighted-score"] }
        : { winner: null, action: "PASS", fired: [] };
      return { key: item.key, ...flipped };
    });
    process.stdout.write(JSON.stringify({ type: "weighted_score_verdicts", v: 1, seq: msg.seq, results }) + "\\n");
    return;
  }
  if (msg.type === "shutdown") process.exit(0);
});
`;

let childBinary = "";

describe("blood orchestrator mode + config", () => {
  it("defaults off and accepts shadow and primary", () => {
    expect(bloodOrchestratorModeFromEnv({}).mode).toBe("off");
    expect(bloodOrchestratorModeFromEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "off" }).mode).toBe("off");
    expect(bloodOrchestratorModeFromEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow" }).mode).toBe(
      "shadow",
    );
    const primary = bloodOrchestratorModeFromEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "primary" });
    expect(primary.mode).toBe("primary");
    expect(primary.issues).toEqual([]);
    const bogus = bloodOrchestratorModeFromEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "bogus" });
    expect(bogus.mode).toBe("off");
    expect(bogus.issues[0]).toContain("not an allowed mode");
    expect(bloodOrchestratorEnabled({ [BLOOD_ORCHESTRATOR_FLAG]: "primary" })).toBe(true);
    expect(bloodOrchestratorEnabled({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow" })).toBe(true);
    expect(bloodOrchestratorEnabled({})).toBe(false);
  });

  it("logs invalid tuning values as redacted config issues", () => {
    const logs: string[] = [];
    new BloodOrchestratorSupervisor({
      binary: null,
      env: baseEnv({
        PRISM_BLOOD_ORCHESTRATOR_REQUEST_TIMEOUT_MS: "0",
        PRISM_BLOOD_ORCHESTRATOR_MAX_RESTARTS: "-1",
        PRISM_BLOOD_SIDECAR_PASS_ENV: "not an env name",
      }),
      scanIntervalMs: 60_000,
      log: (line) => logs.push(line),
    });
    expect(logs.some((line) => line.includes("blood_orchestrator_config_invalid"))).toBe(true);
  });

  it("validates the v1 wire message shapes", () => {
    const parsed = parseBloodOrchestratorLine(
      JSON.stringify({
        type: "tick_decisions",
        v: 1,
        seq: 4,
        decisions: { kind: "shadow", reason: "interval", tickStartedAtMs: 10, kernelBatch: false },
        nextState: { v: 1, lastTickSeq: 4, lastCommittedSeq: 3, ticks: 4 },
        nextStartAtMs: 6010,
      }),
    );
    expect(parsed.type).toBe("tick_decisions");
    expect(() => parseBloodOrchestratorLine("not-json")).toThrow(/not valid JSON/);
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({ type: "orchestrator_ready", v: 2, mode: "shadow" }),
      ),
    ).toThrow(/failed the v1 schema/);
  });
});

describe("blood orchestrator supervisor", () => {
  it("refuses to start when the flag is off", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv(),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    await expect(supervisor.start()).rejects.toMatchObject({ code: "disabled" });
  });

  it("runs a non-refresh tick and a refresh tick with the in-process batch", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      firstTickAtMs: 1000,
      log: () => {},
    });
    const ready = await supervisor.start();
    expect(ready.capabilities.tls).toBe("disabled");
    const empty = await supervisor.runTick({
      seq: 1,
      reason: "startup",
      tickStartedAtMs: 1000,
      configDigest: "digest",
      state: {},
    });
    expect(empty.decisions.kernelBatch).toBe(false);
    expect(empty.nextStartAtMs).toBe(61_000);
    const batch = await supervisor.runTick({
      seq: 2,
      reason: "interval",
      tickStartedAtMs: 61_000,
      configDigest: "digest",
      state: {},
      batch: { items: [{ key: "market-gate", family: "market-gate", args: "{}" }] },
    });
    expect(batch.decisions.kernelBatch).toBe(true);
    expect(batch.batch?.results[0]?.key).toBe("market-gate");
    expect(supervisor.status().ticks).toBe(2);
    await supervisor.close();
  });

  it("rejects a cadence mismatch", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "bad-cadence" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    await expect(
      supervisor.runTick({
        seq: 1,
        reason: "interval",
        tickStartedAtMs: 1000,
        configDigest: "d",
        state: {},
      }),
    ).rejects.toMatchObject({ code: "cadence_mismatch" });
    await supervisor.close();
  });

  it("fails closed on tick_aborted", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "abort" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    await expect(
      supervisor.runTick({
        seq: 1,
        reason: "interval",
        tickStartedAtMs: 1000,
        configDigest: "d",
        state: {},
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await supervisor.close();
  });

  it("times out a hung tick and rejects pending work", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "hang" }),
      scanIntervalMs: 60_000,
      config: { requestTimeoutMs: 80, readinessTimeoutMs: 80 },
      log: () => {},
    });
    await expect(
      supervisor.runTick({
        seq: 1,
        reason: "interval",
        tickStartedAtMs: 1000,
        configDigest: "d",
        state: {},
      }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(supervisor.status().rejectedPending).toBeGreaterThanOrEqual(1);
    await supervisor.close();
  });

  it("rejects malformed output as a protocol error", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "garbage" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    await expect(
      supervisor.runTick({
        seq: 1,
        reason: "interval",
        tickStartedAtMs: 1000,
        configDigest: "d",
        state: {},
      }),
    ).rejects.toBeInstanceOf(Error);
    await supervisor.close();
  });

  it("opens the circuit after repeated child crashes", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "crash" }),
      scanIntervalMs: 60_000,
      config: { maxRestarts: 0, restartBackoffMs: 0, circuitResetMs: 60_000 },
      log: () => {},
    });
    await expect(supervisor.start()).rejects.toMatchObject({ code: "worker_crashed" });
    expect(supervisor.circuitOpen).toBe(true);
    await expect(supervisor.start()).rejects.toMatchObject({ code: "unavailable" });
    await supervisor.close();
  });
});

describe("blood orchestrator shadow glue", () => {
  it("compares Blood batch results against the TS result and counts mismatches", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    shadow.beginTick({ tickStartedAtMs: 1000, reason: "interval" });
    shadow.captureBatch(() => ({
      items: [
        {
          key: "market-gate",
          family: "market-gate",
          args: "{}",
          parse: (raw) => JSON.parse(raw),
        },
      ],
      tsResult: { "market-gate": [{ name: "ok", key: "market-gate" }] },
    }));
    await shadow.finishTick();
    expect(shadow.status().mismatches).toBe(0);
    expect(shadow.status().ticks).toBe(1);

    shadow.beginTick({ tickStartedAtMs: 61_000, reason: "interval" });
    shadow.captureBatch(() => ({
      items: [
        {
          key: "market-gate",
          family: "market-gate",
          args: "{}",
          parse: (raw) => JSON.parse(raw),
        },
      ],
      tsResult: { "market-gate": [{ name: "different", key: "market-gate" }] },
    }));
    await shadow.finishTick();
    expect(shadow.status().mismatches).toBe(1);
    await stopBloodOrchestratorShadow();
  });

  it("starts nothing when the flag is off and reports disabled telemetry", async () => {
    const shadow = startBloodOrchestratorShadow({
      scanIntervalMs: 60_000,
      env: {},
    });
    expect(shadow).toBeNull();
    captureBloodOrchestratorShadowBatch(() => ({ items: [], tsResult: {} }));
    await stopBloodOrchestratorShadow();
    expect(bloodOrchestratorShadowStats({})).toMatchObject({ enabled: false, mode: "off" });
  });

  it("starts a shadow instance only when PRISM_BLOOD_ORCHESTRATOR=shadow", async () => {
    const shadow = startBloodOrchestratorShadow({
      scanIntervalMs: 60_000,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow" }),
      binary: childBinary,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    expect(
      bloodOrchestratorShadowStats(baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow" })).enabled,
    ).toBe(true);
    await stopBloodOrchestratorShadow();
  });
});

describe("blood orchestrator primary mode (S5)", () => {
  const candidate: CandidateGateInput = {
    feeIlKnown: true,
    feeIlRatioPpm: 2_000_000,
    minFeeIlRatioPpm: 1_000_000,
    volumeAuthKnown: true,
    volumeAuthMilli: 900,
    minVolumeAuthMilli: 850,
    binUtilKnown: true,
    binUtilActive: 600,
    binUtilTotal: 1_000,
    binUtilThresholdBps: 4_000,
    tvlMicro: 60_000_000_000n,
    candidateTvlFloorMicro: 20_000_000_000n,
  };
  const exitLadder: ExitLadderInput = {
    gates: { ...emptyExitLadderGates(), "fee-il": true },
  };
  const exitOrdering: ExitOrderingInput = {
    bonusForced: false,
    bonusActive: false,
    makerUnwindActive: false,
    poolStateFresh: true,
    scaleIn: false,
    deterministic: { ...emptyDeterministicExitGates(), "loss-cap": true },
    economic: emptyExitLadderGates(),
  };
  const enterQuality: EnterQualityGates = { ...emptyEnterQualityGates(), "ta-gate": true };
  const enterSkip: EnterSkipGates = { ...emptyEnterSkipGates(), "bin-crowding": true };
  const rebalanceLane: RebalanceLaneBranches = { ...emptyRebalanceLaneBranches(), exit: true };
  const launchLane: LaunchLaneBranches = { ...emptyLaunchLaneBranches(), "launch-tp": true };
  const weighted: WeightedScoreOrderingInput = {
    candidateGatesPassed: true,
    entryScorePpm: 900_000,
    thresholdPpm: 800_000,
  };
  const zeroLabel = { decisions: 0, mismatches: 0, fallbacks: 0 };
  const appliedLabel = { decisions: 1, mismatches: 0, fallbacks: 0 };

  function primaryEnv(extra: Record<string, string> = {}) {
    return baseEnv({
      [BLOOD_ORCHESTRATOR_FLAG]: "primary",
      FAKE_ORCHESTRATOR_MODE: "ok",
      ...extra,
    });
  }

  it("refuses primary when paperTrading is false (scope guard)", async () => {
    const refused = startBloodOrchestratorShadow({
      binary: childBinary,
      env: primaryEnv(),
      scanIntervalMs: 60_000,
      paperTrading: false,
      log: () => {},
    });
    expect(refused).toBeNull();
    // Nothing is active: the resolvers answer with the TS oracle verdict.
    const applied = await resolveBloodOrchestratorCandidateGate({
      input: candidate,
      tsVerdict: { passed: true, failures: [] },
    });
    expect(applied).toEqual({ passed: true, failures: [] });
    expect(bloodOrchestratorShadowStats(primaryEnv())).toMatchObject({
      enabled: false,
      mode: "primary",
      primaryByLabel: { "candidate-gate": zeroLabel, schedule: zeroLabel },
    });
    await stopBloodOrchestratorShadow();
  });

  it("applies Blood verdicts for all eight assemblies with oracle parity", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: primaryEnv(),
      scanIntervalMs: 60_000,
      paperTrading: true,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;

    const gate = await resolveBloodOrchestratorCandidateGate({
      input: candidate,
      tsVerdict: { passed: true, failures: [] },
    });
    expect(gate).toEqual({ passed: true, failures: [] });

    const ladder = await resolveBloodOrchestratorExitLadder({
      input: exitLadder,
      tsVerdict: evaluateExitLadderOracle(exitLadder),
    });
    expect(ladder).toEqual(evaluateExitLadderOracle(exitLadder));

    const ordering = await resolveBloodOrchestratorExitOrdering({
      input: exitOrdering,
      tsVerdict: evaluateExitOrderingOracle(exitOrdering),
    });
    expect(ordering).toEqual(evaluateExitOrderingOracle(exitOrdering));

    const quality = await resolveBloodOrchestratorEnterQuality({
      input: enterQuality,
      tsVerdict: evaluateEnterQualityOracle(enterQuality),
    });
    expect(quality).toEqual(evaluateEnterQualityOracle(enterQuality));

    const skip = await resolveBloodOrchestratorEnterSkip({
      input: enterSkip,
      tsVerdict: evaluateEnterSkipOracle(enterSkip),
    });
    expect(skip).toEqual(evaluateEnterSkipOracle(enterSkip));

    const lane = await resolveBloodOrchestratorRebalanceLane({
      input: rebalanceLane,
      tsVerdict: evaluateRebalanceLaneOracle(rebalanceLane),
    });
    expect(lane).toEqual(evaluateRebalanceLaneOracle(rebalanceLane));

    const launch = await resolveBloodOrchestratorLaunchLane({
      input: launchLane,
      tsVerdict: evaluateLaunchLaneOracle(launchLane),
    });
    expect(launch).toEqual(evaluateLaunchLaneOracle(launchLane));

    const score = await resolveBloodOrchestratorWeightedScore({
      input: weighted,
      tsVerdict: evaluateWeightedScoreOracle(weighted),
    });
    expect(score).toEqual(evaluateWeightedScoreOracle(weighted));

    expect(shadow.primaryDecisions()).toBe(8);
    expect(shadow.primaryFallbacks()).toBe(0);
    expect(shadow.status().mismatches).toBe(0);
    expect(bloodOrchestratorShadowStats(primaryEnv()).primaryByLabel).toEqual({
      "candidate-gate": appliedLabel,
      "exit-ladder": appliedLabel,
      "exit-ordering": appliedLabel,
      "enter-quality": appliedLabel,
      "enter-skip": appliedLabel,
      "rebalance-lane": appliedLabel,
      "launch-lane": appliedLabel,
      "weighted-score": appliedLabel,
      schedule: zeroLabel,
    });
    await stopBloodOrchestratorShadow();
  });

  it("applies the Blood scheduler plan with oracle parity", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: primaryEnv(),
      scanIntervalMs: 60_000,
      riskSubTickMs: 10_000,
      paperTrading: true,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    const plan = await resolveBloodOrchestratorSchedule({
      nowMs: 11_000,
      nextStartAtMs: 61_000,
      cycleInFlight: false,
      trackedPositions: 2,
      shuttingDown: false,
      scanIntervalMs: 60_000,
      riskSubTickMs: 10_000,
    });
    expect(plan.kind).toBe("risk_subtick");
    expect(plan.wakeAtMs).toBe(21_000);
    expect(plan.runRiskSubTick).toBe(true);
    expect(shadow.primaryDecisions()).toBe(1);
    expect(shadow.primaryFallbacks()).toBe(0);
    expect(shadow.primaryByLabelCounters()).toMatchObject({
      "candidate-gate": zeroLabel,
      schedule: appliedLabel,
    });
    await stopBloodOrchestratorShadow();
  });

  it("falls back to the TS oracle on a verdict mismatch and counts it", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: primaryEnv({ FAKE_ORCHESTRATOR_MODE: "candidate-mismatch" }),
      scanIntervalMs: 60_000,
      paperTrading: true,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    const applied = await resolveBloodOrchestratorCandidateGate({
      input: candidate,
      tsVerdict: { passed: true, failures: [] },
    });
    expect(applied).toEqual({ passed: true, failures: [] });
    expect(shadow.primaryFallbacks()).toBe(1);
    expect(shadow.primaryDecisions()).toBe(0);
    expect(shadow.status().mismatches).toBe(1);
    expect(shadow.primaryByLabelCounters()).toMatchObject({
      "candidate-gate": { decisions: 0, mismatches: 1, fallbacks: 1 },
      "exit-ladder": zeroLabel,
      schedule: zeroLabel,
    });
    await stopBloodOrchestratorShadow();
  });

  it("falls back to TS on a schedule mismatch", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: primaryEnv({ FAKE_ORCHESTRATOR_MODE: "bad-schedule" }),
      scanIntervalMs: 60_000,
      riskSubTickMs: 10_000,
      paperTrading: true,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    const plan = await resolveBloodOrchestratorSchedule({
      nowMs: 11_000,
      nextStartAtMs: 61_000,
      cycleInFlight: false,
      trackedPositions: 2,
      shuttingDown: false,
      scanIntervalMs: 60_000,
      riskSubTickMs: 10_000,
    });
    expect(plan.kind).toBe("risk_subtick");
    expect(plan.heartbeatStale).toBe(false);
    expect(shadow.primaryFallbacks()).toBe(1);
    expect(shadow.primaryByLabelCounters().schedule).toEqual({
      decisions: 0,
      mismatches: 1,
      fallbacks: 1,
    });
    await stopBloodOrchestratorShadow();
  });

  it("falls back to TS on child abort, timeout and crash without throwing", async () => {
    const cases: Array<{ mode: string; extra?: Record<string, string> }> = [
      { mode: "candidate-abort" },
      { mode: "candidate-hang", extra: { PRISM_BLOOD_ORCHESTRATOR_REQUEST_TIMEOUT_MS: "50" } },
      { mode: "crash" },
    ];
    for (const item of cases) {
      const shadow = startBloodOrchestratorShadow({
        binary: childBinary,
        env: primaryEnv({ FAKE_ORCHESTRATOR_MODE: item.mode, ...item.extra }),
        scanIntervalMs: 60_000,
        paperTrading: true,
        log: () => {},
      });
      expect(shadow).not.toBeNull();
      if (shadow === null) continue;
      const applied = await resolveBloodOrchestratorCandidateGate({
        input: candidate,
        tsVerdict: { passed: true, failures: [] },
      });
      expect(applied).toEqual({ passed: true, failures: [] });
      expect(shadow.primaryFallbacks()).toBe(1);
      expect(shadow.primaryByLabelCounters()["candidate-gate"]).toEqual({
        decisions: 0,
        mismatches: 0,
        fallbacks: 1,
      });
      await stopBloodOrchestratorShadow();
    }
  });

  it("rolls back to the TS path when the flag is flipped off", async () => {
    const primary = startBloodOrchestratorShadow({
      binary: childBinary,
      env: primaryEnv(),
      scanIntervalMs: 60_000,
      paperTrading: true,
      log: () => {},
    });
    expect(primary).not.toBeNull();
    await stopBloodOrchestratorShadow();

    const off = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({ FAKE_ORCHESTRATOR_MODE: "candidate-mismatch" }),
      scanIntervalMs: 60_000,
      paperTrading: true,
      log: () => {},
    });
    expect(off).toBeNull();
    const applied = await resolveBloodOrchestratorCandidateGate({
      input: candidate,
      tsVerdict: { passed: true, failures: [] },
    });
    expect(applied).toEqual({ passed: true, failures: [] });
    expect(bloodOrchestratorShadowStats({})).toMatchObject({
      enabled: false,
      mode: "off",
      primaryByLabel: {
        "candidate-gate": zeroLabel,
        "exit-ladder": zeroLabel,
        "exit-ordering": zeroLabel,
        "enter-quality": zeroLabel,
        "enter-skip": zeroLabel,
        "rebalance-lane": zeroLabel,
        "launch-lane": zeroLabel,
        "weighted-score": zeroLabel,
        schedule: zeroLabel,
      },
    });
  });
});

describe("blood orchestrator candidate-gate decision assembly (S4a)", () => {
  const healthy: CandidateGateInput = {
    feeIlKnown: true,
    feeIlRatioPpm: 2_000_000,
    minFeeIlRatioPpm: 1_000_000,
    volumeAuthKnown: true,
    volumeAuthMilli: 900,
    minVolumeAuthMilli: 850,
    binUtilKnown: true,
    binUtilActive: 600,
    binUtilTotal: 1_000,
    binUtilThresholdBps: 4_000,
    tvlMicro: 60_000_000_000n,
    candidateTvlFloorMicro: 20_000_000_000n,
  };
  const failingBin: CandidateGateInput = { ...healthy, binUtilActive: 300 };

  it("matches the TS oracle over the candidate_gate_inputs round-trip", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    const verdicts = await supervisor.runCandidateGate([
      { key: "healthy", input: candidateGateWireInput(healthy) },
      { key: "failing-bin", input: candidateGateWireInput(failingBin) },
    ]);
    expect(verdicts.seq).toBe(1);
    const first = verdicts.results[0];
    const second = verdicts.results[1];
    expect(first).toMatchObject({
      key: "healthy",
      passed: true,
      failures: [],
    });
    expect(second).toMatchObject({
      key: "failing-bin",
      passed: false,
      failures: ["binUtilization"],
    });
    expect(first?.passed).toBe(evaluateCandidateGateOracle(healthy).passed);
    expect(second?.failures).toEqual(evaluateCandidateGateOracle(failingBin).failures);
    await supervisor.close();
  });

  it("fails closed when the candidate-gate request aborts", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "candidate-abort",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    await expect(
      supervisor.runCandidateGate([{ key: "healthy", input: candidateGateWireInput(healthy) }]),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await supervisor.close();
  });

  it("counts a shadow candidate-gate verdict mismatch", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    await shadow.observeCandidateGate({
      input: healthy,
      tsVerdict: { passed: true, failures: [] },
    });
    expect(shadow.status().mismatches).toBe(0);
    await stopBloodOrchestratorShadow();

    const mismatching = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "candidate-mismatch",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(mismatching).not.toBeNull();
    if (mismatching === null) return;
    await mismatching.observeCandidateGate({
      input: healthy,
      tsVerdict: { passed: true, failures: [] },
    });
    expect(mismatching.status().mismatches).toBe(1);
    await stopBloodOrchestratorShadow();
  });
});

describe("blood orchestrator exit-ladder decision assembly (S4b)", () => {
  const feeIlOnly: ExitLadderInput = {
    gates: { ...emptyExitLadderGates(), "fee-il": true },
  };
  const contested: ExitLadderInput = {
    gates: {
      ...emptyExitLadderGates(),
      "volume-authenticity": true,
      "fee-il": true,
      "trailing-stop": true,
    },
  };
  const hold: ExitLadderInput = { gates: emptyExitLadderGates() };

  it("matches the TS oracle over the exit_ladder_inputs round-trip", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    const verdicts = await supervisor.runExitLadder([
      { key: "fee-il-only", input: exitLadderWireInput(feeIlOnly) },
      { key: "contested", input: exitLadderWireInput(contested) },
      { key: "hold", input: exitLadderWireInput(hold) },
    ]);
    expect(verdicts.seq).toBe(1);
    const first = verdicts.results[0];
    const second = verdicts.results[1];
    const third = verdicts.results[2];
    expect(first).toMatchObject({
      key: "fee-il-only",
      winner: "fee-il",
      action: "EXIT",
      confidence_ppm: 750_000,
      fired: ["fee-il"],
    });
    expect(second).toMatchObject({
      key: "contested",
      winner: "volume-authenticity",
      action: "EXIT",
      fired: ["volume-authenticity", "fee-il", "trailing-stop"],
    });
    expect(third).toMatchObject({ key: "hold", winner: null, action: "HOLD", fired: [] });
    expect(first?.winner).toBe(evaluateExitLadderOracle(feeIlOnly).winner);
    expect(second?.confidence_ppm).toBe(evaluateExitLadderOracle(contested).confidencePpm);
    expect(third?.fired).toEqual(evaluateExitLadderOracle(hold).fired);
    await supervisor.close();
  });

  it("rejects an internally inconsistent exit-ladder verdict frame", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "exit_ladder_verdicts",
          v: 1,
          seq: 1,
          results: [{ key: "k", winner: "fee-il", action: "HOLD", confidence_ppm: 0, fired: [] }],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("fails closed when the exit-ladder request aborts", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "ladder-abort",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    await expect(
      supervisor.runExitLadder([{ key: "fee-il-only", input: exitLadderWireInput(feeIlOnly) }]),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await supervisor.close();
  });

  it("counts a shadow exit-ladder verdict mismatch", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    await shadow.observeExitLadder({
      input: feeIlOnly,
      tsVerdict: evaluateExitLadderOracle(feeIlOnly),
    });
    expect(shadow.status().mismatches).toBe(0);
    await stopBloodOrchestratorShadow();

    const mismatching = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "ladder-mismatch",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(mismatching).not.toBeNull();
    if (mismatching === null) return;
    await mismatching.observeExitLadder({
      input: contested,
      tsVerdict: evaluateExitLadderOracle(contested),
    });
    expect(mismatching.status().mismatches).toBe(1);
    await stopBloodOrchestratorShadow();
  });
});

describe("blood orchestrator exit-ordering decision assembly (S4c)", () => {
  const deterministicLossCap: ExitOrderingInput = {
    bonusForced: false,
    bonusActive: false,
    makerUnwindActive: false,
    poolStateFresh: true,
    scaleIn: true,
    deterministic: { ...emptyDeterministicExitGates(), "loss-cap": true },
    economic: { ...emptyExitLadderGates(), "wave-riding": true },
  };
  const tvlDrop: ExitOrderingInput = {
    bonusForced: false,
    bonusActive: false,
    makerUnwindActive: false,
    poolStateFresh: true,
    scaleIn: false,
    deterministic: { ...emptyDeterministicExitGates(), "tvl-drop": true },
    economic: emptyExitLadderGates(),
  };
  const scaleInOnly: ExitOrderingInput = {
    bonusForced: false,
    bonusActive: false,
    makerUnwindActive: false,
    poolStateFresh: true,
    scaleIn: true,
    deterministic: emptyDeterministicExitGates(),
    economic: emptyExitLadderGates(),
  };
  const hold: ExitOrderingInput = {
    bonusForced: false,
    bonusActive: false,
    makerUnwindActive: false,
    poolStateFresh: true,
    scaleIn: false,
    deterministic: emptyDeterministicExitGates(),
    economic: emptyExitLadderGates(),
  };

  it("matches the TS oracle over the exit_ordering_inputs round-trip", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    const verdicts = await supervisor.runExitOrdering([
      { key: "det-loss-cap", input: exitOrderingWireInput(deterministicLossCap) },
      { key: "tvl-drop", input: exitOrderingWireInput(tvlDrop) },
      { key: "scale-in", input: exitOrderingWireInput(scaleInOnly) },
      { key: "hold", input: exitOrderingWireInput(hold) },
    ]);
    expect(verdicts.seq).toBe(1);
    const deterministic = verdicts.results[0];
    expect(deterministic).toMatchObject({
      key: "det-loss-cap",
      winner: "loss-cap",
      action: "EXIT",
      confidence_ppm: 1_000_000,
      deterministic_fired: ["loss-cap"],
      economic_fired: ["wave-riding"],
    });
    expect(verdicts.results[1]).toMatchObject({
      key: "tvl-drop",
      winner: "tvl-drop",
      action: "EXIT",
      confidence_ppm: 850_000,
    });
    expect(verdicts.results[2]).toMatchObject({
      key: "scale-in",
      winner: "scale-in",
      action: "REBALANCE",
      confidence_ppm: 1_000_000,
    });
    expect(verdicts.results[3]).toMatchObject({
      key: "hold",
      winner: null,
      action: "HOLD",
      confidence_ppm: 0,
      deterministic_fired: [],
      economic_fired: [],
    });
    expect(deterministic?.winner).toBe(evaluateExitOrderingOracle(deterministicLossCap).winner);
    expect(verdicts.results[1]?.confidence_ppm).toBe(
      evaluateExitOrderingOracle(tvlDrop).confidencePpm,
    );
    expect(verdicts.results[3]?.deterministic_fired).toEqual(
      evaluateExitOrderingOracle(hold).deterministicFired,
    );
    await supervisor.close();
  });

  it("rejects an internally inconsistent exit-ordering verdict frame", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "exit_ordering_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "loss-cap",
              action: "HOLD",
              confidence_ppm: 0,
              deterministic_fired: [],
              economic_fired: [],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("rejects a verdict whose confidence or firing list contradicts its winner", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "exit_ordering_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "tvl-drop",
              action: "EXIT",
              confidence_ppm: 0,
              deterministic_fired: ["tvl-drop"],
              economic_fired: [],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "exit_ordering_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "wave-riding",
              action: "EXIT",
              confidence_ppm: 1_000_000,
              deterministic_fired: [],
              economic_fired: [],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("fails closed when the exit-ordering request aborts", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "ordering-abort",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    await expect(
      supervisor.runExitOrdering([
        { key: "det-loss-cap", input: exitOrderingWireInput(deterministicLossCap) },
      ]),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await supervisor.close();
  });

  it("counts a shadow exit-ordering verdict mismatch", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    await shadow.observeExitOrdering({
      input: deterministicLossCap,
      tsVerdict: evaluateExitOrderingOracle(deterministicLossCap),
    });
    expect(shadow.status().mismatches).toBe(0);
    await stopBloodOrchestratorShadow();

    const mismatching = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "ordering-mismatch",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(mismatching).not.toBeNull();
    if (mismatching === null) return;
    await mismatching.observeExitOrdering({
      input: deterministicLossCap,
      tsVerdict: evaluateExitOrderingOracle(deterministicLossCap),
    });
    expect(mismatching.status().mismatches).toBe(1);
    await stopBloodOrchestratorShadow();
  });
});

describe("blood orchestrator enter-quality decision assembly (S4d)", () => {
  const runnerDriftContest: EnterQualityGates = {
    ...emptyEnterQualityGates(),
    "runner-drift-gate": true,
    "ta-gate": true,
    "fee-il-gate": true,
  };
  const lvrOnly: EnterQualityGates = { ...emptyEnterQualityGates(), "lvr-gate": true };
  const pass: EnterQualityGates = emptyEnterQualityGates();

  it("matches the TS oracle over the enter_quality_inputs round-trip", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    const verdicts = await supervisor.runEnterQuality([
      { key: "runner-drift", input: enterQualityWireInput(runnerDriftContest) },
      { key: "lvr", input: enterQualityWireInput(lvrOnly) },
      { key: "pass", input: enterQualityWireInput(pass) },
    ]);
    expect(verdicts.seq).toBe(1);
    expect(verdicts.results[0]).toMatchObject({
      key: "runner-drift",
      winner: "runner-drift-gate",
      action: "REJECT",
      fired: ["runner-drift-gate", "ta-gate", "fee-il-gate"],
    });
    expect(verdicts.results[1]).toMatchObject({
      key: "lvr",
      winner: "lvr-gate",
      action: "REJECT",
      fired: ["lvr-gate"],
    });
    expect(verdicts.results[2]).toMatchObject({
      key: "pass",
      winner: null,
      action: "PASS",
      fired: [],
    });
    expect(verdicts.results[0]?.winner).toBe(evaluateEnterQualityOracle(runnerDriftContest).winner);
    expect(verdicts.results[2]?.action).toBe(evaluateEnterQualityOracle(pass).action);
    await supervisor.close();
  });

  it("rejects an internally inconsistent enter-quality verdict frame", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "enter_quality_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "lvr-gate",
              action: "PASS",
              fired: [],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("rejects a verdict whose action or firing list contradicts its winner", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "enter_quality_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "ta-gate",
              action: "REJECT",
              fired: ["drift-gate"],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "enter_quality_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: null,
              action: "PASS",
              fired: ["ta-gate"],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("fails closed when the enter-quality request aborts", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "quality-abort",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    await expect(
      supervisor.runEnterQuality([
        { key: "runner-drift", input: enterQualityWireInput(runnerDriftContest) },
      ]),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await supervisor.close();
  });

  it("counts a shadow enter-quality verdict mismatch", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    await shadow.observeEnterQuality({
      input: runnerDriftContest,
      tsVerdict: evaluateEnterQualityOracle(runnerDriftContest),
    });
    expect(shadow.status().mismatches).toBe(0);
    await stopBloodOrchestratorShadow();

    const mismatching = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "quality-mismatch",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(mismatching).not.toBeNull();
    if (mismatching === null) return;
    await mismatching.observeEnterQuality({
      input: runnerDriftContest,
      tsVerdict: evaluateEnterQualityOracle(runnerDriftContest),
    });
    expect(mismatching.status().mismatches).toBe(1);
    await stopBloodOrchestratorShadow();
  });
});

describe("blood orchestrator enter-skip decision assembly (S4e)", () => {
  const solBandContest: EnterSkipGates = {
    ...emptyEnterSkipGates(),
    "sol-bid-band": true,
    "dynamic-fee": true,
    "bin-crowding": true,
  };
  const crowdingOnly: EnterSkipGates = { ...emptyEnterSkipGates(), "bin-crowding": true };
  const proceed: EnterSkipGates = emptyEnterSkipGates();

  it("matches the TS oracle over the enter_skip_inputs round-trip", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    const verdicts = await supervisor.runEnterSkip([
      { key: "sol-band", input: enterSkipWireInput(solBandContest) },
      { key: "crowding", input: enterSkipWireInput(crowdingOnly) },
      { key: "proceed", input: enterSkipWireInput(proceed) },
    ]);
    expect(verdicts.seq).toBe(1);
    expect(verdicts.results[0]).toMatchObject({
      key: "sol-band",
      winner: "sol-bid-band",
      action: "SKIP",
      fired: ["sol-bid-band", "dynamic-fee", "bin-crowding"],
    });
    expect(verdicts.results[1]).toMatchObject({
      key: "crowding",
      winner: "bin-crowding",
      action: "SKIP",
      fired: ["bin-crowding"],
    });
    expect(verdicts.results[2]).toMatchObject({
      key: "proceed",
      winner: null,
      action: "PROCEED",
      fired: [],
    });
    expect(verdicts.results[0]?.winner).toBe(evaluateEnterSkipOracle(solBandContest).winner);
    expect(verdicts.results[2]?.action).toBe(evaluateEnterSkipOracle(proceed).action);
    await supervisor.close();
  });

  it("rejects an internally inconsistent enter-skip verdict frame", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "enter_skip_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "bin-crowding",
              action: "PROCEED",
              fired: [],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("rejects a verdict whose action or firing list contradicts its winner", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "enter_skip_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "dynamic-fee",
              action: "SKIP",
              fired: ["bin-crowding"],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "enter_skip_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: null,
              action: "PROCEED",
              fired: ["dynamic-fee"],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("fails closed when the enter-skip request aborts", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "skip-abort",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    await expect(
      supervisor.runEnterSkip([{ key: "sol-band", input: enterSkipWireInput(solBandContest) }]),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await supervisor.close();
  });

  it("counts a shadow enter-skip verdict mismatch", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    await shadow.observeEnterSkip({
      input: solBandContest,
      tsVerdict: evaluateEnterSkipOracle(solBandContest),
    });
    expect(shadow.status().mismatches).toBe(0);
    await stopBloodOrchestratorShadow();

    const mismatching = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "skip-mismatch",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(mismatching).not.toBeNull();
    if (mismatching === null) return;
    await mismatching.observeEnterSkip({
      input: solBandContest,
      tsVerdict: evaluateEnterSkipOracle(solBandContest),
    });
    expect(mismatching.status().mismatches).toBe(1);
    await stopBloodOrchestratorShadow();
  });
});

describe("blood orchestrator rebalance-lane decision assembly (S4f)", () => {
  const contested: RebalanceLaneBranches = {
    ...emptyRebalanceLaneBranches(),
    "bonus-stage-hold": true,
    exit: true,
    hold: true,
  };
  const makerHold: RebalanceLaneBranches = {
    ...emptyRebalanceLaneBranches(),
    "maker-unwind-hold": true,
    rebalance: true,
  };
  const undecided: RebalanceLaneBranches = emptyRebalanceLaneBranches();

  it("matches the TS oracle over the rebalance_lane_inputs round-trip", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    const verdicts = await supervisor.runRebalanceLane([
      { key: "contested", input: rebalanceLaneWireInput(contested) },
      { key: "maker-hold", input: rebalanceLaneWireInput(makerHold) },
      { key: "undecided", input: rebalanceLaneWireInput(undecided) },
    ]);
    expect(verdicts.seq).toBe(1);
    expect(verdicts.results[0]).toMatchObject({
      key: "contested",
      winner: "bonus-stage-hold",
      action: "HOLD",
      fired: ["bonus-stage-hold", "exit", "hold"],
    });
    expect(verdicts.results[1]).toMatchObject({
      key: "maker-hold",
      winner: "maker-unwind-hold",
      action: "HOLD",
      fired: ["maker-unwind-hold", "rebalance"],
    });
    expect(verdicts.results[2]).toMatchObject({
      key: "undecided",
      winner: null,
      action: "NONE",
      fired: [],
    });
    expect(verdicts.results[0]?.action).toBe(evaluateRebalanceLaneOracle(contested).action);
    expect(verdicts.results[2]?.action).toBe(evaluateRebalanceLaneOracle(undecided).action);
    await supervisor.close();
  });

  it("rejects an internally inconsistent rebalance-lane verdict frame", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "rebalance_lane_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "exit",
              action: "REBALANCE",
              fired: ["exit"],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("rejects a verdict whose winning branch is out of the firing list order", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "rebalance_lane_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "hold",
              action: "HOLD",
              fired: ["hold", "rebalance"],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "rebalance_lane_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: null,
              action: "NONE",
              fired: ["hold"],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("fails closed when the rebalance-lane request aborts", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "lane-abort",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    await expect(
      supervisor.runRebalanceLane([{ key: "contested", input: rebalanceLaneWireInput(contested) }]),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await supervisor.close();
  });

  it("counts a shadow rebalance-lane verdict mismatch", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    await shadow.observeRebalanceLane({
      input: contested,
      tsVerdict: evaluateRebalanceLaneOracle(contested),
    });
    expect(shadow.status().mismatches).toBe(0);
    await stopBloodOrchestratorShadow();

    const mismatching = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "lane-mismatch",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(mismatching).not.toBeNull();
    if (mismatching === null) return;
    await mismatching.observeRebalanceLane({
      input: contested,
      tsVerdict: evaluateRebalanceLaneOracle(contested),
    });
    expect(mismatching.status().mismatches).toBe(1);
    await stopBloodOrchestratorShadow();
  });
});

describe("blood orchestrator launch-lane decision assembly (S4g)", () => {
  const contested: LaunchLaneBranches = {
    ...emptyLaunchLaneBranches(),
    "launch-tp": true,
    timebox: true,
    "scale-in-runner": true,
  };
  const scaleIn: LaunchLaneBranches = {
    ...emptyLaunchLaneBranches(),
    "scale-in-runner": true,
    "scale-in-winner": true,
  };
  const undecided: LaunchLaneBranches = emptyLaunchLaneBranches();

  it("matches the TS oracle over the launch_lane_inputs round-trip", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    const verdicts = await supervisor.runLaunchLane([
      { key: "contested", input: launchLaneWireInput(contested) },
      { key: "scale-in", input: launchLaneWireInput(scaleIn) },
      { key: "undecided", input: launchLaneWireInput(undecided) },
    ]);
    expect(verdicts.seq).toBe(1);
    expect(verdicts.results[0]).toMatchObject({
      key: "contested",
      winner: "launch-tp",
      action: "EXIT",
      fired: ["launch-tp", "timebox", "scale-in-runner"],
    });
    expect(verdicts.results[1]).toMatchObject({
      key: "scale-in",
      winner: "scale-in-runner",
      action: "REBALANCE",
      fired: ["scale-in-runner", "scale-in-winner"],
    });
    expect(verdicts.results[2]).toMatchObject({
      key: "undecided",
      winner: null,
      action: "NONE",
      fired: [],
    });
    expect(verdicts.results[0]?.action).toBe(evaluateLaunchLaneOracle(contested).action);
    expect(verdicts.results[2]?.action).toBe(evaluateLaunchLaneOracle(undecided).action);
    await supervisor.close();
  });

  it("rejects an internally inconsistent launch-lane verdict frame", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "launch_lane_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "timebox",
              action: "REBALANCE",
              fired: ["timebox"],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("rejects a verdict whose winning branch is out of the firing list order", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "launch_lane_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "scale-in-winner",
              action: "REBALANCE",
              fired: ["scale-in-winner", "scale-in-runner"],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "launch_lane_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: null,
              action: "NONE",
              fired: ["timebox"],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("fails closed when the launch-lane request aborts", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "launch-abort",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    await expect(
      supervisor.runLaunchLane([{ key: "contested", input: launchLaneWireInput(contested) }]),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await supervisor.close();
  });

  it("counts a shadow launch-lane verdict mismatch", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    await shadow.observeLaunchLane({
      input: contested,
      tsVerdict: evaluateLaunchLaneOracle(contested),
    });
    expect(shadow.status().mismatches).toBe(0);
    await stopBloodOrchestratorShadow();

    const mismatching = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "launch-mismatch",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(mismatching).not.toBeNull();
    if (mismatching === null) return;
    await mismatching.observeLaunchLane({
      input: contested,
      tsVerdict: evaluateLaunchLaneOracle(contested),
    });
    expect(mismatching.status().mismatches).toBe(1);
    await stopBloodOrchestratorShadow();
  });
});

describe("blood orchestrator weighted-score ordering decision assembly (S4h)", () => {
  const admit: WeightedScoreOrderingInput = {
    candidateGatesPassed: true,
    entryScorePpm: 1_800_001,
    thresholdPpm: 1_800_000,
  };
  const equal: WeightedScoreOrderingInput = {
    candidateGatesPassed: true,
    entryScorePpm: 1_800_000,
    thresholdPpm: 1_800_000,
  };
  const unmeasured: WeightedScoreOrderingInput = {
    candidateGatesPassed: true,
    entryScorePpm: null,
    thresholdPpm: 1_800_000,
  };
  const gatesFailed: WeightedScoreOrderingInput = {
    candidateGatesPassed: false,
    entryScorePpm: 2_000_000,
    thresholdPpm: 1_800_000,
  };

  it("matches the TS oracle over the weighted_score_inputs round-trip", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    const verdicts = await supervisor.runWeightedScore([
      { key: "admit", input: weightedScoreWireInput(admit) },
      { key: "equal", input: weightedScoreWireInput(equal) },
      { key: "unmeasured", input: weightedScoreWireInput(unmeasured) },
      { key: "gates-failed", input: weightedScoreWireInput(gatesFailed) },
    ]);
    expect(verdicts.seq).toBe(1);
    expect(verdicts.results[0]).toMatchObject({
      key: "admit",
      winner: null,
      action: "PASS",
      fired: [],
    });
    expect(verdicts.results[1]).toMatchObject({
      key: "equal",
      winner: "weighted-score",
      action: "REJECT",
      fired: ["weighted-score"],
    });
    expect(verdicts.results[2]).toMatchObject({
      key: "unmeasured",
      winner: "weighted-score",
      action: "REJECT",
      fired: ["weighted-score"],
    });
    expect(verdicts.results[3]).toMatchObject({
      key: "gates-failed",
      winner: "candidate-gate",
      action: "REJECT",
      fired: ["candidate-gate"],
    });
    expect(verdicts.results[0]?.action).toBe(evaluateWeightedScoreOracle(admit).action);
    expect(verdicts.results[3]?.winner).toBe(evaluateWeightedScoreOracle(gatesFailed).winner);
    await supervisor.close();
  });

  it("rejects an internally inconsistent weighted-score verdict frame", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "weighted_score_verdicts",
          v: 1,
          seq: 1,
          results: [
            { key: "k", winner: "candidate-gate", action: "PASS", fired: ["candidate-gate"] },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "weighted_score_verdicts",
          v: 1,
          seq: 1,
          results: [{ key: "k", winner: null, action: "PASS", fired: ["weighted-score"] }],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("rejects a both-gates-fired verdict the ordering can never produce", () => {
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "weighted_score_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "candidate-gate",
              action: "REJECT",
              fired: ["candidate-gate", "weighted-score"],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({
          type: "weighted_score_verdicts",
          v: 1,
          seq: 1,
          results: [
            {
              key: "k",
              winner: "weighted-score",
              action: "REJECT",
              fired: ["weighted-score", "candidate-gate"],
            },
          ],
        }),
      ),
    ).toThrow(/failed the v1 schema/);
  });

  it("fails closed when the weighted-score request aborts", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "weighted-abort",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    await expect(
      supervisor.runWeightedScore([{ key: "admit", input: weightedScoreWireInput(admit) }]),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await supervisor.close();
  });

  it("counts a shadow weighted-score verdict mismatch", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    await shadow.observeWeightedScore({
      input: admit,
      tsVerdict: evaluateWeightedScoreOracle(admit),
    });
    expect(shadow.status().mismatches).toBe(0);
    await stopBloodOrchestratorShadow();

    const mismatching = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({
        [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
        FAKE_ORCHESTRATOR_MODE: "weighted-mismatch",
      }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    expect(mismatching).not.toBeNull();
    if (mismatching === null) return;
    await mismatching.observeWeightedScore({
      input: admit,
      tsVerdict: evaluateWeightedScoreOracle(admit),
    });
    expect(mismatching.status().mismatches).toBe(1);
    await stopBloodOrchestratorShadow();
  });
});

describe("blood orchestrator scheduler state machine oracle", () => {
  const base: OrchestratorScheduleInput = {
    nowMs: 1_000_000,
    scanIntervalMs: 60_000,
    riskSubTickMs: 10_000,
    nextStartAtMs: 1_060_000,
    cycleInFlight: false,
    trackedPositions: 2,
    lastHeartbeatAtMs: 1_000_000,
    cycleElapsedMs: null,
    shuttingDown: false,
  };

  it("plans risk sub-tick slices, full sleeps, run-now and stop", () => {
    const slice = planOrchestratorSchedule(base);
    expect(slice).toMatchObject({
      kind: "risk_subtick",
      wakeAtMs: 1_010_000,
      nextStartAtMs: 1_060_000,
      runRiskSubTick: true,
      overrun: false,
      heartbeatStale: false,
      heartbeatAgeMs: 0,
      cyclesPerDayMicro: 1_440_000_000,
    });
    expect(planOrchestratorSchedule({ ...base, cycleInFlight: true }).runRiskSubTick).toBe(false);
    expect(planOrchestratorSchedule({ ...base, trackedPositions: 0 }).runRiskSubTick).toBe(false);
    const finalSlice = planOrchestratorSchedule({ ...base, nowMs: 1_048_000 });
    expect(finalSlice).toMatchObject({
      kind: "risk_subtick",
      wakeAtMs: 1_058_000,
      runRiskSubTick: true,
    });
    expect(planOrchestratorSchedule({ ...base, nowMs: 1_049_000 }).runRiskSubTick).toBe(false);
    const guard = planOrchestratorSchedule({ ...base, nowMs: 1_050_000 });
    expect(guard.kind).toBe("sleep_to_interval");
    expect(guard.wakeAtMs).toBe(1_060_000);
    expect(planOrchestratorSchedule({ ...base, riskSubTickMs: 0 }).kind).toBe("sleep_to_interval");
    expect(planOrchestratorSchedule({ ...base, nowMs: 1_060_000 }).kind).toBe("run_interval");
    expect(planOrchestratorSchedule({ ...base, shuttingDown: true }).kind).toBe("stop");
  });

  it("computes heartbeat staleness, overrun and integer cycles/day", () => {
    expect(isHeartbeatStale(1_000_000, 1_180_000, 60_000)).toBe(false);
    expect(isHeartbeatStale(1_000_000, 1_180_001, 60_000)).toBe(true);
    const stale = planOrchestratorSchedule({
      ...base,
      lastHeartbeatAtMs: 1_000_000 - 200_000,
      cycleElapsedMs: 60_001,
    });
    expect(stale.heartbeatStale).toBe(true);
    expect(stale.heartbeatAgeMs).toBe(200_000);
    expect(stale.overrun).toBe(true);
    expect(planOrchestratorSchedule({ ...base, cycleElapsedMs: 60_000 }).overrun).toBe(false);
    expect(
      planOrchestratorSchedule({
        ...base,
        scanIntervalMs: 45_000,
        nextStartAtMs: 1_045_000,
        riskSubTickMs: 5_000,
      }).cyclesPerDayMicro,
    ).toBe(Math.floor(86_400_000_000_000 / 45_000));
  });
});

describe("blood orchestrator S2 supervisor + shadow scheduler parity", () => {
  const scheduler = {
    nextStartAtMs: 61_000,
    cycleInFlight: false,
    trackedPositions: 2,
    lastHeartbeatAtMs: 1_000,
    cycleElapsedMs: null,
    shuttingDown: false,
  };

  it("validates the provided cadence anchor for risk sub-ticks", async () => {
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      riskSubTickMs: 10_000,
      firstTickAtMs: 1_000,
      log: () => {},
    });
    await supervisor.start();
    const startup = await supervisor.runTick({
      seq: 1,
      reason: "startup",
      tickStartedAtMs: 1_000,
      configDigest: "digest",
      state: {},
      scheduler,
      expectedNextStartAtMs: 61_000,
    });
    expect(startup.decisions.schedule?.kind).toBe("risk_subtick");
    const risk = await supervisor.runTick({
      seq: 2,
      reason: "risk_subtick",
      tickStartedAtMs: 11_000,
      configDigest: "digest",
      state: {},
      scheduler: { ...scheduler, nextStartAtMs: 61_000 },
      expectedNextStartAtMs: 61_000,
    });
    expect(risk.nextStartAtMs).toBe(61_000);
    await expect(
      supervisor.runTick({
        seq: 3,
        reason: "risk_subtick",
        tickStartedAtMs: 21_000,
        configDigest: "digest",
        state: {},
        scheduler,
        expectedNextStartAtMs: 999_999,
      }),
    ).rejects.toMatchObject({ code: "cadence_mismatch" });
    await supervisor.close();
  });

  it("compares scheduler plans and observed wait steps against the TS oracle", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      riskSubTickMs: 10_000,
      firstTickAtMs: 1_000,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    shadow.beginTick({ tickStartedAtMs: 1_000, reason: "startup" });
    await shadow.finishTick({
      scheduler: {
        cycleInFlight: false,
        trackedPositions: 2,
        lastHeartbeatAtMs: 1_000,
        cycleElapsedMs: 5_000,
        shuttingDown: false,
      },
    });
    expect(shadow.status().mismatches).toBe(0);
    await resolveBloodOrchestratorSchedule({
      nowMs: 11_000,
      nextStartAtMs: 61_000,
      cycleInFlight: false,
      trackedPositions: 2,
      shuttingDown: false,
      scanIntervalMs: 60_000,
      riskSubTickMs: 10_000,
    });
    observeBloodOrchestratorHeartbeat({
      nowMs: 21_000,
      lastHeartbeatAtMs: 1_000,
      stale: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(shadow.status().mismatches).toBe(0);
    await stopBloodOrchestratorShadow();
  });

  it("records a mismatch when the Blood schedule diverges", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "bad-schedule" }),
      scanIntervalMs: 60_000,
      riskSubTickMs: 10_000,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    shadow.beginTick({ tickStartedAtMs: 1_000, reason: "startup" });
    await shadow.finishTick({
      scheduler: {
        cycleInFlight: false,
        trackedPositions: 0,
        lastHeartbeatAtMs: 1_000,
        cycleElapsedMs: null,
        shuttingDown: false,
      },
    });
    expect(shadow.status().mismatches).toBe(1);
    await stopBloodOrchestratorShadow();
  });
});

describe("blood orchestrator S3 read-only ledger inputs", () => {
  const ledgerFixture = join(process.cwd(), "bench/fixtures/orchestrator-ledger-inputs.sqlite");

  it("reads the generated ledger fixture through the read-only oracle", () => {
    const inputs = readOrchestratorLedgerInputs(ledgerFixture);
    expect(inputs).toEqual({
      schemaVersion: expect.any(Number),
      activePositions: 2,
      pendingClosePositions: 1,
      closedPositions: 3,
      realizedPnlUsdMicro: 9_250_000,
      lastHeartbeatAtMs: 1_700_000_123_456,
    });
    const degraded = readOrchestratorLedgerInputs(
      join(process.cwd(), "bench/fixtures/orchestrator-ledger-inputs-degraded.sqlite"),
    );
    expect(degraded?.lastHeartbeatAtMs).toBeNull();
    expect(
      readOrchestratorLedgerInputs(
        join(process.cwd(), "bench/fixtures/orchestrator-ledger-inputs-overflow.sqlite"),
      ),
    ).toBeNull();
    expect(
      readOrchestratorLedgerInputs(join(process.cwd(), "bench/fixtures/missing.sqlite")),
    ).toBeNull();
    expect(orchestratorLedgerInputsEqual(inputs, null)).toBe(false);
    expect(orchestratorLedgerInputsEqual(inputs, inputs)).toBe(true);
    expect(orchestratorLedgerInputsEqual(null, null)).toBe(true);
  });

  it("sends ledgerPath only when the supervisor has one", () => {
    const without = buildSchedulerConfig({
      scanIntervalMs: 60_000,
      firstTickAtMs: 1_000,
      resumeSeq: 0,
      riskSubTickMs: 0,
    });
    expect("ledgerPath" in without).toBe(false);
    const withPath = buildSchedulerConfig({
      scanIntervalMs: 60_000,
      firstTickAtMs: 1_000,
      resumeSeq: 0,
      riskSubTickMs: 0,
      ledgerPath: ledgerFixture,
    });
    expect(withPath.ledgerPath).toBe(ledgerFixture);
  });

  it("compares Blood ledger inputs against the TS oracle", async () => {
    const oracle = readOrchestratorLedgerInputs(ledgerFixture);
    expect(oracle).not.toBeNull();
    if (oracle === null) return;
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: {
        ...baseEnv({
          [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
          FAKE_ORCHESTRATOR_MODE: "ok",
          FAKE_LEDGER_INPUTS: JSON.stringify(oracle),
        }),
        PRISM_BLOOD_SIDECAR_PASS_ENV: "FAKE_ORCHESTRATOR_MODE,FAKE_LEDGER_INPUTS",
      },
      scanIntervalMs: 60_000,
      riskSubTickMs: 10_000,
      ledgerPath: ledgerFixture,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    shadow.beginTick({ tickStartedAtMs: 1_000, reason: "startup" });
    await shadow.finishTick({
      scheduler: {
        cycleInFlight: false,
        trackedPositions: 2,
        lastHeartbeatAtMs: 1_000,
        cycleElapsedMs: null,
        shuttingDown: false,
      },
    });
    expect(shadow.status().mismatches).toBe(0);
    expect(shadow.status().ticks).toBe(1);
    expect(shadow.status().rejectedPending).toBe(0);
    await stopBloodOrchestratorShadow();
  });

  it("records a mismatch when the Blood ledger inputs diverge", async () => {
    const shadow = startBloodOrchestratorShadow({
      binary: childBinary,
      env: {
        ...baseEnv({
          [BLOOD_ORCHESTRATOR_FLAG]: "shadow",
          FAKE_ORCHESTRATOR_MODE: "ok",
          FAKE_LEDGER_INPUTS: JSON.stringify({
            schemaVersion: 1,
            activePositions: 99,
            pendingClosePositions: 0,
            closedPositions: 0,
            realizedPnlUsdMicro: 0,
            lastHeartbeatAtMs: null,
          }),
        }),
        PRISM_BLOOD_SIDECAR_PASS_ENV: "FAKE_ORCHESTRATOR_MODE,FAKE_LEDGER_INPUTS",
      },
      scanIntervalMs: 60_000,
      riskSubTickMs: 10_000,
      ledgerPath: ledgerFixture,
      log: () => {},
    });
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    shadow.beginTick({ tickStartedAtMs: 1_000, reason: "startup" });
    await shadow.finishTick({
      scheduler: {
        cycleInFlight: false,
        trackedPositions: 0,
        lastHeartbeatAtMs: 1_000,
        cycleElapsedMs: null,
        shuttingDown: false,
      },
    });
    expect(shadow.status().mismatches).toBe(1);
    await stopBloodOrchestratorShadow();
  });
});
