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
import { Effect } from "effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import {
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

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
      `no [falling-knife-gate] row in: ${JSON.stringify(rows)}`,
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
