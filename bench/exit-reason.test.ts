/** Stable EXIT taxonomy tags for ledger slicing. */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { exitReasonTag, taggedExitReason } from "../engine/exit-reason.js";

describe("exit reason taxonomy", () => {
  it("wraps detail with a bracket tag", () => {
    expect(taggedExitReason("trailing-stop", "value dropped 12%")).toBe(
      "[trailing-stop] value dropped 12%",
    );
  });

  it("extracts bracket tags and legacy untagged prefixes", () => {
    expect(exitReasonTag("[position-loss-cap] lost 40%")).toBe("position-loss-cap");
    expect(exitReasonTag("[w15] depeg")).toBe("w15");
    expect(exitReasonTag("[dust-cleanup] below $5")).toBe("dust-cleanup");
    expect(exitReasonTag("Trailing stop: value dropped 12%")).toBe("trailing-stop");
    expect(exitReasonTag("Rotation: runner net 5000%")).toBe("rotation");
    expect(exitReasonTag("no match")).toBe("unknown");
  });

  it("round-trips every well-formed tag through the ledger slicer", async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/), fc.string(), (tag, detail) => {
        // The tag is the FIRST bracket in the reason: a detail that itself
        // starts with `[something]` must never steal the slice.
        expect(exitReasonTag(taggedExitReason(tag, detail))).toBe(tag);
      }),
      { numRuns: 200 },
    );
  });

  it("maps every legacy prefix to its tag regardless of the suffix", async () => {
    const legacy: ReadonlyArray<readonly [string, string]> = [
      ["High volatility", "volatility"],
      ["Trailing stop", "trailing-stop"],
      ["IL dominance", "il-dominance"],
      ["TVL dropped", "tvl-drop"],
      ["Volume authenticity", "volume-authenticity"],
      ["Fee/IL ratio", "fee-il"],
      ["Rotation:", "rotation"],
      ["W15 fast EXIT", "w15"],
    ];
    await fc.assert(
      fc.property(
        fc.constantFrom(...legacy),
        // No brackets: a bracket in the suffix would (correctly) win the slice.
        fc.stringMatching(/^[^[\]]*$/),
        ([prefix, tag], suffix) => {
          expect(exitReasonTag(prefix + suffix)).toBe(tag);
        },
      ),
      { numRuns: 200 },
    );
  });
});
