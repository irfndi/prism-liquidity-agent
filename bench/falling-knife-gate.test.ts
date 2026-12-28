/**
 * [falling-knife-gate] — the NORMAL-lane companion to [drift-gate].
 *
 * [drift-gate] reads the in-memory recent-bin ring and therefore fails OPEN on
 * a cold ring (fresh process, young pool). The DB snapshot anchor still knows
 * whether the pool bled over the last ~24h, so this gate rejects a non-major
 * pool whose known 24h change is a hard drop — the entry class that cost
 * Cheese/SOL −$4.70 on 2026-12-23 05:16 (~24h after a loss-cap close, token
 * −36% on the day), which a 12h pool cooldown cannot reach.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import {
  FallingKnifeHysteresisTracker,
  type FallingKnifeHysteresisVerdict,
} from "../engine/falling-knife.js";
import { evaluateFallingKnifeHysteresisKernel } from "../engine/cycle/falling-knife-kernels.js";
import {
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const HOUR = 60 * 60 * 1000;

interface DecisionRow {
  action: string;
  reasoning: string;
  poolAddress: string;
  executed: boolean;
}

/** Config overrides for one case; the extra keys are added only when a case sets them. */
function buildConfigOverrides(
  poolAddress: string,
  opts: {
    blockEnabled?: boolean;
    stablecoinMints?: ReadonlySet<string>;
  },
) {
  const base = { paperTrading: true, scanIntervalMs: 200, watchlistPools: [poolAddress] };
  if (opts.blockEnabled === false && opts.stablecoinMints !== undefined) {
    return {
      ...base,
      normalLaneFallingKnifeBlockEnabled: false,
      stablecoinMints: opts.stablecoinMints,
    };
  }
  if (opts.blockEnabled === false) {
    return { ...base, normalLaneFallingKnifeBlockEnabled: false };
  }
  if (opts.stablecoinMints !== undefined) {
    return { ...base, stablecoinMints: opts.stablecoinMints };
  }
  return base;
}

function layerFor(
  poolAddress: string,
  opts: {
    currentPrice: number;
    tokenX?: string;
    tokenY?: string;
    blockEnabled?: boolean;
    stablecoinMints?: ReadonlySet<string>;
  },
) {
  const poolOverrides: Parameters<typeof makePool>[0] = {
    address: poolAddress,
    tvlUsd: 100_000,
    fees24hUsd: 300,
    currentPrice: opts.currentPrice,
  };
  if (opts.tokenX !== undefined) poolOverrides.tokenX = opts.tokenX;
  if (opts.tokenY !== undefined) poolOverrides.tokenY = opts.tokenY;
  const configOverrides = buildConfigOverrides(poolAddress, opts);
  return makeTestLayer({
    adapter: makeAdapter({ [poolAddress]: makePool(poolOverrides) }),
    datapi: {
      getPoolData: () => Effect.succeed(makeDatapiStats({ address: poolAddress, fees24hUsd: 300 })),
    },
    configOverrides,
  });
}

async function runOnce(poolAddress: string, layer: ReturnType<typeof layerFor>, seed: boolean) {
  const test = Effect.gen(function* () {
    if (seed) {
      // The anchor belongs to THIS pool; save it under the pool address.
      const db = yield* DbService;
      const anchor = Date.now() - 21 * HOUR;
      yield* db.saveSnapshot({
        poolAddress,
        timestamp: anchor,
        activeBinId: 5000,
        tvlUsd: 100_000,
        volume24hUsd: 30_000,
        fees24hUsd: 300,
        apr: 30,
        currentPrice: 100,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
        statsSource: "datapi",
      });
    }
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 3_000 });
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(200);
  });
  // SAFETY: the audit fixture returns DecisionRow-shaped rows; the filter narrows none.
  const decisions: ReadonlyArray<DecisionRow> = await Effect.runPromise(
    Effect.provide(test, layer),
  );
  return decisions.filter((d) => d.poolAddress === poolAddress);
}

const knifeRows = (rows: ReadonlyArray<DecisionRow>) =>
  rows.filter((d) => d.action === "ENTER" && d.reasoning.includes("[falling-knife-gate]"));

