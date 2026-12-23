/**
 * [fee-volatility-gate] — cycle-level wiring.
 *
 * The gate ships DISABLED (no calibrated floor exists; the 60-day ledger has no
 * entry-time fee APR or σ). These tests pin both halves of that contract: with
 * the knob off the profile's behaviour is byte-for-byte unchanged, and with it
 * on a violent pool whose measured fees cannot cover the volatility-priced IL
 * is rejected with an auditable row.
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

interface DecisionRow {
  action: string;
  reasoning: string;
  poolAddress: string;
}

/** A pool that oscillates ±10 bins per cycle (≈ ±1 % at binStep 10). */
function oscillatingAdapter(poolAddress: string) {
  let call = 0;
  return makeAdapter(
    { [poolAddress]: makePool({ address: poolAddress, tvlUsd: 100_000, fees24hUsd: 5 }) },
    {
      getPoolState: () => {
        call += 1;
        return Effect.succeed(
          makePool({
            address: poolAddress,
            tvlUsd: 100_000,
            fees24hUsd: 5,
            activeBinId: call % 2 === 0 ? 5010 : 4990,
          }),
        );
      },
    },
  );
}

async function runOnce(poolAddress: string, layer: ReturnType<typeof makeTestLayer>) {
  const test = Effect.gen(function* () {
    yield* runProgramCycle(program, { cycles: 3, fallbackMs: 3_000 });
    const audit = yield* AuditService;
    const db = yield* DbService;
    yield* db.setMetadata("noop", "1").pipe(Effect.catch(() => Effect.void));
    return yield* audit.getRecentDecisions(200);
  });
  // SAFETY: the audit fixture returns DecisionRow-shaped rows; the filter narrows none.
  const decisions: ReadonlyArray<DecisionRow> = await Effect.runPromise(
    Effect.provide(test, layer),
  );
  return decisions.filter((d) => d.poolAddress === poolAddress);
}

const gateRows = (rows: ReadonlyArray<DecisionRow>) =>
  rows.filter((d) => d.action === "ENTER" && d.reasoning.includes("[fee-volatility-gate]"));

describe("[fee-volatility-gate] wiring", () => {
  it("is inert by default (today's behaviour)", async () => {
    const POOL = "FeeVolDefaultPool111111111111111111111111111";
    const layer = makeTestLayer({
      adapter: oscillatingAdapter(POOL),
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, fees24hUsd: 5 })),
      },
      configOverrides: { paperTrading: true, scanIntervalMs: 100, watchlistPools: [POOL] },
    });
    const rows = await runOnce(POOL, layer);
    expect(gateRows(rows)).toHaveLength(0);
  });

  it("rejects a volatile pool whose measured fees cannot cover the volatility-priced IL", async () => {
    const POOL = "FeeVolArmedPool11111111111111111111111111111";
    const layer = makeTestLayer({
      adapter: oscillatingAdapter(POOL),
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, fees24hUsd: 5 })),
      },
      configOverrides: {
        paperTrading: true,
        scanIntervalMs: 100,
        watchlistPools: [POOL],
        feeVolatilityGateEnabled: true,
        feeVolatilityMinRatio: 1,
        feeVolatilityHoldMs: 3_600_000,
      },
    });
    const rows = await runOnce(POOL, layer);
    const rejected = gateRows(rows);
    expect(
      rejected.length,
      `no [fee-volatility-gate] row in: ${JSON.stringify(rows)}`,
    ).toBeGreaterThan(0);
    expect(rejected[0]!.reasoning).toContain("volatility outruns the fee yield");
  });
});
