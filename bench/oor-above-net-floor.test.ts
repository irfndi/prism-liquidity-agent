/**
 * Fee-included net-PnL floor for `[oor-above-profit-lock]`
 * (`SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD`) + pure `evaluateOorAboveMinNetFloor`.
 *
 * Failure modes pinned here:
 *  - the default stays 0 (byte-identical exit behavior);
 *  - live (`PAPER_TRADING=false`) forces the paper-only floor to 0;
 *  - unclaimed fees are never double-counted when the mark already embeds them,
 *    and are added once when it does not;
 *  - a below-floor profit lock is suppressed, an above-floor one fires;
 *  - unknown valuation/overhead FAILS SAFE (allows the exit);
 *  - `[normal-bidask-runaway]` / `[normal-bidask-timebox]` are never gated by
 *    this discretionary profit-lock floor.
 */
import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { executePaper, program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import type { DbApi, StrategyApi } from "../engine/services.js";
import type { PaperExecDeps } from "../engine/paper-ledger.js";
import { evaluateOorAboveMinNetFloor } from "../engine/oor-above-net-floor.js";
import {
  clearConfigWarnings,
  configWarnings,
  loadConfigSnapshot,
} from "../engine/config-service.js";
import { enforcePaperOnlyStartupGuard } from "../engine/config/paper-only-guard.js";
import { RESEARCH_FLAG_REGISTRY } from "../engine/config/research-registry.js";
import { HOT_RELOADABLE_CONFIG_FIELD_NAMES, KNOWN_CONFIG_KEYS } from "../engine/config/fields.js";
import { findDbConfigSpec, parseDbConfigValue } from "../engine/db-config.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { PoolState } from "../engine/types.js";
import { stringifySafe } from "../engine/bigint-json.js";
import {
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const POOL = "OorAboveNetFloorPool111111111111111111111111";
const POSITION_ID = "paper-oor-above-net-floor";

// ─── Pure predicate ──────────────────────────────────────────────────────────

const baseFloorInput = {
  minNetUsd: 1,
  depositedUsd: 100,
  currentValueUsd: 101,
  cumulativeFeesClaimedUsd: 0.2,
  cumulativeRewardsClaimedUsd: 0,
  entryOverheadUsd: 2,
  unclaimedFeesIncludedInCurrentValue: false,
} as const;

describe("evaluateOorAboveMinNetFloor", () => {
  it("is inert (floor-disabled, allowed) when minNetUsd is <= 0 or non-finite", () => {
    for (const minNetUsd of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(evaluateOorAboveMinNetFloor({ ...baseFloorInput, minNetUsd })).toEqual({
        allowed: true,
        feeIncludedNetUsd: null,
        reason: "floor-disabled",
      });
    }
  });

  it("computes the fee-included net incl. claimed fees/rewards minus entry overhead", () => {
    const verdict = evaluateOorAboveMinNetFloor({
      ...baseFloorInput,
      currentValueUsd: 103,
      cumulativeFeesClaimedUsd: 1,
      cumulativeRewardsClaimedUsd: 0.5,
      entryOverheadUsd: 1.3,
      unclaimedFeesIncludedInCurrentValue: false,
      minNetUsd: 2,
    });
    // 103 + 1 + 0.5 - 100 - 1.3 = 3.2
    expect(verdict.feeIncludedNetUsd).toBeCloseTo(3.2, 9);
    expect(verdict.allowed).toBe(true);
    expect(verdict.reason).toBe("clears-floor");
  });

  it("never double-counts unclaimed fees and adds them once only when not embedded in the mark", () => {
    const embedded = evaluateOorAboveMinNetFloor({
      ...baseFloorInput,
      unclaimedFeesIncludedInCurrentValue: true,
      unclaimedFeesUsd: 10,
    });
    // 101 + 0.2 - 100 - 2 = -0.8; the embedded 10 is NOT added again
    expect(embedded.feeIncludedNetUsd).toBeCloseTo(-0.8, 9);
    expect(embedded.allowed).toBe(false);
    expect(embedded.reason).toBe("below-min-net-floor");

    const separate = evaluateOorAboveMinNetFloor({
      ...baseFloorInput,
      unclaimedFeesIncludedInCurrentValue: false,
      unclaimedFeesUsd: 10,
    });
    // 101 + 0.2 + 10 - 100 - 2 = 9.2 (added exactly once)
    expect(separate.feeIncludedNetUsd).toBeCloseTo(9.2, 9);
    expect(separate.allowed).toBe(true);
    expect(separate.reason).toBe("clears-floor");

    const omittedUnclaimed = evaluateOorAboveMinNetFloor({
      ...baseFloorInput,
      unclaimedFeesIncludedInCurrentValue: false,
    });
    expect(omittedUnclaimed.feeIncludedNetUsd).toBeCloseTo(-0.8, 9);
  });

  it("suppresses below-floor, clears at/above floor", () => {
    const below = evaluateOorAboveMinNetFloor({ ...baseFloorInput, minNetUsd: 0.5 });
    expect(below.allowed).toBe(false);
    expect(below.reason).toBe("below-min-net-floor");
    // 102.8 + 0.2 - 100 - 2 = 1.0 exactly clears minNetUsd 1.
    const exact = evaluateOorAboveMinNetFloor({
      ...baseFloorInput,
      currentValueUsd: 102.8,
      minNetUsd: 1,
    });
    expect(exact.feeIncludedNetUsd).toBeCloseTo(1, 9);
    expect(exact.allowed).toBe(true);
    expect(exact.reason).toBe("clears-floor");
    const above = evaluateOorAboveMinNetFloor({ ...baseFloorInput, minNetUsd: 0.1 });
    expect(above.feeIncludedNetUsd).toBeCloseTo(-0.8, 9);
    expect(above.allowed).toBe(false);
  });

  it("fails SAFE (allows the exit) when valuation/overhead is unknown or invalid", () => {
    const cases = [
      { ...baseFloorInput, entryOverheadUsd: null },
      { ...baseFloorInput, entryOverheadUsd: undefined },
      { ...baseFloorInput, entryOverheadUsd: Number.NaN },
      { ...baseFloorInput, entryOverheadUsd: Number.POSITIVE_INFINITY },
      { ...baseFloorInput, currentValueUsd: null },
      { ...baseFloorInput, currentValueUsd: Number.NaN },
      { ...baseFloorInput, depositedUsd: null },
      { ...baseFloorInput, depositedUsd: 0 },
      { ...baseFloorInput, depositedUsd: -100 },
      { ...baseFloorInput, cumulativeFeesClaimedUsd: Number.NaN },
      { ...baseFloorInput, cumulativeRewardsClaimedUsd: Number.NaN },
      { ...baseFloorInput, unclaimedFeesIncludedInCurrentValue: false, unclaimedFeesUsd: -1 },
    ];
    for (const input of cases) {
      expect(evaluateOorAboveMinNetFloor(input), JSON.stringify(input)).toEqual({
        allowed: true,
        feeIncludedNetUsd: null,
        reason: "unknown-pnl-allow-exit",
      });
    }
  });
});

// ─── Config registration + paper-only guard ─────────────────────────────────

function tempDbPath(): string {
  return `/tmp/prism-oor-floor-test-${process.pid}-${Math.random().toString(36).slice(2)}.db`;
}

afterEach(() => {
  clearConfigWarnings();
});

describe("SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD registration + paper-only guard", () => {
  it("defaults to 0 (off), is registerable, hot-reloadable and paperOnly in the Tier 2 registry", async () => {
    const cfg = await Effect.runPromise(
      loadConfigSnapshot({ PAPER_TRADING: "true", SQLITE_DB_PATH: tempDbPath() }),
    );
    expect(cfg.singleSidedOorAboveMinNetUsd).toBe(0);
    expect(KNOWN_CONFIG_KEYS).toContain("SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD");
    expect([...KNOWN_CONFIG_KEYS]).toEqual([...KNOWN_CONFIG_KEYS].sort());
    expect(HOT_RELOADABLE_CONFIG_FIELD_NAMES.has("singleSidedOorAboveMinNetUsd")).toBe(true);
    const dbSpec = findDbConfigSpec("SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD");
    expect(dbSpec).toMatchObject({
      envKey: "SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD",
      kind: "number",
      field: "singleSidedOorAboveMinNetUsd",
      min: 0,
      max: 1000,
    });
    expect(parseDbConfigValue(dbSpec!, "5")).toBe(5);
    expect(parseDbConfigValue(dbSpec!, "-1")).toBe(0);
    expect(parseDbConfigValue(dbSpec!, "1001")).toBe(1000);
    expect(parseDbConfigValue(dbSpec!, "NaN")).toBeNull();
    const entry = RESEARCH_FLAG_REGISTRY.find(
      (candidate) => candidate.key === "SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD",
    );
    expect(entry?.paperOnly).toBe(true);
    expect(entry?.group).toBe("Execution, risk and safety");
  });

  it("honors an explicit value on paper and clamps to 0..1000", async () => {
    const paper = await Effect.runPromise(
      loadConfigSnapshot({
        PAPER_TRADING: "true",
        SQLITE_DB_PATH: tempDbPath(),
        SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD: "5",
      }),
    );
    expect(paper.singleSidedOorAboveMinNetUsd).toBe(5);
    const clamped = await Effect.runPromise(
      loadConfigSnapshot({
        PAPER_TRADING: "true",
        SQLITE_DB_PATH: tempDbPath(),
        SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD: "5000",
      }),
    );
    expect(clamped.singleSidedOorAboveMinNetUsd).toBe(1000);
  });

  it("forces the paper-only floor to 0 on live (PAPER_TRADING=false) and leaves paper untouched", () => {
    const base = defaultAppConfig({ paperTrading: false, singleSidedOorAboveMinNetUsd: 5 });
    const live = enforcePaperOnlyStartupGuard({
      config: base,
      explicitKeys: new Set(["SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD"]),
    });
    expect(live.disabled).toEqual([
      { key: "SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD", raw: "5", applied: "0" },
    ]);
    expect(live.config.singleSidedOorAboveMinNetUsd).toBe(0);

    const paper = enforcePaperOnlyStartupGuard({
      config: { ...base, paperTrading: true },
      explicitKeys: new Set(["SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD"]),
    });
    expect(paper.disabled).toEqual([]);
    expect(paper.config.singleSidedOorAboveMinNetUsd).toBe(5);

    // Explicit 0 is not armed, so live leaves it alone with no warning.
    const zero = enforcePaperOnlyStartupGuard({
      config: defaultAppConfig({ paperTrading: false, singleSidedOorAboveMinNetUsd: 0 }),
      explicitKeys: new Set(["SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD"]),
    });
    expect(zero.disabled).toEqual([]);
  });

  it("disables an explicit live env override through loadConfigSnapshot with a [paper-only-guard] warning", async () => {
    clearConfigWarnings();
    const cfg = await Effect.runPromise(
      loadConfigSnapshot({
        PAPER_TRADING: "false",
        SQLITE_DB_PATH: tempDbPath(),
        SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD: "7",
      }),
    );
    expect(cfg.singleSidedOorAboveMinNetUsd).toBe(0);
    const warning = configWarnings.find(
      (candidate) =>
        candidate.name === "SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD" &&
        candidate.applied.includes("[paper-only-guard]"),
    );
    // A numeric floor must report its actual refused value, not `true`.
    expect(warning?.raw).toBe("7");
    expect(warning?.applied).toBe(
      "0 [paper-only-guard] (paper-only research flag cannot arm while PAPER_TRADING=false)",
    );
  });
});

// ─── Live scan-loop integration ─────────────────────────────────────────────

function oorPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return {
    ...makePosition({
      positionId: POSITION_ID,
      poolAddress: POOL,
      positionPubKey: "oor-above-net-floor-pubkey",
      depositedUsd: 100,
      currentValueUsd: 100,
      entryPriceUsd: 100,
      entryAmountXUsd: 0,
      entryAmountYUsd: 100,
      cumulativeFeesClaimedUsd: 0,
      entryOverheadUsd: 2,
      timestamp: Date.now() - 60 * 60_000,
    }),
    lowerBinId: 4_960,
    upperBinId: 4_998,
    activeBinId: 5_000,
    outOfRangeSince: Date.now() - 10 * 60_000,
    oorCycleCount: 3,
    ...overrides,
  };
}

function scanConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    watchlistPools: [POOL],
    paperTrading: false,
    autonomousTokenMode: "shadow",
    scanIntervalMs: 150,
    singleSidedOorAboveExitEnabled: true,
    oorGracePeriodMs: 300_000,
    // Isolate the profit lock from every slower exit/rebalance gate.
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
    minRebalanceIntervalMs: 999_999_999_999,
    rebalanceGraceFloorMs: 0,
    minRebalanceNetBenefitUsd: 999_999,
    tvlDropExitPct: 1,
    dustExitUsd: 1,
    entryMax1hPumpPct: 0,
    ...overrides,
  };
}

