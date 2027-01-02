/**
 * Lifetime per-position rebalance cap (`MAX_REBALANCES_PER_POSITION`,
 * default 0 = off).
 *
 * Contract under test:
 * - the pure integer kernel (TS projection of the Lean/Blood twins) blocks
 *   ONLY a REBALANCE whose recorded lifetime count reached an armed cap;
 * - `0` is completely inert and EXIT stays sovereign for every count/cap pair;
 * - the lifetime count is a projection of the existing `position_events`
 *   REBALANCE rows (no schema change, no migration);
 * - the shared risk gate consumes the precomputed verdict, and the live
 *   decision tail projects it fail-open (disabled cap / unreadable ledger /
 *   non-REBALANCE decision never blocks);
 * - the frozen Blood oracle agrees with the production TS kernel on every
 *   integer input.
 */
import { describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import { evaluateRisk, riskConfigFromAppConfig, type RiskConfig } from "../engine/risk-service.js";
import type {
  RiskCapitalExitOverrides,
  RiskOpsGuardOverrides,
  RiskWalletReserveOverrides,
} from "../engine/contracts/strategy-and-risk.js";
import type { RiskContext } from "../engine/services.js";
import {
  REBALANCE_COUNT_CAP_TAG,
  countLifetimeRebalances,
  normalizeRebalanceCounter,
  rebalanceCountCapVerdict,
} from "../engine/rebalance-count-cap.js";
import { evaluateRebalanceCountCapKernel } from "../engine/blood-rebalance-count-cap-kernels.js";
import { resolveRebalanceCountCapVerdict } from "../engine/cycle/rebalance-count-cap-gate.js";
import { expectedOfRow } from "../scripts/blood/oracle-rebalance-count-cap.js";
import type { AgentDecision, Position } from "../engine/types.js";
import { defaultAppConfig } from "./helpers.js";

const POOL = "RebalanceCapPool1111111111111111111111111111";
const POSITION_ID = "pos-rebalance-cap";

const WALLET_RESERVE: RiskWalletReserveOverrides = {
  drawdownExceeded: false,
  withinAllocationCap: true,
  allocationHeadroomUsd: 0,
};
const CAPITAL_EXIT: RiskCapitalExitOverrides = {
  exitPriorityApproved: false,
  stopLossBreached: false,
};
const OPS_GUARDS: RiskOpsGuardOverrides = {
  haltBlocksEnter: false,
  poolCountBlocksEnter: false,
};

function openPosition(overrides: Partial<Position> = {}): Position {
  return {
    id: POSITION_ID,
    poolAddress: POOL,
    poolName: "TOKEN/QUOTE",
    lowerBinId: 4_990,
    upperBinId: 5_010,
    liquidityShares: 0n,
    depositedUsd: 100,
    currentValueUsd: 100,
    unrealizedPnlUsd: 0,
    feesEarnedUsd: 0,
    openedAt: 1_000,
    ...overrides,
  };
}

function makeCtx(overrides: Partial<RiskContext> = {}): RiskContext {
  return {
    openPositions: [openPosition()],
    portfolioValueUsd: 10_000,
    recentPnlUsd: 0,
    poolAddress: POOL,
    activeBinId: 5_000,
    positionId: POSITION_ID,
    ...overrides,
  };
}

function rebalanceDecision(overrides: Partial<AgentDecision> = {}): AgentDecision {
  return {
    action: "REBALANCE",
    poolAddress: POOL,
    positionId: POSITION_ID,
    confidence: 0.9,
    reasoning: "recenter range",
    rebalanceParams: { newLowerBinId: 4_990, newUpperBinId: 5_010, slippageBps: 50 },
    ...overrides,
  };
}

function riskConfigFor(maxRebalancesPerPosition: number): RiskConfig {
  // Projected through the production AppConfig → RiskConfig path so the new
  // config field is proven to reach the gate, not just the RiskConfig shape.
  return riskConfigFromAppConfig(defaultAppConfig({ maxRebalancesPerPosition }));
}

/** The kernel's blocked verdict for a REBALANCE at `count` vs `max`. */
function blockedVerdict(rebalanceCount: number, maxRebalances: number) {
  return rebalanceCountCapVerdict({
    action: "REBALANCE",
    rebalanceCount,
    maxRebalances,
  });
}

function withDb<T>(fn: (db: DbApi) => Effect.Effect<T, Error>): Promise<T> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      return yield* fn(db);
    }).pipe(Effect.provide(DbLive(":memory:"))),
  );
}

