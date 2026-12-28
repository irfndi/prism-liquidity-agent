import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BloodKernelWorker,
  BloodKernelWorkerError,
  bloodKernelShadowStats,
  createBloodKernelWorker,
  resetBloodKernelShadowStats,
} from "../engine/blood-kernels-worker.js";
import { evaluateTaEnterBlocked } from "../engine/cycle/blood-ta-enter-guard.js";
import type { TaSignal } from "../engine/ta-signals.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_DIR = join(ROOT, "native/blood");

function signalOf(extendedTop: boolean, brokenSupport: boolean): TaSignal {
  return {
    percentB: extendedTop ? 1.2 : 0.4,
    supertrendDirection: extendedTop ? "down" : "up",
    supportPrice: brokenSupport ? null : 100,
    brokenSupport,
    atSupport: false,
    athProximity: 0.8,
    extendedTop,
  };
}

interface Fixture {
  readonly name: string;
  readonly enabled: boolean;
  readonly signal: TaSignal | null;
  readonly expected: boolean;
}

// Frozen oracle for the retired TypeScript predicate: the committed fixture
// `native/blood/fixtures/exit-ta-guard-cases.json` carries the same truth.
const FIXTURES: ReadonlyArray<Fixture> = [
  {
    name: "disabled-known-extended",
    enabled: false,
    signal: signalOf(true, false),
    expected: false,
  },
  { name: "disabled-null", enabled: false, signal: null, expected: false },
  { name: "calm", enabled: true, signal: signalOf(false, false), expected: false },
  { name: "extended-top", enabled: true, signal: signalOf(true, false), expected: true },
  { name: "broken-support", enabled: true, signal: signalOf(false, true), expected: true },
  { name: "extended-top-and-broken", enabled: true, signal: signalOf(true, true), expected: true },
  { name: "unknown-signal", enabled: true, signal: null, expected: false },
];

class ScriptedWorker extends BloodKernelWorker {
  requests = 0;
  private readonly reply: () => Promise<string>;

  constructor(reply: () => Promise<string>) {
    super({ binary: null });
    this.reply = reply;
  }

  override request(): Promise<string> {
    this.requests += 1;
    return this.reply();
  }
}

