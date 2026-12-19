/**
 * sibling-pool: pair route shares, route selection, sibling-vamp confirmation.
 *
 * Failure modes covered: missing volume must not fabricate a cheap fee rate;
 * a deep-but-dead leader must not be displaced by a sibling without flow; a
 * one-tick spike must not confirm a vampire; a stale observation gap must reset
 * the streak.
 */
import { describe, expect, it } from "vitest";
import {
  detectSiblingVamp,
  pairRouteShare,
  selectRoutePool,
  type PairRoutePool,
} from "../engine/sibling-pool.js";

const HELD = "HeldPool111111111111111111111111111111111111";
const SIBLING = "SiblingPool1111111111111111111111111111111111";
const THIRD = "ThirdPool111111111111111111111111111111111111";

function pool(
  address: string,
  tvlUsd: number,
  volume24hUsd: number,
  fees24hUsd: number,
): PairRoutePool {
  return { address, tvlUsd, volume24hUsd, fees24hUsd };
}

describe("pairRouteShare", () => {
  it("computes TVL, volume, fee shares and effective rates", () => {
    const shares = pairRouteShare([pool(HELD, 600, 800, 24), pool(SIBLING, 400, 200, 6)]);
    expect(shares).toHaveLength(2);
    expect(shares[0]).toMatchObject({
      address: HELD,
      tvlShare: 0.6,
      volumeShare: 0.8,
      feeShare: 0.8,
      effectiveFeeRate: 0.03,
      effectiveFeeYieldPerDay: 0.04,
    });
    expect(shares[1]).toMatchObject({
      address: SIBLING,
      tvlShare: 0.4,
      volumeShare: 0.2,
      feeShare: 0.2,
      effectiveFeeRate: 0.03,
      effectiveFeeYieldPerDay: 0.015,
    });
  });

  it("returns zero shares instead of NaN for empty/degenerate inputs", () => {
    expect(pairRouteShare([])).toEqual([]);
    const shares = pairRouteShare([pool(HELD, 0, 0, 0)]);
    expect(shares[0]).toMatchObject({
      tvlShare: 0,
      volumeShare: 0,
      feeShare: 0,
      effectiveFeeRate: null,
      effectiveFeeYieldPerDay: null,
    });
  });

  it("keeps unknown fees distinct from a zero fee", () => {
    const shares = pairRouteShare([
      pool(HELD, 100, 1_000, Number.NaN),
      pool(SIBLING, 100, 1_000, 0),
    ]);
    expect(shares[0]?.effectiveFeeRate).toBeNull();
    expect(shares[0]?.effectiveFeeYieldPerDay).toBeNull();
    // A finite zero fee is a known zero, not unknown.
    expect(shares[1]?.effectiveFeeRate).toBe(0);
  });

  it("deduplicates a repeated address so pair totals cannot double count", () => {
    const repeated = pool(HELD, 100, 1_000, 10);
    const shares = pairRouteShare([repeated, pool(SIBLING, 100, 1_000, 10), repeated]);
    expect(shares).toHaveLength(2);
    expect(shares[0]?.tvlShare).toBe(0.5);
    expect(shares[1]?.volumeShare).toBe(0.5);
  });
});