describe("rebalance-count-cap kernel", () => {
  it("never blocks a default-off cap (0) for any action or count", () => {
    for (const action of ["EXIT", "REBALANCE", "ENTER", "HOLD", "SETTLEMENT"]) {
      for (const count of [0, 1, 3, 5, 50, 999]) {
        const verdict = rebalanceCountCapVerdict({
          action,
          rebalanceCount: count,
          maxRebalances: 0,
        });
        expect(verdict.blocked).toBe(false);
        expect(verdict.reason).toBeNull();
      }
    }
  });

  it("never blocks EXIT, ENTER or HOLD at or beyond a cap (exit sovereignty)", () => {
    for (const action of ["EXIT", "ENTER", "HOLD", "SETTLEMENT"]) {
      for (const count of [1, 5, 500]) {
        const verdict = rebalanceCountCapVerdict({
          action,
          rebalanceCount: count,
          maxRebalances: 1,
        });
        expect(verdict.blocked).toBe(false);
      }
    }
    expect(
      rebalanceCountCapVerdict({
        action: "EXIT",
        rebalanceCount: 500,
        maxRebalances: 1,
      }).blocked,
    ).toBe(false);
  });

  it("allows a count below the armed cap and blocks at/above it", () => {
    expect(blockedVerdict(0, 3).blocked).toBe(false);
    expect(blockedVerdict(2, 3).blocked).toBe(false);
    const at = blockedVerdict(3, 3);
    expect(at.blocked).toBe(true);
    expect(at.reason).toContain(REBALANCE_COUNT_CAP_TAG);
    expect(at.reason).toContain("MAX_REBALANCES_PER_POSITION 3");
    expect(at.reason).toContain("3 lifetime rebalances");
    expect(blockedVerdict(7, 3).blocked).toBe(true);
  });

  it("normalizes malformed counters and floors fractions", () => {
    expect(normalizeRebalanceCounter(undefined)).toBe(0);
    expect(normalizeRebalanceCounter(null)).toBe(0);
    expect(normalizeRebalanceCounter(Number.NaN)).toBe(0);
    expect(normalizeRebalanceCounter(Number.POSITIVE_INFINITY)).toBe(0);
    expect(normalizeRebalanceCounter(-4)).toBe(0);
    expect(normalizeRebalanceCounter(3.9)).toBe(3);
    // Unknown count (undefined) fails open: it projects as zero.
    expect(
      rebalanceCountCapVerdict({
        action: "REBALANCE",
        rebalanceCount: undefined,
        maxRebalances: 1,
      }).blocked,
    ).toBe(false);
    // An unrepresentable cap fails open rather than blocking.
    expect(
      rebalanceCountCapVerdict({
        action: "REBALANCE",
        rebalanceCount: 9,
        maxRebalances: Number.NaN,
      }).blocked,
    ).toBe(false);
  });

  it("maps actions to the shared integer codes", () => {
    // Fixed contract with Lean `rebalance_cap_action_*` and the Blood kernel:
    // 0 = EXIT, 1 = REBALANCE, 2 = ENTER, 3 = HOLD, 255 = unknown.
    const code = (action: string) =>
      rebalanceCountCapVerdict({ action, rebalanceCount: 0, maxRebalances: 0 }).actionCode;
    expect(code("EXIT")).toBe(0);
    expect(code("REBALANCE")).toBe(1);
    expect(code("ENTER")).toBe(2);
    expect(code("HOLD")).toBe(3);
    expect(code("SETTLEMENT")).toBe(255);
  });

  it("counts only REBALANCE ledger rows as lifetime rebalances", () => {
    expect(
      countLifetimeRebalances([
        { event: "ENTER" },
        { event: "REBALANCE" },
        { event: "CLAIM" },
        { event: "REBALANCE" },
        { event: "COMPOUND" },
        { event: "EXIT_ATTEMPT" },
      ]),
    ).toBe(2);
    expect(countLifetimeRebalances([])).toBe(0);
  });

  it("agrees with the frozen Blood oracle on every integer input", () => {
    const actions = ["EXIT", "REBALANCE", "ENTER", "HOLD", "SETTLEMENT"];
    for (const action of actions) {
      for (const count of [0, 1, 2, 3, 4, 5, 9, 25, 999]) {
        for (const max of [0, 1, 2, 3, 5, 10, 1000]) {
          const verdict = rebalanceCountCapVerdict({
            action,
            rebalanceCount: count,
            maxRebalances: max,
          });
          expect(
            expectedOfRow({
              action_code: verdict.actionCode,
              rebalance_count: verdict.rebalanceCount,
              max_rebalances: verdict.maxRebalances,
            }).blocked,
          ).toBe(verdict.blocked);
        }
      }
    }
  });

  it("returns the TypeScript verdict from the Blood wrapper when no worker is configured", async () => {
    const verdict = await evaluateRebalanceCountCapKernel(
      { action: "REBALANCE", rebalanceCount: 5, maxRebalances: 5 },
      { env: {} },
    );
    expect(verdict.blocked).toBe(true);
    expect(verdict.reason).toContain(REBALANCE_COUNT_CAP_TAG);
    const exit = await evaluateRebalanceCountCapKernel(
      { action: "EXIT", rebalanceCount: 5, maxRebalances: 5 },
      { env: {} },
    );
    expect(exit.blocked).toBe(false);
  });
});

