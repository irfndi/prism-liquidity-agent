/**
 * [overextension-gate] — the opt-in 1h entry-overextension guard
 * (`ENTRY_MAX_1H_PUMP_PCT`).
 *
 * Field basis (prism-new forensic audit): entering after a >+8% 1h vertical
 * pump lost -$14.18 across 21 trades (Cheese +25.7%/+18.4%, TAPP +17.3%,
 * SOLC +14.9%), while entries at <=+8% netted +$8.86 across 61 trades.
 *
 * The guard is ENTER-only: a pumped pool must never have its EXIT blocked.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import {
  ENTRY_OVEREXTENSION_ANCHOR_GRACE_MS,
  ENTRY_OVEREXTENSION_WINDOW_MS,
  evaluateEntryOverextension,
  resolveEntry1hPriceChangePct,
} from "../engine/entry-overextension.js";
import {
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

describe("evaluateEntryOverextension (pure)", () => {
  it("is completely inert at the default 0 ceiling (a +50% pump passes)", () => {
    expect(evaluateEntryOverextension({ priceChange1hPct: 50, max1hPumpPct: 0 })).toEqual({
      blocked: false,
      reason: null,
    });
    expect(evaluateEntryOverextension({ priceChange1hPct: 50, max1hPumpPct: -1 })).toEqual({
      blocked: false,
      reason: null,
    });
    expect(
      evaluateEntryOverextension({ priceChange1hPct: 50, max1hPumpPct: Number.POSITIVE_INFINITY }),
    ).toEqual({ blocked: false, reason: null });
  });

  it("fails open when the 1h change is unknown (cold/young pool, no 1h history)", () => {
    for (const priceChange1hPct of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(evaluateEntryOverextension({ priceChange1hPct, max1hPumpPct: 8 })).toEqual({
        blocked: false,
        reason: null,
      });
    }
  });

  it("blocks the forensic 1h pumps at max=8", () => {
    for (const [label, priceChange1hPct] of [
      ["Cheese", 25.7],
      ["TAPP", 17.3],
      ["SOLC", 14.9],
    ] as const) {
      const verdict = evaluateEntryOverextension({ priceChange1hPct, max1hPumpPct: 8 });
      expect(verdict.blocked, label).toBe(true);
      expect(verdict.reason).toBe(
        `[overextension-gate] 1h price jump +${priceChange1hPct.toFixed(1)}% exceeds max +8.0%`,
      );
    }
  });

  it("passes mild positive and negative 1h moves cleanly", () => {
    for (const priceChange1hPct of [7.9, 0, -12, -100]) {
      expect(evaluateEntryOverextension({ priceChange1hPct, max1hPumpPct: 8 })).toEqual({
        blocked: false,
        reason: null,
      });
    }
  });

  it("uses a strict `>` boundary: exactly 8.0 passes, 8.01 blocks", () => {
    expect(evaluateEntryOverextension({ priceChange1hPct: 8, max1hPumpPct: 8 }).blocked).toBe(
      false,
    );
    expect(evaluateEntryOverextension({ priceChange1hPct: 8.01, max1hPumpPct: 8 }).blocked).toBe(
      true,
    );
    expect(evaluateEntryOverextension({ priceChange1hPct: 7.999, max1hPumpPct: 8 }).blocked).toBe(
      false,
    );
  });
});

describe("resolveEntry1hPriceChangePct", () => {
  const nowMs = 1_000_000_000_000;

  it("returns null without a usable ~1h anchor", () => {
    expect(resolveEntry1hPriceChangePct({ anchors: [], currentPrice: 125.7, nowMs })).toBeNull();
    // A 30-minute-old anchor is younger than the 1h window: not a 1h change.
    expect(
      resolveEntry1hPriceChangePct({
        anchors: [{ currentPrice: 100, timestamp: nowMs - 30 * MINUTE }],
        currentPrice: 125.7,
        nowMs,
      }),
    ).toBeNull();
    // An anchor older than the scan-cadence grace is stale history.
    expect(
      resolveEntry1hPriceChangePct({
        anchors: [{ currentPrice: 100, timestamp: nowMs - 2 * HOUR }],
        currentPrice: 125.7,
        nowMs,
        graceMs: ENTRY_OVEREXTENSION_ANCHOR_GRACE_MS,
      }),
    ).toBeNull();
    expect(
      resolveEntry1hPriceChangePct({ anchors: [], currentPrice: Number.NaN, nowMs }),
    ).toBeNull();
    expect(
      resolveEntry1hPriceChangePct({
        anchors: [{ currentPrice: Number.NaN, timestamp: nowMs - HOUR }],
        currentPrice: 125.7,
        nowMs,
      }),
    ).toBeNull();
  });

  it("measures from the newest usable anchor at or before one hour ago", () => {
    const change = resolveEntry1hPriceChangePct({
      anchors: [
        { currentPrice: 100, timestamp: nowMs - ENTRY_OVEREXTENSION_WINDOW_MS },
        // Younger than 1h: must NOT be the anchor for the 1h change.
        { currentPrice: 90, timestamp: nowMs - 30 * MINUTE },
      ],
      currentPrice: 125.7,
      nowMs,
    });
    expect(change).not.toBeNull();
    expect(change).toBeCloseTo(25.7, 5);
  });

  it("prefers the anchor closest to exactly one hour ago among eligible rows", () => {
    const change = resolveEntry1hPriceChangePct({
      anchors: [
        { currentPrice: 80, timestamp: nowMs - 90 * MINUTE },
        { currentPrice: 100, timestamp: nowMs - HOUR },
      ],
      currentPrice: 125.7,
      nowMs,
    });
    expect(change).toBeCloseTo(25.7, 5);
  });
});

function saveAnchor(poolAddress: string, price: number, timestamp: number) {
  return Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.saveSnapshot({
      poolAddress,
      timestamp,
      activeBinId: 5000,
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 30,
      currentPrice: price,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
      statsSource: "datapi",
    });
  });
}

/** Adapter serving one pool with a FRESH observation timestamp at read time,
 *  so a seeded `Date.now() - 1h` anchor sits exactly inside the 1h window. */
