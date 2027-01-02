/**
 * Opt-in Blood DI sidecar supervisor (`PRISM_BLOOD_SIDECAR_SUPERVISOR`).
 *
 * Fake-child tests pin config validation, capability selection, secret
 * custody, spawn/readiness, crash rejection, restart backoff/cap, circuit
 * breaker, binary update, and clean EOF shutdown. The equivalence test checks
 * that the supervisor transport returns the same kernel results as the default
 * `BloodKernelWorker` path (and runs against the real binary when available).
 */
import { chmodSync, copyFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { bloodBinaryPath } from "../engine/blood-binary-path.js";
import { BloodKernelWorkerError, createBloodKernelWorker } from "../engine/blood-kernels-worker.js";
import {
  BLOOD_SIDECAR_SUPERVISOR_FLAG,
  BLOOD_SIDECAR_TLS_CAPABILITY_KEY,
  BloodSidecarSupervisor,
  bloodSidecarSupervisorEnabled,
  readBloodSidecarSupervisorConfig,
  selectBloodSidecarCapabilities,
} from "../engine/blood-sidecar-supervisor.js";

const SHIM = fileURLToPath(new URL("./fixtures/blood-ta-enter-shim.ts", import.meta.url));

const SCORE_ARGS = {
  cases: [
    {
      name: "healthy",
      depth_known: true,
      depth_usd: 1_000_000,
      turnover_milli: 1_000,
      fee_bps: 50,
      fee_ceiling_bps: 200,
      fees_measured: true,
      age_known: true,
      age_hours: 168,
      snapshots_provided: false,
      valid_snapshots: 0,
      volume24h_usd: 1_000_000,
      weighted_centi: 8_000,
    },
  ],
};

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "blood-sidecar-supervisor-"));
  chmodSync(SHIM, 0o755);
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
  const env = { ...extra };
  const path = process.env.PATH;
  const home = process.env.HOME;
  if (path !== undefined) env.PATH = path;
  if (home !== undefined) env.HOME = home;
  return env;
}

const ECHO_CHILD = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const parsed = JSON.parse(line);
  if (parsed.batch !== undefined) {
    const results = parsed.batch.map((item) => ({ family: item.family, ok: true, result: JSON.stringify([{ name: "ok", penaltyBps: 1, finalCenti: 2 }]) }));
    process.stdout.write(JSON.stringify({ id: parsed.id, ok: true, count: results.length, results }) + "\\n");
    return;
  }
  if (parsed.family === "env") {
    const doc = { envKeys: Object.keys(process.env).sort(), argv: process.argv.slice(2), pid: process.pid };
    process.stdout.write(JSON.stringify({ id: parsed.id, family: parsed.family, ok: true, result: JSON.stringify(doc) }) + "\\n");
    return;
  }
  if (parsed.family === "stderr") {
    process.stderr.write("leak=" + (process.env.PRISM_TEST_PASSTHROUGH ?? "") + "\\n");
  }
  if (parsed.family === "noisy-stderr") {
    process.stderr.write("token=" + (process.env.PRISM_TEST_PASSTHROUGH ?? "") + "\\n");
    process.exit(4);
  }
  if (parsed.family === "hang") return;
  if (parsed.family === "kernel-error") {
    process.stdout.write(JSON.stringify({ id: parsed.id, family: parsed.family, ok: false, error: { code: "bad_args", message: "kernel rejected the fixture" } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: parsed.id, family: parsed.family, ok: true, result: JSON.stringify({ pid: process.pid }) }) + "\\n");
});
`;

function crashOnSpawnChild(name: string, crashes: number): string {
  const stateFile = join(dir, `${name}.state`);
  return writeChild(
    name,
    `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const stateFile = ${JSON.stringify(stateFile)};