describe("risk gate 1a (lifetime rebalance cap)", () => {
  it("blocks a capped REBALANCE with the audited reason", () => {
    const result = evaluateRisk(
      riskConfigFor(2),
      rebalanceDecision(),
      makeCtx({ rebalanceCapVerdict: blockedVerdict(2, 2) }),
      WALLET_RESERVE,
      CAPITAL_EXIT,
      OPS_GUARDS,
    );
    expect(result.approved).toBe(false);
    expect(result.reason).toContain(REBALANCE_COUNT_CAP_TAG);
    expect(result.reason).toContain("MAX_REBALANCES_PER_POSITION 2");
  });

  it("allows a REBALANCE while the count is below the cap", () => {
    const result = evaluateRisk(
      riskConfigFor(2),
      rebalanceDecision(),
      makeCtx({ rebalanceCapVerdict: blockedVerdict(1, 2) }),
      WALLET_RESERVE,
      CAPITAL_EXIT,
      OPS_GUARDS,
    );
    expect(result.approved).toBe(true);
  });

  it("is inert when the cap is 0 (default off)", () => {
    const result = evaluateRisk(
      riskConfigFor(0),
      rebalanceDecision(),
      makeCtx({ rebalanceCapVerdict: blockedVerdict(50, 2) }),
      WALLET_RESERVE,
      CAPITAL_EXIT,
      OPS_GUARDS,
    );
    expect(result.approved).toBe(true);
  });

  it("is inert when no verdict was projected (legacy/unwired caller)", () => {
    const result = evaluateRisk(
      riskConfigFor(2),
      rebalanceDecision(),
      makeCtx(),
      WALLET_RESERVE,
      CAPITAL_EXIT,
      OPS_GUARDS,
    );
    expect(result.approved).toBe(true);
  });

  it("never blocks EXIT, even with a hostile blocked verdict", () => {
    const hostile = blockedVerdict(9, 1);
    expect(hostile.blocked).toBe(true);
    // Sync caller without the Blood exit-priority override: gate 1a still
    // refuses to touch a non-REBALANCE action.
    const sync = evaluateRisk(
      riskConfigFor(1),
      {
        action: "EXIT",
        poolAddress: POOL,
        positionId: POSITION_ID,
        confidence: 0.9,
        reasoning: "capital protection",
      },
      makeCtx({ rebalanceCapVerdict: hostile }),
      WALLET_RESERVE,
      CAPITAL_EXIT,
      OPS_GUARDS,
    );
    expect(sync.approved).toBe(true);
    // Live path: EXIT is approved at gate 1 before any other gate runs.
    const live = evaluateRisk(
      riskConfigFor(1),
      {
        action: "EXIT",
        poolAddress: POOL,
        positionId: POSITION_ID,
        confidence: 0.1,
        reasoning: "capital protection",
      },
      makeCtx({ rebalanceCapVerdict: hostile }),
      WALLET_RESERVE,
      { exitPriorityApproved: true, stopLossBreached: false },
      OPS_GUARDS,
    );
    expect(live.approved).toBe(true);
    expect(live.reason).toContain("EXIT approved");
  });

  it("never blocks ENTER at a capped position", () => {
    const result = evaluateRisk(
      riskConfigFor(1),
      {
        action: "ENTER",
        poolAddress: "FreshPool111111111111111111111111111111111",
        confidence: 0.9,
        reasoning: "new pool",
        positionSizeUsd: 100,
      },
      makeCtx({ rebalanceCapVerdict: blockedVerdict(9, 1) }),
      WALLET_RESERVE,
      CAPITAL_EXIT,
      OPS_GUARDS,
    );
    expect(result.approved).toBe(true);
  });
});

