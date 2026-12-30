import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  BloodKernelWorker,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";
import {
  buildReportLpScore,
  buildReportLpScorePrimary,
  type LpScorePosition,
} from "../engine/lp-score.js";
import {
  DEFAULT_PROMOTION_THRESHOLDS,
  evaluatePromotionReadiness,
  evaluatePromotionReadinessPrimary,
  type PromotionClosedPosition,
  type PromotionReadinessInput,
} from "../engine/promotion-readiness.js";
import {
  deriveObservedEventLabels,
  deriveObservedEventLabelsPrimary,
  type SystemOneSnapshotPoint,
} from "../engine/systemone-calibration.js";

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
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-scoring-bin"),
};

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const NOW = Date.parse("2026-12-28T00:00:00.000Z");

function lpPosition(index: number, overrides: Partial<LpScorePosition> = {}): LpScorePosition {
  return {
    positionId: `pos-${index}`,
    poolAddress: `Pool${index % 3}`,
    depositedUsd: 100,
    cumulativeFeesClaimedUsd: 1,
    cumulativeRewardsClaimedUsd: 0,
    closedAt: NOW - (index % 4) * WEEK - DAY,
    openedAtMs: NOW - (index % 4) * WEEK - 2 * DAY,
    realizedPnlUsd: index % 3 === 0 ? -2 : index % 3 === 1 ? 3 : 0.001,
    ...overrides,
  };
}

function lpPositions(): readonly LpScorePosition[] {
  const positions: LpScorePosition[] = [];
  for (let index = 0; index < 12; index += 1) positions.push(lpPosition(index));
  // An incomplete row (unknown deposit) and a rent-unaccounted live row keep
  // the coverage guard exercised.
  positions.push(lpPosition(90, { depositedUsd: null }));
  positions.push(
    lpPosition(91, {
      positionPubKey: "LiveRentUnaccounted",
      closedAt: Date.parse("2026-12-20T00:00:00.000Z"),
      entryOverheadUsd: null,
    }),
  );
  return positions;
}

function promoPosition(
  overrides: Partial<PromotionClosedPosition> & { readonly positionId: string },
): PromotionClosedPosition {
  return {
    openedAt: NOW - 120 * DAY,
    closedAt: NOW - 20 * DAY + Number(overrides.positionId.replace(/\D/g, "")) * DAY,
    isLive: true,
    depositedUsd: 100,
    realizedPnlUsd: 5,
    auditStatus: "ok",
    economic: true,
    positionMode: "normal",
    ...overrides,
  };
}

function promoInput(positions: readonly PromotionClosedPosition[]): PromotionReadinessInput {
  return {
    sourceReadable: true,
    sourceReason: null,
    binaryVersion: "0.23.2",
    maxSupportedSchemaVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION,
    schema: {
      schemaVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      userVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      integrityOk: true,
      requiredTablesPresent: true,
      missingTables: [],
    },
    positions,
    auditCounts: { ok: positions.length, drift: 0, unpriced: 0, rentUnaccounted: 0 },
  };
}

