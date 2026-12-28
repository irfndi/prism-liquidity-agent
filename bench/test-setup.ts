import fs from "fs";
import os from "os";
import path from "path";
import { z } from "zod";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";
import {
  BloodKernelWorker,
  setSharedBloodKernelWorkerForTest,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";

// Program-cycle tests do not stub GeckoTerminal OHLCV (they rely on the live
// request failing fast and the caller failing open). The shared keyless pacer
// would otherwise sleep 2.1s between those test requests and push a scan cycle
// past runProgramCycle's fallback timeout. Pacing tests set their own interval.
setGeckoRequestIntervalMsForTest(0);

// AX-PERF: tests previously appended every log line to the LIVE
// logs/audit-trail.jsonl (the polluted 41 MB trail in the dev checkout is
// mostly test fixtures) and paid live-path IO on every emit. Redirect the
// log sink to a per-process tmp dir for the whole suite. The logger
// resolves its path lazily on first emit, so this applies regardless of
// import order. Subprocess CLI tests inherit the env (harmless: their
// sandboxed HOME/assertions do not depend on the log location).
if (!process.env.PRISM_LOGS_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `prism-test-logs-${process.pid}-`));
  process.env.PRISM_LOGS_DIR = dir;
}

const volumeAuthArgsSchema = z.object({
  cases: z.array(
    z.object({
      name: z.string(),
      measured: z.boolean(),
      auth_milli: z.number(),
      floor_milli: z.number(),
    }),
  ),
});

const binUtilizationArgsSchema = z.object({
  cases: z.array(
    z.object({
      name: z.string(),
      bin_known: z.boolean(),
      active_count: z.number(),
      total_bins: z.number(),
      threshold_bps: z.number(),
    }),
  ),
});

/**
 * Test-only in-process kernel stub for the two primary families, so the unit
 * suite (which has no Blood toolchain/binary) still exercises production
 * callers with the frozen integer contract. Tests that assert fail-closed
 * behavior pass their own worker or an explicit PRISM_BLOOD_BIN path, which
 * bypasses this stub.
 */
class TestPrimaryBloodKernelWorker extends BloodKernelWorker {
  constructor() {
    super({ binary: null });
  }

  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    return Promise.resolve(
      items.map((item): BloodKernelBatchOutcome => {
        if (item.family === "volume-auth") {
          const args = volumeAuthArgsSchema.parse(item.args);
          return {
            family: item.family,
            ok: true,
            result: JSON.stringify(
              args.cases.map((c) => ({
                name: c.name,
                passes: c.measured && c.auth_milli >= c.floor_milli,
                fires: c.measured && c.auth_milli < c.floor_milli,
              })),
            ),
          };
        }
        if (item.family === "bin-utilization") {
          const args = binUtilizationArgsSchema.parse(item.args);
          return {
            family: item.family,
            ok: true,
            result: JSON.stringify(
              args.cases.map((c) => ({
                name: c.name,
                below:
                  c.bin_known &&
                  c.total_bins > 0 &&
                  c.active_count * 10_000 < c.threshold_bps * c.total_bins,
                above:
                  c.bin_known &&
                  c.total_bins > 0 &&
                  c.active_count * 10_000 > c.threshold_bps * c.total_bins,
              })),
            ),
          };
        }
        return {
          family: item.family,
          ok: false,
          error: { code: "unused", message: "unused" },
        };
      }),
    );
  }
}

if (!process.env.PRISM_TEST_DISABLE_BLOOD_STUB) {
  setSharedBloodKernelWorkerForTest(new TestPrimaryBloodKernelWorker());
}