describe("cycle projection (resolveRebalanceCountCapVerdict)", () => {
  it("reads lifetime REBALANCE rows from the existing ledger and blocks at the cap", async () => {
    const config = defaultAppConfig({ maxRebalancesPerPosition: 2 });
    const pos = { positionId: POSITION_ID };
    const verdict = await withDb((db) =>
      Effect.gen(function* () {
        for (const [index, event] of (
          ["ENTER", "REBALANCE", "CLAIM", "REBALANCE"] as const
        ).entries()) {
          yield* db.savePositionEvent({
            id: `event-${index}`,
            poolAddress: POOL,
            positionPubKey: null,
            positionId: POSITION_ID,
            event,
            valueUsd: 10,
            feesUsd: null,
            price: 1,
            metadata: null,
            createdAt: 1_000 + index,
          });
        }
        return yield* resolveRebalanceCountCapVerdict({ config, db }, rebalanceDecision(), pos);
      }),
    );
    expect(verdict?.blocked).toBe(true);
    expect(verdict?.rebalanceCount).toBe(2);
    expect(verdict?.maxRebalances).toBe(2);
    expect(verdict?.reason).toContain(REBALANCE_COUNT_CAP_TAG);
  });

  it("leaves a below-cap REBALANCE unblocked", async () => {
    const config = defaultAppConfig({ maxRebalancesPerPosition: 3 });
    const verdict = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.savePositionEvent({
          id: "event-0",
          poolAddress: POOL,
          positionPubKey: null,
          positionId: POSITION_ID,
          event: "REBALANCE",
          valueUsd: 10,
          feesUsd: null,
          price: 1,
          metadata: null,
          createdAt: 1_000,
        });
        return yield* resolveRebalanceCountCapVerdict({ config, db }, rebalanceDecision(), {
          positionId: POSITION_ID,
        });
      }),
    );
    expect(verdict?.blocked).toBe(false);
    expect(verdict?.rebalanceCount).toBe(1);
  });

  it("never reads the ledger while the cap is off (default)", async () => {
    const config = defaultAppConfig();
    expect(config.maxRebalancesPerPosition ?? 0).toBe(0);
    const verdict = await withDb((db) =>
      Effect.gen(function* () {
        const read = vi.spyOn(db, "getPositionEventsByPosition");
        const result = yield* resolveRebalanceCountCapVerdict({ config, db }, rebalanceDecision(), {
          positionId: POSITION_ID,
        });
        expect(read).not.toHaveBeenCalled();
        return result;
      }),
    );
    expect(verdict).toBeUndefined();
  });

  it("never reads the ledger for EXIT or ENTER", async () => {
    const config = defaultAppConfig({ maxRebalancesPerPosition: 1 });
    await withDb((db) =>
      Effect.gen(function* () {
        const read = vi.spyOn(db, "getPositionEventsByPosition");
        for (const action of ["EXIT", "ENTER", "HOLD"] as const) {
          const result = yield* resolveRebalanceCountCapVerdict(
            { config, db },
            rebalanceDecision({ action }),
            { positionId: POSITION_ID },
          );
          expect(result).toBeUndefined();
        }
        expect(read).not.toHaveBeenCalled();
      }),
    );
  });

  it("fails open when the ledger read fails", async () => {
    const config = defaultAppConfig({ maxRebalancesPerPosition: 1 });
    const verdict = await withDb((db) =>
      Effect.gen(function* () {
        vi.spyOn(db, "getPositionEventsByPosition").mockImplementation(() =>
          Effect.fail(new Error("ledger unavailable")),
        );
        return yield* resolveRebalanceCountCapVerdict({ config, db }, rebalanceDecision(), {
          positionId: POSITION_ID,
        });
      }),
    );
    expect(verdict !== undefined).toBe(true);
    expect(verdict?.blocked).toBe(false);
  });
});