let spawnCount = existsSync(stateFile) ? Number(readFileSync(stateFile, "utf8")) : 0;
spawnCount += 1;
writeFileSync(stateFile, String(spawnCount));
if (spawnCount <= ${crashes}) process.exit(1);
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const parsed = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: parsed.id, family: parsed.family, ok: true, result: JSON.stringify({ pid: process.pid }) }) + "\\n");
});
`,
  );
}

const logLineSchema = z.object({
  level: z.string(),
  event: z.string(),
  correlationId: z.string(),
  pid: z.number().nullable().optional(),
  delayMs: z.number().optional(),
  count: z.number().optional(),
  code: z.string().optional(),
  attempts: z.number().optional(),
  maxRestarts: z.number().optional(),
  resetInMs: z.number().optional(),
  issues: z.array(z.string()).optional(),
});

type LogLine = z.infer<typeof logLineSchema>;

const envDocSchema = z.object({
  envKeys: z.array(z.string()),
  argv: z.array(z.string()),
  pid: z.number(),
});

function logCollector() {
  const lines: LogLine[] = [];
  const sink = (line: string): void => {
    lines.push(logLineSchema.parse(JSON.parse(line)));
  };
  return { lines, sink };
}

function events(lines: readonly LogLine[], event: string): LogLine[] {
  return lines.filter((line) => line.event === event);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("blood sidecar supervisor config", () => {
  it("is default-off and accepts 1/true/on only", () => {
    expect(bloodSidecarSupervisorEnabled({})).toBe(false);
    expect(bloodSidecarSupervisorEnabled({ [BLOOD_SIDECAR_SUPERVISOR_FLAG]: "0" })).toBe(false);
    expect(bloodSidecarSupervisorEnabled({ [BLOOD_SIDECAR_SUPERVISOR_FLAG]: "1" })).toBe(true);
    expect(bloodSidecarSupervisorEnabled({ [BLOOD_SIDECAR_SUPERVISOR_FLAG]: "true" })).toBe(true);
    expect(bloodSidecarSupervisorEnabled({ [BLOOD_SIDECAR_SUPERVISOR_FLAG]: "on" })).toBe(true);
    expect(readBloodSidecarSupervisorConfig({}).config.enabled).toBe(false);
  });

  it("validates numeric env values and falls back to defaults without throwing", () => {
    const result = readBloodSidecarSupervisorConfig({
      PRISM_BLOOD_SIDECAR_RESTART_BACKOFF_MS: "not-a-number",
      PRISM_BLOOD_SIDECAR_MAX_RESTARTS: "-1",
      PRISM_BLOOD_SIDECAR_MAX_RESTART_BACKOFF_MS: "10",
      PRISM_BLOOD_SIDECAR_PASS_ENV: "VALID_NAME,not-valid-name",
    });
    expect(result.issues.length).toBeGreaterThanOrEqual(4);
    expect(result.config.restartBackoffMs).toBe(100);
    expect(result.config.maxRestarts).toBe(5);
    expect(result.config.maxRestartBackoffMs).toBe(100);
    expect(result.config.passEnvKeys).toEqual(["VALID_NAME"]);
  });

  it("selects only the fail-closed tls.Disabled capability", () => {
    expect(selectBloodSidecarCapabilities({})).toEqual({ tls: "disabled" });
    expect(
      selectBloodSidecarCapabilities({ [BLOOD_SIDECAR_TLS_CAPABILITY_KEY]: "enabled" }),
    ).toEqual({ tls: "disabled" });
    const result = readBloodSidecarSupervisorConfig({
      [BLOOD_SIDECAR_TLS_CAPABILITY_KEY]: "enabled",
    });
    expect(result.config.capabilities).toEqual({ tls: "disabled" });
    expect(result.issues.some((issue) => issue.includes(BLOOD_SIDECAR_TLS_CAPABILITY_KEY))).toBe(
      true,
    );
  });
});

describe("blood sidecar supervisor process lifecycle", () => {
  it("spawns, answers single and batch requests, and logs with a correlation id", async () => {
    const binary = writeChild("echo.js", ECHO_CHILD);
    const { lines, sink } = logCollector();
    const supervisor = new BloodSidecarSupervisor({
      binary,
      env: baseEnv(),
      log: sink,
      correlationId: "corr-1",
    });
    try {
      const raw = await supervisor.request("ping", {});
      expect(JSON.parse(raw)).toMatchObject({ pid: supervisor.activePid });
      expect(supervisor.isRunning).toBe(true);
      const batch = await supervisor.requestBatch([
        { family: "ping", args: {} },
        { family: "ping", args: {} },
      ]);
      expect(batch).toHaveLength(2);
      expect(batch.every((item) => item.ok)).toBe(true);

      const spawnLogs = events(lines, "blood_sidecar_spawn");
      expect(spawnLogs).toHaveLength(1);
      expect(spawnLogs[0]?.correlationId).toBe("corr-1");
      expect(events(lines, "blood_sidecar_ready")).toHaveLength(1);
    } finally {
      supervisor.close();
    }
  });

  it("injects only allowlisted env, refuses secret passthroughs, and keeps secrets off argv and out of stderr/logs", async () => {
    const binary = writeChild("env.js", ECHO_CHILD);
    const { lines, sink } = logCollector();
    const stderrTails: string[] = [];
    const supervisor = new BloodSidecarSupervisor({
      binary,
      env: baseEnv({
        LEAKY_SECRET: "leaky-secret-value-456",
        PRISM_TEST_TOKEN: "super-secret-value-123",
        PRISM_TEST_PASSTHROUGH: "passthrough-secret-value",
        PRISM_BLOOD_SIDECAR_PASS_ENV:
          "PRISM_TEST_PASSTHROUGH,PRISM_TEST_TOKEN,PRISM_BLOOD_SIDECAR_PASS_ENV",
      }),
      log: sink,
      onStderr: (tail) => stderrTails.push(tail),
    });
    try {
      const raw = await supervisor.request("env", {});
      const doc = envDocSchema.parse(JSON.parse(raw));
      expect(doc.envKeys).toContain("PATH");
      expect(doc.envKeys).toContain("PRISM_TEST_PASSTHROUGH");
      expect(doc.envKeys).not.toContain("LEAKY_SECRET");
      expect(doc.envKeys).not.toContain("PRISM_TEST_TOKEN");
      expect(doc.envKeys).not.toContain("PRISM_BLOOD_SIDECAR_PASS_ENV");
      expect(doc.argv).toEqual(["serve"]);
      expect(doc.argv.join(" ")).not.toContain("super-secret-value-123");

      const configLogs = events(lines, "blood_sidecar_config_invalid");
      expect(configLogs).toHaveLength(1);
      const serializedIssues = JSON.stringify(configLogs);
      expect(serializedIssues).toContain("PRISM_TEST_TOKEN");
      expect(serializedIssues).not.toContain("super-secret-value-123");

      await supervisor.request("stderr", {});
      await waitFor(() => stderrTails.length > 0);
      expect(stderrTails.join("")).toContain("[REDACTED]");
      expect(stderrTails.join("")).not.toContain("passthrough-secret-value");

      await expect(supervisor.request("noisy-stderr", {})).rejects.toBeInstanceOf(
        BloodKernelWorkerError,
      );
      await waitFor(() => events(lines, "blood_sidecar_exit").length > 0);
      const serializedLogs = JSON.stringify(lines);
      expect(serializedLogs).not.toContain("super-secret-value-123");
      expect(serializedLogs).not.toContain("leaky-secret-value-456");
    } finally {
      supervisor.close();
    }
  });

  it("rejects pending requests on crash and restarts on the next request", async () => {
    const binary = writeChild("echo.js", ECHO_CHILD);
    const { lines, sink } = logCollector();
    const supervisor = new BloodSidecarSupervisor({
      binary,
      env: baseEnv(),
      log: sink,
      config: { restartBackoffMs: 5, maxRestartBackoffMs: 20 },
    });
    try {
      const pending = supervisor.request("hang", {});
      await waitFor(() => supervisor.activePid !== null);
      const firstPid = supervisor.activePid;
      expect(firstPid).not.toBeNull();
      if (firstPid !== null) process.kill(firstPid, "SIGKILL");
      await expect(pending).rejects.toMatchObject({
        name: "BloodKernelWorkerError",
        code: "worker_crashed",
      });
      await waitFor(() => events(lines, "blood_sidecar_restart_scheduled").length === 1);
      expect(supervisor.restarts).toBe(0);

      const raw = await supervisor.request("ping", {});
      expect(JSON.parse(raw).pid).not.toBe(firstPid);
      expect(supervisor.restarts).toBe(1);
      expect(supervisor.activePid).not.toBe(firstPid);
    } finally {
      supervisor.close();
    }
  });

  it("caps exponential restart backoff", async () => {
    const binary = crashOnSpawnChild("crash-three.js", 3);
    const { lines, sink } = logCollector();
    const times: number[] = [];
    const supervisor = new BloodSidecarSupervisor({
      binary,
      env: baseEnv(),
      log: sink,
      config: {
        restartBackoffMs: 10,
        maxRestartBackoffMs: 25,
        maxRestarts: 5,
        circuitResetMs: 1_000,
      },
    });
    try {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const started = Date.now();
        try {
          await supervisor.request("ping", {});
          times.push(Date.now() - started);
          break;
        } catch {
          times.push(Date.now() - started);
        }
      }
      const scheduled = events(lines, "blood_sidecar_restart_scheduled").map(
        (line) => line.delayMs,
      );
      expect(scheduled).toEqual([10, 20, 25]);
      expect(supervisor.restarts).toBe(3);
    } finally {
      supervisor.close();
    }
  });

  it("opens the restart circuit after maxRestarts consecutive crashes", async () => {
    const binary = crashOnSpawnChild("crash-always.js", 100);
    const { lines, sink } = logCollector();
    const supervisor = new BloodSidecarSupervisor({
      binary,
      env: baseEnv(),
      log: sink,
      config: {
        restartBackoffMs: 5,
        maxRestartBackoffMs: 5,
        maxRestarts: 1,
        circuitResetMs: 60_000,
      },
    });
    try {
      await expect(supervisor.request("ping", {})).rejects.toBeInstanceOf(BloodKernelWorkerError);
      await expect(supervisor.request("ping", {})).rejects.toBeInstanceOf(BloodKernelWorkerError);
      await waitFor(() => events(lines, "blood_sidecar_circuit_open").length === 1);
      await expect(supervisor.request("ping", {})).rejects.toMatchObject({
        code: "unavailable",
        message: expect.stringContaining("circuit"),
      });
      expect(events(lines, "blood_sidecar_circuit_open")).toHaveLength(1);
    } finally {
      supervisor.close();
    }
  });

  it("reports read-only status telemetry for the capability soak", async () => {
    const binary = crashOnSpawnChild("crash-status.js", 100);
    const supervisor = new BloodSidecarSupervisor({
      binary,
      env: baseEnv(),
      log: () => undefined,
      correlationId: "blood-sidecar-telemetry",
      config: {
        restartBackoffMs: 5,
        maxRestartBackoffMs: 5,
        maxRestarts: 0,
        circuitResetMs: 60_000,
      },
    });
    try {
      expect(supervisor.status()).toEqual({
        correlationId: "blood-sidecar-telemetry",
        circuitOpen: false,
        restarts: 0,
        rejectedPending: 0,
        sidecarRssKb: null,
      });
      await expect(supervisor.request("ping", {})).rejects.toBeInstanceOf(BloodKernelWorkerError);
      expect(supervisor.circuitOpen).toBe(true);
      expect(supervisor.rejectedPending).toBe(1);
      expect(supervisor.status()).toMatchObject({
        circuitOpen: true,
        rejectedPending: 1,
        sidecarRssKb: null,
      });
    } finally {
      supervisor.close();
    }

    const kernelError = new BloodSidecarSupervisor({
      binary: writeChild("echo-kernel-error.js", ECHO_CHILD),
      env: baseEnv(),
      log: () => undefined,
    });
    try {
      await expect(kernelError.request("kernel-error", {})).rejects.toMatchObject({
        code: "kernel_error",
      });
      expect(kernelError.rejectedPending).toBe(1);
    } finally {
      kernelError.close();
    }

    const live = new BloodSidecarSupervisor({
      binary: writeChild("echo-status.js", ECHO_CHILD),
      env: baseEnv(),
      log: () => undefined,
    });
    try {
      const raw = await live.request("ping", {});
      expect(JSON.parse(raw).pid).toBeGreaterThan(0);
      const status = live.status();
      expect(status.correlationId.startsWith("blood-sidecar-")).toBe(true);
      expect(status.circuitOpen).toBe(false);
      expect(status.restarts).toBe(0);
      expect(status.rejectedPending).toBe(0);
      if (process.platform === "linux") {
        expect(status.sidecarRssKb).toBeGreaterThan(0);
      }
    } finally {
      live.close();
    }
    expect(live.sidecarRssKb).toBeNull();
  });

  it("replaces an idle sidecar when the binary changes on disk", async () => {
    const source = writeChild("echo.js", ECHO_CHILD);
    const binary = join(dir, "updatable.js");
    copyFileSync(source, binary);
    chmodSync(binary, 0o755);
    const { lines, sink } = logCollector();
    const supervisor = new BloodSidecarSupervisor({ binary, env: baseEnv(), log: sink });
    try {
      const first = await supervisor.request("ping", {});
      const firstPid = supervisor.activePid;
      writeFileSync(binary, `#!/usr/bin/env bun\n${ECHO_CHILD}\n// updated build\n`, "utf8");
      chmodSync(binary, 0o755);
      const future = new Date(Date.now() + 5_000);
      utimesSync(binary, future, future);
      const second = await supervisor.request("ping", {});
      expect(JSON.parse(second).pid).not.toBe(firstPid);
      expect(JSON.parse(first).pid).toBe(firstPid);
      expect(events(lines, "blood_sidecar_binary_update")).toHaveLength(1);
      expect(supervisor.restarts).toBe(1);
    } finally {
      supervisor.close();
    }
  });

  it("closes the child cleanly on EOF", async () => {
    const binary = writeChild("echo.js", ECHO_CHILD);
    const supervisor = new BloodSidecarSupervisor({ binary, env: baseEnv() });
    await supervisor.request("ping", {});
    const pid = supervisor.activePid;
    expect(pid).not.toBeNull();
    supervisor.close();
    if (pid !== null) await waitFor(() => !processAlive(pid));
    expect(supervisor.isRunning).toBe(false);
  });

  it("rejects requests when the binary is missing", async () => {
    const supervisor = new BloodSidecarSupervisor({
      binary: join(dir, "does-not-exist"),
      env: baseEnv(),
    });
    await expect(supervisor.request("ping", {})).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("binary not found"),
    });
    supervisor.close();
  });
});

