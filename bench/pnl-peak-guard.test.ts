/**
 * Trailing-equity peak plausibility guard (2026-12-26 HELP/SOL incident).
 *
 * A $52.87 position latched `highest_value_usd = $78,750.28` (1,489× the
 * deposit) from one glitched mark and exited 4/4 cycles later via
 * `[trailing-stop] value dropped 99.9% from peak`. `advanceEquityPeak` now
 * refuses a single-step advance beyond 5× `max(priorPeak, depositedUsd)` and
 * never advances from a non-finite/non-positive observation, while legitimate
 * appreciation (including repeated 5× steps) still ratchets.
 */
import { describe, expect, it } from "vitest";
import {
  advanceEquityPeak,
  applyCompoundToCostBasis,
  EquityPeakSpikeCorroborator,
  equityPeakSpike,
} from "../engine/pnl.js";
import { evaluateTrailingTakeProfit } from "../engine/blood-trailing-tp-kernels.js";

const DEPOSIT_USD = 52.87;
const LIVE_SPIKE_USD = 78_750.28;

function advance(
  highestValueUsd: number | null,
  depositedUsd: number,
  equityValueUsd: number,
  valueMarkKnown = true,
): number | null {
  return advanceEquityPeak({ highestValueUsd, depositedUsd, equityValueUsd, valueMarkKnown });
}

describe("advanceEquityPeak plausibility guard", () => {
  it("tracks normal single-step appreciation (+5%, +50%, +200%)", () => {
    expect(advance(DEPOSIT_USD, DEPOSIT_USD, DEPOSIT_USD * 1.05)).toBeCloseTo(
      DEPOSIT_USD * 1.05,
      6,
    );
    expect(advance(DEPOSIT_USD, DEPOSIT_USD, DEPOSIT_USD * 1.5)).toBeCloseTo(DEPOSIT_USD * 1.5, 6);
    expect(advance(DEPOSIT_USD, DEPOSIT_USD, DEPOSIT_USD * 3)).toBeCloseTo(DEPOSIT_USD * 3, 6);
  });

  it("refuses the live 1,489× spike and leaves the peak unpoisoned", () => {
    expect(advance(DEPOSIT_USD, DEPOSIT_USD, LIVE_SPIKE_USD)).toBe(DEPOSIT_USD);
    // A null peak (fresh row) stays null instead of latching the glitch.
    expect(advance(null, DEPOSIT_USD, LIVE_SPIKE_USD)).toBeNull();

    const spike = equityPeakSpike({
      highestValueUsd: DEPOSIT_USD,
      depositedUsd: DEPOSIT_USD,
      equityValueUsd: LIVE_SPIKE_USD,
      valueMarkKnown: true,
    });
    expect(spike).not.toBeNull();
    expect(spike?.priorPeakUsd).toBeCloseTo(DEPOSIT_USD, 6);
    expect(spike?.ceilingUsd).toBeCloseTo(DEPOSIT_USD * 5, 6);
    expect(spike?.observedEquityUsd).toBe(LIVE_SPIKE_USD);
  });

  it("accepts exactly the 5× ceiling and rejects anything above it", () => {
    expect(advance(100, 100, 500)).toBe(500);
    expect(advance(100, 100, 500.0001)).toBe(100);
  });

  it("anchors the ceiling at max(prior peak, deposit) and still ratchets 5× per step", () => {
    // A prior peak above the deposit is the baseline.
    expect(advance(400, 100, 2_000)).toBe(2_000);
    expect(advance(400, 100, 2_000.0001)).toBe(400);
    // A peak below the deposit uses the deposit as the baseline.
    expect(advance(40, 100, 500)).toBe(500);
    // Legitimate growth is delayed by the guard, never lost: each verified
    // step can advance another 5×.
    const first = advance(100, 100, 500);
    expect(first).toBe(500);
    expect(advance(first, 100, 2_500)).toBe(2_500);
  });

  it("never advances from a non-finite or non-positive observation", () => {
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1]) {
      expect(advance(60, 100, invalid)).toBe(60);
    }
  });

  it("never advances from an unknown mark", () => {
    expect(advance(60, 100, 1_000, false)).toBe(60);
  });

  it("skips the multiplier when the cost basis is unknown (no anchor)", () => {
    expect(advance(null, 0, 1_000)).toBe(1_000);
    expect(advance(null, Number.NaN, 1_000)).toBe(1_000);
  });

  it("does not report a spike for growth that is already below the prior peak", () => {
    expect(
      equityPeakSpike({
        highestValueUsd: 10_000,
        depositedUsd: 100,
        equityValueUsd: 120,
        valueMarkKnown: true,
      }),
    ).toBeNull();
    // Non-finite observations are unusable data, not a peak spike.
    expect(
      equityPeakSpike({
        highestValueUsd: 100,
        depositedUsd: 100,
        equityValueUsd: Number.NaN,
        valueMarkKnown: true,
      }),
    ).toBeNull();
  });
});