function freshTimestampAdapter(poolAddress: string, currentPrice: number) {
  const pool = makePool({
    address: poolAddress,
    tvlUsd: 100_000,
    fees24hUsd: 300,
    currentPrice,
  });
  return makeAdapter(
    { [poolAddress]: pool },
    {
      getPoolState: (address: string) =>
        address === poolAddress
          ? Effect.succeed({ ...pool, timestamp: Date.now() })
          : Effect.fail(new Error(`unknown pool ${address}`)),
    },
  );
}

async function runSinglePoolCycle(args: {
  poolAddress: string;
  currentPrice: number;
  max1hPumpPct: number;
  anchor: { readonly price: number; readonly timestamp: number } | null;
}): Promise<ReadonlyArray<DecisionRow>> {
  const layer = makeTestLayer({
    adapter: freshTimestampAdapter(args.poolAddress, args.currentPrice),
    datapi: {
      getPoolData: (address: string) =>
        Effect.succeed(makeDatapiStats({ address, fees24hUsd: 300 })),
    },
    configOverrides: {
      paperTrading: true,
      scanIntervalMs: 200,
      watchlistPools: [args.poolAddress],
      entryMax1hPumpPct: args.max1hPumpPct,
    },
  });
  const test = Effect.gen(function* () {
    if (args.anchor !== null) {
      yield* saveAnchor(args.poolAddress, args.anchor.price, args.anchor.timestamp);
    }
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 3_000 });
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(200);
  });
  // SAFETY: the audit fixture returns DecisionRow-shaped rows; no narrowing needed.
  return (await Effect.runPromise(Effect.provide(test, layer))) as ReadonlyArray<DecisionRow>;
}

const overextensionRows = (rows: ReadonlyArray<DecisionRow>) =>
  rows.filter((d) => d.action === "ENTER" && d.reasoning.includes("[overextension-gate]"));