async function runScanCycle(
  pos: PositionRecord,
  options: {
    readonly markUsd: number;
    readonly config?: Partial<AppConfig>;
    readonly pool?: PoolState;
  },
): Promise<ReadonlyArray<DecisionRow>> {
  const pool = options.pool ?? makePool({ address: POOL, currentPrice: 100, activeBinId: 5_000 });
  const adapter = makeAdapter(
    { [POOL]: pool },
    { getPositionValueUsd: () => Effect.succeed(options.markUsd) },
  );
  const layer = makeTestLayer({ adapter, configOverrides: scanConfig(options.config) });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(pos);
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 6_000 });
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(200);
  });
  // SAFETY: the isolated test layer provides every service the program reads.
  return (await Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  )) as ReadonlyArray<DecisionRow>;
}

function rowsWithTag(
  decisions: ReadonlyArray<DecisionRow>,
  tag: string,
  poolAddress: string = POOL,
): ReadonlyArray<DecisionRow> {
  return decisions.filter(
    (decision) => decision.poolAddress === poolAddress && decision.reasoning.includes(tag),
  );
}

describe("[oor-above-profit-lock] fee-included net floor scan-loop wiring", () => {
  it("suppresses a below-floor profit lock (keeps harvesting instead of clipping the round trip)", async () => {
    // Mark 101 + fees 0.2 - deposited 100 - overhead 2 = -0.8 < floor 1.
    const decisions = await runScanCycle(oorPosition({ cumulativeFeesClaimedUsd: 0.2 }), {
      markUsd: 101,
      config: { singleSidedOorAboveMinNetUsd: 1 },
    });
    expect(
      rowsWithTag(decisions, "[oor-above-profit-lock]"),
      stringifySafe(decisions),
    ).toHaveLength(0);
  });

  it("fires the profit lock once fee-included net clears the floor", async () => {
    // Mark 104 + fees 0.5 - deposited 100 - overhead 2 = 2.5 >= floor 1.
    const decisions = await runScanCycle(oorPosition({ cumulativeFeesClaimedUsd: 0.5 }), {
      markUsd: 104,
      config: { singleSidedOorAboveMinNetUsd: 1 },
    });
    const rows = rowsWithTag(decisions, "[oor-above-profit-lock]");
    expect(rows.length, stringifySafe(decisions)).toBeGreaterThan(0);
    expect(rows[0]!.action).toBe("EXIT");
    expect(rows[0]!.confidence).toBe(1);
  });

  it("keeps the default 0 byte-identical (profit lock fires regardless of net)", async () => {
    const decisions = await runScanCycle(oorPosition({ cumulativeFeesClaimedUsd: 0.2 }), {
      markUsd: 101,
      config: { singleSidedOorAboveMinNetUsd: 0 },
    });
    expect(rowsWithTag(decisions, "[oor-above-profit-lock]").length).toBeGreaterThan(0);
  });

  it("fails SAFE on unknown entry overhead (allows the profit lock rather than trapping the position)", async () => {
    const decisions = await runScanCycle(
      oorPosition({ entryOverheadUsd: null, cumulativeFeesClaimedUsd: 0 }),
      { markUsd: 100.5, config: { singleSidedOorAboveMinNetUsd: 10 } },
    );
    const rows = rowsWithTag(decisions, "[oor-above-profit-lock]");
    expect(rows.length, stringifySafe(decisions)).toBeGreaterThan(0);
    expect(rows[0]!.action).toBe("EXIT");
  });
});

