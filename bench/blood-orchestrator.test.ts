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
  BLOOD_ORCHESTRATOR_FLAG,
  BloodOrchestratorProtocolError,
  bloodOrchestratorModeFromEnv,
  parseBloodOrchestratorLine,
} from "../engine/blood-orchestrator-protocol.js";
import {
  BloodOrchestratorError,
  BloodOrchestratorSupervisor,
  readBloodOrchestratorConfig,
} from "../engine/blood-orchestrator-supervisor.js";
import {
  BloodOrchestratorShadow,
  activeBloodOrchestratorShadow,
  bloodOrchestratorShadowEnabled,
  bloodOrchestratorShadowStats,
  captureBloodOrchestratorShadowBatch,
  startBloodOrchestratorShadow,
  stopBloodOrchestratorShadow,
} from "../engine/cycle/blood-orchestrator-shadow.js";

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
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "scheduler_config") { interval = msg.scanIntervalMs; return; }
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
    process.stdout.write(JSON.stringify({
      type: "tick_decisions",
      v: 1,
      seq: msg.seq,
      decisions: { kind: "shadow", reason: msg.reason, tickStartedAtMs: msg.tickStartedAtMs, kernelBatch: hasBatch },
      ...(hasBatch ? { batch: { results } } : {}),
      nextState: { v: 1, lastTickSeq: msg.seq, lastCommittedSeq: msg.seq - 1, ticks: 1 },
      nextStartAtMs: msg.tickStartedAtMs + interval + (mode === "bad-cadence" ? 1 : 0),
    }) + "\\n");
    return;
  }
  if (msg.type === "shutdown") process.exit(0);
});
`;

let childBinary = "";

describe("blood orchestrator mode + config", () => {
  it("defaults off and only accepts shadow in slice 1", () => {
    expect(bloodOrchestratorModeFromEnv({}).mode).toBe("off");
    expect(bloodOrchestratorModeFromEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "off" }).mode).toBe("off");
    expect(bloodOrchestratorModeFromEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow" }).mode).toBe(
      "shadow",
    );
    const primary = bloodOrchestratorModeFromEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "primary" });
    expect(primary.mode).toBe("off");
    expect(primary.issues[0]).toContain("reserved");
    expect(bloodOrchestratorShadowEnabled({})).toBe(false);
    expect(bloodOrchestratorShadowEnabled({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow" })).toBe(true);
  });

  it("rejects invalid tuning values with defaults and redacted issues", () => {
    const result = readBloodOrchestratorConfig(
      {
        PRISM_BLOOD_ORCHESTRATOR_REQUEST_TIMEOUT_MS: "0",
        PRISM_BLOOD_ORCHESTRATOR_MAX_RESTARTS: "-1",
        PRISM_BLOOD_SIDECAR_PASS_ENV: "not an env name",
      },
      { scanIntervalMs: 60_000 },
    );
    expect(result.config.requestTimeoutMs).toBe(2_000);
    expect(result.config.maxRestarts).toBe(5);
    expect(result.issues.length).toBeGreaterThanOrEqual(2);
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
    expect(() => parseBloodOrchestratorLine("not-json")).toThrow(BloodOrchestratorProtocolError);
    expect(() =>
      parseBloodOrchestratorLine(
        JSON.stringify({ type: "orchestrator_ready", v: 2, mode: "shadow" }),
      ),
    ).toThrow(BloodOrchestratorProtocolError);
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
    ).rejects.toBeInstanceOf(BloodOrchestratorError);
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
    const supervisor = new BloodOrchestratorSupervisor({
      binary: childBinary,
      env: baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow", FAKE_ORCHESTRATOR_MODE: "ok" }),
      scanIntervalMs: 60_000,
      log: () => {},
    });
    const shadow = new BloodOrchestratorShadow({
      supervisor,
      scanIntervalMs: 60_000,
      riskSubTickMs: 0,
      resumeSeq: 0,
    });
    shadow.beginTick({ tickStartedAtMs: 1000, reason: "interval" });
    shadow.captureBatch({
      items: [
        {
          key: "market-gate",
          family: "market-gate",
          args: "{}",
          parse: (raw) => JSON.parse(raw),
        },
      ],
      tsResult: { "market-gate": [{ name: "ok", key: "market-gate" }] },
    });
    await shadow.finishTick();
    expect(supervisor.status().mismatches).toBe(0);
    expect(supervisor.status().ticks).toBe(1);

    shadow.beginTick({ tickStartedAtMs: 61_000, reason: "interval" });
    shadow.captureBatch({
      items: [
        {
          key: "market-gate",
          family: "market-gate",
          args: "{}",
          parse: (raw) => JSON.parse(raw),
        },
      ],
      tsResult: { "market-gate": [{ name: "different", key: "market-gate" }] },
    });
    await shadow.finishTick();
    expect(supervisor.status().mismatches).toBe(1);
    await shadow.close();
  });

  it("starts nothing when the flag is off and reports disabled telemetry", async () => {
    const shadow = startBloodOrchestratorShadow({
      scanIntervalMs: 60_000,
      env: {},
    });
    expect(shadow).toBeNull();
    expect(activeBloodOrchestratorShadow()).toBeNull();
    captureBloodOrchestratorShadowBatch({ items: [], tsResult: {} });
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
    expect(activeBloodOrchestratorShadow()).toBe(shadow);
    expect(
      bloodOrchestratorShadowStats(baseEnv({ [BLOOD_ORCHESTRATOR_FLAG]: "shadow" })).enabled,
    ).toBe(true);
    await stopBloodOrchestratorShadow();
    expect(activeBloodOrchestratorShadow()).toBeNull();
  });
});
