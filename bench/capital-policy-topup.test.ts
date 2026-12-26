/**
 * AX-CAP stage 2: the capital-policy arm that gates a launch scale-in TOP-UP.
 *
 * A runner scale-in is a REBALANCE carrying `rebalanceParams.topUp`. It never
 * reaches the ENTER gate, so before this arm it was sized off a flat per-lane
 * dollar cap with the derived policy having no vote. Dropping the top-up must
 * not lose the SCALE-IN state either: the band still moved, so the anchor price
 * and step count have to advance or the same price-step trigger re-fires every
 * cycle and re-issues an identical rebalance for the execution cost.
 */
import { describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import type { PositionRecord } from "../engine/db-service.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  asOwner,
  makeAdapter,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const POOL = "CapitalPolicyTopUpPool1111111111111111111111";
const POS = "runner-topup-pos";

/** A runner whose mark already fills its derived ticket, so the top-up is dropped. */
async function runCycleWithRunnerAtTicketCeiling(opts: { readonly nullEntryLegs?: boolean } = {}) {
  const rebalanceSpy = vi.fn(() =>
    Effect.succeed({ positionPubKey: POS, txSignatures: ["tx-rb"] }),
  );
  const layer = makeTestLayer({
    adapter: makeAdapter(
      {
        [POOL]: makePool({
          address: POOL,
          tokenX: USDC_MINT,
          tokenY: SOL_MINT,
          tokenXSymbol: "USDC",
          tokenYSymbol: "SOL",
          // 10% below the anchor, well past the 5% scale-in step.
          currentPrice: 90,
          tvlUsd: 500_000,
        }),
      },
      {
        hasWallet: () => true,
        rebalancePosition: rebalanceSpy,
        getPositionValueUsd: () => Effect.succeed(1_000),
        getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150, [USDC_MINT]: 1 }),
        getTokenDecimals: () => Effect.succeed(6),
      },
    ),
    configOverrides: {
      watchlistPools: [POOL],
      paperTrading: true,
      paperPortfolioUsd: 2_000,
      scanIntervalMs: 300,
      autoUpdate: false,
      taGateEnabled: false,
      launchRunnerScaleInEnabled: true,
      launchRunnerScaleInStepPct: 0.05,
      launchRunnerScaleInSizePct: 0.25,
      launchRunnerScaleInMaxSteps: 3,
      launchRunnerHalfWidthBins: 10,
      launchRunnerDipPct: 0,
      launchPositionMaxSizeUsd: 100,
      maxPositionsPerPool: 2,
      maxOpenPositions: 3,
      maxPositionLossPct: 0.9,
      trailingStopPct: 0.9,
      // Derived ticket = 50% of a $2,000 book = $1,000, which the position's
      // own $1,000 mark already fills: the top-up has no room and is dropped.
      capitalPolicyEnabled: true,
      capitalPerPositionPct: 0.5,
      capitalDeployedPct: 1,
    },
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(
      makePosition({
        poolAddress: POOL,
        positionId: POS,
        positionPubKey: POS,
        positionMode: "launch",
        launchRunner: true,
        launchRunnerAnchorPrice: 100,
        launchRunnerSteps: 0,
        depositedUsd: 1_000,
        currentValueUsd: 1_000,
        entryPriceUsd: 100,
        entryAmountXUsd: opts.nullEntryLegs === true ? null : 500,
        entryAmountYUsd: opts.nullEntryLegs === true ? null : 500,
        timestamp: Date.now() - 600_000,
      }),
    );
    // requireCycleComplete: a timeout must FAIL rather than return the first
    // cycle's results, which alone could satisfy every assertion below.
    yield* runProgramCycle(program, { fallbackMs: 6_000, cycles: 2, requireCycleComplete: true });
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(150);
    const positions = yield* db.getAllPositions();
    return { decisions, positions };
  });
  const result = await Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          decisions: ReadonlyArray<DecisionRow>;
          positions: ReadonlyArray<PositionRecord>;
        },
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
  return { ...result, rebalanceSpy };
}

describe("capital policy — the scale-in top-up arm", () => {
  it("leaves unknown entry legs unknown on a band-only scale-in", async () => {
    const { positions } = await runCycleWithRunnerAtTicketCeiling({ nullEntryLegs: true });
    const runner = positions.find((p) => p.positionId === POS);
    expect(runner, "the runner position must still be tracked").toBeDefined();
    // Reconciliation leaves null legs when the deposit was never observed; a
    // band-only move must not rewrite that "unknown" as a measured zero basis.
    expect(runner?.entryAmountXUsd).toBeNull();
    expect(runner?.entryAmountYUsd).toBeNull();
  }, 30_000);

  it("drops a top-up the policy will not fund but still advances the scale-in state", async () => {
    const { decisions, positions, rebalanceSpy } = await runCycleWithRunnerAtTicketCeiling();
    const scaleIn = decisions.filter((d) => d.reasoning.includes("[launch-scale-in]"));
    expect(scaleIn.length, "the scale-in trigger must fire").toBeGreaterThan(0);
    expect(
      scaleIn.some((d) => d.reasoning.includes("[capital-policy] scale-in top-up dropped")),
      `top-up must be dropped when the position already fills its ticket; got ${scaleIn
        .map((d) => d.reasoning.slice(0, 160))
        .join(" | ")}`,
    ).toBe(true);
    // Paper mode tracks the move in the position row, not through the chain
    // adapter (the spy stays untouched by design).
    expect(rebalanceSpy).not.toHaveBeenCalled();
    const runner = positions.find((p) => p.positionId === POS);
    expect(runner, "the runner position must still be tracked").toBeDefined();
    // The step is CONSUMED even without funding — otherwise the same trigger
    // re-fires every cycle.
    expect(runner?.launchRunnerSteps).toBe(1);
    // And no fresh capital moved: the cost basis is untouched by an unfunded move.
    expect(runner?.depositedUsd).toBe(1_000);
  }, 30_000);
});