// ─── Real paper positions: row stamp + legacy ENTER-metadata fallback ────────
//
// `SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD` is paper-only, so the floor must work on
// rows the paper executor actually writes. New entries stamp
// `positions.entry_overhead_usd`; legacy paper rows kept it only inside the
// ENTER event JSON. Both paths are exercised end to end through `executePaper`
// / the scan loop (not a hand-built predicate input).

const PAPER_ENTRY_SIZE_USD = 100;
const PAPER_ENTRY_HALF_WIDTH_BINS = 20;

const paperStrategy: StrategyApi = {
  computeMetrics: () => {
    throw new Error("not used");
  },
  checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
  computeBinUtilization: () => 1,
  computeFeeIlRatio: () => 1,
  recommendBinRange: (activeBinId: number) => ({
    lowerBinId: activeBinId - PAPER_ENTRY_HALF_WIDTH_BINS,
    upperBinId: activeBinId + PAPER_ENTRY_HALF_WIDTH_BINS,
  }),
  passesPreFilter: () => true,
};

function paperEntryPool() {
  return makePool({ address: POOL, currentPrice: 100, activeBinId: 5_000 });
}

/** Scan pool sits ABOVE the forced single-sided-Y funded band (upper ~4998). */
function paperScanPool() {
  return makePool({ address: POOL, currentPrice: 100, activeBinId: 5_035 });
}