describe("selectRoutePool", () => {
  it("keeps the volume leader when its fee-yield × share score dominates", () => {
    const selection = selectRoutePool([pool(HELD, 1_000, 800, 100), pool(SIBLING, 300, 200, 3)]);
    expect(selection.swapped).toBe(false);
    expect(selection.selected?.address).toBe(HELD);
    expect(selection.leader?.address).toBe(HELD);
  });

  it("displaces the volume leader with a lower-share sibling only on better fee-yield × share", () => {
    const selection = selectRoutePool([pool(HELD, 1_000, 800, 10), pool(SIBLING, 300, 200, 30)]);
    expect(selection.swapped).toBe(true);
    expect(selection.selected?.address).toBe(SIBLING);
    expect(selection.leader?.address).toBe(HELD);
    expect(selection.reason).toContain("beats volume leader");
  });

  it("returns no selection for an empty pair", () => {
    const selection = selectRoutePool([]);
    expect(selection.selected).toBeNull();
    expect(selection.leader).toBeNull();
    expect(selection.reason).toBe("no usable pools");
  });

  it("returns no selection when every pool has zero/unknown volume", () => {
    const selection = selectRoutePool([pool(HELD, 1_000, 0, 0)]);
    expect(selection.selected).toBeNull();
    expect(selection.leader).toBeNull();
    expect(selection.reason).toBe("no usable pools");
  });

  it("never displaces the leader with a non-finite score from a degenerate pool", () => {
    // Tiny TVL makes the sibling's fee yield overflow to Infinity; zero volume
    // then makes yield × share NaN. A NaN comparison must not win the route.
    const leader = pool(HELD, 100, 800, 1);
    const degenerate = pool(SIBLING, 1e-308, 0, 100);
    const selection = selectRoutePool([leader, degenerate]);
    expect(selection.selected?.address).toBe(HELD);
    expect(selection.leader?.address).toBe(HELD);
    expect(selection.swapped).toBe(false);
    expect(selection.reason).not.toContain("NaN");
  });

  it("never displaces a volume leader whose own fee yield is unknown", () => {
    const leader = pool(HELD, 100, 800, Number.NaN); // unknown fees → unknown yield
    const cheaper = pool(SIBLING, 100, 200, 1); // known yield
    const selection = selectRoutePool([leader, cheaper]);
    expect(selection.selected?.address).toBe(HELD);
    expect(selection.leader?.address).toBe(HELD);
    expect(selection.swapped).toBe(false);
    expect(selection.reason).toContain("fee yield unknown");
  });
});