describe("[falling-knife-gate] normal-lane cold-ring ENTER block", () => {
  it("unknown drift (no 24h anchor) passes — a cold start is never blocked", async () => {
    const POOL = "KnifeGateColdPool1111111111111111111111111111";
    const rows = await runOnce(POOL, layerFor(POOL, { currentPrice: 74 }), false);
    expect(knifeRows(rows)).toHaveLength(0);
  });

  it("known −26% drop blocks a non-major pool", async () => {
    const POOL = "KnifeGateDropPool1111111111111111111111111111";
    const rows = await runOnce(POOL, layerFor(POOL, { currentPrice: 74 }), true);
    const blocked = knifeRows(rows);
    expect(
      blocked.length,
      `no [falling-knife-gate] row in: ${stringifySafe(rows)}`,
    ).toBeGreaterThan(0);
    expect(blocked[0]!.reasoning).toContain("falling knife, no entry");
    expect(blocked[0]!.executed).toBe(false);
  });

  it("the same drop on a major-only pool passes", async () => {
    const POOL = "KnifeGateMajorPool111111111111111111111111111";
    const rows = await runOnce(
      POOL,
      layerFor(POOL, {
        currentPrice: 74,
        tokenX: SOL_MINT,
        tokenY: USDC_MINT,
        stablecoinMints: new Set([USDC_MINT]),
      }),
      true,
    );
    expect(knifeRows(rows)).toHaveLength(0);
  });

  it("the knob turning it off restores the old behaviour", async () => {
    const POOL = "KnifeGateDisabledPool1111111111111111111111111";
    const rows = await runOnce(
      POOL,
      layerFor(POOL, { currentPrice: 74, blockEnabled: false }),
      true,
    );
    expect(knifeRows(rows)).toHaveLength(0);
  });

  it("a drop inside the floor (−10%) is not a falling knife", async () => {
    const POOL = "KnifeGateShallowPool11111111111111111111111111";
    const rows = await runOnce(POOL, layerFor(POOL, { currentPrice: 90 }), true);
    expect(knifeRows(rows)).toHaveLength(0);
  });
});

describe("falling-knife hysteresis (SOLC/SOL 1-tick cliff)", () => {
  const T0 = 1_000_000_000;
  const base = {
    driftKnown: false,
    hasNonMajorLeg: true,
    dropFloorPct: 0.25,
    hysteresisPct: 0.05,
    cooldownMs: 1_800_000,
  };

  async function evaluateFallingKnifeHysteresis(
    input: Omit<Parameters<typeof evaluateFallingKnifeHysteresisKernel>[0], "name">,
  ): Promise<FallingKnifeHysteresisVerdict> {
    const outcome = await Effect.runPromise(evaluateFallingKnifeHysteresisKernel(input));
    return outcome.verdict;
  }

  it("trips at −26.5% and stays blocked at −24.9% ten minutes later", async () => {
    const fresh = await evaluateFallingKnifeHysteresis({ ...base, changePct: -0.265, nowMs: T0 });
    expect(fresh.blocked).toBe(true);
    expect(fresh.mode).toBe("fresh");
    expect(fresh.trippedAtMs).toBe(T0);

    const later = await evaluateFallingKnifeHysteresis({
      ...base,
      changePct: -0.249,
      nowMs: T0 + 10 * 60_000,
      lastTripAtMs: fresh.trippedAtMs ?? undefined,
    });
    expect(later.blocked).toBe(true);
    expect(later.mode).toBe("active");
    expect(later.trippedAtMs).toBe(T0);
  });

  it("clears early only once the change recovers strictly above −(floor − hysteresis) = −20%", async () => {
    const atBoundary = await evaluateFallingKnifeHysteresis({
      ...base,
      changePct: -0.2,
      nowMs: T0 + 10 * 60_000,
      lastTripAtMs: T0,
    });
    expect(atBoundary.blocked).toBe(true);
    const recovered = await evaluateFallingKnifeHysteresis({
      ...base,
      changePct: -0.195,
      nowMs: T0 + 10 * 60_000,
      lastTripAtMs: T0,
    });
    expect(recovered.blocked).toBe(false);
    expect(recovered.recovered).toBe(true);
    expect(recovered.trippedAtMs).toBeNull();
  });

  it("clears after the 30m cooldown expires when the change is above the raw drop floor", async () => {
    const expired = await evaluateFallingKnifeHysteresis({
      ...base,
      changePct: -0.249,
      nowMs: T0 + 30 * 60_000,
      lastTripAtMs: T0,
    });
    expect(expired.blocked).toBe(false);
    expect(expired.trippedAtMs).toBeNull();
    expect(expired.recovered).toBe(false);
  });

  it("re-trips fresh after the cooldown when the change is still below the drop floor", async () => {
    const retripped = await evaluateFallingKnifeHysteresis({
      ...base,
      changePct: -0.265,
      nowMs: T0 + 30 * 60_000,
      lastTripAtMs: T0,
    });
    expect(retripped.blocked).toBe(true);
    expect(retripped.mode).toBe("fresh");
    expect(retripped.trippedAtMs).toBe(T0 + 30 * 60_000);
  });

  it("never trips without a non-major leg or a known change, and hysteresis=0 clears at the floor", async () => {
    expect(
      (
        await evaluateFallingKnifeHysteresis({
          ...base,
          hasNonMajorLeg: false,
          changePct: -0.9,
          nowMs: T0,
        })
      ).blocked,
    ).toBe(false);
    expect(
      (await evaluateFallingKnifeHysteresis({ ...base, changePct: null, nowMs: T0 })).blocked,
    ).toBe(false);
    expect(
      (
        await evaluateFallingKnifeHysteresis({
          ...base,
          hysteresisPct: 0,
          changePct: -0.249,
          nowMs: T0 + 10 * 60_000,
          lastTripAtMs: T0,
        })
      ).blocked,
    ).toBe(false);
  });

  it("tracks per-pool trips in the bounded tracker", () => {
    const tracker = new FallingKnifeHysteresisTracker();
    tracker.record("pool-a", 123);
    expect(tracker.get("pool-a")).toBe(123);
    tracker.clear("pool-a");
    expect(tracker.get("pool-a")).toBeUndefined();
  });
});

