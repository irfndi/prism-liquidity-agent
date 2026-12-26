/**
 * `SINGLE_SIDED_MAX_POSITION_LOSS_PCT` — opt-in dedicated mark-to-market loss
 * floor for single-sided entries (e.g. a wide 70-bin single-sided SOL bid).
 *
 * Failure modes enumerated before the code:
 *  - the default (`0`) changes ANY existing loss-cap behavior;
 *  - a two-sided entry drifting out of range is reclassified as single-sided
 *    from live state and escapes the tighter base cap;
 *  - the dedicated cap only lands in the helper but not in the scan-loop
 *    decision, the rebalance ordering guard, the maker-unwind status, or the
 *    `[risk-watchdog]` poll;
 *  - legacy rows without entry legs (the anchor-vs-range fallback) is
 *    misread, widening a two-sided position;
 *  - the dedicated cap is silently ignored when the base cap is `0`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import {
  isEnvOnlyConfigKey,
  isSecretConfigKey,
  KNOWN_CONFIG_KEYS,
} from "../engine/config/fields.js";
import { findDbConfigSpec, parseDbConfigValue } from "../engine/db-config.js";
import { resolveEffectiveMaxPositionLossPct } from "../engine/position-loss-cap.js";
import { DbLive } from "../engine/db-service.js";
import {
  AuditService,
  DbService,
  EntryPrepService,
  StrategyService,
  type AuditApi,
  type DbApi,
  type DecisionRecord,
  type EngineAlert,
  type MemoryApi,
  type RevenueConfigApi,
} from "../engine/services.js";
import { StrategyLive } from "../engine/strategy-service.js";
import { installPositionRiskWatchdog } from "../engine/cycle/position-risk-watchdog.js";
import { TremorTracker } from "../engine/tremor-exit.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { PoolState } from "../engine/types.js";
import { program } from "../engine/program.js";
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

const POOL = "SingleSidedLossCapPool11111111111111111111111";
const POSITION_ID = "paper-single-sided-loss-cap";

function loadConfig() {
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

beforeEach(() => {
  vi.unstubAllEnvs();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// ─── Config registration ──────────────────────────────────────────────────────

describe("SINGLE_SIDED_MAX_POSITION_LOSS_PCT config", () => {
  it("is a non-secret, config.toml-admissible, DB-settable number bounded 0..1", () => {
    expect(KNOWN_CONFIG_KEYS).toContain("SINGLE_SIDED_MAX_POSITION_LOSS_PCT");
    expect(isSecretConfigKey("SINGLE_SIDED_MAX_POSITION_LOSS_PCT")).toBe(false);
    expect(isEnvOnlyConfigKey("SINGLE_SIDED_MAX_POSITION_LOSS_PCT")).toBe(false);

    const spec = findDbConfigSpec("SINGLE_SIDED_MAX_POSITION_LOSS_PCT");
    expect(spec).toBeDefined();
    expect(spec?.kind).toBe("number");
    expect(spec?.field).toBe("singleSidedMaxPositionLossPct");
    expect(spec?.min).toBe(0);
    expect(spec?.max).toBe(1);
    expect(parseDbConfigValue(spec!, "0.15")).toBe(0.15);
    expect(parseDbConfigValue(spec!, "1.5")).toBe(1);
    expect(parseDbConfigValue(spec!, "-0.2")).toBe(0);
    expect(parseDbConfigValue(spec!, "not-a-number")).toBeNull();
  });

  it("defaults to 0 (disabled — inherits MAX_POSITION_LOSS_PCT) and layers from env", async () => {
    const defaults = await loadConfig();
    expect(defaults.singleSidedMaxPositionLossPct).toBe(0);
    expect(defaults.maxPositionLossPct).toBe(0.35);

    vi.stubEnv("SINGLE_SIDED_MAX_POSITION_LOSS_PCT", "0.15");
    const configured = await loadConfig();
    expect(configured.singleSidedMaxPositionLossPct).toBe(0.15);

    vi.stubEnv("SINGLE_SIDED_MAX_POSITION_LOSS_PCT", "9");
    const clamped = await loadConfig();
    expect(clamped.singleSidedMaxPositionLossPct).toBe(1);
  });
});

// ─── Pure resolution helper ──────────────────────────────────────────────────

type PositionStateOverrides = {
  readonly entryAmountXUsd?: number | null;
  readonly entryAmountYUsd?: number | null;
  readonly lowerBinId?: number;
  readonly upperBinId?: number;
  readonly valuationAnchorBinId?: number | null;
  readonly activeBinId?: number;
};

function positionState(overrides: PositionStateOverrides = {}) {
  return {
    entryAmountXUsd: 500,
    entryAmountYUsd: 500,
    lowerBinId: 4990,
    upperBinId: 5010,
    valuationAnchorBinId: null,
    activeBinId: 5000,
    ...overrides,
  };
}

describe("resolveEffectiveMaxPositionLossPct", () => {
  const base = { maxPositionLossPct: 0.06, singleSidedMaxPositionLossPct: 0.15 };

  it("keeps the base cap byte-identical when the dedicated cap is 0/absent/non-finite", () => {
    for (const dedicated of [undefined, 0, -0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        resolveEffectiveMaxPositionLossPct(
          { maxPositionLossPct: 0.06, singleSidedMaxPositionLossPct: dedicated },
          positionState({ entryAmountXUsd: 0, entryAmountYUsd: 1_000 }),
        ),
      ).toBe(0.06);
    }
  });

  it("widens only single-sided entries and leaves two-sided entries on the base cap", () => {
    expect(
      resolveEffectiveMaxPositionLossPct(
        base,
        positionState({ entryAmountXUsd: 0, entryAmountYUsd: 1_000 }),
      ),
    ).toBe(0.15);
    expect(
      resolveEffectiveMaxPositionLossPct(
        base,
        positionState({ entryAmountXUsd: 1_000, entryAmountYUsd: 0 }),
      ),
    ).toBe(0.15);
    expect(resolveEffectiveMaxPositionLossPct(base, positionState())).toBe(0.06);
  });

  it("never reclassifies a two-sided entry from live drift: only entry state is read", () => {
    // The helper receives no live pool state by design; a two-sided entry keeps
    // the base cap even when its range later moves fully out of range.
    expect(
      resolveEffectiveMaxPositionLossPct(
        base,
        positionState({
          entryAmountXUsd: 500,
          entryAmountYUsd: 500,
          lowerBinId: 4_900,
          upperBinId: 5_100,
        }),
      ),
    ).toBe(0.06);
  });

  it("falls back to the entry/rebalance anchor vs the funded range for legacy rows without legs", () => {
    // Wholly-below-market band (single-sided Y bid).
    expect(
      resolveEffectiveMaxPositionLossPct(
        base,
        positionState({
          entryAmountXUsd: null,
          entryAmountYUsd: null,
          lowerBinId: 4_960,
          upperBinId: 4_998,
          activeBinId: 5_000,
        }),
      ),
    ).toBe(0.15);
    // Wholly-above-market band (single-sided X ask).
    expect(
      resolveEffectiveMaxPositionLossPct(
        base,
        positionState({
          entryAmountXUsd: null,
          entryAmountYUsd: null,
          lowerBinId: 5_002,
          upperBinId: 5_040,
          activeBinId: 5_000,
        }),
      ),
    ).toBe(0.15);
    // An anchor inside the range cannot prove a single-sided entry.
    expect(
      resolveEffectiveMaxPositionLossPct(
        base,
        positionState({ entryAmountXUsd: null, entryAmountYUsd: null }),
      ),
    ).toBe(0.06);
  });

  it("enforces the dedicated cap even when the base cap is explicitly disabled", () => {
    expect(
      resolveEffectiveMaxPositionLossPct(
        { maxPositionLossPct: 0, singleSidedMaxPositionLossPct: 0.15 },
        positionState({ entryAmountXUsd: 0, entryAmountYUsd: 1_000 }),
      ),
    ).toBe(0.15);
    expect(
      resolveEffectiveMaxPositionLossPct(
        { maxPositionLossPct: 0, singleSidedMaxPositionLossPct: 0.15 },
        positionState(),
      ),
    ).toBe(0);
  });
});

// ─── Program-loop (scan cycle) wiring ────────────────────────────────────────

function lossCapPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return {
    ...makePosition({
      positionId: POSITION_ID,
      poolAddress: POOL,
      positionPubKey: "single-sided-loss-cap-pubkey",
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      entryPriceUsd: 100,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      timestamp: Date.now() - 60_000,
    }),
    activeBinId: 5_000,
    lowerBinId: 4_990,
    upperBinId: 5_010,
    ...overrides,
  };
}

function singleSidedYPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return lossCapPosition({
    entryAmountXUsd: 0,
    entryAmountYUsd: 1_000,
    lowerBinId: 4_960,
    upperBinId: 4_998,
    ...overrides,
  });
}

function scanConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    watchlistPools: [POOL],
    paperTrading: false,
    autonomousTokenMode: "shadow",
    scanIntervalMs: 150,
    maxPositionLossPct: 0.06,
    singleSidedMaxPositionLossPct: 0.15,
    // Isolate the loss cap from every slower exit/gate.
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
    minRebalanceNetBenefitUsd: 999_999,
    tvlDropExitPct: 1,
    dustExitUsd: 1,
    ...overrides,
  };
}

async function runScanCycle(
  position: PositionRecord,
  markUsd: number,
  options: {
    readonly pool?: PoolState;
    readonly config?: Partial<AppConfig>;
  } = {},
): Promise<{ decisions: ReadonlyArray<DecisionRow>; db: DbApi }> {
  const pool = options.pool ?? makePool({ address: POOL, currentPrice: 100, activeBinId: 5_000 });
  const adapter = makeAdapter(
    { [POOL]: pool },
    { getPositionValueUsd: () => Effect.succeed(markUsd) },
  );
  const layer = makeTestLayer({
    adapter,
    configOverrides: scanConfig(options.config),
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(position);
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 6_000 });
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(200);
    // SAFETY: the audit read returns DecisionRecord rows; DecisionRow is the
    // subset of persisted columns this suite asserts on (the same cast shape
    // the existing program-loop suites use).
    return { decisions: decisions as ReadonlyArray<DecisionRow>, db };
  });
  // SAFETY: the isolated test layer provides every service the program/test
  // effect reads (same harness shape as the existing program suites).
  return Effect.runPromise(
    asOwner<Effect.Effect<{ decisions: ReadonlyArray<DecisionRow>; db: DbApi }, Error, never>>(
      Effect.provide(test, layer),
    ),
  );
}

function lossCapExit(decisions: ReadonlyArray<DecisionRow>): DecisionRow | undefined {
  return decisions.find(
    (decision) =>
      decision.poolAddress === POOL &&
      decision.action === "EXIT" &&
      decision.reasoning.includes("[position-loss-cap]"),
  );
}

describe("scan-loop loss cap — SINGLE_SIDED_MAX_POSITION_LOSS_PCT", () => {
  it("default 0 inherits the base cap: a single-sided bid at -6.9% exits", async () => {
    const { decisions } = await runScanCycle(singleSidedYPosition(), 931, {
      config: { singleSidedMaxPositionLossPct: 0 },
    });
    expect(
      lossCapExit(decisions),
      "default must stay byte-identical to the base cap",
    ).toBeDefined();
  });

  it("two-sided at -6.9% exits on the 6% base cap", async () => {
    const { decisions } = await runScanCycle(lossCapPosition(), 931);
    const exit = lossCapExit(decisions);
    expect(exit).toBeDefined();
    expect(exit?.reasoning).toContain("6% floor");
  });

  it("single-sided SOL bid at -6.9% HOLDS under the 15% dedicated cap", async () => {
    const { decisions, db } = await runScanCycle(singleSidedYPosition(), 931);
    expect(lossCapExit(decisions)).toBeUndefined();
    const row = await Effect.runPromise(db.getPosition(POSITION_ID));
    expect(row?.closedAt).toBeNull();
  });

  it("single-sided SOL bid at -15.5% EXITS under the 15% dedicated cap", async () => {
    const { decisions } = await runScanCycle(singleSidedYPosition(), 845);
    const exit = lossCapExit(decisions);
    expect(exit).toBeDefined();
    expect(exit?.reasoning).toContain("15% floor");
  });

  it("a two-sided entry drifted out of range is NOT reclassified as single-sided", async () => {
    const { decisions } = await runScanCycle(
      lossCapPosition({ lowerBinId: 4_990, upperBinId: 5_010 }),
      931,
      { pool: makePool({ address: POOL, currentPrice: 80, activeBinId: 4_700 }) },
    );
    expect(lossCapExit(decisions)).toBeDefined();
  });
});

// ─── `[risk-watchdog]` poll wiring ───────────────────────────────────────────

interface WatchdogHarness {
  readonly rt: LiveProgramRuntime;
  readonly db: DbApi;
  readonly decisions: DecisionRecord[];
}

async function makeWatchdogHarness(
  pool: PoolState,
  markUsd: number,
  config: Partial<AppConfig> = {},
): Promise<WatchdogHarness> {
  const db = await Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* DbService;
      }),
      DbLive(":memory:"),
    ),
  );
  const strategy = await Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* StrategyService;
      }),
      StrategyLive,
    ),
  );
  const decisions: DecisionRecord[] = [];
  const adapter = makeAdapter(
    { [pool.address]: pool },
    { getPositionValueUsd: () => Effect.succeed(markUsd) },
  );
  const appConfig = defaultAppConfig({
    paperTrading: false,
    autonomousTokenMode: "shadow",
    watchlistPools: [pool.address],
    maxPositionLossPct: 0.06,
    singleSidedMaxPositionLossPct: 0.15,
    ...config,
  });
  const audit: AuditApi = {
    recordDecision: (record) =>
      Effect.sync(() => {
        decisions.push(record);
      }),
    getRecentDecisions: () => Effect.succeed(decisions),
  };
  const memoryStub = asOwner<MemoryApi>({
    upsert: () => Effect.void,
    initialize: () => Effect.void,
  });
  const revenueStub = asOwner<RevenueConfigApi>({
    getConfig: () =>
      Effect.succeed({
        tier: "free",
        platformFeeRate: 0,
        revenueShareEnabled: false,
        revenueShareOperatorPct: 0,
        feeWalletAddress: "",
      }),
  });
  const rt = asOwner<LiveProgramRuntime>({
    config: appConfig,
    adapter,
    db,
    strategy,
    memory: memoryStub,
    revenueConfigSvc: revenueStub,
    audit,
    alertSvc: {
      sendAlert: (_alert: EngineAlert) => Effect.void,
      recordFeeClaim: () => Effect.void,
    },
    trackedPositions: new Map<string, PositionRecord>(),
    tremorTracker: new TremorTracker(),
    shuttingDown: false,
  });
  installPositionRiskWatchdog(rt);
  return { rt, db, decisions };
}

async function pollWatchdog(h: WatchdogHarness, position: PositionRecord): Promise<void> {
  h.rt.trackedPositions.set(position.positionId, position);
  await Effect.runPromise(h.db.savePosition(position));
  await Effect.runPromise(
    Effect.provideService(h.rt.runHeldPositionRiskPoll(), EntryPrepService, {
      prepareEntryTokens: () => Effect.succeed(undefined),
    }),
  );
}

function watchdogLossCapExit(decisions: ReadonlyArray<DecisionRecord>): DecisionRecord | undefined {
  return decisions.find(
    (decision) =>
      decision.action === "EXIT" &&
      decision.reasoning.includes("[position-loss-cap]") &&
      decision.reasoning.includes("[risk-watchdog]"),
  );
}

describe("[risk-watchdog] loss cap — SINGLE_SIDED_MAX_POSITION_LOSS_PCT", () => {
  const pool = makePool({ address: POOL, currentPrice: 100, activeBinId: 5_000 });

  it("two-sided at -6.9% exits on the 6% base cap", async () => {
    const h = await makeWatchdogHarness(pool, 931);
    await pollWatchdog(h, lossCapPosition());
    const exit = watchdogLossCapExit(h.decisions);
    expect(exit).toBeDefined();
    expect(exit?.reasoning).toContain("6% floor");
  });

  it("single-sided SOL bid at -6.9% HOLDS under the 15% dedicated cap", async () => {
    const h = await makeWatchdogHarness(pool, 931);
    await pollWatchdog(h, singleSidedYPosition());
    expect(watchdogLossCapExit(h.decisions)).toBeUndefined();
    expect(h.rt.trackedPositions.size).toBe(1);
  });

  it("single-sided SOL bid at -15.5% EXITS under the 15% dedicated cap", async () => {
    const h = await makeWatchdogHarness(pool, 845);
    await pollWatchdog(h, singleSidedYPosition());
    const exit = watchdogLossCapExit(h.decisions);
    expect(exit).toBeDefined();
    expect(exit?.reasoning).toContain("15% floor");
  });

  it("a two-sided entry drifted out of range still exits on the base cap", async () => {
    const driftedPool = makePool({ address: POOL, currentPrice: 80, activeBinId: 4_700 });
    const h = await makeWatchdogHarness(driftedPool, 931);
    await pollWatchdog(h, lossCapPosition());
    expect(watchdogLossCapExit(h.decisions)).toBeDefined();
  });

  it("default 0 inherits the base cap in the watchdog too", async () => {
    const h = await makeWatchdogHarness(pool, 931, { singleSidedMaxPositionLossPct: 0 });
    await pollWatchdog(h, singleSidedYPosition());
    expect(watchdogLossCapExit(h.decisions)).toBeDefined();
  });
});
