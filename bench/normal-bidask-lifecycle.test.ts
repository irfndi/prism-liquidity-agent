/**
 * Normal-lane below-spot BidAsk resting-bid lifecycle.
 *
 * Failure modes enumerated before the code:
 *  - an unfilled resting bid is closed by PR #1167's `[oor-above-profit-lock]`
 *    minutes after entry (it starts above its own band by design);
 *  - Phase 2 recenters the bid onto spot while price is still above the band;
 *  - runaway/timebox exits fire on a FILLED position, or below/in-range;
 *  - a timebox/runaway disabled default changes any existing behavior;
 *  - the config.toml/DB/hot-reload registration drifts from the env loader;
 *  - `[expected-profit]` keeps pricing a phantom centered Spot range instead of
 *    the real 60-bin bid;
 *  - the initial OOR alert stays a spurious critical page for the resting bid.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import { createPoolValuationHelpers } from "../engine/cycle/live-pool-valuation.js";
import type { LivePoolFrame } from "../engine/cycle/live-pool-types.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import { evaluateExpectedProfitGate } from "../engine/cycle/entry-economic-gates.js";
import { expectedEnterProfitUsd, rangeActiveShare } from "../engine/fee-capture.js";
import {
  filledTimeboxExitFires,
  normalBidAskAboveRangeExitReason,
  shouldSkipGenericRebalanceForNormalBidAsk,
} from "../engine/normal-bidask-lifecycle.js";
import { replayResolveNormalBelowSpotBidAskPlan as resolveNormalBelowSpotBidAskPlan } from "../scripts/blood/oracle-replay-normal-bidask.js";
import { dbConfigKey, findDbConfigSpec, parseDbConfigValue } from "../engine/db-config.js";
import {
  HOT_RELOADABLE_CONFIG_FIELD_NAMES,
  KNOWN_CONFIG_KEYS,
  isEnvOnlyConfigKey,
  isSecretConfigKey,
} from "../engine/config/fields.js";
import { ConfigLive, ConfigService } from "../engine/config-service.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { EngineAlert } from "../engine/services.js";
import type { BelowSpotBidAskPlan } from "../engine/types.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";

const POOL = "NormalBidAskLifecyclePool111111111111111111111";
const ACTIVE = 5_000;
const UPPER = 4_998;
const LOWER = 4_939;
const BIN_STEP = 100;

function restingPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return {
    ...makePosition({
      positionId: "normal-bidask-pubkey",
      poolAddress: POOL,
      positionPubKey: "normal-bidask-pubkey",
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      entryPriceUsd: 100,
      entryAmountXUsd: 0,
      entryAmountYUsd: 1_000,
      timestamp: Date.now() - 10 * 60_000,
    }),
    positionMode: "normal-bidask",
    activeBinId: ACTIVE + 1,
    lowerBinId: LOWER,
    upperBinId: UPPER,
    outOfRangeSince: Date.now() - 10 * 60_000,
    oorCycleCount: 3,
    ...overrides,
  };
}

// ─── Pure resting-bid lifecycle ─────────────────────────────────────────────

describe("normal-bidask resting-bid lifecycle predicates", () => {
  it("withholds Phase 2 recentering only while the active bin is above the band", async () => {
    const pos = restingPosition();
    expect(shouldSkipGenericRebalanceForNormalBidAsk(pos, UPPER + 1)).toBe(true);
    expect(shouldSkipGenericRebalanceForNormalBidAsk(pos, UPPER)).toBe(false);
    expect(shouldSkipGenericRebalanceForNormalBidAsk(pos, LOWER - 1)).toBe(false);
    expect(
      shouldSkipGenericRebalanceForNormalBidAsk({ ...pos, positionMode: null }, UPPER + 1),
    ).toBe(false);
    expect(
      shouldSkipGenericRebalanceForNormalBidAsk({ ...pos, positionMode: "hot-window" }, UPPER + 1),
    ).toBe(false);
    expect(shouldSkipGenericRebalanceForNormalBidAsk(pos, Number.NaN)).toBe(false);
  });

  it("runaway exits only an UNFILLED bid past the configured price ceiling", async () => {
    const config = { normalBidaskRunawayPct: 15, normalBidaskMaxHoldHours: 0 };
    const base = {
      config,
      pos: restingPosition(),
      binStep: BIN_STEP,
      nowMs: Date.now(),
      everInRange: false,
    };
    // 2 bins above the upper edge at binStep 100 = +2.02% < 15%.
    expect(await normalBidAskAboveRangeExitReason({ ...base, activeBinId: UPPER + 2 })).toBeNull();
    // 15 bins = +16.1% >= 15%.
    const runaway = await normalBidAskAboveRangeExitReason({ ...base, activeBinId: UPPER + 15 });
    expect(runaway).toContain("[normal-bidask-runaway]");
    expect(runaway).toContain("16.1%");
    // A filled bid that recovered above is NOT runaway-exited.
    expect(
      await normalBidAskAboveRangeExitReason({
        ...base,
        activeBinId: UPPER + 15,
        pos: restingPosition({ cumulativeFeesClaimedUsd: 0.5 }),
      }),
    ).toBeNull();
    // In range / below range never runaway-exit.
    expect(await normalBidAskAboveRangeExitReason({ ...base, activeBinId: UPPER })).toBeNull();
    expect(await normalBidAskAboveRangeExitReason({ ...base, activeBinId: LOWER - 1 })).toBeNull();
    // Disabled default is inert even far above the band.
    expect(
      await normalBidAskAboveRangeExitReason({
        ...base,
        config: { normalBidaskRunawayPct: 0, normalBidaskMaxHoldHours: 0 },
        activeBinId: UPPER + 50,
      }),
    ).toBeNull();
  });

  it("timeboxes only an UNFILLED bid older than the configured hours", async () => {
    const config = { normalBidaskRunawayPct: 0, normalBidaskMaxHoldHours: 6 };
    const nowMs = Date.now();
    const base = {
      config,
      pos: restingPosition({ timestamp: nowMs - 7 * 3_600_000 }),
      binStep: BIN_STEP,
      nowMs,
      everInRange: false,
    };
    const timebox = await normalBidAskAboveRangeExitReason({ ...base, activeBinId: UPPER + 1 });
    expect(timebox).toContain("[normal-bidask-timebox]");
    expect(timebox).toContain("7.0h");
    // Younger than the limit stays resting.
    const young = {
      ...base,
      pos: restingPosition({ timestamp: nowMs - 5 * 3_600_000 }),
    };
    expect(await normalBidAskAboveRangeExitReason({ ...young, activeBinId: UPPER + 1 })).toBeNull();
    // A filled bid (booked fees or observed in-range time) is never timeboxed.
    expect(
      await normalBidAskAboveRangeExitReason({
        ...base,
        everInRange: true,
        activeBinId: UPPER + 1,
      }),
    ).toBeNull();
    expect(
      await normalBidAskAboveRangeExitReason({
        ...base,
        pos: restingPosition({
          timestamp: nowMs - 7 * 3_600_000,
          cumulativeRewardsClaimedUsd: 0.2,
        }),
        activeBinId: UPPER + 1,
      }),
    ).toBeNull();
  });

  it("never lets the OOR-above profit lock close an UNFILLED resting bid", async () => {
    const config = {
      normalBidaskRunawayPct: 0,
      normalBidaskMaxHoldHours: 0,
      singleSidedOorAboveExitEnabled: true,
      oorGracePeriodMs: 300_000,
    };
    const pos = restingPosition();
    const base = {
      config,
      pos,
      binStep: BIN_STEP,
      nowMs: Date.now(),
      everInRange: false,
    };
    expect(await normalBidAskAboveRangeExitReason({ ...base, activeBinId: UPPER + 1 })).toBeNull();
    // A filled bid keeps the existing profit lock (and the composite returns it).
    const filled = restingPosition({ cumulativeFeesClaimedUsd: 1 });
    expect(
      await normalBidAskAboveRangeExitReason({
        ...base,
        pos: filled,
        everInRange: true,
        activeBinId: UPPER + 1,
      }),
    ).toContain("[oor-above-profit-lock]");
  });
  it("filled-timebox kernel is inert for a zero limit, unfilled, or recovered bid", () => {
    const sixHours = 6 * 3_600_000;
    const day = 24 * 3_600_000;
    // Default-off is completely inert.
    expect(
      filledTimeboxExitFires({
        ageMs: day,
        maxHoldMs: 0,
        filled: true,
        recoveredSinceFill: false,
      }),
    ).toBe(false);
    // The filled stop never owns an unfilled bid.
    expect(
      filledTimeboxExitFires({
        ageMs: day,
        maxHoldMs: sixHours,
        filled: false,
        recoveredSinceFill: false,
      }),
    ).toBe(false);
    // A recovered bid is never timeboxed, however old.
    expect(
      filledTimeboxExitFires({
        ageMs: day,
        maxHoldMs: sixHours,
        filled: true,
        recoveredSinceFill: true,
      }),
    ).toBe(false);
    // Exact boundary fires; one millisecond early holds.
    expect(
      filledTimeboxExitFires({
        ageMs: sixHours,
        maxHoldMs: sixHours,
        filled: true,
        recoveredSinceFill: false,
      }),
    ).toBe(true);
    expect(
      filledTimeboxExitFires({
        ageMs: sixHours - 1,
        maxHoldMs: sixHours,
        filled: true,
        recoveredSinceFill: false,
      }),
    ).toBe(false);
    expect(
      filledTimeboxExitFires({
        ageMs: Number.NaN,
        maxHoldMs: sixHours,
        filled: true,
        recoveredSinceFill: false,
      }),
    ).toBe(false);
  });

  it("time-stops only a FILLED bid still strictly below its band", async () => {
    const nowMs = Date.now();
    const config = {
      normalBidaskRunawayPct: 0,
      normalBidaskMaxHoldHours: 0,
      normalBidaskFilledMaxHoldHours: 6,
    };
    const filledOld = restingPosition({
      timestamp: nowMs - 7 * 3_600_000,
      cumulativeFeesClaimedUsd: 1,
    });
    const base = { config, pos: filledOld, binStep: BIN_STEP, nowMs, everInRange: false };
    const exit = await normalBidAskAboveRangeExitReason({
      ...base,
      activeBinId: LOWER - 5,
    });
    expect(exit).toContain("[normal-bidask-filled-timebox]");
    expect(exit).toContain("7.0h");
    expect(exit).toContain(`${LOWER}..${UPPER}`);
    // In band (recovered) never timeboxes.
    expect(await normalBidAskAboveRangeExitReason({ ...base, activeBinId: LOWER + 1 })).toBeNull();
    // Above its band delegates to the OOR-above lock, not the filled stop.
    expect(await normalBidAskAboveRangeExitReason({ ...base, activeBinId: UPPER + 1 })).toBeNull();
    // A confirmed crossing below known band geometry is fill evidence even
    // when no in-range observation or fee was booked between scans.
    const crossed = await normalBidAskAboveRangeExitReason({
      ...base,
      pos: restingPosition({ timestamp: nowMs - 7 * 3_600_000 }),
      activeBinId: LOWER - 5,
    });
    expect(crossed).toContain("[normal-bidask-filled-timebox]");
    // Without a known lower edge the crossing cannot be proven.
    expect(
      await normalBidAskAboveRangeExitReason({
        ...base,
        pos: {
          positionMode: "normal-bidask",
          upperBinId: UPPER,
          timestamp: nowMs - 7 * 3_600_000,
          outOfRangeSince: nowMs - 7 * 3_600_000,
        },
        activeBinId: LOWER - 5,
      }),
    ).toBeNull();
    // Default-off remains inert below the band.
    expect(
      await normalBidAskAboveRangeExitReason({
        ...base,
        config: { ...config, normalBidaskFilledMaxHoldHours: 0 },
        activeBinId: LOWER - 5,
      }),
    ).toBeNull();
    // A younger fill stays held.
    expect(
      await normalBidAskAboveRangeExitReason({
        ...base,
        pos: restingPosition({
          timestamp: nowMs - 5 * 3_600_000,
          cumulativeFeesClaimedUsd: 1,
        }),
        activeBinId: LOWER - 5,
      }),
    ).toBeNull();
    // Unknown band geometry never fabricates an EXIT.
    expect(
      await normalBidAskAboveRangeExitReason({
        ...base,
        pos: {
          positionMode: "normal-bidask",
          upperBinId: UPPER,
          timestamp: nowMs - 7 * 3_600_000,
          outOfRangeSince: nowMs - 7 * 3_600_000,
          cumulativeFeesClaimedUsd: 1,
        },
        activeBinId: LOWER - 5,
      }),
    ).toBeNull();
    expect(
      await normalBidAskAboveRangeExitReason({
        ...base,
        activeBinId: Number.NaN,
      }),
    ).toBeNull();
  });

  it("requires fresh pool geometry for the filled time stop", async () => {
    const nowMs = Date.now();
    const config = {
      normalBidaskRunawayPct: 0,
      normalBidaskMaxHoldHours: 0,
      normalBidaskFilledMaxHoldHours: 6,
    };
    const base = {
      config,
      pos: restingPosition({
        timestamp: nowMs - 7 * 3_600_000,
        cumulativeFeesClaimedUsd: 1,
      }),
      binStep: BIN_STEP,
      nowMs,
      everInRange: false,
      activeBinId: LOWER - 5,
    };
    // Cached below-band geometry during a read outage cannot prove recovery.
    expect(await normalBidAskAboveRangeExitReason({ ...base, poolStateFresh: false })).toBeNull();
    // A fresh (or unspecified, deterministic) read still fires at the limit.
    expect(await normalBidAskAboveRangeExitReason({ ...base, poolStateFresh: true })).toContain(
      "[normal-bidask-filled-timebox]",
    );
    expect(await normalBidAskAboveRangeExitReason(base)).toContain(
      "[normal-bidask-filled-timebox]",
    );
  });

  it("delegates non-normal-bidask rows to the existing profit lock unchanged", async () => {
    const config = {
      normalBidaskRunawayPct: 15,
      normalBidaskMaxHoldHours: 6,
      singleSidedOorAboveExitEnabled: true,
      oorGracePeriodMs: 300_000,
    };
    const pos = restingPosition({ positionMode: null });
    expect(
      await normalBidAskAboveRangeExitReason({
        config,
        pos,
        binStep: BIN_STEP,
        nowMs: Date.now(),
        everInRange: false,
        activeBinId: UPPER + 1,
      }),
    ).toContain("[oor-above-profit-lock]");
  });
});

// ─── Live scan-loop integration ─────────────────────────────────────────────

function scanConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    watchlistPools: [POOL],
    paperTrading: false,
    autonomousTokenMode: "shadow",
    scanIntervalMs: 150,
    normalBidaskRunawayPct: 15,
    normalBidaskMaxHoldHours: 6,
    singleSidedOorAboveExitEnabled: true,
    oorGracePeriodMs: 300_000,
    // Make Phase 2 undeniably due so the skip itself is what keeps a HOLD.
    minRebalanceIntervalMs: 0,
    rebalanceGraceFloorMs: 0,
    oorGracePeriodCycles: 0,
    minRebalanceNetBenefitUsd: 0,
    trailingStopPct: 0.99,
    trailingStopConfirmCycles: 99,
    ilProtectionEnabled: false,
    taExhaustionEnabled: false,
    taGateEnabled: false,
    takeProfitEnabled: false,
    minYieldExitAgeMs: 999_999_999_999,
    maxPositionAgeMs: 0,
    feeStarvationAgeMs: 0,
    positionStaleReadMs: 0,
    positionStaleExitMs: 0,
    positionRiskPollMs: 0,
    volumeAuthThreshold: 0,
    entryVolumeAuthMin: 0,
    minBinUtilization: 0,
    minPoolTvlUsd: 0,
    tvlDropExitPct: 1,
    dustExitUsd: 1,
    entryMax1hPumpPct: 0,
    ...overrides,
  };
}

async function runScanCycle(
  pos: PositionRecord | null,
  options: {
    readonly activeBinId?: number;
    readonly pool?: ReturnType<typeof makePool>;
    readonly config?: Partial<AppConfig>;
  } = {},
): Promise<ReadonlyArray<DecisionRow>> {
  const activeBinId = options.activeBinId ?? ACTIVE;
  const pool =
    options.pool ?? makePool({ address: POOL, currentPrice: 100, activeBinId, binStep: BIN_STEP });
  const adapter = makeAdapter(
    { [POOL]: pool },
    { getPositionValueUsd: () => Effect.succeed(1_000) },
  );
  const layer = makeTestLayer({ adapter, configOverrides: scanConfig(options.config) });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    if (pos !== null) yield* db.savePosition(pos);
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 6_000 });
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(200);
  });
  // SAFETY: the isolated test layer provides every service the program reads;
  // the audit query returns DecisionRow-shaped rows.
  return (await Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  )) as ReadonlyArray<DecisionRow>;
}

function rowsWithTag(
  decisions: ReadonlyArray<DecisionRow>,
  tag: string,
): ReadonlyArray<DecisionRow> {
  return decisions.filter(
    (decision) => decision.poolAddress === POOL && decision.reasoning.includes(tag),
  );
}

describe("normal-bidask live scan loop", () => {
  it("does NOT close or recenter an unfilled bid above its band (no premature profit lock)", async () => {
    const decisions = await runScanCycle(restingPosition(), { activeBinId: UPPER + 2 });
    expect(rowsWithTag(decisions, "[oor-above-profit-lock]")).toHaveLength(0);
    expect(rowsWithTag(decisions, "[normal-bidask-runaway]")).toHaveLength(0);
    expect(rowsWithTag(decisions, "[normal-bidask-timebox]")).toHaveLength(0);
    expect(
      decisions.filter(
        (decision) => decision.poolAddress === POOL && decision.action === "REBALANCE",
      ),
    ).toHaveLength(0);
    expect(
      decisions.filter((decision) => decision.poolAddress === POOL && decision.action === "EXIT"),
    ).toHaveLength(0);
  });

  it("EXITs an unfilled bid left behind by a runaway rally", async () => {
    const decisions = await runScanCycle(restingPosition(), { activeBinId: UPPER + 15 });
    const rows = rowsWithTag(decisions, "[normal-bidask-runaway]");
    expect(rows.length, stringifySafe(decisions)).toBeGreaterThan(0);
    expect(rows[0]!.action).toBe("EXIT");
    expect(rows[0]!.confidence).toBe(1);
  });

  it("EXITs an unfilled bid past the configured hold timebox", async () => {
    const decisions = await runScanCycle(
      restingPosition({ timestamp: Date.now() - 7 * 3_600_000 }),
      { activeBinId: UPPER + 2 },
    );
    const rows = rowsWithTag(decisions, "[normal-bidask-timebox]");
    expect(rows.length, stringifySafe(decisions)).toBeGreaterThan(0);
    expect(rows[0]!.action).toBe("EXIT");
    expect(rows[0]!.confidence).toBe(1);
  });

  it("EXITs a FILLED bid held below its band past the filled time stop", async () => {
    const decisions = await runScanCycle(
      restingPosition({
        timestamp: Date.now() - 7 * 3_600_000,
        cumulativeFeesClaimedUsd: 1,
      }),
      { activeBinId: LOWER - 5, config: { normalBidaskFilledMaxHoldHours: 6 } },
    );
    const rows = rowsWithTag(decisions, "[normal-bidask-filled-timebox]");
    expect(rows.length, stringifySafe(decisions)).toBeGreaterThan(0);
    expect(rows[0]!.action).toBe("EXIT");
    expect(rows[0]!.confidence).toBe(1);
  });

  it("holds a FILLED bid that recovered into its band past the filled limit", async () => {
    const decisions = await runScanCycle(
      restingPosition({
        timestamp: Date.now() - 7 * 3_600_000,
        cumulativeFeesClaimedUsd: 1,
      }),
      { activeBinId: UPPER - 1, config: { normalBidaskFilledMaxHoldHours: 6 } },
    );
    expect(rowsWithTag(decisions, "[normal-bidask-filled-timebox]")).toHaveLength(0);
  });

  it("skips a non-SOL-quoted pool with an audited reason instead of centering Spot", async () => {
    const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const meme = "Meme1111111111111111111111111111111111111111";
    const decisions = await runScanCycle(null, {
      pool: makePool({
        address: POOL,
        tokenX: meme,
        tokenY: usdc,
        tokenXSymbol: "MEME",
        tokenYSymbol: "USDC",
        currentPrice: 100,
        activeBinId: ACTIVE,
        binStep: BIN_STEP,
        statsSource: "datapi",
        volume24hUsd: 100_000,
        fees24hUsd: 5_000,
      }),
      config: { paperTrading: true, normalEntryBelowSpotBidaskEnabled: true },
    });
    const guard = decisions.find(
      (decision) =>
        decision.poolAddress === POOL && decision.reasoning.includes("[normal-bidask] skipped"),
    );
    expect(guard, stringifySafe(decisions)).toBeDefined();
    expect(guard?.action).toBe("ENTER");
    expect(guard?.executed).toBe(false);
    expect(guard?.reasoning).toContain("quote token");
    // No silent centered Spot fallback executed for the same pool.
    expect(
      decisions.filter(
        (decision) =>
          decision.poolAddress === POOL && decision.action === "ENTER" && decision.executed,
      ),
    ).toHaveLength(0);
  });

  it("stamps positionMode normal-bidask and the 60-bin band on a paper entry", async () => {
    const sol = "So11111111111111111111111111111111111111112";
    const meme = "Meme1111111111111111111111111111111111111111";
    const pool = makePool({
      address: POOL,
      tokenX: meme,
      tokenY: sol,
      tokenXSymbol: "MEME",
      tokenYSymbol: "SOL",
      currentPrice: 100,
      activeBinId: ACTIVE,
      binStep: BIN_STEP,
      statsSource: "datapi",
      volume24hUsd: 100_000,
      fees24hUsd: 5_000,
    });
    const adapter = makeAdapter(
      { [POOL]: pool },
      { getPositionValueUsd: () => Effect.succeed(1_000) },
    );
    const layer = makeTestLayer({
      adapter,
      configOverrides: scanConfig({
        paperTrading: true,
        normalEntryBelowSpotBidaskEnabled: true,
      }),
    });
    const result = Effect.gen(function* () {
      yield* runProgramCycle(program, { cycles: 1, fallbackMs: 6_000 });
      const db = yield* DbService;
      const positions = yield* db.getAllPositions();
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      return { positions, decisions };
    });
    // SAFETY: the isolated test layer provides every service the program reads
    // and the audit/DB reads return the fixture's own typed rows.
    const { positions, decisions } = await Effect.runPromise(
      asOwner<
        Effect.Effect<{ positions: PositionRecord[]; decisions: DecisionRow[] }, Error, never>
      >(Effect.provide(result, layer)),
    );
    const row = positions.find((position) => position.poolAddress === POOL);
    expect(row, stringifySafe(decisions)).toBeDefined();
    if (row === undefined) return;
    expect(row.positionMode).toBe("normal-bidask");
    expect(row.entryDistribution).toBe("bidask");
    expect(row.entryAmountXUsd).toBe(0);
    expect(row.entryAmountYUsd).toBeGreaterThan(0);
    expect(row.upperBinId).toBe(ACTIVE - 9);
    expect(row.lowerBinId).toBe(ACTIVE - 68);
    expect(row.upperBinId - row.lowerBinId + 1).toBe(60);
    expect(
      decisions.filter(
        (decision) =>
          decision.poolAddress === POOL && decision.action === "ENTER" && decision.executed,
      ).length,
      stringifySafe(decisions),
    ).toBeGreaterThan(0);
  });

  it("lets a FILLED recovered bid keep the OOR-above profit lock", async () => {
    const decisions = await runScanCycle(restingPosition({ cumulativeFeesClaimedUsd: 1 }), {
      activeBinId: UPPER + 2,
    });
    const rows = rowsWithTag(decisions, "[oor-above-profit-lock]");
    expect(rows.length, stringifySafe(decisions)).toBeGreaterThan(0);
    expect(rows[0]!.action).toBe("EXIT");
  });
});

// ─── Initial OOR alert suppression ──────────────────────────────────────────

describe("normal-bidask initial OOR alert", () => {
  async function track(pos: PositionRecord): Promise<EngineAlert[]> {
    const alerts: EngineAlert[] = [];
    const metadata = new Map<string, string>();
    const rt = asOwner<LiveProgramRuntime>({
      positionRangeStatsCache: new Map(),
      db: {
        getMetadata: (key: string) => Effect.succeed(metadata.get(key) ?? null),
        setMetadata: (key: string, value: string) =>
          Effect.sync(() => {
            metadata.set(key, value);
          }),
      },
      alertSvc: {
        sendAlert: (alert: EngineAlert) =>
          Effect.sync(() => {
            alerts.push(alert);
          }),
      },
    });
    const frame = asOwner<LivePoolFrame>({ poolAddress: pos.poolAddress });
    Object.assign(frame, createPoolValuationHelpers(rt, frame));
    const pool = makePool({ address: pos.poolAddress, activeBinId: UPPER + 1 });
    await Effect.runPromise(frame.trackPositionRange(pos, pool));
    return alerts;
  }

  it("logs instead of paging a critical OOR alert for an unfilled resting bid", async () => {
    const firstDetection = { outOfRangeSince: null, oorCycleCount: 0 };
    const alerts = await track(
      restingPosition({ positionMode: "normal-bidask", ...firstDetection }),
    );
    expect(alerts.filter((a) => a.type === "position_out_of_range")).toHaveLength(0);
    // Control: the same geometry on a two-sided normal position still pages.
    const control = await track(
      restingPosition({
        positionMode: null,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
        ...firstDetection,
      }),
    );
    expect(control.filter((a) => a.type === "position_out_of_range")).toHaveLength(1);
  });
});

// ─── Config registration ────────────────────────────────────────────────────

const NEW_KEYS = [
  "NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS",
  "NORMAL_BIDASK_MAX_HOLD_HOURS",
  "NORMAL_BIDASK_MIN_BAND_BINS",
  "NORMAL_BIDASK_RUNAWAY_PCT",
  "NORMAL_BIDASK_TOP_OFFSET_PCT",
  "NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED",
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(): Promise<AppConfig> {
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

describe("normal-bidask config registration", () => {
  it("registers every key as known, non-secret, config.toml-admissible and hot-reloadable", async () => {
    const block = KNOWN_CONFIG_KEYS.filter(
      (key) => key.startsWith("NORMAL_BIDASK_") || key === "NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED",
    );
    expect(block).toEqual([...NEW_KEYS].sort());
    for (const key of NEW_KEYS) {
      expect(isSecretConfigKey(key)).toBe(false);
      expect(isEnvOnlyConfigKey(key)).toBe(false);
    }
    for (const field of [
      "normalBidaskFilledMaxHoldHours",
      "normalBidaskMaxHoldHours",
      "normalBidaskMinBandBins",
      "normalBidaskRunawayPct",
      "normalBidaskTopOffsetPct",
      "normalEntryBelowSpotBidaskEnabled",
    ]) {
      expect(HOT_RELOADABLE_CONFIG_FIELD_NAMES.has(field)).toBe(true);
    }
  });

  it("loads the documented defaults and clamps the integer floor", async () => {
    const cfg = await loadConfig();
    expect(cfg.normalEntryBelowSpotBidaskEnabled).toBe(false);
    expect(cfg.normalBidaskTopOffsetPct).toBe(0.08);
    expect(cfg.normalBidaskMinBandBins).toBe(60);
    expect(cfg.normalBidaskMaxHoldHours).toBe(0);
    expect(cfg.normalBidaskFilledMaxHoldHours).toBe(0);
    expect(cfg.normalBidaskRunawayPct).toBe(0);
    vi.stubEnv("NORMAL_BIDASK_MIN_BAND_BINS", "80.2");
    const clamped = await loadConfig();
    expect(clamped.normalBidaskMinBandBins).toBe(69);
  });

  it("normalizes DB overrides with the env loader's integer semantics", async () => {
    const spec = findDbConfigSpec("NORMAL_BIDASK_MIN_BAND_BINS");
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(parseDbConfigValue(spec, "59.2")).toBe(60);
    expect(parseDbConfigValue(spec, "999")).toBe(69);
    expect(dbConfigKey("NORMAL_BIDASK_MIN_BAND_BINS")).toBe("config.NORMAL_BIDASK_MIN_BAND_BINS");
    expect(findDbConfigSpec("NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED")?.kind).toBe("boolean");
    expect(findDbConfigSpec("NORMAL_BIDASK_TOP_OFFSET_PCT")?.max).toBe(0.3);
    expect(findDbConfigSpec("NORMAL_BIDASK_MAX_HOLD_HOURS")?.max).toBe(168);
    expect(findDbConfigSpec("NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS")?.max).toBe(168);
    expect(findDbConfigSpec("NORMAL_BIDASK_RUNAWAY_PCT")?.max).toBe(200);
  });
});

// ─── [expected-profit] prices the real bid geometry ─────────────────────────

function gateStub(minNetValue: number) {
  // SAFETY: the fixture supplies every AppConfig field the [expected-profit]
  // gate reads; asOwner holds the service-contract type at the test boundary.
  const config = asOwner<AppConfig>({
    runnerSwapCostPct: 0.005,
    feeCaptureHarvestCostUsd: 0.01,
    feeCaptureConversionCostPct: 0.05,
    harvestTxCostUsdEst: 0.001,
    expectedProfitMinNetUsd: minNetValue,
    expectedProfitMinRiskRewardRatio: 0,
    singleSidedMaxPositionLossPct: 0.6,
    maxPositionLossPct: 0.35,
    minYieldExitAgeMs: 86_400_000,
    minRebalanceIntervalMs: 86_400_000,
    paperTrading: true,
  });
  // SAFETY: only the gate's runtime surface is stubbed; the surrounding test
  // asserts its audit/geometry behavior, never another service method.
  const rt = asOwner<LiveProgramRuntime>({
    config,
    audit: { recordDecision: () => Effect.void },
  });
  // SAFETY: the frame carries every pool/metrics input the gate reads; the
  // remaining LivePoolFrame members are unused by this code path.
  const frame = asOwner<LivePoolFrame>({
    metrics: { provenance: "datapi" },
    datapiStats: makeDatapiStats({ address: POOL, fees24hUsd: 1_000 }),
    pool: makePool({
      address: POOL,
      tvlUsd: 100_000,
      fees24hUsd: 1_000,
      binStep: BIN_STEP,
      activeBinId: ACTIVE,
      statsSource: "datapi",
    }),
    rangeHalfWidth: 15,
    volatilityStddev: 0,
    // Pinned at the active bin: the empirical time-in-range estimate is 1.0,
    // matching the fixture's own expected-profit arithmetic.
    recentBins: [ACTIVE, ACTIVE, ACTIVE, ACTIVE, ACTIVE, ACTIVE, ACTIVE],
    cycleId: "cycle-normal-bidask-geometry",
    poolAddress: POOL,
    cycleBinArray: undefined,
  });
  return { rt, frame };
}

describe("[expected-profit] normal-bidask geometry", () => {
  it("prices the real 60-bin bid (near edge, not a centered Spot phantom)", async () => {
    const plan: BelowSpotBidAskPlan = {
      strategySpec: "bidask",
      forceSingleSided: "y",
      lowerBinId: 4_932,
      upperBinId: 4_991,
      dipOffsetBins: 8,
      dipOffsetPct: 0.08,
      bandBins: 60,
    };
    const halfWidth = (plan.bandBins - 1) / 2;
    const centeredHalf = 15;
    const param = {
      dailyFeesUsd: 1_000,
      positionSizeUsd: 50,
      poolTvlUsd: 100_000,
      binStep: BIN_STEP,
      volatilityStddev: 0,
      holdingDays: 1,
      swapCostPct: 0.005,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
      txCostUsd: 0.001,
      timeInRangePct: 1,
    };
    const centeredShare = rangeActiveShare({
      positionSizeUsd: 50,
      poolTvlUsd: 100_000,
      binStep: BIN_STEP,
      activeBinId: ACTIVE,
      lowerBinId: ACTIVE - centeredHalf,
      upperBinId: ACTIVE + centeredHalf,
    });
    const bidShare = rangeActiveShare({
      positionSizeUsd: 50,
      poolTvlUsd: 100_000,
      binStep: BIN_STEP,
      activeBinId: plan.upperBinId,
      lowerBinId: plan.lowerBinId,
      upperBinId: plan.upperBinId,
    });
    const centeredNet = expectedEnterProfitUsd({
      ...param,
      rangeHalfWidthBins: centeredHalf,
      activeBinShare: centeredShare,
    });
    const bidNet = expectedEnterProfitUsd({
      ...param,
      rangeHalfWidthBins: halfWidth,
      activeBinShare: bidShare,
    });
    expect(centeredNet).not.toBeNull();
    expect(bidNet).not.toBeNull();
    if (centeredNet === null || bidNet === null) return;
    expect(bidNet).toBeLessThan(centeredNet);
    const threshold = (centeredNet + bidNet) / 2;
    const { rt, frame } = gateStub(threshold);
    const withoutPlan = await Effect.runPromise(
      evaluateExpectedProfitGate(rt, frame, 50, undefined, true),
    );
    expect(withoutPlan.blocked).toBe(false);
    const withPlan = await Effect.runPromise(
      evaluateExpectedProfitGate(rt, frame, 50, undefined, true, plan),
    );
    expect(withPlan.blocked).toBe(true);
  });

  it("keeps the resolved live 60-bin plan in the >=60 winning cohort", async () => {
    const plan = resolveNormalBelowSpotBidAskPlan({
      activeBinId: ACTIVE,
      binStep: BIN_STEP,
      halfWidthBins: 34,
      dipOffsetPct: 0.08,
      maxBins: 70,
      minBandBins: 60,
      isMajor: false,
      enabled: true,
    });
    expect(plan).not.toBeNull();
    if (plan === null) return;
    expect(plan.bandBins).toBe(60);
    expect(plan.upperBinId).toBe(ACTIVE - 9);
    expect(plan.lowerBinId).toBe(ACTIVE - 68);
  });
});