describe("[falling-knife-gate] SOLC/SOL multi-cycle regression", () => {
  it("−26.5% trips, −24.9% ten minutes later stays blocked by hysteresis, −19.5% clears", async () => {
    const POOL = "KnifeGateHysteresisPool111111111111111111111";
    const prices = [73.5, 75.1, 80.5];
    let phase = 0;
    const baseAdapter = makeAdapter({
      [POOL]: makePool({
        address: POOL,
        tvlUsd: 100_000,
        fees24hUsd: 300,
        currentPrice: prices[0]!,
      }),
    });
    const adapter = {
      ...baseAdapter,
      getPoolState: (poolAddress: string, opts?: { readonly skipStats?: boolean }) =>
        poolAddress === POOL
          ? baseAdapter.getPoolState(poolAddress, opts).pipe(
              Effect.map((pool) => ({
                ...pool,
                currentPrice: prices[Math.min(phase, prices.length - 1)]!,
                timestamp: Date.now(),
              })),
            )
          : baseAdapter.getPoolState(poolAddress, opts),
    };
    const layer = makeTestLayer({
      adapter,
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, fees24hUsd: 300 })),
      },
      configOverrides: {
        paperTrading: true,
        scanIntervalMs: 200,
        watchlistPools: [POOL],
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      const anchor = Date.now() - 21 * HOUR;
      yield* db.saveSnapshot({
        poolAddress: POOL,
        timestamp: anchor,
        activeBinId: 5000,
        tvlUsd: 100_000,
        volume24hUsd: 30_000,
        fees24hUsd: 300,
        apr: 30,
        currentPrice: 100,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
        statsSource: "datapi",
      });
      yield* runProgramCycle(program, {
        cycles: prices.length,
        fallbackMs: 6_000,
        until: () => {
          phase += 1;
          return phase >= prices.length;
        },
      });
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(200);
    });
    const decisions: ReadonlyArray<DecisionRow> = await Effect.runPromise(
      Effect.provide(test, layer),
    );
    const rows = knifeRows(decisions.filter((d) => d.poolAddress === POOL));
    expect(rows, `knife rows: ${stringifySafe(rows)}`).toHaveLength(2);
    const freshRow = rows.find((row) => row.reasoning.includes("-26.5%"));
    const activeRow = rows.find((row) => row.reasoning.includes("-24.9%"));
    expect(freshRow, `missing fresh trip row: ${stringifySafe(rows)}`).toBeDefined();
    expect(freshRow!.reasoning).toContain("falling knife, no entry");
    expect(activeRow, `missing hysteresis row: ${stringifySafe(rows)}`).toBeDefined();
    expect(activeRow!.reasoning).toContain("-24.9%");
    expect(activeRow!.reasoning).toContain("-20%");
    expect(activeRow!.executed).toBe(false);
    expect(rows.some((row) => row.reasoning.includes("-19.5%"))).toBe(false);
  });
});
