import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  attributionEnterIndexBatch,
  classifyLedgerRowsKernel,
  holdBucketBatch,
  winStreakKernel,
} from "../engine/blood-analytics-kernels.js";
import {
  BloodKernelWorker,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";
import { buildHoldBucketReportKernelPrimary } from "../engine/hold-buckets.js";

class ScriptedWorker extends BloodKernelWorker {
  constructor(
    private readonly responder: (
      items: readonly BloodKernelBatchItem[],
    ) => BloodKernelBatchOutcome[],
  ) {
    super({ binary: null });
  }

  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    return Promise.resolve(this.responder(items));
  }
}

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-analytics-bin"),
};

describe("analytics Blood primary", () => {
  it("dispatches with both flags off and returns the integer decisions", async () => {
    expect(
      await holdBucketBatch([0, 3_600_000, 21_600_000, 172_800_000, null, -1, Number.NaN], {
        env: FLAGS_OFF_ENV,
      }),
    ).toEqual(["<1h", "1-6h", "6-48h", ">48h", "unknown", "unknown", "unknown"]);

    const classifications = await classifyLedgerRowsKernel(
      [
        { depositedUsd: 10, realizedPnlUsd: 1.5 },
        { emptyReap: true, depositedUsd: 10, realizedPnlUsd: 1.5 },
        { provenanceKind: "tx_history_backfill", depositedUsd: 0, realizedPnlUsd: null },
        { entryFillVerified: false, depositedUsd: 0, realizedPnlUsd: null },
        { depositedUsd: 0, realizedPnlUsd: null },
      ],
      { env: FLAGS_OFF_ENV },
    );
    expect(classifications.map((c) => (c.economic ? "economic" : c.quarantineReason))).toEqual([
      "economic",
      "empty_reap",
      "tx_history_backfill",
      "zero_fill_unverified",
      "zero_deposit",
    ]);

    const picks = await attributionEnterIndexBatch(
      [
        {
          tsDesc: [1_700_000_000_000, 1_699_999_999_000],
          openedAtMs: 1_700_000_001_000,
          lookbackMs: 6 * 3_600_000,
          skewMs: 60_000,
        },
        {
          tsDesc: [1_000],
          openedAtMs: 1_000_000,
          lookbackMs: 1_000,
          skewMs: 60_000,
        },
      ],
      { env: FLAGS_OFF_ENV },
    );
    expect(picks).toEqual([0, -1]);

    expect(
      await winStreakKernel([true, true, false, true, true, true], { env: FLAGS_OFF_ENV }),
    ).toEqual({ maxWinStreak: 3, currentWinStreak: 3 });
  });

  it("falls back to the retained TypeScript oracle when the kernel is unavailable", async () => {
    await expect(holdBucketBatch([3_600_000], { env: MISSING_BIN_ENV })).rejects.toThrow(
      /analytics kernel unavailable/,
    );
    await expect(
      classifyLedgerRowsKernel([{ emptyReap: true }], { env: MISSING_BIN_ENV }),
    ).rejects.toThrow(/analytics kernel unavailable/);
    await expect(
      attributionEnterIndexBatch(
        [{ tsDesc: [1_000], openedAtMs: 1_000, lookbackMs: 1_000, skewMs: 0 }],
        { env: MISSING_BIN_ENV },
      ),
    ).rejects.toThrow(/analytics kernel unavailable/);
    await expect(winStreakKernel([true, true], { env: MISSING_BIN_ENV })).rejects.toThrow(
      /analytics kernel unavailable/,
    );
    const report = await buildHoldBucketReportKernelPrimary(
      [
        {
          openedAtMs: 0,
          closedAtMs: 3_600_000,
          realizedPnlUsd: 1,
          positionMode: null,
          exitReason: null,
        },
      ],
      { env: MISSING_BIN_ENV },
    );
    expect(report.rows[0]?.bucket).toBe("1-6h");
  });

  it("rejects incomplete or out-of-domain kernel results instead of inventing report values", async () => {
    const emptyWorker = new ScriptedWorker(() => [{ family: "analytics", ok: true, result: "[]" }]);
    await expect(
      classifyLedgerRowsKernel([{ emptyReap: true }], { worker: emptyWorker }),
    ).rejects.toThrow(/omitted the verdict for ledger_classify\|ledger-0/);

    const missingFieldsWorker = new ScriptedWorker(() => [
      {
        family: "analytics",
        ok: true,
        result: JSON.stringify([{ family: "win_streak", name: "streak-0", maxWinStreak: 0 }]),
      },
    ]);
    await expect(winStreakKernel([true, true], { worker: missingFieldsWorker })).rejects.toThrow(
      /analytics kernel unavailable/,
    );

    const outOfDomainWorker = new ScriptedWorker(() => [
      {
        family: "analytics",
        ok: true,
        result: JSON.stringify([{ family: "ledger_classify", name: "ledger-0", code: 99 }]),
      },
    ]);
    await expect(
      classifyLedgerRowsKernel([{ emptyReap: true }], { worker: outOfDomainWorker }),
    ).rejects.toThrow(/analytics kernel unavailable/);
  });

  it("keeps out-of-domain operands on the fail-safe values without dispatch", async () => {
    expect(
      await attributionEnterIndexBatch(
        [{ tsDesc: [1.5], openedAtMs: 1_000, lookbackMs: 1_000, skewMs: 0 }],
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual([-1]);
    expect(
      await attributionEnterIndexBatch(
        [{ tsDesc: [1_000], openedAtMs: Number.NaN, lookbackMs: 1_000, skewMs: 0 }],
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual([-1]);
  });
});
