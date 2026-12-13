/** Parity tests for engine/semver-utils.ts (the `semver` package replacement).
 *  Expectations were probed against npm semver 7.8 and Bun.semver on Bun 1.4.5:
 *  Bun.semver.order matches npm ordering for VALID versions but accepts invalid
 *  ones (`01.2.3`, `1.2.3-`, `1.2.3-alpha..1`) and Bun.semver.satisfies passes
 *  garbage ranges — the local strict layer must reject all of those. */
import { describe, it, expect } from "vitest";
import {
  cleanVersion,
  isValidVersion,
  compareVersions,
  coerceVersion,
  satisfiesRange,
} from "../engine/semver-utils.js";
import { checkRuntime } from "../cli/doctor.js";

describe("cleanVersion", () => {
  it("strips leading v/=/whitespace and build metadata", () => {
    expect(cleanVersion("1.2.3")).toBe("1.2.3");
    expect(cleanVersion("v1.2.3")).toBe("1.2.3");
    expect(cleanVersion("  =v1.2.3 ")).toBe("1.2.3");
    expect(cleanVersion("v 1.2.3")).toBe("1.2.3");
    expect(cleanVersion("1.2.3+build.5")).toBe("1.2.3");
    expect(cleanVersion("1.2.3-alpha.1+build")).toBe("1.2.3-alpha.1");
  });

  it("rejects partial, leading-zero, malformed and unsafe versions (npm parity)", () => {
    for (const bad of [
      "",
      "not-a-version",
      "1.2",
      "1",
      "1.2.3.4",
      "01.2.3",
      "1.02.3",
      "V1.2.3",
      "1.2.3-",
      "1.2.3+",
      "1.2.3-alpha..1",
      "1.2.3-alpha.01",
      "1.2.3-alpha_beta",
      "9007199254740992.0.0",
    ]) {
      expect(cleanVersion(bad), bad).toBeNull();
    }
  });

  it("accepts canonical edge forms npm accepts", () => {
    expect(cleanVersion("0.0.0")).toBe("0.0.0");
    expect(cleanVersion("1.2.3-0")).toBe("1.2.3-0");
    expect(cleanVersion("1.2.3-x-y-z.-")).toBe("1.2.3-x-y-z.-");
    expect(cleanVersion("9007199254740991.0.0")).toBe("9007199254740991.0.0");
    // npm does not bound numeric prerelease identifiers by MAX_SAFE_INTEGER.
    expect(cleanVersion("1.2.3-9999999999999999999")).toBe("1.2.3-9999999999999999999");
  });
});

describe("isValidVersion", () => {
  it("mirrors clean-then-validate (existing update-utils semantics)", () => {
    expect(isValidVersion("v1.2.3")).toBe(true);
    expect(isValidVersion("=1.2.3")).toBe(true);
    expect(isValidVersion("1.2.3+build")).toBe(true);
    expect(isValidVersion("01.2.3")).toBe(false);
    expect(isValidVersion("1.2")).toBe(false);
  });
});