function paperEnterDeps(db: DbApi, trackedPositions: Map<string, PositionRecord>): PaperExecDeps {
  return {
    db,
    trackedPositions,
    strategy: paperStrategy,
    entryStrategySpec: "spot",
    entrySingleSidedSide: "y",
    harvestTxCostUsdEst: 0.001,
    runnerSwapCostPct: 0.01,
    feeCaptureHarvestCostUsd: 0.01,
    feeCaptureConversionCostPct: 0.05,
    paperRentLockLamports: 45_000_000,
    paperPriorityFeeUsd: 0.002,
    solPriceUsd: 150,
    cycleSolPriceUsd: 150,
    rugExitLossPct: 0.5,
    rugTokenBlockMs: 0,
    stablecoinMints: new Set<string>(),
    feeDestination: "accumulate-sol",
    settlementMaxImpactPct: 5,
  };
}

function paperScanConfig(floorUsd: number): Partial<AppConfig> {
  return scanConfig({ paperTrading: true, singleSidedOorAboveMinNetUsd: floorUsd });
}

function seedPaperOorFields(row: PositionRecord, feesUsd: number): PositionRecord {
  return {
    ...row,
    currentValueUsd: PAPER_ENTRY_SIZE_USD,
    cumulativeFeesClaimedUsd: feesUsd,
    outOfRangeSince: Date.now() - 10 * 60_000,
    oorCycleCount: 3,
  };
}

