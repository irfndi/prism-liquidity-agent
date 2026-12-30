import { afterEach, describe, expect, it, vi } from "vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import { z } from "zod";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import {
  clearConfigWarnings,
  configWarnings,
  ConfigLive,
  ConfigService,
  reloadConfigSnapshotStrict,
} from "../engine/config-service.js";
import { parseTier0TomlText } from "../engine/config/tier0.js";
import { TIER2_RESEARCH_ENV_KEYS } from "../engine/config/tiers.js";
import { RESEARCH_FLAG_REGISTRY } from "../engine/config/research-registry.js";
import {
  BloodKernelWorker,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";
import { createDatabase } from "../engine/db.js";
import { DbLive, readDlmmProPaperBookReadOnly } from "../engine/db-service.js";
import { createPaperStore } from "../engine/db/paper.js";
import { logger } from "../engine/cycle/cycle-support.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import { createUniversePaperLaneHelpers } from "../engine/cycle/universe-paper-lanes.js";
import {
  dlmmProPaperConfigFrom,
  evaluateDlmmProPaperLane,
  type DlmmProPaperConfig,
} from "../engine/dlmm-pro-paper-service.js";
import type { FeeSchedule } from "../engine/pool-kind.js";
import type { DlmmProMarketApi, DlmmProPoolObservation } from "../engine/services.js";
import { DbService } from "../engine/services.js";
import type { DlmmProPaperPositionRecord } from "../engine/types.js";
import { evaluateClmmPaperExit, type ClmmPaperConfig } from "../engine/venues/clmm-paper-kernel.js";
import { defaultAppConfig, asOwner } from "./helpers.js";

const OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
const POOL = "DlmmProCooldownPool111111111111111111111111";
const OTHER_POOL = "DlmmProOtherPool111111111111111111111111111";
const MINT_X = "CooldownMintX11111111111111111111111111111";
const MINT_Y = "CooldownMintY11111111111111111111111111111";
const FIXED_SCHEDULE: FeeSchedule = { mode: "fixed", cliffFeePct: 1, floorFeePct: 1 };
const HOLD_HORIZON_MS = 12 * 3_600_000;
const HOUR_MS = 3_600_000;

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearConfigWarnings();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mkdtemp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const docSchema = z.object({
  dlmm_pro_candidates: z.array(z.object({ name: z.string() })).default([]),
  dlmm_pro_max_holds: z.array(z.object({ name: z.string() })).default([]),
});

/**
 * Deterministic Blood worker stub: admits every candidate and reports max-hold
 * not due, so these lane tests do not depend on real Blood worker startup
 * latency under load.
 */
class AdmittingWorker extends BloodKernelWorker {
  constructor() {
    super({ binary: null });
  }

  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    return Promise.resolve(
      items.map((item): BloodKernelBatchOutcome => {
        const doc = docSchema.parse(item.args);
        if (doc.dlmm_pro_candidates.length > 0) {
          return {
            family: item.family,
            ok: true,
            result: JSON.stringify(
              doc.dlmm_pro_candidates.map((candidate) => ({
                family: "dlmm_pro_candidates",
                name: candidate.name,
                verdict: true,
              })),
            ),
          };
        }
        if (doc.dlmm_pro_max_holds.length > 0) {
          return {
            family: item.family,
            ok: true,
            result: JSON.stringify(
              doc.dlmm_pro_max_holds.map((maxHold) => ({
                family: "dlmm_pro_max_hold",
                name: maxHold.name,
                verdict: false,
              })),
            ),
          };
        }
        return {
          family: item.family,
          ok: false,
          error: { code: "unknown_family", message: "unexpected empty document" },
        };
      }),
    );
  }
}

function evaluateLane(input: Parameters<typeof evaluateDlmmProPaperLane>[0]) {
  return evaluateDlmmProPaperLane(input, { worker: new AdmittingWorker() });
}

