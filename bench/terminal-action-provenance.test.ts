/**
 * F11 — terminal-action decision-provenance counters.
 *
 * Failure modes enumerated before the code:
 *  - a terminal verdict is counted under the wrong action/assembly;
 *  - non-terminal passes (HOLD/NONE/unfired quality checks) inflate counters;
 *  - TS-only resolutions are invisible when the orchestrator is off;
 *  - the snapshot leaks the mutable counter maps (later writes mutate it);
 *  - the diagnostics surface stops reporting the counters.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { asOwner } from "./helpers.js";
import {
  recordTerminalActionVerdict,
  resetTerminalActionProvenance,
  terminalActionProvenanceSnapshot,
} from "../engine/terminal-action-provenance.js";
import {
  bloodOrchestratorShadowStats,
  resolveBloodOrchestratorCandidateGate,
  resolveBloodOrchestratorEnterQuality,
  resolveBloodOrchestratorExitLadder,
  stopBloodOrchestratorShadow,
  type BloodOrchestratorCandidateGateObservation,
  type BloodOrchestratorEnterQualityObservation,
  type BloodOrchestratorExitLadderObservation,
} from "../engine/cycle/blood-orchestrator-shadow.js";
import { emptyEnterQualityGates } from "../engine/blood-enter-quality.js";
import { emptyExitLadderGates } from "../engine/blood-exit-ladder.js";
import { COMPANION_V1_ENVELOPE_CONTRACTS } from "../engine/companion-http-contracts.js";
import { validateHarnessEnvelope } from "../engine/harness-contracts.js";

beforeEach(async () => {
  await stopBloodOrchestratorShadow();
  resetTerminalActionProvenance();
});

function candidateObservation(passed: boolean): BloodOrchestratorCandidateGateObservation {
  // SAFETY: the orchestrator is off, so the witness input is never read; the
  // TypeScript verdict is the only field this test exercises.
  return asOwner<BloodOrchestratorCandidateGateObservation>({
    input: {},
    tsVerdict: { passed, failures: passed ? [] : ["fee-il"] },
  });
}

describe("terminal action provenance counters", () => {
  it("records candidate-gate admission/refusal as TS-only ENTER/SKIP", async () => {
    await resolveBloodOrchestratorCandidateGate(candidateObservation(true));
    await resolveBloodOrchestratorCandidateGate(candidateObservation(false));
    const snapshot = terminalActionProvenanceSnapshot();
    expect(snapshot.total).toBe(2);
    expect(snapshot.byAction.ENTER["ts-only"]).toBe(1);
    expect(snapshot.byAction.SKIP["ts-only"]).toBe(1);
    expect(snapshot.byAssembly["candidate-gate"]["ts-only"]).toBe(2);
  });

  it("counts exit-ladder EXIT but not HOLD", async () => {
    await resolveBloodOrchestratorExitLadder(
      asOwner<BloodOrchestratorExitLadderObservation>({
        input: { gates: emptyExitLadderGates() },
        tsVerdict: {
          winner: "trailing-stop",
          action: "EXIT",
          confidencePpm: 800_000,
          fired: ["trailing-stop"],
        },
      }),
    );
    await resolveBloodOrchestratorExitLadder(
      asOwner<BloodOrchestratorExitLadderObservation>({
        input: { gates: emptyExitLadderGates() },
        tsVerdict: { winner: null, action: "HOLD", confidencePpm: 0, fired: [] },
      }),
    );
    const snapshot = terminalActionProvenanceSnapshot();
    expect(snapshot.total).toBe(1);
    expect(snapshot.byAction.EXIT["ts-only"]).toBe(1);
    expect(snapshot.byAssembly["exit-ladder"]["ts-only"]).toBe(1);
  });

  it("counts a quality veto but not a non-terminal pass", async () => {
    const gates = { ...emptyEnterQualityGates(), "ta-gate": true };
    await resolveBloodOrchestratorEnterQuality(
      asOwner<BloodOrchestratorEnterQualityObservation>({
        input: gates,
        tsVerdict: { winner: "ta-gate", action: "REJECT", fired: ["ta-gate"] },
      }),
    );
    await resolveBloodOrchestratorEnterQuality(
      asOwner<BloodOrchestratorEnterQualityObservation>({
        input: emptyEnterQualityGates(),
        tsVerdict: { winner: null, action: "PASS", fired: [] },
      }),
    );
    const snapshot = terminalActionProvenanceSnapshot();
    expect(snapshot.total).toBe(1);
    expect(snapshot.byAction.SKIP["ts-only"]).toBe(1);
  });

  it("aggregates by action and assembly without leaking mutable maps", () => {
    recordTerminalActionVerdict({
      assembly: "exit-ordering",
      provenance: "blood-primary",
      verdict: { action: "REBALANCE" },
    });
    recordTerminalActionVerdict({
      assembly: "launch-lane",
      provenance: "blood-fallback",
      verdict: { action: "EXIT" },
    });
    const snapshot = terminalActionProvenanceSnapshot();
    expect(snapshot.byAction.REBALANCE["blood-primary"]).toBe(1);
    expect(snapshot.byAction.EXIT["blood-fallback"]).toBe(1);
    expect(snapshot.byAssembly["exit-ordering"]["blood-primary"]).toBe(1);
    expect(snapshot.byAssembly["launch-lane"]["blood-fallback"]).toBe(1);
    // Mutating the snapshot must not mutate the ledger.
    // SAFETY: ENTER counts are a plain mutable record of three numeric fields.
    (snapshot.byAction.ENTER as { "ts-only": number })["ts-only"] = 99;
    expect(terminalActionProvenanceSnapshot().byAction.ENTER["ts-only"]).toBe(0);
  });
});

describe("orchestrator diagnostics expose the counters", () => {
  it("attaches the live snapshot to the blood orchestrator stats", async () => {
    await resolveBloodOrchestratorCandidateGate(candidateObservation(false));
    const stats = bloodOrchestratorShadowStats({});
    expect(stats.terminalActions.byAction.SKIP["ts-only"]).toBe(1);
    expect(stats.terminalActions.byAssembly["candidate-gate"]["ts-only"]).toBe(1);
  });

  it("keeps a frozen pre-W5 capabilities payload valid (terminalActions optional)", () => {
    const stats = bloodOrchestratorShadowStats({});
    const legacyOrchestrator = {
      enabled: stats.enabled,
      mode: stats.mode,
      ticks: stats.ticks,
      mismatches: stats.mismatches,
      aborts: stats.aborts,
      p95TickMs: stats.p95TickMs,
      sidecarRssKb: stats.sidecarRssKb,
      circuitOpen: stats.circuitOpen,
      restarts: stats.restarts,
      rejectedPending: stats.rejectedPending,
      oracleUnavailable: stats.oracleUnavailable,
      primaryDecisions: stats.primaryDecisions,
      fallbacks: stats.fallbacks,
      primaryByLabel: stats.primaryByLabel,
    };
    const legacyCapabilities = {
      schemaVersion: 1,
      readOnly: true,
      version: "0.0.0",
      paperTrading: true,
      proposalMode: "autonomous",
      safetyPauseActive: null,
      safetyPauseReadFailed: false,
      lanes: {
        normal: true,
        marketScan: false,
        launch: false,
        hotWindow: false,
        fallenAngel: false,
      },
      sse: { maxClients: 8, activeClients: 0 },
      bloodKernel: {
        workerEnabled: false,
        shadowEnabled: false,
        calls: 0,
        mismatches: 0,
        fallbacks: 0,
        restarts: 0,
        lastMismatchFamily: null,
        lastMismatchAt: null,
        p95LatencyMs: 0,
        latencySamples: 0,
        loggedMismatches: 0,
        suppressedMismatches: 0,
        supervisorEnabled: false,
        correlationId: null,
        circuitOpen: false,
        rejectedPending: 0,
        sidecarRssKb: null,
        families: {},
      },
      bloodOrchestrator: legacyOrchestrator,
      endpoints: [],
    };
    expect(
      validateHarnessEnvelope(
        COMPANION_V1_ENVELOPE_CONTRACTS["/v1/capabilities"],
        legacyCapabilities,
      ),
    ).toEqual({ ok: true, issues: [] });
  });
});
