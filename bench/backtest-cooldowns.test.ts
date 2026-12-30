/**
 * AX-X replay parity: pool cooldown + per-pool consecutive-loss breaker.
 *
 * The live engine arms a persisted pool cooldown after an exit and blocks
 * re-entry until it expires; the replay kernel had no such model, so a cooldown
 * or breaker change (e.g. `LOSS_CAP_COOLDOWN_MS`, #809) could only be argued
 * from the closed-row ledger. These tests pin the replay model against the same
 * duration math the engine uses, and then measure the #809 counterfactual on
 * the recorded 2026-12-22/23 window.
 */
import { describe, expect, it } from "vitest";
import {
  createReplayCooldowns,
  replayCooldownTrigger,
  resolveReplayCooldownConfig,
  type ReplayCooldownConfig,
} from "../ops/backtest/cooldowns.js";
import { runBacktestFromTicks, snapshotsToTicks, type BacktestConfig } from "../ops/backtest.js";
import type { PoolSnapshot } from "../engine/types.js";
import { makeBinArray } from "./helpers.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function config(overrides: Partial<ReplayCooldownConfig> = {}): ReplayCooldownConfig {
  return {
    ...resolveReplayCooldownConfig({
      oorCooldownMs: 2 * HOUR,
      lossCapCooldownMs: 12 * HOUR,
      consecutiveLossLimit: 2,
      consecutiveLossCooldownMs: 6 * HOUR,
    }),
    ...overrides,
  };
}

describe("replay cooldown model", () => {
  it("defaults every duration to zero so an unconfigured replay is unchanged", async () => {
    const resolved = resolveReplayCooldownConfig({});
    expect(resolved.oorCooldownMs).toBe(0);
    expect(resolved.repeatOorCooldownMs).toBe(0);
    expect(resolved.lossCapCooldownMs).toBe(0);
    expect(resolved.minReentryCooldownMs).toBe(0);
    expect(resolved.maxConsecLosses).toBe(0);
    expect(resolved.consecLossCooldownMs).toBe(0);
    // Fee-density scaling stays off: replay has no measured density series.
    expect(resolved.feeDensityCooldowns).toBe(false);
    const state = createReplayCooldowns(resolved);
    state.arm("position-loss-cap", 1_000, -5);
    expect(state.blocks(1_000)).toBe(false);
    expect(state.breakerTrips()).toBe(0);
  });

  it("maps replay exit tags onto the engine's cooldown trigger classes", async () => {
    expect(replayCooldownTrigger("position-loss-cap")).toBe("loss-cap");
    expect(replayCooldownTrigger("volatility")).toBe("oor");
    expect(replayCooldownTrigger("il-dominance")).toBe("oor");
    expect(replayCooldownTrigger("fee-il")).toBe("low-yield");
    expect(replayCooldownTrigger("volume-authenticity")).toBe("low-yield");
    expect(replayCooldownTrigger("fee-decay")).toBe("low-yield");
    expect(replayCooldownTrigger("tp-target")).toBeNull();
    expect(replayCooldownTrigger("trailing-stop")).toBeNull();
  });

  it("arms the 12h loss-cap cooldown and expires at the horizon", async () => {
    const state = createReplayCooldowns(config({ maxConsecLosses: 0 }));
    const at = 1_000_000;
    state.arm("position-loss-cap", at, -4.37);
    expect(state.blocks(at)).toBe(true);
    expect(state.reason(at)).toBe("loss-cap");
    expect(state.blockedUntil()).toBe(at + 12 * HOUR);
    expect(state.blocks(at + 12 * HOUR - 1)).toBe(true);
    expect(state.blocks(at + 12 * HOUR)).toBe(false);
    expect(state.reason(at + 12 * HOUR)).toBeNull();
  });

  it("extends but never shortens an active block (merge by max horizon)", async () => {
    const state = createReplayCooldowns(config({ maxConsecLosses: 0 }));
    const at = 1_000_000;
    state.arm("position-loss-cap", at, -4);
    // A later, shorter arm (generic re-entry buffer) must not shorten it.
    state.arm("tp-target", at + HOUR, 1);
    expect(state.blockedUntil()).toBe(at + 12 * HOUR);
    expect(state.reason(at + HOUR)).toBe("loss-cap");
    // A longer arm extends the horizon.
    state.arm("position-loss-cap", at + 11 * HOUR, -6);
    expect(state.blockedUntil()).toBe(at + 23 * HOUR);
  });

  it("escalates OOR cooldowns once the repeat threshold is reached", async () => {
    const state = createReplayCooldowns(
      config({ maxOorCooldownExits: 3, repeatOorCooldownMs: 8 * HOUR, maxConsecLosses: 0 }),
    );
    state.arm("volatility", 0, 1);
    expect(state.blockedUntil()).toBe(2 * HOUR);
    state.arm("volatility", DAY, 1);
    expect(state.blockedUntil()).toBe(DAY + 2 * HOUR);
    state.arm("volatility", 2 * DAY, 1);
    expect(state.blockedUntil()).toBe(2 * DAY + 8 * HOUR);
  });

  it("floors an OOR/il-dominance cooldown at minReentryCooldownMs and still escalates", async () => {
    const state = createReplayCooldowns(
      config({
        oorCooldownMs: HOUR,
        repeatOorCooldownMs: 6 * HOUR,
        maxOorCooldownExits: 2,
        minReentryCooldownMs: 2 * HOUR,
        maxConsecLosses: 0,
        lossCapCooldownMs: 0,
      }),
    );
    // First IL-dominance/OOR exit: the 2h churn floor beats the 1h OOR base.
    state.arm("il-dominance", 0, -1);
    expect(state.blockedUntil()).toBe(2 * HOUR);
    // Second exit hits maxOorCooldownExits=2 and escalates to repeatOor.
    state.arm("il-dominance", DAY, -1);
    expect(state.blockedUntil()).toBe(DAY + 6 * HOUR);
  });

  it("arms the generic re-entry throttle on every exit", async () => {
    const state = createReplayCooldowns(
      config({ minReentryCooldownMs: HOUR, maxConsecLosses: 0, lossCapCooldownMs: 0 }),
    );
    state.arm("tp-target", 0, 1);
    expect(state.blocks(0)).toBe(true);
    expect(state.reason(0)).toBe("re-entry buffer");
    expect(state.blocks(HOUR)).toBe(false);
  });

  it("trips the consecutive-loss breaker on the Nth priced loss and resets on a win", async () => {
    const state = createReplayCooldowns(
      config({ lossCapCooldownMs: 0, minReentryCooldownMs: 0, consecLossCooldownMs: 6 * HOUR }),
    );
    state.arm("trailing-stop", 0, -1);
    expect(state.breakerTrips()).toBe(0);
    expect(state.blocks(0)).toBe(false);
    state.arm("trailing-stop", HOUR, -1);
    expect(state.breakerTrips()).toBe(1);
    expect(state.blockedUntil()).toBe(HOUR + 6 * HOUR);
    state.arm("trailing-stop", 8 * HOUR, 0.5);
    expect(state.breakerTrips()).toBe(1);
    state.arm("trailing-stop", 9 * HOUR, -1);
    expect(state.breakerTrips()).toBe(1);
    state.arm("trailing-stop", 10 * HOUR, -1);
    expect(state.breakerTrips()).toBe(2);
  });
});