function observation(overrides: Partial<DlmmProPoolObservation> = {}): DlmmProPoolObservation {
  return {
    protocol: "dlmm-pro",
    venue: "meteora-dlmm-pro",
    poolAddress: POOL,
    pairName: "SOL/USDC",
    tokenX: { mint: MINT_X, symbol: "SOL", decimals: 9 },
    tokenY: { mint: MINT_Y, symbol: "USDC", decimals: 6 },
    priceNative: 1_000,
    currentTick: 0,
    tickSpacing: 4,
    spacingBps: 4,
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    feeSchedule: FIXED_SCHEDULE,
    activationTimeMs: OBSERVED_AT - 96 * HOUR_MS,
    isActive: true,
    circuitBreakerTripped: false,
    actionsDisabled: false,
    poolEnterEligibility: { eligible: true, reasons: [] },
    supportsNativeLimitOrders: true,
    feePctNow: 1,
    expectedAverageFeePct: 1,
    expectedFeeAprPct: (1_000 * 365 * 100) / 500_000,
    expectedFees24hUsd: 1_000,
    tokenXPriceUsd: 100,
    tokenYPriceUsd: 1,
    poolCreatedAtMs: OBSERVED_AT - 96 * HOUR_MS,
    poolAgeHours: 96,
    observedAt: OBSERVED_AT,
    holdHorizonMs: HOLD_HORIZON_MS,
    statsSource: "dlmm-pro-api",
    warnings: [],
    ...overrides,
  };
}

function paperConfig(overrides: Partial<DlmmProPaperConfig> = {}): DlmmProPaperConfig {
  return {
    portfolioUsd: 1_000,
    entrySizeUsd: 100,
    maxOpenPositions: 3,
    refreshIntervalMs: 60_000,
    minTvlUsd: 20_000,
    minFeeAprPct: 50,
    minPoolAgeHours: 24,
    rangeHalfWidthPct: 0.15,
    takeProfitPct: 0.1,
    stopLossPct: 0.15,
    maxHoldMs: 12 * HOUR_MS,
    holdHorizonMs: HOLD_HORIZON_MS,
    ...overrides,
  };
}

function makePosition(
  overrides: Partial<DlmmProPaperPositionRecord> = {},
): DlmmProPaperPositionRecord {
  return {
    positionId: "dlmm-pro-paper-position-1",
    poolAddress: POOL,
    venue: "meteora-dlmm-pro",
    pairName: "SOL/USDC",
    tokenXMint: MINT_X,
    tokenXSymbol: "SOL",
    tokenXDecimals: 9,
    tokenYMint: MINT_Y,
    tokenYSymbol: "USDC",
    tokenYDecimals: 6,
    entryPriceNative: 1_000,
    entryQuotePriceUsd: 1,
    entryTick: 0,
    lowerTick: -1_628,
    upperTick: 1_400,
    tickSpacing: 4,
    lowerPrice: 850,
    upperPrice: 1_150,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: 73,
    entryTvlUsd: 500_000,
    entryFeeRatePpm: 10_000,
    entryPoolAgeHours: 96,
    openedAt: OBSERVED_AT - 60_000,
    lastAccruedAt: OBSERVED_AT - 60_000,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    peakEquityUsd: null,
    ...overrides,
  };
}

let closedPositionSequence = 0;

function closedPosition(
  overrides: Partial<DlmmProPaperPositionRecord> = {},
): DlmmProPaperPositionRecord {
  closedPositionSequence += 1;
  return makePosition({
    positionId: `closed-${closedPositionSequence}`,
    closedAt: OBSERVED_AT - 60_000,
    closeReason: "stop-loss",
    realizedPnlUsd: -5,
    currentValueUsd: 80,
    ...overrides,
  });
}

/** Entry-price mark with zero fee accrual (deterministic mark for peak/exit checks). */
function markObservation(overrides: Partial<DlmmProPoolObservation> = {}): DlmmProPoolObservation {
  return observation({ volume24hUsd: 0, fees24hUsd: 0, ...overrides });
}

function exitConfig(overrides: Partial<ClmmPaperConfig> = {}): ClmmPaperConfig {
  return {
    portfolioUsd: 1_000,
    entrySizeUsd: 100,
    maxOpenPositions: 3,
    refreshIntervalMs: 60_000,
    minTvlUsd: 20_000,
    minFeeAprPct: 50,
    minPoolAgeHours: 24,
    rangeHalfWidthPct: 0.15,
    takeProfitPct: 0.5,
    stopLossPct: 0.15,
    maxHoldMs: 12 * HOUR_MS,
    trailingTpActivationPct: 0.05,
    trailingTpDropPct: 0.02,
    ...overrides,
  };
}

async function loadConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

async function loadStrictConfig(env: Record<string, string | undefined>) {
  return Effect.runPromise(
    reloadConfigSnapshotStrict(env).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
      ),
    ),
  );
}