describe("scoring Blood primary", () => {
  it("dispatches the LP-score diagnostic decisions with both flags off", async () => {
    const positions = lpPositions();
    const primary = await buildReportLpScorePrimary(
      positions,
      NOW,
      [],
      {},
      {
        env: FLAGS_OFF_ENV,
      },
    );
    const oracle = buildReportLpScore(positions, NOW, [], {});
    expect(primary).toEqual(oracle);
    expect(primary.sol.status).toBeDefined();
    expect(primary.usd.score).toBe(oracle.usd.score);
  });

  it("dispatches System One observed-event labels with both flags off", async () => {
    const cases: ReadonlyArray<readonly SystemOneSnapshotPoint[]> = [
      // TVL collapse → drain true.
      [
        {
          timestamp: 0,
          tvlUsd: 1_000,
          volume24hUsd: null,
          fees24hUsd: null,
          statsSource: "datapi",
        },
        { timestamp: 1, tvlUsd: 400, volume24hUsd: null, fees24hUsd: null, statsSource: "datapi" },
      ],
      // Wash burst and collapse → wash true.
      [
        { timestamp: 0, tvlUsd: 100, volume24hUsd: 600, fees24hUsd: 0, statsSource: "datapi" },
        { timestamp: 1, tvlUsd: 100, volume24hUsd: 100, fees24hUsd: 0, statsSource: "datapi" },
      ],
      // Fee spike and collapse → spike true.
      [
        { timestamp: 0, tvlUsd: 100, volume24hUsd: null, fees24hUsd: 2, statsSource: "datapi" },
        { timestamp: 1, tvlUsd: 100, volume24hUsd: null, fees24hUsd: 0.3, statsSource: "datapi" },
      ],
      // Quiet datapi window → clear (false) / unknown.
      [
        { timestamp: 0, tvlUsd: 1_000, volume24hUsd: 100, fees24hUsd: 0.1, statsSource: "datapi" },
        { timestamp: 1, tvlUsd: 1_000, volume24hUsd: 100, fees24hUsd: 0.1, statsSource: "datapi" },
      ],
      // Single measured point after an unmeasured one → unknown for wash/spike.
      [
        {
          timestamp: 0,
          tvlUsd: 100,
          volume24hUsd: 500,
          fees24hUsd: 1,
          statsSource: "geckoterminal",
        },
        { timestamp: 1, tvlUsd: 100, volume24hUsd: 100, fees24hUsd: null, statsSource: "datapi" },
      ],
    ];
    for (const snapshots of cases) {
      const input = { openedAt: 0, closedAt: 10, snapshots };
      expect(await deriveObservedEventLabelsPrimary(input, { env: FLAGS_OFF_ENV })).toEqual(
        deriveObservedEventLabels(input),
      );
    }
  });

  it("dispatches promotion-readiness threshold checks with both flags off", async () => {
    const input = promoInput([
      promoPosition({ positionId: "p1", realizedPnlUsd: 20 }),
      promoPosition({ positionId: "p2", realizedPnlUsd: -4 }),
      promoPosition({ positionId: "p3", realizedPnlUsd: 12 }),
    ]);
    expect(
      await evaluatePromotionReadinessPrimary(input, DEFAULT_PROMOTION_THRESHOLDS, NOW, {
        env: FLAGS_OFF_ENV,
      }),
    ).toEqual(evaluatePromotionReadiness(input, DEFAULT_PROMOTION_THRESHOLDS, NOW));
  });

  it("falls back to the retained TypeScript oracles when the kernel is unavailable", async () => {
    const positions = lpPositions();
    expect(
      await buildReportLpScorePrimary(positions, NOW, [], {}, { env: MISSING_BIN_ENV }),
    ).toEqual(buildReportLpScore(positions, NOW, [], {}));

    const labelInput = {
      openedAt: 0,
      closedAt: 10,
      snapshots: [
        { timestamp: 0, tvlUsd: 1_000, volume24hUsd: 600, fees24hUsd: null, statsSource: "datapi" },
        { timestamp: 1, tvlUsd: 400, volume24hUsd: 100, fees24hUsd: null, statsSource: "datapi" },
      ],
    };
    expect(await deriveObservedEventLabelsPrimary(labelInput, { env: MISSING_BIN_ENV })).toEqual(
      deriveObservedEventLabels(labelInput),
    );

    const promo = promoInput([
      promoPosition({ positionId: "p1", realizedPnlUsd: 20 }),
      promoPosition({ positionId: "p2", realizedPnlUsd: -4 }),
    ]);
    expect(
      await evaluatePromotionReadinessPrimary(promo, DEFAULT_PROMOTION_THRESHOLDS, NOW, {
        env: MISSING_BIN_ENV,
      }),
    ).toEqual(evaluatePromotionReadiness(promo, DEFAULT_PROMOTION_THRESHOLDS, NOW));
  });

  it("falls back to the oracles on a malformed kernel result", async () => {
    const emptyWorker = new ScriptedWorker(() => [{ family: "scoring", ok: true, result: "[]" }]);
    const labelInput = {
      openedAt: 0,
      closedAt: 10,
      snapshots: [
        {
          timestamp: 0,
          tvlUsd: 1_000,
          volume24hUsd: null,
          fees24hUsd: null,
          statsSource: "datapi",
        },
        { timestamp: 1, tvlUsd: 400, volume24hUsd: null, fees24hUsd: null, statsSource: "datapi" },
      ],
    };
    expect(await deriveObservedEventLabelsPrimary(labelInput, { worker: emptyWorker })).toEqual(
      deriveObservedEventLabels(labelInput),
    );

    const positions = lpPositions();
    expect(
      await buildReportLpScorePrimary(positions, NOW, [], {}, { worker: emptyWorker }),
    ).toEqual(buildReportLpScore(positions, NOW, [], {}));
  });
});
