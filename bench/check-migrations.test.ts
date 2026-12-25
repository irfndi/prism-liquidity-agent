import { describe, expect, it } from "vitest";
import {
  findAddedVersionCollisions,
  parseCurrentMigrationVersions,
  parseMaxSupportedDbMigrationVersion,
  validateMigrationVersions,
} from "../scripts/check-migrations.js";

describe("migration version validation", () => {
  it("passes a contiguous 1..N list", () => {
    expect(validateMigrationVersions([1, 2, 3, 4])).toEqual([]);
  });

  it("fails a duplicate version", () => {
    const errors = validateMigrationVersions([1, 2, 2, 3]);
    expect(errors.some((error) => error.includes("duplicate"))).toBe(true);
    expect(errors.some((error) => error.includes("2"))).toBe(true);
  });

  it("fails a gap in 1..max", () => {
    const errors = validateMigrationVersions([1, 2, 4]);
    expect(errors.some((error) => error.includes("missing"))).toBe(true);
    expect(errors.some((error) => error.includes("3"))).toBe(true);
  });

  it("fails non-positive and non-integer versions", () => {
    const errors = validateMigrationVersions([0, 1, 2.5]);
    expect(errors.filter((error) => error.includes("positive integer"))).toHaveLength(2);
  });
});

describe("migration version collisions", () => {
  it("reports a version already taken on the base branch", () => {
    expect(findAddedVersionCollisions(56, [56])).toContain(56);
  });

  it("accepts a version above the base max", () => {
    expect(findAddedVersionCollisions(56, [57])).toEqual([]);
  });
});

describe("live repository migrations", () => {
  it("parses the real migration list and contract", () => {
    const versions = parseCurrentMigrationVersions();
    expect(versions.length).toBeGreaterThan(0);
    expect(validateMigrationVersions(versions)).toEqual([]);
    const highest = Math.max(...versions);
    expect(parseMaxSupportedDbMigrationVersion()).toBe(highest);
  });
});