function columnNames(db: Database, table: string): string[] {
  // SAFETY: PRAGMA table_info returns one row per column with a string name field.
  return (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

describe("DLMM Pro paper per-pool loss cooldown", () => {
  it("is off by default: a recent losing close never blocks admission", async () => {
    const changes = await evaluateLane({
      now: OBSERVED_AT,
      config: paperConfig(),
      positions: [closedPosition()],
      observations: [observation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.openedPositions).toHaveLength(1);
    expect(changes.admissionSkips).toEqual([]);
  });

  it("blocks re-entry inside the cooldown after a loss and allows it once elapsed", async () => {
    const loss = closedPosition({
      positionId: "loss-1",
      closedAt: OBSERVED_AT - 60_000,
      closeReason: "stop-loss",
      realizedPnlUsd: -5,
    });
    const blocked = await evaluateLane({
      now: OBSERVED_AT,
      config: paperConfig({ lossCooldownMs: HOUR_MS }),
      positions: [loss],
      observations: [observation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(blocked.openedPositions).toEqual([]);
    expect(blocked.admissionSkips).toEqual([{ poolAddress: POOL, reason: "loss-cooldown" }]);

    // Exact boundary: now - closedAt === lossCooldownMs is allowed.
    const boundary = await evaluateLane({
      now: loss.closedAt! + HOUR_MS,
      config: paperConfig({ lossCooldownMs: HOUR_MS }),
      positions: [loss],
      observations: [observation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(boundary.openedPositions).toHaveLength(1);
    expect(boundary.admissionSkips).toEqual([]);

    const expired = await evaluateLane({
      now: loss.closedAt! + HOUR_MS + 1,
      config: paperConfig({ lossCooldownMs: HOUR_MS }),
      positions: [loss],
      observations: [observation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(expired.openedPositions).toHaveLength(1);
  });

  it("treats negative realized PnL, stop-loss closes, and unpriced closes as losses (fail-closed)", async () => {
    for (const loss of [
      closedPosition({ closeReason: "timebox", realizedPnlUsd: -0.01 }),
      closedPosition({ closeReason: "stop-loss", realizedPnlUsd: 5 }),
      closedPosition({ closeReason: "timebox", realizedPnlUsd: null }),
      closedPosition({ closeReason: "take-profit", realizedPnlUsd: null }),
      closedPosition({ closeReason: "timebox", realizedPnlUsd: Number.NaN }),
    ]) {
      const changes = await evaluateLane({
        now: OBSERVED_AT,
        config: paperConfig({ lossCooldownMs: HOUR_MS }),
        positions: [loss],
        observations: [observation()],
        makePositionId: (pool) => `paper-${pool}`,
      });
      expect(changes.openedPositions, JSON.stringify(loss)).toEqual([]);
      expect(changes.admissionSkips).toEqual([{ poolAddress: POOL, reason: "loss-cooldown" }]);
    }
  });

  it("allows immediate re-entry after a profitable or flat priced close", async () => {
    for (const win of [
      closedPosition({ closeReason: "take-profit", realizedPnlUsd: 4.5 }),
      closedPosition({ closeReason: "timebox", realizedPnlUsd: 0 }),
    ]) {
      const changes = await evaluateLane({
        now: OBSERVED_AT,
        config: paperConfig({ lossCooldownMs: HOUR_MS }),
        positions: [win],
        observations: [observation()],
        makePositionId: (pool) => `paper-${pool}`,
      });
      expect(changes.openedPositions).toHaveLength(1);
      expect(changes.admissionSkips).toEqual([]);
    }
  });

  it("uses the latest finite closedAt and fails closed on a timestamp tie with any loss", async () => {
    const olderLoss = closedPosition({
      positionId: "older-loss",
      closedAt: OBSERVED_AT - 2 * HOUR_MS,
      closeReason: "stop-loss",
      realizedPnlUsd: -8,
    });
    const newerWin = closedPosition({
      positionId: "newer-win",
      closedAt: OBSERVED_AT - 30_000,
      closeReason: "take-profit",
      realizedPnlUsd: 3,
    });
    const latestWin = await evaluateLane({
      now: OBSERVED_AT,
      config: paperConfig({ lossCooldownMs: HOUR_MS }),
      positions: [olderLoss, newerWin],
      observations: [observation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(latestWin.openedPositions).toHaveLength(1);

    const newerLoss = closedPosition({
      positionId: "newer-loss",
      closedAt: OBSERVED_AT - 30_000,
      closeReason: "timebox",
      realizedPnlUsd: -1,
    });
    const latestLoss = await evaluateLane({
      now: OBSERVED_AT,
      config: paperConfig({ lossCooldownMs: HOUR_MS }),
      positions: [newerWin, newerLoss],
      observations: [observation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(latestLoss.openedPositions).toEqual([]);
    expect(latestLoss.admissionSkips).toEqual([{ poolAddress: POOL, reason: "loss-cooldown" }]);

    // Equal latest closedAt: one win + one loss must fail closed.
    const tiedLoss = closedPosition({
      positionId: "tied-loss",
      closedAt: newerWin.closedAt,
      closeReason: "timebox",
      realizedPnlUsd: -2,
    });
    const tie = await evaluateLane({
      now: OBSERVED_AT,
      config: paperConfig({ lossCooldownMs: HOUR_MS }),
      positions: [newerWin, tiedLoss],
      observations: [observation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(tie.openedPositions).toEqual([]);
    expect(tie.admissionSkips).toEqual([{ poolAddress: POOL, reason: "loss-cooldown" }]);
  });

  it("blocks only the losing pool and never blocks a different pool", async () => {
    const changes = await evaluateLane({
      now: OBSERVED_AT,
      config: paperConfig({ lossCooldownMs: HOUR_MS, maxOpenPositions: 2 }),
      positions: [closedPosition()],
      observations: [observation(), observation({ poolAddress: OTHER_POOL })],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.openedPositions.map((position) => position.poolAddress)).toEqual([OTHER_POOL]);
    expect(changes.admissionSkips).toEqual([{ poolAddress: POOL, reason: "loss-cooldown" }]);
  });

  it("loads closed loss rows from SQLite into the cooldown gate through the cycle config mapping", async () => {
    const dir = mkdtemp("prism-paper-cooldown-db-");
    const dbPath = path.join(dir, "paper.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveDlmmProPaperPosition(
          closedPosition({
            positionId: "db-loss",
            closedAt: OBSERVED_AT - 60_000,
            closeReason: "stop-loss",
            realizedPnlUsd: -5,
          }),
        );
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    const rows = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        return yield* db.getDlmmProPaperPositions();
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.closedAt).toBe(OBSERVED_AT - 60_000);
    const config = dlmmProPaperConfigFrom(
      defaultAppConfig({ dlmmProPaperLossCooldownMs: HOUR_MS }),
      60_000,
    );
    const changes = await evaluateLane({
      now: OBSERVED_AT,
      config,
      positions: rows,
      observations: [observation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(changes.openedPositions).toEqual([]);
    expect(changes.admissionSkips).toEqual([{ poolAddress: POOL, reason: "loss-cooldown" }]);
  });

  it("refreshDlmmProPaperLane logs the loss-cooldown admission skip when no rows are saved", async () => {
    const dir = mkdtemp("prism-paper-cooldown-refresh-");
    const dbPath = path.join(dir, "paper.db");
    const sqlite = createDatabase(dbPath);
    try {
      const store = createPaperStore(sqlite);
      await Effect.runPromise(
        store.saveDlmmProPaperPosition(
          closedPosition({
            positionId: "refresh-loss",
            closedAt: OBSERVED_AT - 60_000,
            closeReason: "stop-loss",
            realizedPnlUsd: -5,
          }),
        ),
      );
      const market: DlmmProMarketApi = {
        getPool: () => Effect.succeed(null),
        getTopPools: () => Effect.succeed([observation()]),
      };
      const rt = asOwner<LiveProgramRuntime>({
        config: defaultAppConfig({
          dlmmProPaperLossCooldownMs: HOUR_MS,
          dlmmProPaperTopK: 5,
        }),
        db: store,
        dlmmProMarketOption: Option.some(market),
      });
      const helpers = createUniversePaperLaneHelpers(rt);
      Object.assign(rt, helpers);
      const infoSpy = vi.spyOn(logger, "info");

      await Effect.runPromise(helpers.refreshDlmmProPaperLane(OBSERVED_AT, 60_000));

      const rows = await Effect.runPromise(store.getDlmmProPaperPositions());
      expect(rows).toHaveLength(1);
      expect(rows.filter((row) => row.closedAt === null)).toEqual([]);
      expect(infoSpy).toHaveBeenCalledWith(
        "DLMM Pro paper",
        expect.objectContaining({
          opened: [],
          closed: [],
          admissionSkips: [{ pool: POOL, reason: "loss-cooldown" }],
        }),
      );
    } finally {
      sqlite.close();
    }
  });

  it("maps DLMM_PRO_PAPER_LOSS_COOLDOWN_MS through dlmmProPaperConfigFrom", () => {
    const config = dlmmProPaperConfigFrom(
      defaultAppConfig({ dlmmProPaperLossCooldownMs: 2 * HOUR_MS }),
      60_000,
    );
    expect(config.lossCooldownMs).toBe(2 * HOUR_MS);
  });
});

describe("shared CLMM paper trailing take-profit", () => {
  it("stays off when trailing config is absent or zero (legacy exit behavior)", () => {
    const peaked = makePosition({ peakEquityUsd: 110, currentValueUsd: 100 });
    const legacyConfig: ClmmPaperConfig = {
      portfolioUsd: 1_000,
      entrySizeUsd: 100,
      maxOpenPositions: 3,
      refreshIntervalMs: 60_000,
      minTvlUsd: 20_000,
      minFeeAprPct: 50,
      minPoolAgeHours: 24,
      rangeHalfWidthPct: 0.15,
      takeProfitPct: 0.5,
      stopLossPct: 0.15,
      maxHoldMs: 12 * HOUR_MS,
    };
    for (const config of [
      legacyConfig,
      exitConfig({ trailingTpActivationPct: 0, trailingTpDropPct: 0 }),
    ]) {
      expect(evaluateClmmPaperExit(peaked, OBSERVED_AT, config, 0)).toBeNull();
    }
  });

  it("arms at activation, holds while pullback is below drop, and exits once pullback reaches drop", () => {
    const config = exitConfig({ trailingTpActivationPct: 0.05, trailingTpDropPct: 0.02 });
    const peak = 110;
    // Not armed yet: peak gain 4% < 5%.
    expect(
      evaluateClmmPaperExit(
        makePosition({ peakEquityUsd: 104, currentValueUsd: 100 }),
        OBSERVED_AT,
        config,
        0,
      ),
    ).toBeNull();
    // Armed at peak 10%; pullback 1% < 2% → hold.
    expect(
      evaluateClmmPaperExit(
        makePosition({ peakEquityUsd: peak, currentValueUsd: 109 }),
        OBSERVED_AT,
        config,
        0,
      ),
    ).toBeNull();
    // Pullback 2.1% >= 2% → trailing exit.
    const exit = evaluateClmmPaperExit(
      makePosition({ peakEquityUsd: peak, currentValueUsd: 107.9 }),
      OBSERVED_AT,
      config,
      0,
    );
    expect(exit?.reason).toBe("trailing-take-profit");
    expect(exit?.realizedPnlUsd).toBeGreaterThan(0);
  });

  it("triggers even when the pullback crosses from peak gain straight to a small loss", () => {
    const exit = evaluateClmmPaperExit(
      makePosition({ peakEquityUsd: 110, currentValueUsd: 99 }),
      OBSERVED_AT,
      exitConfig({ trailingTpActivationPct: 0.05, trailingTpDropPct: 0.02 }),
      0,
    );
    expect(exit?.reason).toBe("trailing-take-profit");
  });

  it("always yields to stop-loss and fixed take-profit", () => {
    const config = exitConfig({
      takeProfitPct: 0.1,
      stopLossPct: 0.15,
      trailingTpActivationPct: 0.05,
      trailingTpDropPct: 0.02,
    });
    // Peak 10%, current -20%: stop-loss is sovereign over trailing TP.
    expect(
      evaluateClmmPaperExit(
        makePosition({ peakEquityUsd: 110, currentValueUsd: 80 }),
        OBSERVED_AT,
        config,
        0,
      )?.reason,
    ).toBe("stop-loss");
    // Peak 30%, current +12% (take-profit threshold): fixed target wins.
    expect(
      evaluateClmmPaperExit(
        makePosition({ peakEquityUsd: 130, currentValueUsd: 112 }),
        OBSERVED_AT,
        config,
        0,
      )?.reason,
    ).toBe("take-profit");
  });

  it("takes precedence over the timebox but leaves timebox intact when trailing is off", () => {
    const overdue = makePosition({
      peakEquityUsd: 110,
      currentValueUsd: 100,
      openedAt: OBSERVED_AT - 13 * HOUR_MS,
    });
    expect(
      evaluateClmmPaperExit(
        overdue,
        OBSERVED_AT,
        exitConfig({ trailingTpActivationPct: 0.05, trailingTpDropPct: 0.02 }),
        0,
      )?.reason,
    ).toBe("trailing-take-profit");
    expect(
      evaluateClmmPaperExit(
        overdue,
        OBSERVED_AT,
        exitConfig({ trailingTpActivationPct: 0, trailingTpDropPct: 0 }),
        0,
      )?.reason,
    ).toBe("timebox");
  });

  it("subtracts entry overhead from the trailing equity basis", () => {
    const config = exitConfig({ trailingTpActivationPct: 0.05, trailingTpDropPct: 0.002 });
    const position = makePosition({ peakEquityUsd: 105, currentValueUsd: 105 });
    // Without overhead current gain == peak gain (no pullback).
    expect(evaluateClmmPaperExit(position, OBSERVED_AT, config, 0)).toBeNull();
    // With $0.30 overhead current equity is $104.70 → 0.3% pullback >= 0.2%.
    expect(evaluateClmmPaperExit(position, OBSERVED_AT, config, 0.3)?.reason).toBe(
      "trailing-take-profit",
    );
  });

  it("stays inert for misconfigured trailing bands (fail-closed)", () => {
    const position = makePosition({ peakEquityUsd: 110, currentValueUsd: 100 });
    for (const [activation, drop] of [
      [0.05, 0.05],
      [0.05, 0.06],
      [1, 0.1],
      [0.05, 1],
      [0.05, 0],
      [0, 0.02],
      [Number.NaN, 0.02],
      [0.05, Number.NaN],
      [-0.05, 0.02],
      [0.05, -0.02],
    ] as const) {
      const exit = evaluateClmmPaperExit(
        position,
        OBSERVED_AT,
        exitConfig({ trailingTpActivationPct: activation, trailingTpDropPct: drop }),
        0,
      );
      expect(exit, `activation=${activation} drop=${drop}`).toBeNull();
    }
  });

  it("tracks the peak monotonically in the lane and persists it on closed rows", async () => {
    const config = paperConfig({
      takeProfitPct: 0.5,
      stopLossPct: 0.5,
      trailingTpActivationPct: 0.2,
      trailingTpDropPct: 0.15,
    });
    // At the entry price the mark is exactly the deposit; with $0.30 overhead
    // the first peak floors at the deposited basis (100).
    const first = await evaluateLane({
      now: OBSERVED_AT,
      config,
      positions: [makePosition({ peakEquityUsd: null })],
      observations: [markObservation()],
    });
    expect(first.activeUpdates).toHaveLength(1);
    expect(first.activeUpdates[0]?.peakEquityUsd).toBe(100);

    // Fees raise net equity to 109.7 → peak advances.
    const second = await evaluateLane({
      now: OBSERVED_AT + 60_000,
      config,
      positions: [{ ...first.activeUpdates[0]!, cumulativeFeesUsd: 10 }],
      observations: [markObservation()],
    });
    expect(second.activeUpdates).toHaveLength(1);
    expect(second.activeUpdates[0]?.peakEquityUsd).toBeCloseTo(109.7, 8);

    // A price drop keeps the previous peak (monotonic) while pullback < 15%.
    const third = await evaluateLane({
      now: OBSERVED_AT + 120_000,
      config,
      positions: [{ ...second.activeUpdates[0]!, cumulativeFeesUsd: 10 }],
      observations: [markObservation({ priceNative: 950 })],
    });
    expect(third.activeUpdates).toHaveLength(1);
    expect(third.activeUpdates[0]?.peakEquityUsd).toBeCloseTo(109.7, 8);

    // A persisted peak from a previous run drives a trailing exit on the next mark.
    const persistedPeak = await evaluateLane({
      now: OBSERVED_AT + 180_000,
      config: paperConfig({
        takeProfitPct: 0.5,
        stopLossPct: 0.15,
        trailingTpActivationPct: 0.05,
        trailingTpDropPct: 0.02,
      }),
      positions: [makePosition({ peakEquityUsd: 110, currentValueUsd: 100 })],
      observations: [markObservation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(persistedPeak.closed).toHaveLength(1);
    expect(persistedPeak.closed[0]?.reason).toBe("trailing-take-profit");
    expect(persistedPeak.closedPositions[0]?.closeReason).toBe("trailing-take-profit");
    expect(persistedPeak.closedPositions[0]?.peakEquityUsd).toBe(110);
    expect(persistedPeak.openedPositions).toEqual([]);
  });

  it("maps the trailing TP config fields through dlmmProPaperConfigFrom", () => {
    const config = dlmmProPaperConfigFrom(
      defaultAppConfig({
        dlmmProPaperTrailingTpActivationPct: 0.05,
        dlmmProPaperTrailingTpDropPct: 0.02,
      }),
      60_000,
    );
    expect(config.trailingTpActivationPct).toBe(0.05);
    expect(config.trailingTpDropPct).toBe(0.02);
  });
});

describe("paper peak equity persistence and migration v66", () => {
  it("round-trips peakEquityUsd through SQLite and the read-only reader", async () => {
    const dir = mkdtemp("prism-paper-peak-");
    const dbPath = path.join(dir, "paper.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveDlmmProPaperPosition(
          makePosition({ positionId: "peak-row", peakEquityUsd: 112.5 }),
        );
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    const rows = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        return yield* db.getDlmmProPaperPositions();
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    expect(rows.find((row) => row.positionId === "peak-row")?.peakEquityUsd).toBe(112.5);
    expect(readDlmmProPaperBookReadOnly(dbPath)[0]?.peakEquityUsd).toBe(112.5);
  });

  it("adds the nullable peak_equity_usd column to all three paper tables (fresh + legacy v65)", () => {
    const fresh = createDatabase(":memory:");
    try {
      for (const table of [
        "raydium_paper_positions",
        "orca_paper_positions",
        "dlmm_pro_paper_positions",
      ]) {
        expect(columnNames(fresh, table)).toContain("peak_equity_usd");
      }
      expect(fresh.query("SELECT name FROM _migrations WHERE version = 66").get()).toEqual({
        name: "paper_positions_peak_equity_usd",
      });
    } finally {
      fresh.close();
    }

    const dir = mkdtemp("prism-paper-v66-");
    const dbPath = path.join(dir, "legacy.db");
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
      INSERT INTO _migrations VALUES (65, 'position_events_enter_fee_index', 1);
      CREATE TABLE raydium_paper_positions (position_id TEXT PRIMARY KEY);
      CREATE TABLE orca_paper_positions (position_id TEXT PRIMARY KEY);
      CREATE TABLE dlmm_pro_paper_positions (position_id TEXT PRIMARY KEY);
    `);
    legacy.close();
    const upgraded = createDatabase(dbPath);
    try {
      for (const table of [
        "raydium_paper_positions",
        "orca_paper_positions",
        "dlmm_pro_paper_positions",
      ]) {
        expect(columnNames(upgraded, table)).toContain("peak_equity_usd");
      }
    } finally {
      upgraded.close();
    }
  });
});

describe("DLMM Pro paper cooldown/trailing config keys", () => {
  it("defaults all three keys to 0 and parses explicit values", async () => {
    const defaults = await loadStrictConfig({});
    expect(defaults.dlmmProPaperLossCooldownMs).toBe(0);
    expect(defaults.dlmmProPaperTrailingTpActivationPct).toBe(0);
    expect(defaults.dlmmProPaperTrailingTpDropPct).toBe(0);

    const explicit = await loadStrictConfig({
      DLMM_PRO_PAPER_LOSS_COOLDOWN_MS: "3600000",
      DLMM_PRO_PAPER_TRAILING_TP_ACTIVATION_PCT: "0.05",
      DLMM_PRO_PAPER_TRAILING_TP_DROP_PCT: "0.02",
    });
    expect(explicit.dlmmProPaperLossCooldownMs).toBe(3_600_000);
    expect(explicit.dlmmProPaperTrailingTpActivationPct).toBe(0.05);
    expect(explicit.dlmmProPaperTrailingTpDropPct).toBe(0.02);
  });

  it("clamps the cooldown to 7 days and rejects non-integer env values", async () => {
    vi.stubEnv("DLMM_PRO_PAPER_LOSS_COOLDOWN_MS", "999999999");
    const clamped = await loadConfig();
    expect(clamped.dlmmProPaperLossCooldownMs).toBe(604_800_000);
    expect(configWarnings.some((w) => w.name === "DLMM_PRO_PAPER_LOSS_COOLDOWN_MS")).toBe(true);

    await expect(loadStrictConfig({ DLMM_PRO_PAPER_LOSS_COOLDOWN_MS: "1.5" })).rejects.toThrow(
      /must be an integer/,
    );
  });

  it("warns and keeps the trailing TP pair inert when misconfigured (strict reload rejects)", async () => {
    vi.stubEnv("DLMM_PRO_PAPER_TRAILING_TP_ACTIVATION_PCT", "0.05");
    vi.stubEnv("DLMM_PRO_PAPER_TRAILING_TP_DROP_PCT", "0.1");
    clearConfigWarnings();
    const config = await loadConfig();
    expect(config.dlmmProPaperTrailingTpActivationPct).toBe(0);
    expect(config.dlmmProPaperTrailingTpDropPct).toBe(0);
    expect(configWarnings.some((w) => w.name === "DLMM_PRO_PAPER_TRAILING_TP_ACTIVATION_PCT")).toBe(
      true,
    );
    expect(configWarnings.some((w) => w.name === "DLMM_PRO_PAPER_TRAILING_TP_DROP_PCT")).toBe(true);

    await expect(
      loadStrictConfig({
        DLMM_PRO_PAPER_TRAILING_TP_ACTIVATION_PCT: "0.05",
        DLMM_PRO_PAPER_TRAILING_TP_DROP_PCT: "0.1",
      }),
    ).rejects.toThrow(/DLMM_PRO_PAPER_TRAILING_TP/);
  });

  it("warns only the configured key when only one trailing TP field is set", async () => {
    vi.stubEnv("DLMM_PRO_PAPER_TRAILING_TP_ACTIVATION_PCT", "0.05");
    vi.stubEnv("DLMM_PRO_PAPER_TRAILING_TP_DROP_PCT", "0");
    clearConfigWarnings();
    const activationOnly = await loadConfig();
    expect(activationOnly.dlmmProPaperTrailingTpActivationPct).toBe(0);
    expect(activationOnly.dlmmProPaperTrailingTpDropPct).toBe(0);
    expect(configWarnings.some((w) => w.name === "DLMM_PRO_PAPER_TRAILING_TP_ACTIVATION_PCT")).toBe(
      true,
    );
    expect(configWarnings.some((w) => w.name === "DLMM_PRO_PAPER_TRAILING_TP_DROP_PCT")).toBe(
      false,
    );

    vi.stubEnv("DLMM_PRO_PAPER_TRAILING_TP_ACTIVATION_PCT", "0");
    vi.stubEnv("DLMM_PRO_PAPER_TRAILING_TP_DROP_PCT", "0.02");
    clearConfigWarnings();
    const dropOnly = await loadConfig();
    expect(dropOnly.dlmmProPaperTrailingTpActivationPct).toBe(0);
    expect(dropOnly.dlmmProPaperTrailingTpDropPct).toBe(0);
    expect(configWarnings.some((w) => w.name === "DLMM_PRO_PAPER_TRAILING_TP_ACTIVATION_PCT")).toBe(
      false,
    );
    expect(configWarnings.some((w) => w.name === "DLMM_PRO_PAPER_TRAILING_TP_DROP_PCT")).toBe(true);
  });

  it("supports the new leaves in prism.toml [venues.dlmm_pro] with integer validation", () => {
    const parsed = parseTier0TomlText(
      `schema_version = 1
[venues.dlmm_pro]
paper_loss_cooldown_ms = 60000
paper_trailing_tp_activation_pct = 0.05
paper_trailing_tp_drop_pct = 0.02
`,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.explicit.get("DLMM_PRO_PAPER_LOSS_COOLDOWN_MS")).toBe("60000");
    expect(parsed.explicit.get("DLMM_PRO_PAPER_TRAILING_TP_ACTIVATION_PCT")).toBe("0.05");
    expect(parsed.explicit.get("DLMM_PRO_PAPER_TRAILING_TP_DROP_PCT")).toBe("0.02");
    expect(parsed.tomlKeys.get("DLMM_PRO_PAPER_LOSS_COOLDOWN_MS")).toBe(
      "venues.dlmm_pro.paper_loss_cooldown_ms",
    );

    const nonInteger = parseTier0TomlText(
      `schema_version = 1\n[venues.dlmm_pro]\npaper_loss_cooldown_ms = 1.5\n`,
    );
    expect(nonInteger.ok).toBe(false);
    if (!nonInteger.ok) {
      expect(nonInteger.key).toBe("venues.dlmm_pro.paper_loss_cooldown_ms");
      expect(nonInteger.reason).toMatch(/must be an integer/);
    }
    const overMax = parseTier0TomlText(
      `schema_version = 1\n[venues.dlmm_pro]\npaper_loss_cooldown_ms = 604800001\n`,
    );
    expect(overMax.ok).toBe(false);
    if (!overMax.ok) {
      expect(overMax.key).toBe("venues.dlmm_pro.paper_loss_cooldown_ms");
      expect(overMax.reason).toMatch(/must be <= 604800000/);
    }
  });

  it("registers all three keys as paper-only Tier 2 research flags", () => {
    const keys = [
      "DLMM_PRO_PAPER_LOSS_COOLDOWN_MS",
      "DLMM_PRO_PAPER_TRAILING_TP_ACTIVATION_PCT",
      "DLMM_PRO_PAPER_TRAILING_TP_DROP_PCT",
    ] as const;
    const tier2 = new Set(TIER2_RESEARCH_ENV_KEYS);
    for (const key of keys) {
      expect(tier2.has(key), key).toBe(true);
      const entry = RESEARCH_FLAG_REGISTRY.find((candidate) => candidate.key === key);
      expect(entry, key).toBeDefined();
      expect(entry?.paperOnly, key).toBe(true);
      expect(entry?.expiresOn, key).toBe("2027-03-31");
      expect(entry?.doc, key).toContain("#integrations-data-providers-and-storage");
    }
  });
});