interface PaperEntryOutcome {
  readonly decisions: ReadonlyArray<DecisionRow>;
  readonly entered: PositionRecord;
  readonly persisted: PositionRecord;
  readonly enterMeta: { readonly entryOverheadUsd?: number };
}

/** Enter through the real paper executor, then run one scan cycle on that row. */
async function runPaperEntryCycle(options: {
  readonly feesUsd: number;
  readonly floorUsd: number;
}): Promise<PaperEntryOutcome> {
  const layer = makeTestLayer({
    adapter: makeAdapter({ [POOL]: paperScanPool() }),
    configOverrides: paperScanConfig(options.floorUsd),
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    const trackedPositions = new Map<string, PositionRecord>();
    yield* executePaper(
      paperEnterDeps(db, trackedPositions),
      {
        action: "ENTER",
        poolAddress: POOL,
        confidence: 0.8,
        reasoning: "paper net-floor setup",
        positionSizeUsd: PAPER_ENTRY_SIZE_USD,
      },
      paperEntryPool(),
    );
    const entered = [...trackedPositions.values()][0]!;
    const events = yield* db.getPositionEventsByPosition(entered.positionId);
    const enterMetaRaw = events.find((event) => event.event === "ENTER")?.metadata ?? null;
    // SAFETY: the paper executor always writes this ENTER metadata as JSON.
    const enterMeta = JSON.parse(enterMetaRaw ?? "{}") as { readonly entryOverheadUsd?: number };
    const saved = yield* db.getPosition(entered.positionId);
    if (saved === null) throw new Error("paper entry row missing");
    yield* db.savePosition(seedPaperOorFields(saved, options.feesUsd));
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 6_000 });
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(200);
    const persisted = yield* db.getPosition(entered.positionId);
    if (persisted === null) throw new Error("paper row missing after scan");
    return { decisions, entered, persisted, enterMeta };
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<PaperEntryOutcome, Error, never>>(Effect.provide(test, layer)),
  );
}

