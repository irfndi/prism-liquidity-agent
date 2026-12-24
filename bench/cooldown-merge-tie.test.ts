/**
 * Regression: a cooldown write that does not EXTEND the horizon must not
 * relabel the reason.
 *
 * `computeCooldownForExit("low-yield", …)` returns the static `oorCooldownMs`
 * whenever fee density is unavailable or the density feature is off — the same
 * duration an OOR exit arms. Two positions exiting one pool in one cycle
 * therefore produce IDENTICAL horizons, and the tie used to hand the row to
 * the second writer, rewriting an OOR-escalation cooldown's reason to
 * `low-yield`. `reason` is the only record of WHY a pool is blocked (it is
 * what `[cooldown-gate]` logs and what the cooldown row persists), so that
 * relabel erases the escalation history the merge exists to protect.
 */
import { describe, expect, it } from "vitest";
import {
  computeCooldownForExit,
  mergePoolCooldown,
  nextOorExitCount,
  type ExitCooldownConfig,
} from "../engine/cooldown.js";
import type { PoolCooldown } from "../engine/types.js";

const NOW = 1_700_000_000_000;
const POOL = "CoolPool111111111111111111111111111111111111";

const CONFIG: ExitCooldownConfig = {
  oorCooldownMs: 14_400_000,
  repeatOorCooldownMs: 43_200_000,
  maxOorCooldownExits: 3,
  // Off: the low-yield duration falls back to the static `oorCooldownMs`, which
  // is exactly how the two writers tie.
  feeDensityCooldowns: false,
  feeDensityCooldownMinMs: 300_000,
  feeDensityHighPct: 0.02,
  feeDensityLowPct: 0.001,
};

describe("mergePoolCooldown", () => {
  it("keeps the persisted reason when a second writer only ties the horizon", () => {
    const oorExit: PoolCooldown = {
      poolAddress: POOL,
      cooldownUntil: NOW + CONFIG.oorCooldownMs,
      reason: "oor",
      consecutiveOorExits: 2,
    };
    const lowYieldUntil =
      NOW +
      computeCooldownForExit({
        trigger: "low-yield",
        consecutiveOorExits: 2,
        config: CONFIG,
        feeDensityPpmPerDay: null,
      });
    expect(lowYieldUntil).toBe(oorExit.cooldownUntil);

    const merged = mergePoolCooldown(oorExit, {
      poolAddress: POOL,
      cooldownUntil: lowYieldUntil,
      reason: "low-yield",
      consecutiveOorExits: nextOorExitCount("low-yield", 2),
    });

    expect(merged.reason).toBe("oor");
    expect(merged.cooldownUntil).toBe(oorExit.cooldownUntil);
    expect(merged.consecutiveOorExits).toBe(2);
  });

  it("still lets a longer horizon take over the reason", () => {
    const lowYield: PoolCooldown = {
      poolAddress: POOL,
      cooldownUntil: NOW + 300_000,
      reason: "low-yield",
      consecutiveOorExits: 0,
    };
    const merged = mergePoolCooldown(lowYield, {
      poolAddress: POOL,
      cooldownUntil: NOW + CONFIG.repeatOorCooldownMs,
      reason: "oor",
      consecutiveOorExits: 3,
    });
    expect(merged.reason).toBe("oor");
    expect(merged.cooldownUntil).toBe(NOW + CONFIG.repeatOorCooldownMs);
    expect(merged.consecutiveOorExits).toBe(3);
  });
});