describe("EquityPeakSpikeCorroborator time-separated confirmation", () => {
  const BASE = 1_700_000_000_000;
  const observation = (equityValueUsd: number) => ({
    highestValueUsd: DEPOSIT_USD,
    depositedUsd: DEPOSIT_USD,
    equityValueUsd,
    valueMarkKnown: true,
  });

  it("refuses cached repeats inside the 60s mark cache and confirms only a fresh read", () => {
    const corroborator = new EquityPeakSpikeCorroborator();
    expect(corroborator.observe("p1", observation(600), BASE).verdict).toBe("pending");
    // The adapter serves the SAME cached mark for 60s; a replay cannot
    // corroborate itself.
    expect(corroborator.observe("p1", observation(600), BASE + 5_000).verdict).toBe("pending");
    expect(corroborator.observe("p1", observation(600), BASE + 60_000).verdict).toBe("pending");
    // 61s after first sight the read bypassed the cache — corroborated.
    const confirmed = corroborator.observe("p1", observation(600), BASE + 61_000);
    expect(confirmed.verdict).toBe("corroborated");
    expect(confirmed.spike?.observedEquityUsd).toBe(600);
    // A confirmed spike may advance the peak through the allowSpike seam.
    expect(
      advanceEquityPeak({
        highestValueUsd: 100,
        depositedUsd: 100,
        equityValueUsd: 600,
        valueMarkKnown: true,
        allowSpike: true,
      }),
    ).toBe(600);
    // The default seam still rejects it.
    expect(
      advanceEquityPeak({
        highestValueUsd: 100,
        depositedUsd: 100,
        equityValueUsd: 600,
        valueMarkKnown: true,
      }),
    ).toBe(100);
  });

  it("clears the candidate when the next read is normal, so an isolated glitch can never linger", () => {
    const corroborator = new EquityPeakSpikeCorroborator();
    expect(
      corroborator.observe(
        "p2",
        {
          highestValueUsd: DEPOSIT_USD,
          depositedUsd: DEPOSIT_USD,
          equityValueUsd: LIVE_SPIKE_USD,
          valueMarkKnown: true,
        },
        BASE,
      ).verdict,
    ).toBe("pending");
    // A normal read five minutes later ends the episode.
    expect(corroborator.observe("p2", observation(52.45), BASE + 300_000).verdict).toBe("none");
    // A fresh glitch starts a NEW candidate; the long-cleared one cannot
    // corroborate it, even though the old timestamp is >61s in the past.
    expect(
      corroborator.observe(
        "p2",
        {
          highestValueUsd: DEPOSIT_USD,
          depositedUsd: DEPOSIT_USD,
          equityValueUsd: LIVE_SPIKE_USD,
          valueMarkKnown: true,
        },
        BASE + 300_001,
      ).verdict,
    ).toBe("pending");
  });

  it("never lets a wildly divergent fresh read corroborate the candidate", () => {
    const corroborator = new EquityPeakSpikeCorroborator();
    expect(corroborator.observe("p3", observation(600), BASE).verdict).toBe("pending");
    // 3.3× the candidate: a different (still plausible-as-a-moonshot) episode
    // — replaced. (Stays below the 50× absolute ceiling so the divergence
    // branch, not the hard ceiling, is what the test exercises.)
    expect(corroborator.observe("p3", observation(2_000), BASE + 62_000).verdict).toBe("pending");
    // The replacement is not confirmed by a read one second later.
    expect(corroborator.observe("p3", observation(2_000), BASE + 63_000).verdict).toBe("pending");
    expect(corroborator.observe("p3", observation(2_000), BASE + 124_000).verdict).toBe(
      "corroborated",
    );
  });

  it("bounds the pending-candidate map (oldest evicted, newest retained)", () => {
    const corroborator = new EquityPeakSpikeCorroborator();
    for (let i = 0; i < 800; i += 1) {
      corroborator.observe(`bulk-${i}`, observation(600), BASE);
    }
    // The oldest candidate was evicted: its +62s read starts a new candidate.
    expect(corroborator.observe("bulk-0", observation(600), BASE + 62_000).verdict).toBe("pending");
    // The newest survives and corroborates.
    expect(corroborator.observe("bulk-799", observation(600), BASE + 62_000).verdict).toBe(
      "corroborated",
    );
    // Prune/clear are safe no-ops for unknown ids.
    corroborator.prune(new Set());
    corroborator.clear("bulk-0");
    expect(corroborator.observe("bulk-0", observation(600), BASE + 124_000).verdict).toBe(
      "pending",
    );
  });

  it("does not let compounding re-latch a rejected spike", () => {
    // A rejected observation leaves currentValueUsd at the prior accepted
    // value and the peak unchanged; both compounding call sites read those
    // fields via applyCompoundToCostBasis, so they cannot re-poison the peak
    // with the $78,750.28 glitch.
    const compounded = applyCompoundToCostBasis({
      depositedUsd: DEPOSIT_USD,
      currentValueUsd: DEPOSIT_USD,
      highestValueUsd: DEPOSIT_USD,
      compoundedFeesUsd: 1.25,
    });
    expect(compounded.currentValueUsd).toBeCloseTo(54.12, 6);
    expect(compounded.highestValueUsd).toBeCloseTo(54.12, 6);
    expect(compounded.highestValueUsd).toBeLessThan(LIVE_SPIKE_USD / 1_000);
  });
});