/** Legacy paper row: `entryOverheadUsd` NULL, overhead only on the ENTER event. */
async function runLegacyPaperCycle(options: {
  readonly feesUsd: number;
  readonly floorUsd: number;
  readonly eventOverheadUsd: number;
}): Promise<ReadonlyArray<DecisionRow>> {
  const legacyId = "paper-legacy-oor-floor";
  const layer = makeTestLayer({
    adapter: makeAdapter({ [POOL]: paperScanPool() }),
    configOverrides: paperScanConfig(options.floorUsd),
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(
      seedPaperOorFields(
        {
          ...makePosition({
            positionId: legacyId,
            poolAddress: POOL,
            positionPubKey: null,
            depositedUsd: PAPER_ENTRY_SIZE_USD,
            currentValueUsd: PAPER_ENTRY_SIZE_USD,
            entryPriceUsd: 100,
            entryAmountXUsd: 0,
            entryAmountYUsd: PAPER_ENTRY_SIZE_USD,
            entryOverheadUsd: null,
            timestamp: Date.now() - 3_600_000,
          }),
          lowerBinId: 4_980,
          upperBinId: 4_998,
        },
        options.feesUsd,
      ),
    );
    yield* db.savePositionEvent({
      id: "legacy-enter-event",
      poolAddress: POOL,
      positionPubKey: null,
      positionId: legacyId,
      event: "ENTER",
      valueUsd: PAPER_ENTRY_SIZE_USD,
      feesUsd: null,
      price: 100,
      metadata: {
        entryOverheadUsd: options.eventOverheadUsd,
        entrySwapCostUsd: 0,
        entryTxGasUsd: 0.001,
        entryPriorityFeeUsd: 0.002,
        rentLockLamports: 45_000_000,
        rentLockUsd: 0.00675,
      },
      createdAt: Date.now(),
    });
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 6_000 });
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(200);
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  );
}