/**
 * The #809 counterfactual on the recorded 2026-12-22/23 ledger window:
 * Cheese/SOL and SAPLING/SOL closed six
 * times for −$24.80 net. Replayed against the shipped 12h loss-cap cooldown,
 * two of those re-entries sit inside a cooldown the live agent did not have.
 *
 * This is a LEDGER replay, not a tick replay: real ticks for the window are not
 * available offline (the server DB is read-only and owned by another thread),
 * so the fixture feeds the RECORDED open/close times and reasons through the
 * same cooldown model instead of reconstructing prices.
 */
interface RecordedClose {
  readonly pool: string;
  readonly symbol: string;
  readonly openedAtMs: number;
  readonly closedAtMs: number;
  readonly exitTag: string;
  readonly realizedPnlUsd: number;
}

const RECORDED_WINDOW: ReadonlyArray<RecordedClose> = [
  {
    pool: "4ZWg3Frd",
    symbol: "Cheese/SOL",
    openedAtMs: Date.parse("2026-12-22T01:01:41Z"),
    closedAtMs: Date.parse("2026-12-22T05:01:55Z"),
    exitTag: "position-loss-cap",
    realizedPnlUsd: -4.3674,
  },
  {
    pool: "7hvn8egr",
    symbol: "SAPLING/SOL",
    openedAtMs: Date.parse("2026-12-23T00:02:25Z"),
    closedAtMs: Date.parse("2026-12-23T00:07:44Z"),
    exitTag: "tp-target",
    realizedPnlUsd: -0.1566,
  },
  {
    pool: "7hvn8egr",
    symbol: "SAPLING/SOL",
    openedAtMs: Date.parse("2026-12-23T04:56:50Z"),
    closedAtMs: Date.parse("2026-12-23T05:26:44Z"),
    exitTag: "position-loss-cap",
    realizedPnlUsd: -5.8951,
  },
  {
    pool: "4ZWg3Frd",
    symbol: "Cheese/SOL",
    openedAtMs: Date.parse("2026-12-23T05:16:53Z"),
    closedAtMs: Date.parse("2026-12-23T12:41:55Z"),
    exitTag: "position-loss-cap",
    realizedPnlUsd: -4.7027,
  },
  {
    pool: "7hvn8egr",
    symbol: "SAPLING/SOL",
    openedAtMs: Date.parse("2026-12-23T13:26:09Z"),
    closedAtMs: Date.parse("2026-12-23T14:46:24Z"),
    exitTag: "il-dominance",
    realizedPnlUsd: -4.5604,
  },
  {
    pool: "4ZWg3Frd",
    symbol: "Cheese/SOL",
    openedAtMs: Date.parse("2026-12-23T15:01:21Z"),
    closedAtMs: Date.parse("2026-12-23T15:31:42Z"),
    exitTag: "position-loss-cap",
    realizedPnlUsd: -5.1222,
  },
];