function hasBloodToolchain(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

function writeHangingWorker(dir: string): string {
  const path = join(dir, "hanging-ta-worker.sh");
  writeFileSync(path, "#!/bin/sh\nread line\nsleep 5\n", "utf8");
  chmodSync(path, 0o755);
  return path;
}

const GOOD_ROW = JSON.stringify([
  { family: "ta_enter_blocked", name: "cycle-ta-enter", blocks: false },
]);

describe("Blood TA enter guard failure policy (fail open)", () => {
  it("never dispatches to Blood when the gate is disabled", async () => {
    const worker = new ScriptedWorker(() => Promise.reject(new Error("must not be called")));
    for (const fixture of FIXTURES.filter((item) => !item.enabled)) {
      const result = await evaluateTaEnterBlocked(fixture.enabled, fixture.signal, {
        worker,
        env: {},
      });
      expect(result, fixture.name).toBe(false);
    }
    expect(worker.requests).toBe(0);
    expect(worker.isRunning).toBe(false);
  });

  it("allows when the Blood binary is missing", async () => {
    const env = { PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-ta-enter-bin") };
    for (const fixture of FIXTURES.filter((item) => item.enabled)) {
      const result = await evaluateTaEnterBlocked(fixture.enabled, fixture.signal, { env });
      expect(result, fixture.name).toBe(false);
    }
  });

  it("allows when the worker crashes", async () => {
    resetBloodKernelShadowStats();
    const worker = new ScriptedWorker(() =>
      Promise.reject(new BloodKernelWorkerError("worker_crashed", "exit-ta-guards", "exited")),
    );
    const blocking = FIXTURES.find((item) => item.name === "extended-top")!;
    expect(
      await evaluateTaEnterBlocked(blocking.enabled, blocking.signal, { worker, env: {} }),
    ).toBe(false);
    expect(bloodKernelShadowStats({}).families["exit-ta-guards"]).toMatchObject({
      calls: 1,
      fallbacks: 1,
      mismatches: 0,
    });
  });

  it("allows when the worker times out", async () => {
    const worker = new ScriptedWorker(() =>
      Promise.reject(new BloodKernelWorkerError("timeout", "exit-ta-guards", "timed out")),
    );
    const blocking = FIXTURES.find((item) => item.name === "extended-top")!;
    expect(
      await evaluateTaEnterBlocked(blocking.enabled, blocking.signal, { worker, env: {} }),
    ).toBe(false);
  });

  it("allows through the real worker timeout path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-ta-timeout-"));
    const worker = createBloodKernelWorker({
      binary: writeHangingWorker(dir),
      requestTimeoutMs: 150,
    });
    try {
      expect(await evaluateTaEnterBlocked(true, signalOf(false, false), { worker, env: {} })).toBe(
        false,
      );
    } finally {
      worker.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows when the worker answers malformed JSON", async () => {
    const worker = new ScriptedWorker(() => Promise.resolve("not-json"));
    const blocking = FIXTURES.find((item) => item.name === "extended-top")!;
    expect(
      await evaluateTaEnterBlocked(blocking.enabled, blocking.signal, { worker, env: {} }),
    ).toBe(false);
  });

  it("allows when the worker answers a response with the wrong shape", async () => {
    const worker = new ScriptedWorker(() =>
      Promise.resolve(JSON.stringify([{ family: "other", name: "cycle-ta-enter", blocks: false }])),
    );
    const blocking = FIXTURES.find((item) => item.name === "extended-top")!;
    expect(
      await evaluateTaEnterBlocked(blocking.enabled, blocking.signal, { worker, env: {} }),
    ).toBe(false);
  });

  it("returns the kernel verdict on an intact worker", async () => {
    resetBloodKernelShadowStats();
    const blockingWorker = new ScriptedWorker(() =>
      Promise.resolve(
        JSON.stringify([{ family: "ta_enter_blocked", name: "cycle-ta-enter", blocks: true }]),
      ),
    );
    const blocking = FIXTURES.find((item) => item.name === "extended-top")!;
    expect(
      await evaluateTaEnterBlocked(blocking.enabled, blocking.signal, {
        worker: blockingWorker,
        env: {},
      }),
    ).toBe(true);
    const calmWorker = new ScriptedWorker(() => Promise.resolve(GOOD_ROW));
    const calm = FIXTURES.find((item) => item.name === "calm")!;
    expect(
      await evaluateTaEnterBlocked(calm.enabled, calm.signal, { worker: calmWorker, env: {} }),
    ).toBe(false);
    expect(bloodKernelShadowStats({}).families["exit-ta-guards"]).toMatchObject({
      calls: 2,
      fallbacks: 0,
      mismatches: 0,
    });
  });
});

describe.skipIf(!hasBloodToolchain())("Blood TA enter guard primary kernel", () => {
  let binary = "";
  let binaryDir = "";

  beforeAll(() => {
    binaryDir = mkdtempSync(join(tmpdir(), "blood-ta-guard-"));
    binary = join(binaryDir, "prism-blood-kernels");
    execFileSync("blood", ["build", "-o", binary], {
      cwd: PACKAGE_DIR,
      stdio: "pipe",
      timeout: 180_000,
    });
  }, 240_000);

  afterAll(() => {
    if (binaryDir.length > 0) rmSync(binaryDir, { recursive: true, force: true });
  });

  it("runs Blood as the primary computation with the worker flag off", async () => {
    const worker = createBloodKernelWorker({ binary });
    try {
      for (const fixture of FIXTURES) {
        const result = await evaluateTaEnterBlocked(fixture.enabled, fixture.signal, {
          worker,
          env: {},
        });
        expect(result, fixture.name).toBe(fixture.expected);
      }
      expect(worker.activePid).not.toBeNull();
      expect(worker.restarts).toBe(0);
    } finally {
      worker.close();
    }
  });
});
