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
    const promo = promoInput([
      promoPosition({ positionId: "p1", realizedPnlUsd: 20 }),
      promoPosition({ positionId: "p2", realizedPnlUsd: -4 }),
    ]);
    expect(
      await evaluatePromotionReadinessPrimary(promo, DEFAULT_PROMOTION_THRESHOLDS, NOW, {
        worker: emptyWorker,
      }),
    ).toEqual(evaluatePromotionReadiness(promo, DEFAULT_PROMOTION_THRESHOLDS, NOW));

    const positions = lpPositions();
    expect(
      await buildReportLpScorePrimary(positions, NOW, [], {}, { worker: emptyWorker }),
    ).toEqual(buildReportLpScore(positions, NOW, [], {}));
  });
});