describe("EquityPeakSpikeCorroborator absolute 50× ceiling (2026-12-27 TAPP/SOL)", () => {
  const BASE = 1_700_000_000_000;
  const DEPOSIT_USD = 47;
  /** Accepted peak just before the post-rebalance glitch (46,170.50%). */
  const PRIOR_PEAK_USD = 47.13905435947378;
  const FIRST_GLITCH_USD = 26_444.765548368967;
  const SECOND_GLITCH_USD = 21_747.13430440663;
  // Live exit equity stock: the $46.96 principal mark + ~$0.20 banked fees
  // (= the 0.33% PnL printed by the 16:57:28 [trailing-tp] reasoning).
  const ACCEPTED_CURRENT_USD = 47.155;

  const observation = (equityValueUsd: number) => ({
    highestValueUsd: PRIOR_PEAK_USD,
    depositedUsd: DEPOSIT_USD,
    equityValueUsd,
    valueMarkKnown: true,
  });

  it("never corroborates the exact TAPP/SOL $26,444 → $21,747 repeat 86s apart", () => {
    const corroborator = new EquityPeakSpikeCorroborator();
    // The live sequence: the scan-cycle read, then the risk-watchdog read
    // >61s later; the glitch repeated because the decimal feed stayed broken.
    const first = corroborator.observe("tapp", observation(FIRST_GLITCH_USD), BASE);
    expect(first.verdict).toBe("pending");
    expect(first.spike?.priorPeakUsd).toBeCloseTo(PRIOR_PEAK_USD, 9);

    const second = corroborator.observe("tapp", observation(SECOND_GLITCH_USD), BASE + 86_000);
    // Within the 0.5×–2× agreement band, but 461× the accepted baseline: the
    // absolute ceiling must reject it even though two fresh reads agree.
    expect(second.verdict).toBe("pending");

    // A third corroborating-shaped read never flips the verdict either.
    expect(
      corroborator.observe("tapp", observation(SECOND_GLITCH_USD), BASE + 124_000).verdict,
    ).toBe("pending");
  });

  it("keeps the accepted peak and the trailing gates inert (no phantom 46,170% TP)", async () => {
    const corroborator = new EquityPeakSpikeCorroborator();
    corroborator.observe("tapp", observation(FIRST_GLITCH_USD), BASE);
    corroborator.observe("tapp", observation(SECOND_GLITCH_USD), BASE + 86_000);

    // Even the corroborated seam cannot ratchet an impossible ≥50× mark.
    expect(
      advanceEquityPeak({
        highestValueUsd: PRIOR_PEAK_USD,
        depositedUsd: DEPOSIT_USD,
        equityValueUsd: SECOND_GLITCH_USD,
        valueMarkKnown: true,
        allowSpike: true,
      }),
    ).toBe(PRIOR_PEAK_USD);

    const withAcceptedPeak = await evaluateTrailingTakeProfit({
      depositedUsd: DEPOSIT_USD,
      currentEquityUsd: ACCEPTED_CURRENT_USD,
      peakEquityUsd: PRIOR_PEAK_USD,
      activationPct: 0.05,
      dropPct: 0.015,
      minNetUsd: 0,
    });
    expect(withAcceptedPeak.armed).toBe(false);
    expect(withAcceptedPeak.exit).toBe(false);

    // Counterfactual: the phantom peak is exactly what fired the live
    // `[trailing-tp]` at 46,169% on a +0.33% position.
    const withPhantomPeak = await evaluateTrailingTakeProfit({
      depositedUsd: DEPOSIT_USD,
      currentEquityUsd: ACCEPTED_CURRENT_USD,
      peakEquityUsd: SECOND_GLITCH_USD,
      activationPct: 0.05,
      dropPct: 0.015,
      minNetUsd: 0,
    });
    expect(withPhantomPeak.armed).toBe(true);
    expect(withPhantomPeak.exit).toBe(true);
  });

  it("hard-rejects the 1,489× HELP/SOL spike on every fresh read", () => {
    const corroborator = new EquityPeakSpikeCorroborator();
    const observation = {
      highestValueUsd: 52.87,
      depositedUsd: 52.87,
      equityValueUsd: 78_750.28,
      valueMarkKnown: true,
    };
    expect(corroborator.observe("help", observation, BASE).verdict).toBe("pending");
    expect(corroborator.observe("help", observation, BASE + 61_000).verdict).toBe("pending");
    expect(corroborator.observe("help", observation, BASE + 300_000).verdict).toBe("pending");
  });

  it("still corroborates a realistic 6× overnight move on a real moonshot", () => {
    const corroborator = new EquityPeakSpikeCorroborator();
    const observation = {
      highestValueUsd: 50,
      depositedUsd: 50,
      equityValueUsd: 300,
      valueMarkKnown: true,
    };
    expect(corroborator.observe("moon", observation, BASE).verdict).toBe("pending");
    // Two fresh reads 65s apart: legitimate 6× appreciation is admitted.
    expect(corroborator.observe("moon", observation, BASE + 65_000).verdict).toBe("corroborated");
    expect(
      advanceEquityPeak({
        highestValueUsd: 50,
        depositedUsd: 50,
        equityValueUsd: 300,
        valueMarkKnown: true,
        allowSpike: true,
      }),
    ).toBe(300);
  });

  it("binds exactly at 50× — at/above rejects, below corroborates", () => {
    const corroborator = new EquityPeakSpikeCorroborator();
    const atCeiling = {
      highestValueUsd: 100,
      depositedUsd: 100,
      equityValueUsd: 5_000,
      valueMarkKnown: true,
    };
    expect(corroborator.observe("edge", atCeiling, BASE).verdict).toBe("pending");
    expect(corroborator.observe("edge", atCeiling, BASE + 62_000).verdict).toBe("pending");
    expect(
      advanceEquityPeak({
        highestValueUsd: 100,
        depositedUsd: 100,
        equityValueUsd: 5_000,
        valueMarkKnown: true,
        allowSpike: true,
      }),
    ).toBe(100);

    const belowCeiling = { ...atCeiling, equityValueUsd: 4_999 };
    expect(corroborator.observe("edge2", belowCeiling, BASE).verdict).toBe("pending");
    expect(corroborator.observe("edge2", belowCeiling, BASE + 62_000).verdict).toBe("corroborated");
  });

  it("invalidates a pending below-ceiling candidate when a hard-ceiling read intervenes", () => {
    const corroborator = new EquityPeakSpikeCorroborator();
    const belowCeiling = {
      highestValueUsd: 100,
      depositedUsd: 100,
      equityValueUsd: 600,
      valueMarkKnown: true,
    };
    const extreme = { ...belowCeiling, equityValueUsd: 20_000 };
    expect(corroborator.observe("divergent", belowCeiling, BASE).verdict).toBe("pending");
    // 200×: permanently rejected AND it must break the $600 episode.
    expect(corroborator.observe("divergent", extreme, BASE + 62_000).verdict).toBe("pending");
    // The pre-divergence $600 anchor must NOT corroborate a post-divergence
    // read, even though it is >61s old and the value agrees with it.
    expect(corroborator.observe("divergent", belowCeiling, BASE + 124_000).verdict).toBe("pending");
    // The post-divergence $600 episode confirms after its own fresh-read gap.
    expect(corroborator.observe("divergent", belowCeiling, BASE + 186_000).verdict).toBe(
      "corroborated",
    );
  });

  it("clears a hard-ceiling episode on the next normal read", () => {
    const corroborator = new EquityPeakSpikeCorroborator();
    expect(corroborator.observe("tapp2", observation(FIRST_GLITCH_USD), BASE).verdict).toBe(
      "pending",
    );
    expect(
      corroborator.observe("tapp2", observation(ACCEPTED_CURRENT_USD), BASE + 30_000).verdict,
    ).toBe("none");
    // A fresh glitch afterwards starts a NEW episode (no stale anchor admits it).
    expect(
      corroborator.observe("tapp2", observation(SECOND_GLITCH_USD), BASE + 92_000).verdict,
    ).toBe("pending");
    expect(
      corroborator.observe("tapp2", observation(SECOND_GLITCH_USD), BASE + 153_000).verdict,
    ).toBe("pending");
  });
});
