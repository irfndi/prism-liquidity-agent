/**
 * Repeated-tremor bounce-exit (`engine/tremor-exit.ts` + Blood kernel).
 *
 * Replays the HELP-SOL live loss: three −7.5%…−8% flash-dump tremors over
 * 15 minutes, a bounce to −2% (where the slow scan logged HOLD), then the
 * −2% → −13% cliff. The Blood `tremor-exit` kernel is the primary and only
 * computation since Phase 4 batch 7; the TypeScript module keeps the config
 * projection, reasoning formatter and the bounded per-position tracker.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBloodKernelWorker } from "../engine/blood-kernels-worker.js";
import { evaluateTremorExitKernel } from "../engine/cycle/blood-exit-pipeline.js";
import {
  DEFAULT_TREMOR_EXIT_BOUNCE_PCT,
  DEFAULT_TREMOR_EXIT_DROP_PCT,
  DEFAULT_TREMOR_EXIT_MIN_DROPS,
  TREMOR_EXIT_WINDOW_MS,
  TremorTracker,
  normalizeTremorExitConfig,
  type TremorExitConfig,
  type TremorExitVerdict,
  type TremorPositionState,
} from "../engine/tremor-exit.js";
import { exitReasonTag } from "../engine/exit-reason.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_DIR = join(ROOT, "native/blood");

function hasBloodToolchain(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

const DEFAULT_CONFIG: TremorExitConfig = {
  minDrops: DEFAULT_TREMOR_EXIT_MIN_DROPS,
  dropPct: DEFAULT_TREMOR_EXIT_DROP_PCT,
  bouncePct: DEFAULT_TREMOR_EXIT_BOUNCE_PCT,
};

const T0 = 1_700_000_000_000;
const MIN = 60_000;

function frozenVerdict(overrides: Partial<TremorExitVerdict>): TremorExitVerdict {
  return {
    exit: false,
    reason: null,
    valid: true,
    pnlBps: -600,
    tremorCount: 1,
    armed: false,
    state: {
      tremorTimestampsMs: [T0],
      inDip: true,
      severeHitAtMs: null,
      hasRecoveredSinceArm: false,
    },
    reasoning: null,
    ...overrides,
  };
}

describe("tremor exit — projection and tracker state container", () => {
  it("normalizes the integer-bps config and disables on minDrops <= 0", () => {
    expect(normalizeTremorExitConfig(DEFAULT_CONFIG)).toEqual({
      minDrops: 2,
      dropBps: -500,
      severeDropBps: -750,
      rearmBps: -350,
      bounceExitBps: -250,
      rebreakBps: -600,
    });
    expect(normalizeTremorExitConfig({ ...DEFAULT_CONFIG, minDrops: 0 })).toBeNull();
    expect(normalizeTremorExitConfig({ ...DEFAULT_CONFIG, minDrops: -1 })).toBeNull();
    expect(normalizeTremorExitConfig({ ...DEFAULT_CONFIG, minDrops: Number.NaN })).toBeNull();
    expect(normalizeTremorExitConfig({ ...DEFAULT_CONFIG, minDrops: 12 })?.minDrops).toBe(10);
    expect(normalizeTremorExitConfig({ ...DEFAULT_CONFIG, dropPct: 0.5 })?.dropBps).toBe(-2_500);
    expect(normalizeTremorExitConfig({ ...DEFAULT_CONFIG, bouncePct: 0.2 })?.bounceExitBps).toBe(
      -1_500,
    );
  });

  it("commits valid verdicts, ignores invalid ones, and prunes closed positions", () => {
    const tracker = new TremorTracker();
    tracker.commit("open", frozenVerdict({}));
    tracker.commit("closed", frozenVerdict({}));
    tracker.commit("invalid", frozenVerdict({ valid: false }));
    expect(tracker.get("open")).toEqual(frozenVerdict({}).state);
    expect(tracker.get("invalid")).toBeUndefined();
    tracker.prune(new Set(["open"]));
    expect(tracker.get("open")).toBeDefined();
    expect(tracker.get("closed")).toBeUndefined();
    tracker.clear("open");
    expect(tracker.get("open")).toBeUndefined();
  });
});

describe.skipIf(!hasBloodToolchain())("tremor exit — Blood primary kernel", () => {
  let binary = "";
  let binaryDir = "";
  let worker: ReturnType<typeof createBloodKernelWorker>;

  beforeAll(() => {
    binaryDir = mkdtempSync(join(tmpdir(), "blood-tremor-"));
    binary = join(binaryDir, "prism-blood-kernels");
    execFileSync("blood", ["build", "-o", binary], {
      cwd: PACKAGE_DIR,
      stdio: "pipe",
      timeout: 180_000,
    });
    worker = createBloodKernelWorker({ binary });
  }, 240_000);

  afterAll(() => {
    worker?.close();
    if (binaryDir.length > 0) rmSync(binaryDir, { recursive: true, force: true });
  });

  async function step(
    state: TremorPositionState | undefined,
    pnlPct: number,
    nowMs: number,
    config: TremorExitConfig = DEFAULT_CONFIG,
  ) {
    return evaluateTremorExitKernel(
      { positionId: "help-sol", state, pnlPct, nowMs, config },
      { worker, env: {} },
    );
  }

  it("exits cleanly at the −2.0% bounce after three −7.5%…−8% tremors", async () => {
    const tracker = new TremorTracker();
    const v1 = await step(tracker.get("help-sol"), -0.075, T0);
    tracker.commit("help-sol", v1);
    expect(v1.exit).toBe(false);
    expect(v1.armed).toBe(true); // severe single dip (−7.5% ≤ −750 bps)
    expect(v1.tremorCount).toBe(1);
    expect(v1.pnlBps).toBe(-750);

    const v2 = await step(tracker.get("help-sol"), -0.078, T0 + 3 * MIN);
    tracker.commit("help-sol", v2);
    expect(v2.exit).toBe(false);
    expect(v2.tremorCount).toBe(1); // prolonged dip counts ONCE
    expect(v2.pnlBps).toBe(-780);

    const v3 = await step(tracker.get("help-sol"), -0.076, T0 + 15 * MIN);
    tracker.commit("help-sol", v3);
    expect(v3.exit).toBe(false);
    expect(v3.tremorCount).toBe(1);
    expect(v3.pnlBps).toBe(-760);

    const v4 = await step(tracker.get("help-sol"), -0.02, T0 + 21 * MIN);
    tracker.commit("help-sol", v4);
    expect(v4.exit).toBe(true);
    expect(v4.reason).toBe("bounce");
    expect(v4.reasoning).not.toBeNull();
    expect(exitReasonTag(v4.reasoning)).toBe("tremor-exit");
    expect(v4.reasoning).toContain("bounce");

    tracker.clear("help-sol");
    expect(tracker.get("help-sol")).toBeUndefined();
  });

  it("counts a single prolonged dip as ONE tremor, then arms on a fresh crossing", async () => {
    const tracker = new TremorTracker();
    const v1 = await step(undefined, -0.06, T0);
    tracker.commit("p1", v1);
    expect(v1.tremorCount).toBe(1);
    expect(v1.armed).toBe(false);
    const v2 = await step(tracker.get("p1"), -0.062, T0 + 30_000);
    tracker.commit("p1", v2);
    expect(v2.tremorCount).toBe(1);
    expect(v2.exit).toBe(false);
    const v3 = await step(tracker.get("p1"), -0.07, T0 + 60_000);
    tracker.commit("p1", v3);
    expect(v3.tremorCount).toBe(1);
    expect(v3.exit).toBe(false);
    const v4 = await step(tracker.get("p1"), -0.03, T0 + 120_000);
    tracker.commit("p1", v4);
    expect(v4.tremorCount).toBe(1);
    expect(v4.armed).toBe(false);
    const v5 = await step(tracker.get("p1"), -0.06, T0 + 180_000);
    tracker.commit("p1", v5);
    expect(v5.tremorCount).toBe(2);
    expect(v5.armed).toBe(true);
    expect(v5.exit).toBe(false);
    const v6 = await step(tracker.get("p1"), -0.02, T0 + 240_000);
    expect(v6.exit).toBe(true);
    expect(v6.reason).toBe("bounce");
  });

  it("arms immediately on a severe single dip and exits rebreak after recovery", async () => {
    const severeConfig: TremorExitConfig = { ...DEFAULT_CONFIG, minDrops: 3 };
    const dip = await step(undefined, -0.075, T0, severeConfig);
    expect(dip.exit).toBe(false);
    expect(dip.armed).toBe(true);
    expect(dip.tremorCount).toBe(1);
    const bounce = await step(dip.state, -0.02, T0 + MIN, severeConfig);
    expect(bounce.exit).toBe(true);
    expect(bounce.reason).toBe("bounce");

    const tracker = new TremorTracker();
    const s1 = await step(tracker.get("rb"), -0.06, T0);
    tracker.commit("rb", s1);
    const s2 = await step(tracker.get("rb"), -0.03, T0 + MIN);
    tracker.commit("rb", s2);
    const s3 = await step(tracker.get("rb"), -0.06, T0 + 2 * MIN);
    tracker.commit("rb", s3);
    expect(s3.armed).toBe(true);
    const s4 = await step(tracker.get("rb"), -0.03, T0 + 3 * MIN);
    tracker.commit("rb", s4);
    const s5 = await step(tracker.get("rb"), -0.06, T0 + 4 * MIN);
    expect(s5.exit).toBe(true);
    expect(s5.reason).toBe("rebreak");
    expect(exitReasonTag(s5.reasoning)).toBe("tremor-exit");
  });

  it("prunes tremors and severe hits outside the 45-minute window", async () => {
    const v1 = await step(undefined, -0.06, T0);
    const v2 = await step(v1.state, -0.03, T0 + MIN);
    const later = await step(v2.state, -0.06, T0 + TREMOR_EXIT_WINDOW_MS + MIN);
    expect(later.tremorCount).toBe(1);
    expect(later.armed).toBe(false);
    expect(later.exit).toBe(false);

    const severe = await step(undefined, -0.075, T0);
    const afterWindow = await step(severe.state, -0.02, T0 + TREMOR_EXIT_WINDOW_MS + 1);
    expect(afterWindow.exit).toBe(false);
  });

  it("fails safe on disabled config and non-finite inputs without mutating state", async () => {
    const disabled = await step(undefined, -0.075, T0, { ...DEFAULT_CONFIG, minDrops: 0 });
    expect(disabled.valid).toBe(false);
    expect(disabled.exit).toBe(false);
    const seeded = await step(undefined, -0.06, T0);
    const invalid = await step(seeded.state, Number.NaN, T0 + MIN);
    expect(invalid.valid).toBe(false);
    expect(invalid.exit).toBe(false);
    expect(invalid.state).toEqual(seeded.state);
    const tracker = new TremorTracker();
    tracker.commit("bad", seeded);
    tracker.commit("bad", invalid);
    expect(tracker.get("bad")).toEqual(seeded.state);
  });
});