describe("blood sidecar supervisor flag equivalence", () => {
  const rowsSchema = z.array(
    z.object({ name: z.string(), penaltyBps: z.number(), finalCenti: z.number() }),
  );

  it("returns the same kernel results as the default worker through the shim", async () => {
    const legacy = createBloodKernelWorker({ binary: SHIM, env: baseEnv() });
    const supervised = createBloodKernelWorker({
      binary: SHIM,
      env: baseEnv({ [BLOOD_SIDECAR_SUPERVISOR_FLAG]: "1" }),
    });
    try {
      const legacySingle = await legacy.request("pool-score", SCORE_ARGS);
      const supervisedSingle = await supervised.request("pool-score", SCORE_ARGS);
      expect(supervisedSingle).toBe(legacySingle);
      expect(rowsSchema.parse(JSON.parse(supervisedSingle))).toHaveLength(1);

      const items = [
        { family: "pool-score", args: SCORE_ARGS },
        { family: "no-such-family", args: {} },
        { family: "pool-score", args: SCORE_ARGS },
      ];
      const legacyBatch = await legacy.requestBatch(items);
      const supervisedBatch = await supervised.requestBatch(items);
      expect(supervisedBatch).toEqual(legacyBatch);
      expect(supervised.activePid).not.toBeNull();
      expect(supervised.isRunning).toBe(true);
    } finally {
      legacy.close();
      supervised.close();
    }
  });

  const realBinary = bloodBinaryPath({});
  it.skipIf(realBinary === null)(
    "matches the default worker for the real Blood kernel binary",
    async () => {
      if (realBinary === null) return;
      const legacy = createBloodKernelWorker({ binary: realBinary, env: baseEnv() });
      const supervised = createBloodKernelWorker({
        binary: realBinary,
        env: baseEnv({ [BLOOD_SIDECAR_SUPERVISOR_FLAG]: "1" }),
      });
      try {
        const legacySingle = await legacy.request("pool-score", SCORE_ARGS);
        const supervisedSingle = await supervised.request("pool-score", SCORE_ARGS);
        expect(supervisedSingle).toBe(legacySingle);
        const batch = [{ family: "pool-score", args: SCORE_ARGS }];
        expect(await supervised.requestBatch(batch)).toEqual(await legacy.requestBatch(batch));
      } finally {
        legacy.close();
        supervised.close();
      }
    },
  );
});