describe("detectSiblingVamp", () => {
  const held = pool(HELD, 100, 10_000, 100); // fee rate 1.0%
  const cheapSibling = pool(SIBLING, 100, 5_000, 20); // fee rate 0.4%, 50% TVL share
  const cheapThird = pool(THIRD, 20, 1_000, 4); // fee rate 0.4%, smaller share

  it("detects a lower-fee sibling above the TVL floor across confirmation ticks", () => {
    const result = detectSiblingVamp(held, [cheapSibling, cheapThird], {
      observedAtMs: 60_000,
      history: [{ observedAtMs: 0, pools: [held, cheapSibling, cheapThird] }],
    });
    expect(result.detected).toBe(true);
    expect(result.sibling?.address).toBe(SIBLING);
    expect(result.consecutiveTicks).toBe(2);
    expect(result.tvlShare).toBeCloseTo(100 / 220, 6);
  });

  it("does not confirm on a single tick", () => {
    const result = detectSiblingVamp(held, [cheapSibling], { observedAtMs: 0 });
    expect(result.detected).toBe(false);
    expect(result.sibling).toBeNull();
    expect(result.consecutiveTicks).toBe(1);
    expect(result.reason).toContain("awaiting confirmation");
  });

  it("resets a streak when the observation gap exceeds the stale limit", () => {
    const result = detectSiblingVamp(held, [cheapSibling], {
      observedAtMs: 16 * 60_000,
      history: [{ observedAtMs: 0, pools: [held, cheapSibling] }],
      maxTickGapMs: 15 * 60_000,
    });
    expect(result.detected).toBe(false);
    expect(result.reason).toContain("gap exceeded");
    expect(result.consecutiveTicks).toBe(1);
  });

  it("never flags a sibling whose effective fee rate is not lower", () => {
    const expensiveSibling = pool(SIBLING, 100, 5_000, 100); // 2% > held 1%
    const result = detectSiblingVamp(held, [expensiveSibling], {
      observedAtMs: 60_000,
      history: [{ observedAtMs: 0, pools: [held, expensiveSibling] }],
    });
    expect(result.detected).toBe(false);
    expect(result.sibling).toBeNull();
    expect(result.reason).toContain("no lower-fee sibling");
  });

  it("detects on the volume floor even when TVL share is small", () => {
    const thinCheapSibling = pool(SIBLING, 10, 9_000, 10); // 0.11% fee, huge volume
    const result = detectSiblingVamp(held, [thinCheapSibling], {
      observedAtMs: 60_000,
      history: [{ observedAtMs: 0, pools: [held, thinCheapSibling] }],
    });
    expect(result.detected).toBe(true);
    expect(result.volumeShare).toBeCloseTo(9_000 / 19_000, 6);
  });

  it("skips a sibling with unknown volume (no fabricated fee rate)", () => {
    const unknownVolume = pool(SIBLING, 1_000, 0, 0);
    const result = detectSiblingVamp(held, [unknownVolume], { observedAtMs: 0 });
    expect(result.detected).toBe(false);
    expect(result.sibling).toBeNull();
  });

  it("never treats unknown fees as a zero fee rate", () => {
    const unknownFees = pool(SIBLING, 100, 5_000, Number.NaN);
    const result = detectSiblingVamp(held, [unknownFees], { observedAtMs: 0 });
    expect(result.detected).toBe(false);
    expect(result.sibling).toBeNull();
  });

  it("confirms the named sibling on its own streak, even when a third ranks higher", () => {
    const heldPool = pool(HELD, 10, 100, 1); // 1% fee rate
    const named = pool(SIBLING, 100, 100, 0.4); // 0.4%, ~91% TVL share
    const louder = pool(THIRD, 100, 90_000, 1); // lower fee, top volume intensity
    const result = detectSiblingVamp(heldPool, [named], {
      observedAtMs: 60_000,
      history: [{ observedAtMs: 0, pools: [heldPool, named, louder] }],
    });
    expect(result.detected).toBe(true);
    expect(result.sibling?.address).toBe(SIBLING);
    expect(result.consecutiveTicks).toBe(2);
  });

  it("does not confirm a historical tick where another sibling dominates the pair", () => {
    const heldPool = pool(HELD, 10, 100, 1); // 1% fee rate
    const named = pool(SIBLING, 100, 100, 0.4); // clears the floors against held alone
    const dominant = pool(THIRD, 1_000, 100, 2); // dwarfs the pair's TVL in the tick
    const result = detectSiblingVamp(heldPool, [named], {
      observedAtMs: 60_000,
      history: [{ observedAtMs: 0, pools: [heldPool, named, dominant] }],
    });
    // Named alone vs held: TVL 100/110 ≈ 91% and volume 50% clear both floors.
    // In the full historical pair: TVL 100/1_110 ≈ 9% and volume 100/300 ≈ 33%,
    // both below the floors — the tick must not count toward confirmation.
    expect(result.detected).toBe(false);
    expect(result.sibling).toBeNull();
    expect(result.consecutiveTicks).toBe(1);
    expect(result.reason).toContain("awaiting confirmation");
  });

  it("does not let an unconfirmed stronger sibling mask a confirmed one", () => {
    const heldPool = pool(HELD, 100, 100, 1); // 1% fee rate
    const confirmed = pool(SIBLING, 100, 200, 0.1); // volume floor hit in both scans
    const stronger = pool(THIRD, 300, 100, 0.1); // bigger TVL intensity, no history
    const result = detectSiblingVamp(heldPool, [confirmed, stronger], {
      observedAtMs: 60_000,
      history: [{ observedAtMs: 0, pools: [heldPool, confirmed] }],
    });
    // THIRD ranks above SIBLING on current intensity but has no prior tick, so
    // picking only the strongest candidate would hide SIBLING's live streak.
    expect(result.detected).toBe(true);
    expect(result.sibling?.address).toBe(SIBLING);
    expect(result.consecutiveTicks).toBe(2);
  });

  it("confirms a one-tick configuration without consuming stale history", () => {
    const result = detectSiblingVamp(held, [cheapSibling], {
      observedAtMs: 60 * 60_000,
      confirmationTicks: 1,
      history: [{ observedAtMs: 0, pools: [held, cheapSibling] }],
    });
    expect(result.detected).toBe(true);
    expect(result.consecutiveTicks).toBe(1);
  });
});