describe("compareVersions ordering", () => {
  it("orders the semver.org prerelease chain", () => {
    const chain = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (let i = 0; i < chain.length - 1; i++) {
      expect(compareVersions(chain[i]!, chain[i + 1]!), `${chain[i]} < ${chain[i + 1]}`).toBe(-1);
      expect(compareVersions(chain[i + 1]!, chain[i]!)).toBe(1);
    }
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  });

  it("sorts numeric prerelease identifiers below alphanumeric, numerically", () => {
    expect(compareVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    expect(compareVersions("1.0.0-2", "1.0.0-10")).toBe(-1);
    expect(compareVersions("1.0.0-9999999999999999999", "1.0.0-10000000000000000000")).toBe(-1);
  });

  it("orders the updater's canary/beta/release shapes", () => {
    expect(compareVersions("0.0.32-canary.20260721T000001", "0.0.32-canary.20260720T000000")).toBe(
      1,
    );
    expect(compareVersions("0.0.32-canary.20260720T000000", "0.0.31")).toBe(1);
    expect(compareVersions("0.0.32", "0.0.32-canary.20260720T000000")).toBe(1);
    expect(compareVersions("0.3.20-beta.1", "0.3.19")).toBe(1);
    expect(compareVersions("0.3.19", "0.3.20-beta.1")).toBe(-1);
  });

  it("ignores build metadata and v prefixes", () => {
    expect(compareVersions("1.2.3+build", "1.2.3")).toBe(0);
    expect(compareVersions("v1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("1.0.0-alpha+001", "1.0.0-alpha")).toBe(0);
  });

  it("throws TypeError on versions npm compare would reject", () => {
    for (const bad of ["not-a-version", "1.2", "01.2.3", "1.2.3-", "1.2.3-alpha..1", ""]) {
      expect(() => compareVersions(bad, "1.2.3"), bad).toThrow(TypeError);
      expect(() => compareVersions("1.2.3", bad), bad).toThrow(TypeError);
    }
  });

  it("answers the doctor runtime gate (>= 1.4.0)", () => {
    expect(compareVersions("1.4.5", "1.4.0")).toBeGreaterThan(0);
    expect(compareVersions("1.4.0", "1.4.0")).toBe(0);
    expect(compareVersions("1.3.9", "1.4.0")).toBeLessThan(0);
  });
});

describe("coerceVersion", () => {
  it("extracts the first version-ish run from pin-shaped inputs", () => {
    expect(coerceVersion("4.2.1")).toBe("4.2.1");
    expect(coerceVersion("^4.2.1")).toBe("4.2.1");
    expect(coerceVersion("^1")).toBe("1.0.0");
    expect(coerceVersion("^1.91.6")).toBe("1.91.6");
    expect(coerceVersion("0.31.0")).toBe("0.31.0");
    expect(coerceVersion(">=1.0.0")).toBe("1.0.0");
    expect(coerceVersion("1.x")).toBe("1.0.0");
    expect(coerceVersion("v2")).toBe("2.0.0");
    expect(coerceVersion("1.2.3-beta.1")).toBe("1.2.3");
    expect(coerceVersion("1.2.3.4")).toBe("1.2.3");
  });

  it("returns null where npm coerce refuses (leading zeros, no digits)", () => {
    expect(coerceVersion("01.2.3")).toBeNull();
    expect(coerceVersion("latest")).toBeNull();
    expect(coerceVersion("*")).toBeNull();
    expect(coerceVersion("no numbers")).toBeNull();
    expect(coerceVersion("")).toBeNull();
  });
});

describe("satisfiesRange", () => {
  it("matches npm on the ranges the toolchain gate checks", () => {
    // @effect/tsgo's effect range and @meteora-ag/dlmm's SDK ranges (live values).
    expect(satisfiesRange("4.2.1", "^4.2.1")).toBe(true);
    expect(satisfiesRange("4.2.1", "^4.0.0")).toBe(true);
    expect(satisfiesRange("1.99.0", "^1.91.6")).toBe(true);
    expect(satisfiesRange("0.31.0", "0.31.0")).toBe(true);
    expect(satisfiesRange("0.32.0", "0.31.0")).toBe(false);
    expect(satisfiesRange("1.4.5", ">=1.0.0 <2.0.0")).toBe(true);
    expect(satisfiesRange("2.0.0", ">=1.0.0 <2.0.0")).toBe(false);
    expect(satisfiesRange("1.5.0", "1.0.0 - 2.0.0")).toBe(true);
    expect(satisfiesRange("1.2.3", "1.x")).toBe(true);
  });

  it("keeps npm prerelease gating (prereleases excluded without a prerelease comparator)", () => {
    expect(satisfiesRange("1.2.3-alpha", "^1.2.3")).toBe(false);
    expect(satisfiesRange("1.2.3-alpha", "*")).toBe(false);
    expect(satisfiesRange("4.2.1", "^4.0.0-rc.1")).toBe(true);
  });

  it("rejects garbage ranges Bun.semver.satisfies would pass", () => {
    expect(satisfiesRange("1.2.3", "latest")).toBe(false);
    expect(satisfiesRange("1.2.3", "not-a-range")).toBe(false);
    expect(satisfiesRange("1.2.3", ">=garbage")).toBe(false);
    expect(satisfiesRange("1.2.3", "next")).toBe(false);
  });

  it("rejects invalid versions Bun.semver.satisfies would pass", () => {
    expect(satisfiesRange("01.2.3", "*")).toBe(false);
    expect(satisfiesRange("1.2", "*")).toBe(false);
    expect(satisfiesRange("not-a-version", "^1")).toBe(false);
    expect(satisfiesRange("v1.2.3", "^1.2.3")).toBe(true);
  });
});

describe("doctor runtime check", () => {
  it("passes on the current Bun (>= 1.4.0)", () => {
    const result = checkRuntime();
    expect(result.name).toBe("runtime");
    expect(result.status).toBe("pass");
    expect(result.message).toContain(Bun.version);
  });
});