describe("real paper positions feed the [oor-above-profit-lock] net floor", () => {
  it("stamps the entry overhead on the paper row (deposit untouched) so the floor is enforced", async () => {
    const below = await runPaperEntryCycle({ feesUsd: 0, floorUsd: 1 });
    expect(below.entered.positionPubKey).toBeNull();
    // Forced single-sided-Y needs no entry swap: overhead = tx gas + priority.
    expect(below.entered.entryOverheadUsd).toBeCloseTo(0.003, 9);
    expect(below.persisted.entryOverheadUsd).toBeCloseTo(0.003, 9);
    expect(below.persisted.entryOverheadUsd).toBeCloseTo(below.enterMeta.entryOverheadUsd ?? -1, 9);
    // The stamp never folds the overhead into the deposit.
    expect(below.persisted.depositedUsd).toBe(PAPER_ENTRY_SIZE_USD);
    expect(below.persisted.currentValueUsd).toBeCloseTo(PAPER_ENTRY_SIZE_USD, 6);
    // 100 + 0 fees - 100 deposit - 0.003 overhead < floor 1 -> suppressed.
    expect(
      rowsWithTag(below.decisions, "[oor-above-profit-lock]"),
      stringifySafe(below.decisions),
    ).toHaveLength(0);

    const above = await runPaperEntryCycle({ feesUsd: 5, floorUsd: 1 });
    // 100 + 5 fees - 100 deposit - 0.003 overhead = 4.997 >= floor 1.
    const rows = rowsWithTag(above.decisions, "[oor-above-profit-lock]");
    expect(rows.length, stringifySafe(above.decisions)).toBeGreaterThan(0);
    expect(rows[0]!.action).toBe("EXIT");
  });

  it("falls back to ENTER event metadata for legacy paper rows with no row stamp", async () => {
    const below = await runLegacyPaperCycle({ feesUsd: 0, floorUsd: 1, eventOverheadUsd: 1.2 });
    // 100 + 0 - 100 - 1.2 < floor 1 -> suppressed ONLY if the event fallback
    // supplied the overhead (unknown overhead would have allowed the exit).
    expect(rowsWithTag(below, "[oor-above-profit-lock]"), stringifySafe(below)).toHaveLength(0);

    const above = await runLegacyPaperCycle({ feesUsd: 3, floorUsd: 1, eventOverheadUsd: 1.2 });
    const rows = rowsWithTag(above, "[oor-above-profit-lock]");
    expect(rows.length, stringifySafe(above)).toBeGreaterThan(0);
    expect(rows[0]!.action).toBe("EXIT");
  });

  it("never overwrites a reused live row's confirmed entry_overhead_usd with the modeled paper estimate", async () => {
    const liveId = "live-reused-overhead-pubkey";
    interface ReusedIdentityOutcome {
      readonly persisted: PositionRecord;
      readonly tracked: PositionRecord | undefined;
      readonly enterMeta: { readonly entryOverheadUsd?: number };
    }
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: paperScanPool() }),
      configOverrides: paperScanConfig(0),
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      const trackedPositions = new Map<string, PositionRecord>();
      // A live row re-entered by the paper ledger: the SAME identity carries a
      // confirmed on-chain overhead ($1.35, including rent) and is already
      // paper-exited.
      const liveRow = makePosition({
        positionId: liveId,
        poolAddress: POOL,
        positionPubKey: liveId,
        depositedUsd: 50,
        currentValueUsd: 50,
        entryOverheadUsd: 1.35,
        timestamp: Date.now() - 3_600_000,
        paperExitedAt: Date.now() - 60_000,
      });
      yield* db.savePosition(liveRow);
      trackedPositions.set(liveRow.positionId, liveRow);
      yield* executePaper(
        paperEnterDeps(db, trackedPositions),
        {
          action: "ENTER",
          poolAddress: POOL,
          confidence: 0.8,
          reasoning: "reused live identity paper entry",
          positionSizeUsd: PAPER_ENTRY_SIZE_USD,
        },
        paperEntryPool(),
      );
      const events = yield* db.getPositionEventsByPosition(liveId);
      const enterMetaRaw = events.find((event) => event.event === "ENTER")?.metadata ?? null;
      // SAFETY: the paper executor always writes this ENTER metadata as JSON.
      const enterMeta = JSON.parse(enterMetaRaw ?? "{}") as {
        readonly entryOverheadUsd?: number;
      };
      const persisted = yield* db.getPosition(liveId);
      if (persisted === null) throw new Error("reused live row missing");
      return { persisted, tracked: trackedPositions.get(liveId), enterMeta };
    });
    const outcome = await Effect.runPromise(
      asOwner<Effect.Effect<ReusedIdentityOutcome, Error, never>>(Effect.provide(test, layer)),
    );
    // The live confirmed measurement survives the paper re-entry; the modeled
    // paper value never reaches the row.
    expect(outcome.persisted.entryOverheadUsd).toBeCloseTo(1.35, 12);
    expect(outcome.tracked?.entryOverheadUsd ?? null).toBeNull();
    // The modeled estimate still rides the ENTER event for paper close
    // accounting (forced single-sided-Y: tx gas + priority only).
    expect(outcome.enterMeta.entryOverheadUsd).toBeCloseTo(0.003, 12);
  });
});