describe("[overextension-gate] live gate integration", () => {
  it("blocks ENTER with an audited row while EXIT on a pumped pool still executes", async () => {
    const ENTER_POOL = "OverextensionEnterPool1111111111111111111111";
    const EXIT_POOL = "OverextensionExitPool11111111111111111111111";
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {
          [ENTER_POOL]: makePool({ address: ENTER_POOL, currentPrice: 125.7 }),
          [EXIT_POOL]: makePool({ address: EXIT_POOL, currentPrice: 125.7 }),
        },
        {
          getPoolState: (address: string) => {
            const pool = {
              [ENTER_POOL]: makePool({ address: ENTER_POOL, currentPrice: 125.7 }),
              [EXIT_POOL]: makePool({ address: EXIT_POOL, currentPrice: 125.7 }),
            }[address];
            return pool === undefined
              ? Effect.fail(new Error(`unknown pool ${address}`))
              : Effect.succeed({ ...pool, timestamp: Date.now() });
          },
        },
      ),
      datapi: {
        getPoolData: (address: string) =>
          Effect.succeed(makeDatapiStats({ address, fees24hUsd: 300 })),
      },
      configOverrides: {
        paperTrading: true,
        scanIntervalMs: 200,
        watchlistPools: [ENTER_POOL, EXIT_POOL],
        entryMax1hPumpPct: 8,
        maxPositionAgeMs: HOUR,
        // Isolate the max-age EXIT from slower economic exits.
        minYieldExitAgeMs: 999_999_999_999,
        trailingStopConfirmCycles: 99,
      },
    });
    const test = Effect.gen(function* () {
      const anchorTs = Date.now() - HOUR;
      yield* saveAnchor(ENTER_POOL, 100, anchorTs);
      yield* saveAnchor(EXIT_POOL, 100, anchorTs);
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: EXIT_POOL,
          timestamp: Date.now() - 2 * HOUR,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          highestValueUsd: 1_000,
        }),
      );
      yield* runProgramCycle(program, { cycles: 1, fallbackMs: 4_000 });
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(200);
    });
    // SAFETY: the audit fixture returns DecisionRow-shaped rows; no narrowing needed.
    const decisions = (await Effect.runPromise(
      Effect.provide(test, layer),
    )) as ReadonlyArray<DecisionRow>;

    const blocked = overextensionRows(decisions.filter((d) => d.poolAddress === ENTER_POOL));
    expect(
      blocked.length,
      `no [overextension-gate] row in: ${stringifySafe(decisions)}`,
    ).toBeGreaterThan(0);
    expect(blocked[0]!.reasoning).toContain("1h price jump +25.7% exceeds max +8.0%");
    expect(blocked[0]!.executed).toBe(false);

    const ageExit = decisions.find(
      (d) => d.poolAddress === EXIT_POOL && d.reasoning.includes("[max-position-age]"),
    );
    expect(
      ageExit,
      `EXIT must not be affected by [overextension-gate]: ${stringifySafe(decisions)}`,
    ).toBeDefined();
    expect(ageExit?.action).toBe("EXIT");
    expect(ageExit?.executed).toBe(true);
  }, 20_000);

  it("passes the same pump when the knob is 0 (inert)", async () => {
    const POOL = "OverextensionDisabledPool11111111111111111111";
    const decisions = await runSinglePoolCycle({
      poolAddress: POOL,
      currentPrice: 125.7,
      max1hPumpPct: 0,
      anchor: { price: 100, timestamp: Date.now() - HOUR },
    });
    expect(overextensionRows(decisions.filter((d) => d.poolAddress === POOL))).toHaveLength(0);
  }, 20_000);

  it("passes a cold pool with no 1h history (fail open)", async () => {
    const POOL = "OverextensionColdPool11111111111111111111111";
    const decisions = await runSinglePoolCycle({
      poolAddress: POOL,
      currentPrice: 125.7,
      max1hPumpPct: 8,
      anchor: null,
    });
    expect(overextensionRows(decisions.filter((d) => d.poolAddress === POOL))).toHaveLength(0);
  }, 20_000);

  it("passes a mild 1h move at or below the ceiling", async () => {
    const POOL = "OverextensionMildPool111111111111111111111111";
    const decisions = await runSinglePoolCycle({
      poolAddress: POOL,
      currentPrice: 107.9,
      max1hPumpPct: 8,
      anchor: { price: 100, timestamp: Date.now() - HOUR },
    });
    expect(overextensionRows(decisions.filter((d) => d.poolAddress === POOL))).toHaveLength(0);
  }, 20_000);

  it("blocks exactly the seeded Cheese-style +25.7% pump", async () => {
    const POOL = "OverextensionCheesePool111111111111111111111111";
    const decisions = await runSinglePoolCycle({
      poolAddress: POOL,
      currentPrice: 125.7,
      max1hPumpPct: 8,
      anchor: { price: 100, timestamp: Date.now() - HOUR },
    });
    const rows = overextensionRows(decisions.filter((d) => d.poolAddress === POOL));
    expect(rows.length, `rows: ${stringifySafe(decisions)}`).toBeGreaterThan(0);
    expect(rows[0]!.reasoning).toContain("+25.7%");
    expect(rows[0]!.riskResult?.approved).toBe(false);
  }, 20_000);
});
