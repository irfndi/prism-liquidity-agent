/**
 * Syra upgrades #3 and #4: the positive-PnL-floored trailing take-profit and
 * the per-position market-cap thesis-break stop.
 *
 * The pure kernels are exercised directly, and the wiring is exercised end to
 * end: one real scan cycle for the cycle-path gates, one real fast-poll for the
 * 30s risk watchdog, a real paper ENTER for the entry-mcap stamp, and the real
 * SQLite ledger for the v62 column + rebalance carry.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { program } from "../engine/program.js";
import {
  AuditService,
  DbService,
  EntryPrepService,
  StrategyService,
  type AdapterApi,
  type AuditApi,
  type DbApi,
  type DecisionRecord,
  type EngineAlert,
  type MemoryApi,
  type RevenueConfigApi,
} from "../engine/services.js";
import { DbLive } from "../engine/db-service.js";
import { StrategyLive } from "../engine/strategy-service.js";
import { createDatabase } from "../engine/db.js";
import { applyDbConfigOverrides, dbConfigKey, findDbConfigSpec } from "../engine/db-config.js";
import { ConfigLive, ConfigService } from "../engine/config-service.js";
import { HOT_RELOADABLE_CONFIG_FIELD_NAMES, KNOWN_CONFIG_KEYS } from "../engine/config/fields.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";
import { installPositionRiskWatchdog } from "../engine/cycle/position-risk-watchdog.js";
import { TremorTracker } from "../engine/tremor-exit.js";
import { paperCloseCostDepsFromConfig } from "../engine/paper-ledger.js";
import {
  DEFAULT_THESIS_BREAK_CONFIRM_CYCLES,
  DEFAULT_THESIS_BREAK_MIN_HOLD_MIN,
  evaluateThesisBreakMcapStop,
  resolveNonMajorLegMarketCapUsd,
} from "../engine/thesis-break.js";
import {
  TRAILING_TP_MIN_PROFIT_FLOOR_PCT,
  evaluateTrailingTakeProfit,
} from "../engine/blood-trailing-tp-kernels.js";
import type { AppConfig } from "../engine/config-service.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { PoolState } from "../engine/types.js";
import {
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makeDatapiStats,
  makePosition,
  makePool,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

const POOL = "TrailingThesisPool11111111111111111111111111";

type DecisionRow = {
  poolAddress: string;
  action: string;
  reasoning: string;
  executed: boolean;
  confidence: number;
};

type TestLayer = ReturnType<typeof makeTestLayer>;

async function loadTestConfig(): Promise<AppConfig> {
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

function seedTrailingTpPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return {
    ...makePosition({
      poolAddress: POOL,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      entryPriceUsd: 150,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      // Banked fees count in the trailing EQUITY stock.
      cumulativeFeesClaimedUsd: 100,
      highestValueUsd: 1_200,
    }),
    lowerBinId: 4_800,
    upperBinId: 5_200,
    ...overrides,
  };
}

async function runOneCycle(
  layer: TestLayer,
  position: PositionRecord,
  cycles = 1,
): Promise<ReadonlyArray<DecisionRow>> {
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(position);
    yield* runProgramCycle(program, { cycles, fallbackMs: 5_000 });
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(200);
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  );
}

function trailingTpLayer(overrides: Partial<AppConfig> = {}): TestLayer {
  return makeTestLayer({
    adapter: makeAdapter({ [POOL]: makePool({ address: POOL, currentPrice: 160 }) }),
    configOverrides: {
      watchlistPools: [POOL],
      trailingTpActivationPct: 0.05,
      trailingTpDropPct: 0.02,
      // Slot full: the seeded EXIT is the only decision we assert.
      maxOpenPositions: 1,
      ...overrides,
    },
  });
}

describe("evaluateTrailingTakeProfit (pure, positive-PnL floored)", () => {
  const baseInput = {
    depositedUsd: 1_000,
    activationPct: 0.05,
    dropPct: 0.02,
  };

  it("is disabled when the activation is 0 (default off)", async () => {
    const verdict = await evaluateTrailingTakeProfit({
      ...baseInput,
      activationPct: 0,
      currentEquityUsd: 1_200,
      peakEquityUsd: 1_300,
    });
    expect(verdict.exit).toBe(false);
    expect(verdict.armed).toBe(false);
    expect(verdict.reasoning).toBeNull();
  });

  it("is inert when the trail band is invalid (drop >= activation, non-positive, non-finite)", async () => {
    for (const dropPct of [0.05, 0.06, 0, -0.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      const verdict = await evaluateTrailingTakeProfit({
        ...baseInput,
        dropPct,
        currentEquityUsd: 1_100,
        peakEquityUsd: 1_300,
      });
      expect(verdict.exit, `dropPct ${String(dropPct)}`).toBe(false);
      expect(verdict.armed, `dropPct ${String(dropPct)}`).toBe(false);
    }
  });

  it("does not arm below the activation threshold", async () => {
    const verdict = await evaluateTrailingTakeProfit({
      ...baseInput,
      // Peak +4% < +5% activation.
      currentEquityUsd: 1_020,
      peakEquityUsd: 1_040,
    });
    expect(verdict.armed).toBe(false);
    expect(verdict.exit).toBe(false);
    expect(verdict.peakPnlPct).toBeCloseTo(0.04, 8);
  });

  it("arms at the activation threshold and trails the peak", async () => {
    const armed = await evaluateTrailingTakeProfit({
      ...baseInput,
      currentEquityUsd: 1_060,
      peakEquityUsd: 1_050,
    });
    expect(armed.armed).toBe(true);
    // Armed but current PnL (+6%) is above the trigger (+4% = peak 6% − 2pp;
    // the peak counts the current observation) -> no exit.
    expect(armed.exit).toBe(false);
    expect(armed.trailTriggerPnlPct).toBeCloseTo(0.04, 8);

    const dropped = await evaluateTrailingTakeProfit({
      ...baseInput,
      // Peak +20%, current +12% <= trigger 18%.
      currentEquityUsd: 1_120,
      peakEquityUsd: 1_200,
    });
    expect(dropped.armed).toBe(true);
    expect(dropped.exit).toBe(true);
    expect(dropped.reasoning).toContain("[trailing-tp]");
    expect(dropped.reasoning).toContain("hard floor +0.1%");
  });

  it("NEVER fires at or below break-even after a gap-down through the trigger", async () => {
    const verdict = await evaluateTrailingTakeProfit({
      ...baseInput,
      // Peak was armed at +50%, then the price gapped straight to −10%.
      currentEquityUsd: 900,
      peakEquityUsd: 1_500,
    });
    expect(verdict.armed).toBe(true);
    expect(verdict.exit).toBe(false);
    expect(verdict.reasoning).toBeNull();
    // The exact floor boundary is still below the hard profit floor.
    const flat = await evaluateTrailingTakeProfit({
      ...baseInput,
      currentEquityUsd: 1_000,
      peakEquityUsd: 1_500,
    });
    expect(flat.exit).toBe(false);
  });

  it("respects the optional net-USD profit floor", async () => {
    const floored = await evaluateTrailingTakeProfit({
      ...baseInput,
      // +1.2% = $12 net while the floor requires $50.
      currentEquityUsd: 1_012,
      peakEquityUsd: 1_200,
      minNetUsd: 50,
    });
    expect(floored.armed).toBe(true);
    expect(floored.exit).toBe(false);
    const cleared = await evaluateTrailingTakeProfit({
      ...baseInput,
      currentEquityUsd: 1_060,
      peakEquityUsd: 1_200,
      minNetUsd: 50,
    });
    expect(cleared.exit).toBe(true);
  });

  it("fails open on an unknown/non-positive basis, equity, or peak", async () => {
    for (const input of [
      { depositedUsd: 0 },
      { depositedUsd: Number.NaN },
      { currentEquityUsd: 0 },
      { currentEquityUsd: Number.NaN },
      { peakEquityUsd: 0 },
      { peakEquityUsd: Number.POSITIVE_INFINITY },
    ]) {
      const verdict = await evaluateTrailingTakeProfit({
        ...baseInput,
        currentEquityUsd: 1_100,
        peakEquityUsd: 1_200,
        ...input,
      });
      expect(verdict.exit, JSON.stringify(input)).toBe(false);
    }
  });

  it("exposes the hard +0.1% floor constant", () => {
    expect(TRAILING_TP_MIN_PROFIT_FLOOR_PCT).toBe(0.001);
  });
});

function thesisBreakInput(
  overrides: Partial<Parameters<typeof evaluateThesisBreakMcapStop>[0]> = {},
) {
  return {
    entryMcapUsd: 1_000_000,
    currentMcapUsd: 700_000,
    dropPct: 0.25,
    ageMs: 3_600_000,
    minHoldMs: 0,
    confirmCycles: 2,
    consecutiveBreaches: 2,
    ...overrides,
  };
}

describe("evaluateThesisBreakMcapStop (pure)", () => {
  it("is disabled when the drop threshold is 0 (default off)", () => {
    const verdict = evaluateThesisBreakMcapStop(thesisBreakInput({ dropPct: 0 }));
    expect(verdict.exit).toBe(false);
    expect(verdict.breached).toBe(false);
  });

  it("fails open on unknown entry/current market caps", () => {
    for (const input of [
      { entryMcapUsd: null },
      { entryMcapUsd: 0 },
      { currentMcapUsd: null },
      { currentMcapUsd: Number.NaN },
    ]) {
      const verdict = evaluateThesisBreakMcapStop(thesisBreakInput(input));
      expect(verdict.exit, JSON.stringify(input)).toBe(false);
      expect(verdict.breached, JSON.stringify(input)).toBe(false);
    }
  });

  it("respects the minimum hold window (no breach reported before it)", () => {
    const verdict = evaluateThesisBreakMcapStop(
      thesisBreakInput({ ageMs: 60_000, minHoldMs: 5 * 60_000 }),
    );
    expect(verdict.exit).toBe(false);
    expect(verdict.breached).toBe(false);
    expect(verdict.dropFraction).toBeCloseTo(0.3, 8);
  });

  it("requires the consecutive confirmation count (1 tick ignored, 2nd fires)", () => {
    const first = evaluateThesisBreakMcapStop(thesisBreakInput({ consecutiveBreaches: 1 }));
    expect(first.breached).toBe(true);
    expect(first.exit).toBe(false);
    expect(first.reasoning).toContain("[thesis-break]");
    expect(first.reasoning).toContain("awaiting confirmation");
    const second = evaluateThesisBreakMcapStop(thesisBreakInput({ consecutiveBreaches: 2 }));
    expect(second.exit).toBe(true);
    expect(second.reasoning).toContain("thesis break EXIT");
    // confirmCycles = 1 opts out of the confirmation window.
    const immediate = evaluateThesisBreakMcapStop(
      thesisBreakInput({ consecutiveBreaches: 1, confirmCycles: 1 }),
    );
    expect(immediate.exit).toBe(true);
  });

  it("trips exactly at mcap <= entry * (1 - dropPct) and names the figures", () => {
    const threshold = evaluateThesisBreakMcapStop(thesisBreakInput({ currentMcapUsd: 750_000 }));
    expect(threshold.breached).toBe(true);
    expect(threshold.exit).toBe(true);
    const above = evaluateThesisBreakMcapStop(thesisBreakInput({ currentMcapUsd: 750_001 }));
    expect(above.breached).toBe(false);
    const reasoning = threshold.reasoning ?? "";
    expect(reasoning).toContain("$1000000.00");
    expect(reasoning).toContain("$750000.00");
    expect(reasoning).toContain("25.00%");
    expect(reasoning).toContain("75.00%");
    expect(reasoning).toContain("age 60.0m");
  });

  it("defaults the confirmation window to 2 and the hold floor to 5 minutes", () => {
    expect(DEFAULT_THESIS_BREAK_CONFIRM_CYCLES).toBe(2);
    expect(DEFAULT_THESIS_BREAK_MIN_HOLD_MIN).toBe(5);
  });

  it("resolves the non-major leg market cap and ignores majors", () => {
    const stablecoins = new Set(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"]);
    const solMint = "So11111111111111111111111111111111111111112";
    expect(
      resolveNonMajorLegMarketCapUsd({
        tokenX: solMint,
        tokenY: "TokenMint1111111111111111111111111111111111",
        stats: { tokenXMarketCapUsd: 50_000_000_000, tokenYMarketCapUsd: 2_500_000 },
        stablecoinMints: stablecoins,
      }),
    ).toBe(2_500_000);
    // Both legs non-major: the worst-case (larger) cap is used, mirroring the
    // holder-cluster screen.
    expect(
      resolveNonMajorLegMarketCapUsd({
        tokenX: "MintA111111111111111111111111111111111111",
        tokenY: "MintB111111111111111111111111111111111111",
        stats: { tokenXMarketCapUsd: 400_000, tokenYMarketCapUsd: 900_000 },
        stablecoinMints: stablecoins,
      }),
    ).toBe(900_000);
    // Unknown caps fail open.
    expect(
      resolveNonMajorLegMarketCapUsd({
        tokenX: solMint,
        tokenY: "TokenMint1111111111111111111111111111111111",
        stats: null,
        stablecoinMints: stablecoins,
      }),
    ).toBeNull();
  });
});

describe("config: trailing TP and thesis-break knobs", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults both features OFF and documents the thesis hold floor", async () => {
    const cfg = await loadTestConfig();
    expect(cfg.trailingTpActivationPct).toBe(0);
    expect(cfg.trailingTpDropPct).toBe(0);
    expect(cfg.thesisBreakMcapDropPct).toBe(0);
    expect(cfg.thesisBreakMinHoldMin).toBe(5);
  });

  it("parses, clamps and loads the knobs through loadConfig", async () => {
    vi.stubEnv("TRAILING_TP_ACTIVATION_PCT", "0.05");
    vi.stubEnv("TRAILING_TP_DROP_PCT", "0.02");
    vi.stubEnv("THESIS_BREAK_MCAP_DROP_PCT", "0.25");
    vi.stubEnv("THESIS_BREAK_MIN_HOLD_MIN", "0");
    const cfg = await loadTestConfig();
    expect(cfg.trailingTpActivationPct).toBe(0.05);
    expect(cfg.trailingTpDropPct).toBe(0.02);
    expect(cfg.thesisBreakMcapDropPct).toBe(0.25);
    expect(cfg.thesisBreakMinHoldMin).toBe(0);

    vi.stubEnv("TRAILING_TP_ACTIVATION_PCT", "9");
    vi.stubEnv("TRAILING_TP_DROP_PCT", "9");
    vi.stubEnv("THESIS_BREAK_MCAP_DROP_PCT", "4");
    vi.stubEnv("THESIS_BREAK_MIN_HOLD_MIN", "99999");
    const clamped = await loadTestConfig();
    expect(clamped.trailingTpActivationPct).toBe(5);
    expect(clamped.trailingTpDropPct).toBe(2);
    expect(clamped.thesisBreakMcapDropPct).toBe(0.95);
    expect(clamped.thesisBreakMinHoldMin).toBe(1_440);
  });

  it("registers the keys sorted, hot-reloadable and DB-settable", () => {
    for (const key of [
      "TRAILING_TP_ACTIVATION_PCT",
      "TRAILING_TP_DROP_PCT",
      "THESIS_BREAK_MCAP_DROP_PCT",
      "THESIS_BREAK_MIN_HOLD_MIN",
    ]) {
      expect(KNOWN_CONFIG_KEYS).toContain(key);
      expect(findDbConfigSpec(key), `${key} must be DB-settable`).toBeDefined();
    }
    expect([...KNOWN_CONFIG_KEYS]).toEqual([...KNOWN_CONFIG_KEYS].sort());
    for (const field of [
      "trailingTpActivationPct",
      "trailingTpDropPct",
      "thesisBreakMcapDropPct",
      "thesisBreakMinHoldMin",
    ]) {
      expect(HOT_RELOADABLE_CONFIG_FIELD_NAMES.has(field), `${field} must hot-reload`).toBe(true);
    }
  });

  it("applies DB overrides with the env unset", () => {
    for (const spec of [
      ["TRAILING_TP_ACTIVATION_PCT", "0.05"],
      ["TRAILING_TP_DROP_PCT", "0.02"],
      ["THESIS_BREAK_MCAP_DROP_PCT", "0.25"],
      ["THESIS_BREAK_MIN_HOLD_MIN", "0"],
    ] as const) {
      vi.stubEnv(spec[0], undefined);
    }
    const base = defaultAppConfig();
    const applied = applyDbConfigOverrides(
      base,
      new Map([
        [dbConfigKey("TRAILING_TP_ACTIVATION_PCT"), "0.05"],
        [dbConfigKey("TRAILING_TP_DROP_PCT"), "0.02"],
        [dbConfigKey("THESIS_BREAK_MCAP_DROP_PCT"), "0.25"],
        [dbConfigKey("THESIS_BREAK_MIN_HOLD_MIN"), "0"],
      ]),
    );
    expect(applied.trailingTpActivationPct).toBe(0.05);
    expect(applied.trailingTpDropPct).toBe(0.02);
    expect(applied.thesisBreakMcapDropPct).toBe(0.25);
    expect(applied.thesisBreakMinHoldMin).toBe(0);
  });
});

describe("DB migration v62: entry_mcap_usd", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempDbPath(): string {
    const dir = mkdtempSync(join(tmpdir(), "prism-entry-mcap-"));
    tempDirs.push(dir);
    return join(dir, "prism.db");
  }

  function storeAt(dbPath: string): Promise<DbApi> {
    return Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          return yield* DbService;
        }),
        DbLive(dbPath),
      ),
    );
  }

  it("adds the column on a fresh database and round-trips the ENTER stamp", async () => {
    const dbPath = tempDbPath();
    const store = await storeAt(dbPath);
    const db = createDatabase(dbPath);
    try {
      // SAFETY: PRAGMA table_info returns one row per column with a string name field.
      const columns = db.query("PRAGMA table_info(positions)").all() as Array<{ name: string }>;
      expect(columns.map((c) => c.name)).toContain("entry_mcap_usd");
      // SAFETY: the migration ledger always has a single integer MAX(version) row.
      const maxVersion = db.query("SELECT MAX(version) AS v FROM _migrations").get() as {
        v: number;
      };
      expect(maxVersion.v).toBe(MAX_SUPPORTED_DB_MIGRATION_VERSION);

      const pos = {
        ...makePosition({
          poolAddress: POOL,
          positionId: "paper-entry-mcap",
        }),
        entryMcapUsd: 2_500_000,
      };
      await Effect.runPromise(store.savePosition(pos));
      const loaded = await Effect.runPromise(store.getPosition(pos.positionId));
      expect(loaded?.entryMcapUsd).toBe(2_500_000);
    } finally {
      db.close();
    }
  });

  it("carries the ORIGINAL entry mcap across a rebalance-shaped upsert", async () => {
    const dbPath = tempDbPath();
    const store = await storeAt(dbPath);
    const pos = {
      ...makePosition({
        poolAddress: POOL,
        positionId: "paper-rebalance-carry",
      }),
      entryMcapUsd: 1_000_000,
    };
    await Effect.runPromise(store.savePosition(pos));
    // A rebalance rebuilds the record from the tracked position (spread), but
    // even a record that lost the field must not wipe the thesis anchor: the
    // upsert COALESCEs the original value.
    await Effect.runPromise(
      store.savePosition({
        ...pos,
        lowerBinId: 4_700,
        upperBinId: 5_100,
        entryMcapUsd: null,
      }),
    );
    const loaded = await Effect.runPromise(store.getPosition(pos.positionId));
    expect(loaded?.entryMcapUsd).toBe(1_000_000);
    expect(loaded?.lowerBinId).toBe(4_700);
  });
});

describe("trailing take-profit wiring: live exit evaluation", () => {
  it("emits a [trailing-tp] EXIT when PnL retraces from an armed peak but stays in profit", async () => {
    const decisions = await runOneCycle(trailingTpLayer(), seedTrailingTpPosition());
    const exits = decisions.filter(
      (d) =>
        d.action === "EXIT" && d.poolAddress === POOL && d.reasoning.startsWith("[trailing-tp]"),
    );
    expect(exits, JSON.stringify(decisions.map((d) => d.reasoning))).toHaveLength(1);
    expect(exits[0]?.confidence).toBe(1);
    expect(exits[0]?.reasoning).toContain("take profit");
  });

  it("never emits a trailing TP at a loss after a gap-down through the trigger", async () => {
    // Pool at 120 vs entry 150: the equity is below the cost basis while the
    // stored peak (+20%) is still armed.
    const losingLayer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL, currentPrice: 120 }) }),
      configOverrides: {
        watchlistPools: [POOL],
        trailingTpActivationPct: 0.05,
        trailingTpDropPct: 0.02,
        maxOpenPositions: 1,
      },
    });
    const decisions = await runOneCycle(
      losingLayer,
      seedTrailingTpPosition({ cumulativeFeesClaimedUsd: 0 }),
    );
    expect(decisions.some((d) => d.reasoning.includes("[trailing-tp]"))).toBe(false);
  });

  it("stays inert when the feature is left at its 0 default", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL, currentPrice: 160 }) }),
      configOverrides: { watchlistPools: [POOL], maxOpenPositions: 1 },
    });
    const decisions = await runOneCycle(layer, seedTrailingTpPosition());
    expect(decisions.some((d) => d.reasoning.includes("[trailing-tp]"))).toBe(false);
  });
});

describe("thesis-break wiring: live exit evaluation", () => {
  function thesisLayer(overrides: Partial<AppConfig> = {}): TestLayer {
    return makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL, currentPrice: 150 }) }),
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            makeDatapiStats({
              address: POOL,
              tokenXMarketCapUsd: 50_000_000_000,
              tokenYMarketCapUsd: 700_000,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [POOL],
        thesisBreakMcapDropPct: 0.25,
        thesisBreakMinHoldMin: 0,
        maxOpenPositions: 1,
        scanIntervalMs: 300,
        ...overrides,
      },
    });
  }

  function mcapBrokenPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
    return {
      ...seedTrailingTpPosition({
        cumulativeFeesClaimedUsd: 0,
        highestValueUsd: null,
        entryMcapUsd: 1_000_000,
        timestamp: Date.now() - 600_000,
      }),
      ...overrides,
    };
  }

  it("requires two consecutive breaches, then exits on the second scan cycle", async () => {
    const decisions = await runOneCycle(thesisLayer(), mcapBrokenPosition(), 2);
    const thesisExits = decisions.filter(
      (d) => d.action === "EXIT" && d.reasoning.startsWith("[thesis-break]"),
    );
    expect(thesisExits, JSON.stringify(decisions.map((d) => d.reasoning))).toHaveLength(1);
    expect(thesisExits[0]?.reasoning).toContain("$1000000.00");
    expect(thesisExits[0]?.reasoning).toContain("$700000.00");
    expect(thesisExits[0]?.reasoning).toContain("thesis break EXIT");
  });

  it("stays inert when disabled at 0", async () => {
    const decisions = await runOneCycle(
      thesisLayer({ thesisBreakMcapDropPct: 0 }),
      mcapBrokenPosition(),
      2,
    );
    expect(decisions.some((d) => d.reasoning.includes("[thesis-break]"))).toBe(false);
  });

  it("fails open when the position has no entry mcap (legacy row)", async () => {
    const decisions = await runOneCycle(
      thesisLayer(),
      mcapBrokenPosition({ entryMcapUsd: null }),
      2,
    );
    expect(decisions.some((d) => d.reasoning.includes("[thesis-break]"))).toBe(false);
  });
});

describe("paper ENTER stamps the measured non-major-leg market cap", () => {
  it("persists entryMcapUsd from the Data API print and ignores the major leg", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL }) }),
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            makeDatapiStats({
              address: POOL,
              tokenXMarketCapUsd: 50_000_000_000,
              tokenYMarketCapUsd: 2_500_000,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [POOL],
        maxPositionsPerPool: 2,
        maxOpenPositions: 5,
      },
    });
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { fallbackMs: 5_000 });
      const db = yield* DbService;
      return yield* db.getAllPositions();
    });
    const positions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<PositionRecord>, Error, never>>(
        Effect.provide(test, layer),
      ),
    );
    const entered = positions.filter((p) => p.poolAddress === POOL);
    expect(entered.length, `expected one paper ENTER, got ${positions.length}`).toBe(1);
    expect(entered[0]?.entryMcapUsd).toBe(2_500_000);
  });
});

// ─── 30s risk watchdog wiring ────────────────────────────────────────────────

async function acquireDb(): Promise<DbApi> {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* DbService;
      }),
      DbLive(":memory:"),
    ),
  );
}

async function acquireStrategy() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* StrategyService;
      }),
      StrategyLive,
    ),
  );
}

interface WatchdogHarness {
  readonly rt: LiveProgramRuntime;
  readonly decisions: DecisionRecord[];
}

type PositionValueReader = NonNullable<AdapterApi["getPositionValueUsd"]>;

async function makeWatchdogHarness(options: {
  readonly config?: Partial<AppConfig>;
  readonly pools?: Record<string, PoolState>;
  readonly getPositionValueUsd?: PositionValueReader;
}): Promise<WatchdogHarness> {
  const db = await acquireDb();
  const strategy = await acquireStrategy();
  const config = defaultAppConfig({
    paperTrading: true,
    watchlistPools: [POOL],
    trailingTpActivationPct: 0.05,
    trailingTpDropPct: 0.02,
    ...options.config,
  });
  const baseAdapter = makeAdapter(
    options.pools ?? { [POOL]: makePool({ address: POOL, currentPrice: 160 }) },
  );
  const adapter: AdapterApi = {
    ...baseAdapter,
    ...(options.getPositionValueUsd !== undefined
      ? { getPositionValueUsd: options.getPositionValueUsd }
      : undefined),
  };
  const decisions: DecisionRecord[] = [];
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
    config,
    adapter,
    executionWalletAddress: null,
    autonomousExecution: null,
    strategy,
    memory: memoryStub,
    db,
    revenueConfigSvc: revenueStub,
    audit,
    alertSvc: {
      sendAlert: (_alert: EngineAlert) => Effect.void,
      recordFeeClaim: () => Effect.void,
    },
    trackedPositions: new Map<string, PositionRecord>(),
    tremorTracker: new TremorTracker(),
    shuttingDown: false,
    cycleInFlight: false,
    reconcileRequestedPools: new Set<string>(),
    unpricedExitWarnedPools: new Set<string>(),
    liveCycleSolPriceUsd: null,
    paperCashUsd: 10_000,
    paperRentLockedUsd: 0,
    entrySolPriceUsd: 0,
    thesisBreakBreachCount: new Map<string, number>(),
    paperCostDispatchDeps: () => ({
      ...paperCloseCostDepsFromConfig(config, null),
      solPriceUsd: config.solPriceUsd,
      rebalanceCostUsd: 0,
      debitPaperCash: (sizeUsd: number) => {
        if (Number.isFinite(sizeUsd) && sizeUsd >= 0) rt.paperCashUsd -= sizeUsd;
      },
      creditPaperCash: (netCreditUsd: number) => {
        if (Number.isFinite(netCreditUsd)) rt.paperCashUsd += netCreditUsd;
      },
      lockPaperRent: (rentLockUsd: number) => {
        if (Number.isFinite(rentLockUsd) && rentLockUsd >= 0) rt.paperRentLockedUsd += rentLockUsd;
      },
      releasePaperRent: (rentLockUsd: number) => {
        if (Number.isFinite(rentLockUsd) && rentLockUsd >= 0) {
          rt.paperRentLockedUsd = Math.max(rt.paperRentLockedUsd - rentLockUsd, 0);
        }
      },
    }),
    runnerDispatchDeps: () => ({ poolAprByAddress: new Map() }),
    harvestDispatchDeps: () => ({
      harvestGate: {
        harvestMinNetUsd: config.harvestMinNetUsd,
        harvestMaxCostPct: config.harvestMaxCostPct,
        harvestTxCostUsdEst: config.harvestTxCostUsdEst,
      },
    }),
    liveCostDispatchDeps: () => ({
      runnerSwapCostPct: config.runnerSwapCostPct,
      feeCaptureHarvestCostUsd: config.feeCaptureHarvestCostUsd,
    }),
    rugDispatchDeps: () => ({
      rugExitLossPct: config.rugExitLossPct,
      rugTokenBlockMs: config.rugTokenBlockMs,
      stablecoinMints: config.stablecoinMints,
    }),
    capitalMinTicketUsd: () => 0,
    effectiveMaxOpenPositions: () => config.maxOpenPositions,
  });
  installPositionRiskWatchdog(rt);
  return { rt, decisions };
}

function pollWatchdog(h: WatchdogHarness): Promise<void> {
  return Effect.runPromise(
    Effect.provideService(h.rt.runHeldPositionRiskPoll(), EntryPrepService, {
      prepareEntryTokens: () => Effect.succeed(undefined),
    }),
  );
}

async function seedWatchdogPosition(h: WatchdogHarness, position: PositionRecord): Promise<void> {
  h.rt.trackedPositions.set(position.positionId, position);
  await Effect.runPromise(h.rt.db.savePosition(position));
}

describe("trailing take-profit wiring: 30s risk watchdog", () => {
  it("fires the floored trailing TP on a fast poll and closes the position", async () => {
    const h = await makeWatchdogHarness({});
    const position = seedTrailingTpPosition({ positionId: "paper-watchdog-trailing-tp" });
    await seedWatchdogPosition(h, position);
    await pollWatchdog(h);
    const exit = h.decisions.find((d) => d.action === "EXIT");
    expect(exit, JSON.stringify(h.decisions.map((d) => d.reasoning))).toBeDefined();
    expect(exit?.reasoning).toContain("[trailing-tp]");
    expect(exit?.reasoning).toContain("[risk-watchdog]");
    expect(h.rt.trackedPositions.has(position.positionId)).toBe(false);
  });

  it("skips the trailing TP when the mark provenance is unknown (failed live read)", async () => {
    const h = await makeWatchdogHarness({
      getPositionValueUsd: () => Effect.succeed(null),
    });
    // A live-looking row whose value cannot be measured: the fallback mark is
    // not a verified valuation, so the trailing TP must never vote on it.
    const position = seedTrailingTpPosition({
      positionId: "live-watchdog-stale-mark",
      positionPubKey: "LivePositionPubkey1111111111111111111111111",
    });
    await seedWatchdogPosition(h, position);
    await pollWatchdog(h);
    expect(h.decisions.some((d) => d.reasoning.includes("[trailing-tp]"))).toBe(false);
    expect(h.rt.trackedPositions.has(position.positionId)).toBe(true);
  });
});
