import { describe, expect, it } from "vitest";
import { BloodKernelWorker, type BloodKernelBatchOutcome } from "../engine/blood-kernels-worker.js";
import { laneMaxSizeUsdKernel, maxEntrySizeUsdKernel } from "../engine/blood-ticket-cap-kernels.js";
import { activeDepthCapUsdKernel } from "../engine/blood-policy-gates.js";

class ScriptedWorker extends BloodKernelWorker {
  calls = 0;
  constructor(private readonly rows: (family: string) => BloodKernelBatchOutcome) {
    super({ binary: null });
  }
  override requestBatch(): Promise<BloodKernelBatchOutcome[]> {
    this.calls += 1;
    return Promise.resolve([this.rows("scripted")]);
  }
}

class SingleResponseWorker extends BloodKernelWorker {
  constructor(private readonly raw: string) {
    super({ binary: null });
  }
  override request(): Promise<string> {
    return Promise.resolve(this.raw);
  }
}

describe("Blood sync-seam boundary projections", () => {
  it("preserves off-ppm-grid positive percentages via the frozen replay", async () => {
    const worker = new ScriptedWorker(() => {
      throw new Error("worker must not be called for off-grid percentages");
    });
    await expect(
      maxEntrySizeUsdKernel(
        { equityUsd: 100_000, maxEntrySizeUsd: 500, maxEntrySizePct: 0.0000004 },
        { worker },
      ),
    ).resolves.toBe(0.04);
    expect(worker.calls).toBe(0);
  });

  it("preserves unrepresentable positive equity via the frozen replay", async () => {
    const worker = new ScriptedWorker(() => {
      throw new Error("worker must not be called for unrepresentable equity");
    });
    await expect(
      maxEntrySizeUsdKernel(
        { equityUsd: 9_500_000_000, maxEntrySizeUsd: 10_000, maxEntrySizePct: 0.000001 },
        { worker },
      ),
    ).resolves.toBe(9500);
    await expect(
      laneMaxSizeUsdKernel(
        { equityUsd: 9_500_000_000, staticUsd: 10_000, pct: 0.000001 },
        { worker },
      ),
    ).resolves.toBe(9500);
    expect(worker.calls).toBe(0);
  });

  it("clamps decoded micro caps to the original static amounts", async () => {
    const worker = new ScriptedWorker((family) => ({
      family,
      ok: true,
      result: JSON.stringify([
        { name: "entry-cap", max_cap_micro: 10_000_001, lane_cap_micro: 10_000_001 },
      ]),
    }));
    await expect(
      maxEntrySizeUsdKernel(
        { equityUsd: 1_000_000, maxEntrySizeUsd: 10.0000006, maxEntrySizePct: 0.01 },
        { worker },
      ),
    ).resolves.toBe(10.0000006);
    await expect(
      laneMaxSizeUsdKernel({ equityUsd: 1_000_000, staticUsd: 10.0000006, pct: 0.01 }, { worker }),
    ).resolves.toBe(10.0000006);
  });

  it("keeps sub-bps depth fractions exact instead of disabling the cap", async () => {
    const worker = new ScriptedWorker(() => {
      throw new Error("worker must not be called for sub-bps fractions");
    });
    await expect(activeDepthCapUsdKernel(1_000_000, 0.00001, { worker })).resolves.toBe(10);
    expect(worker.calls).toBe(0);
  });

  it("never exceeds the configured share of measured depth", async () => {
    const worker = new SingleResponseWorker(
      JSON.stringify([{ family: "depth_cap", name: "policy-depth-cap", cents: 1501 }]),
    );
    await expect(activeDepthCapUsdKernel(100.066, 0.15, { worker })).resolves.toBe(15.0099);
  });

  it("returns zero for valid zero-cent depth caps instead of uncapped null", async () => {
    const worker = new ScriptedWorker(() => {
      throw new Error("worker must not be called for sub-cent depth");
    });
    await expect(activeDepthCapUsdKernel(0.001, 0.15, { worker })).resolves.toBe(0);

    const zeroWorker = new SingleResponseWorker(
      JSON.stringify([{ family: "depth_cap", name: "policy-depth-cap", cents: 0 }]),
    );
    await expect(activeDepthCapUsdKernel(1_000_000, 0.15, { worker: zeroWorker })).resolves.toBe(0);
  });
});
