import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findAddedVersionCollisions,
  migrationVersionsAddedOutsideMoves,
  parseAddedMigrationVersions,
  parseCurrentMigrationVersions,
  parseMaxSupportedDbMigrationVersion,
  scanMigrationSqlSafety,
  scanMigrationSqlSafetySource,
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

  it("exempts moved migrations but not an unrelated migration reusing the same version", () => {
    const moved = [
      "--- a/engine/db.ts",
      "+++ b/engine/db/migrations/v001.ts",
      "-    version: 5,",
      '-    name: "pool_cooldowns",',
      "+    version: 5,",
      '+    name: "pool_cooldowns",',
    ].join("\n");
    expect(migrationVersionsAddedOutsideMoves(moved)).toEqual([]);

    const collision = [
      "--- a/engine/db/migrations/main.ts",
      "+++ b/engine/db/migrations/branch.ts",
      "-    version: 65,",
      '-    name: "main_migration",',
      "+    version: 65,",
      '+    name: "branch_migration",',
    ].join("\n");
    expect(migrationVersionsAddedOutsideMoves(collision)).toEqual([65]);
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

  it("parses an imported migration array spread in declaration order", () => {
    const root = mkdtempSync(join(tmpdir(), "prism-mig-spread-"));
    try {
      mkdirSync(join(root, "engine", "db", "migrations"), { recursive: true });
      writeFileSync(
        join(root, "engine", "db.ts"),
        `import { earlyMigrations } from "./db/migrations/early.js";
const MIGRATIONS: ReadonlyArray<Migration> = [
  ...earlyMigrations,
  { version: 3, name: "inline_last", up: lastUp },
];
`,
      );
      writeFileSync(
        join(root, "engine", "db", "migrations", "early.ts"),
        `export const earlyMigrations: ReadonlyArray<Migration> = [
  { version: 1, name: "first", up: firstUp },
  { version: 2, name: "second", up: secondUp },
];
`,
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

describe("migration SQL additive-only guard", () => {
  it("flags destructive SQL on new migrations but allows the legacy v18 rebuild", () => {
    const destructive = `const MIGRATIONS = [
  { version: 59, name: "drop_legacy", up(db) { db.exec("DROP TABLE legacy_table"); } },
  { version: 18, name: "legacy_rebuild", up(db) { db.exec("ALTER TABLE positions_new RENAME TO positions"); } },
];`;
    const issues = scanMigrationSqlSafetySource(destructive, "engine/db.ts");
    expect(issues).toHaveLength(1);
    expect(issues[0]?.kind).toBe("DROP TABLE");
    expect(issues[0]?.version).toBe(59);
  });

  it("allows an explicitly reviewed destructive migration via the marker", () => {
    const marked = `const MIGRATIONS = [
  // additive-guard: allow retiring a table that no released binary reads
  { version: 60, name: "drop_retired", up(db) { db.exec("DROP TABLE retired_table"); } },
];`;
    expect(scanMigrationSqlSafetySource(marked, "engine/db.ts")).toEqual([]);
  });

  it("requires IF NOT EXISTS on indexes and a hasColumn guard on ADD COLUMN", () => {
    const unguarded = `const MIGRATIONS = [
  { version: 61, name: "index", up(db) { db.exec("CREATE INDEX idx_x ON positions(x)"); } },
  { version: 62, name: "column", up(db) { db.exec("ALTER TABLE positions ADD COLUMN x REAL"); } },
];`;
    const issues = scanMigrationSqlSafetySource(unguarded, "engine/db.ts");
    expect(issues.map((issue) => issue.kind).sort()).toEqual([
      "ALTER TABLE ADD COLUMN without hasColumn guard",
      "CREATE INDEX without IF NOT EXISTS",
    ]);
    const guarded = `import { hasColumn } from "./context.js";
// hasColumn(db, "positions", "x")
const sql = "CREATE INDEX IF NOT EXISTS idx_x ON positions(x)";
const col = "ALTER TABLE positions ADD COLUMN x REAL";`;
    expect(scanMigrationSqlSafetySource(guarded, "engine/db/m.ts")).toEqual([]);
  });

  it("accepts the live repository migrations", () => {
    expect(scanMigrationSqlSafety()).toEqual([]);
  });
});
