import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { gpuStatus } from "../scripts/blood/gpu-cuda.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/blood/gpu-batch.ts", import.meta.url));

function runCli(args: string[]) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => key !== "PRISM_BLOOD_BIN" && key !== "PRISM_BLOOD_GPU",
    ),
  );
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    timeout: 180_000,
  });
}

describe("Blood GPU batch path", () => {
  it("is default-off and runs the CPU Blood fallback when not opted in", () => {
    const result = runCli(["--verify"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("opt-in");
  });

  it("matches Blood CPU and fixture expectations on every row when a GPU is present", () => {
    const status = gpuStatus();
    if (!status.ok) return;
    const result = runCli(["--gpu", "--verify", "--json"]);
    expect(result.status, result.stderr).toBe(0);
    const report = z
      .object({
        verify: z.array(
          z.object({
            family: z.string(),
            gpuVsBlood: z.string(),
            gpuVsFixture: z.string(),
            rows: z.number(),
          }),
        ),
      })
      .parse(JSON.parse(result.stdout));
    expect(report.verify.map((entry) => entry.family)).toEqual([
      "pool-score",
      "config-units",
      "fee-il",
    ]);
    for (const entry of report.verify) {
      expect(entry.rows, entry.family).toBeGreaterThan(0);
      expect(entry.gpuVsFixture, entry.family).toBe("match");
      expect(["match", "skipped"], entry.family).toContain(entry.gpuVsBlood);
    }
  });
});
