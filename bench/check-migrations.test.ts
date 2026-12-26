import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findAddedVersionCollisions,
  parseAddedMigrationVersions,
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

  it("parses added multiline and inline-object versions, ignoring comments and strings", () => {
    const diff = [
      "--- a/engine/db.ts",
      "+++ b/engine/db.ts",
      "+    version: 58,",
      '+  { version: 59, name: "inline", up: inlineUp },',
      "+    // version: 99",
      '+    name: "version: 100",',
    ].join("\n");
    expect(parseAddedMigrationVersions(diff)).toEqual([58, 59]);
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

  it("parses a single-line inline migration object between imported migrations", () => {
    const root = mkdtempSync(join(tmpdir(), "prism-mig-"));
    try {
      mkdirSync(join(root, "engine", "db"), { recursive: true });
      writeFileSync(
        join(root, "engine", "db.ts"),
        `import { firstMigration } from "./db/first.js";
const MIGRATIONS: ReadonlyArray<Migration> = [
  firstMigration,
  { version: 2, name: "inline_one_line", up: inlineUp },
  {
    version: 3,
    name: "multiline",
    up: multiUp,
  },
];
`,
      );
      writeFileSync(
        join(root, "engine", "db", "first.ts"),
        `export const firstMigration = { version: 1, name: "first", up: firstUp };\n`,
      );
      expect(parseCurrentMigrationVersions(root)).toEqual([1, 2, 3]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores version-like text in comments and string literals", () => {
    const root = mkdtempSync(join(tmpdir(), "prism-mig-comment-"));
    try {
      mkdirSync(join(root, "engine"), { recursive: true });
      writeFileSync(
        join(root, "engine", "db.ts"),
        `const MIGRATIONS: ReadonlyArray<Migration> = [
  {
    version: 1,
    name: "initial",
    // previous version: 1
    up(db) {
      db.exec("SELECT 'version: 99'");
    },
  },
];
`,
      );
      expect(parseCurrentMigrationVersions(root)).toEqual([1]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