// ─── Sovereign normal-bidask exits are never gated by the floor ──────────────

const NB_POOL = "NormalBidAskFloorUntouchedPool11111111111111111";
const NB_ACTIVE = 5_000;
const NB_UPPER = 4_998;
const NB_LOWER = 4_939;
const NB_BIN_STEP = 100;

function normalBidAskPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return {
    ...makePosition({
      positionId: "normal-bidask-floor-pubkey",
      poolAddress: NB_POOL,
      positionPubKey: "normal-bidask-floor-pubkey",
      depositedUsd: 100,
      currentValueUsd: 100,
      entryPriceUsd: 100,
      entryAmountXUsd: 0,
      entryAmountYUsd: 100,
      entryOverheadUsd: 2,
      timestamp: Date.now() - 10 * 60_000,
    }),
    positionMode: "normal-bidask",
    activeBinId: NB_ACTIVE + 1,
    lowerBinId: NB_LOWER,
    upperBinId: NB_UPPER,
    outOfRangeSince: Date.now() - 10 * 60_000,
    oorCycleCount: 3,
    ...overrides,
  };
}

async function runNormalBidAskCycle(
  pos: PositionRecord,
  activeBinId: number,
  config: Partial<AppConfig>,
): Promise<ReadonlyArray<DecisionRow>> {
  const pool = makePool({
    address: NB_POOL,
    currentPrice: 100,
    activeBinId,
    binStep: NB_BIN_STEP,
  });
  const adapter = makeAdapter(
    { [NB_POOL]: pool },
    { getPositionValueUsd: () => Effect.succeed(100) },
  );
  const layer = makeTestLayer({
    adapter,
    configOverrides: {
      ...scanConfig(),
      watchlistPools: [NB_POOL],
      normalBidaskRunawayPct: 15,
      normalBidaskMaxHoldHours: 6,
      ...config,
    },
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(pos);
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 6_000 });
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(200);
  });
  // SAFETY: the isolated test layer provides every service the program reads.
  return (await Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  )) as ReadonlyArray<DecisionRow>;
}

describe("sovereign normal-bidask exits bypass the profit-lock net floor", () => {
  it("[normal-bidask-runaway] still EXITs with an arbitrarily high floor", async () => {
    const decisions = await runNormalBidAskCycle(normalBidAskPosition(), NB_UPPER + 15, {
      singleSidedOorAboveMinNetUsd: 50,
    });
    const rows = rowsWithTag(decisions, "[normal-bidask-runaway]", NB_POOL);
    expect(rows.length, stringifySafe(decisions)).toBeGreaterThan(0);
    expect(rows[0]!.action).toBe("EXIT");
  });

  it("[normal-bidask-timebox] still EXITs with an arbitrarily high floor", async () => {
    const decisions = await runNormalBidAskCycle(
      normalBidAskPosition({ timestamp: Date.now() - 7 * 3_600_000 }),
      NB_UPPER + 2,
      { singleSidedOorAboveMinNetUsd: 50 },
    );
    const rows = rowsWithTag(decisions, "[normal-bidask-timebox]", NB_POOL);
    expect(rows.length, stringifySafe(decisions)).toBeGreaterThan(0);
    expect(rows[0]!.action).toBe("EXIT");
  });
});