function replayRecordedWindow(armLossCapCooldown: boolean) {
  const perPool = new Map<string, ReturnType<typeof createReplayCooldowns>>();
  const kept: RecordedClose[] = [];
  const blocked: RecordedClose[] = [];
  const ordered = [...RECORDED_WINDOW].sort((a, b) => a.openedAtMs - b.openedAtMs);
  for (const row of ordered) {
    let state = perPool.get(row.pool);
    if (state === undefined) {
      state = createReplayCooldowns(
        resolveReplayCooldownConfig(armLossCapCooldown ? { lossCapCooldownMs: 12 * HOUR } : {}),
      );
      perPool.set(row.pool, state);
    }
    if (state.blocks(row.openedAtMs)) {
      blocked.push(row);
      continue;
    }
    kept.push(row);
    state.arm(row.exitTag, row.closedAtMs, row.realizedPnlUsd);
  }
  return {
    kept,
    blocked,
    netUsd: kept.reduce((sum, row) => sum + row.realizedPnlUsd, 0),
  };
}

describe("#809 loss-cap cooldown counterfactual (recorded window)", () => {
  it("closes 6 times without a loss-cap cooldown and 4 with the shipped 12h arm", async () => {
    const before = replayRecordedWindow(false);
    const after = replayRecordedWindow(true);
    expect(before.kept).toHaveLength(6);
    expect(before.blocked).toHaveLength(0);
    expect(after.kept).toHaveLength(4);
    expect(after.blocked.map((row) => row.symbol)).toEqual(["SAPLING/SOL", "Cheese/SOL"]);
    expect(after.blocked.map((row) => row.exitTag)).toEqual(["il-dominance", "position-loss-cap"]);
  });

  it("avoids $9.68 of the recorded $24.80 net loss", async () => {
    const before = replayRecordedWindow(false);
    const after = replayRecordedWindow(true);
    expect(before.netUsd).toBeCloseTo(-24.8044, 4);
    expect(after.netUsd).toBeCloseTo(-15.1218, 3);
    expect(after.netUsd - before.netUsd).toBeCloseTo(9.6826, 3);
  });
});

/**
 * Kernel wiring: the replay driver must honour the cooldown on the ENTER path
 * (audited `[cooldown]` rejection, no phantom hold) and arm it on the EXIT
 * path. The tick series is SYNTHETIC — three entry windows at price 150 each
 * followed by a 60% collapse that breaches the 35% loss cap — and asserts the
 * mechanism, not a window result.
 */
function drawdownSeries(): PoolSnapshot[] {
  const start = 1_766_000_000_000;
  const step = 10 * 60 * 1000;
  const prices = [150, 150, 60, 150, 150, 60, 150, 150, 60, 150];
  return prices.map((price, index) => ({
    poolAddress: "CooldownPool111111111111111111111111111111111111",
    timestamp: start + index * step,
    activeBinId: 5000,
    tvlUsd: 100_000,
    volume24hUsd: 30_000,
    fees24hUsd: 300,
    apr: 60,
    currentPrice: price,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    binArray: makeBinArray(5000),
    statsSource: "datapi",
  }));
}

const SYNTHETIC_BASE: BacktestConfig = {
  halfWidth: 10,
  driftThreshold: 0.1,
  minHoldTicks: 1,
  minNetBenefitUsd: 0,
  maxRebalances: 5,
  maxPositionsPerPool: 2,
  minPoolTvlUsd: 25_000,
  maxPositionLossPct: 0.35,
  // Default fixture fees ($300/day) clear the round trip over 2 days under
  // the capped active-bin share; isolate the cooldown wiring.
  expectedProfitHoldingMs: 2 * 86_400_000,
};

describe("replay driver cooldown wiring", () => {
  it("blocks the ENTER after a loss-cap exit and records the rejection", async () => {
    const ticks = snapshotsToTicks(drawdownSeries());
    const free = await runBacktestFromTicks(ticks, { ...SYNTHETIC_BASE });
    const cooled = await runBacktestFromTicks(ticks, {
      ...SYNTHETIC_BASE,
      lossCapCooldownMs: 12 * HOUR,
    });
    const freeExits = Object.values(free.exitsByReason ?? {}).reduce((sum, n) => sum + n, 0);
    const cooledExits = Object.values(cooled.exitsByReason ?? {}).reduce((sum, n) => sum + n, 0);
    expect(freeExits).toBeGreaterThan(0);
    expect(cooledExits).toBeLessThan(freeExits);
    expect(cooled.rejectionsByReason?.["[cooldown]"] ?? 0).toBeGreaterThan(0);
    expect(free.rejectionsByReason?.["[cooldown]"] ?? 0).toBe(0);
  });
});
