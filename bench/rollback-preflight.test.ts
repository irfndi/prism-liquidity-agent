import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBackup } from "../engine/backup.js";
import { createDatabase } from "../engine/db.js";
import {
  collectRollbackPreflightFacts,
  evaluateRollbackPreflight,
  type RollbackPreflightOptions,
} from "../engine/rollback-preflight.js";
import { getCurrentVersion } from "../engine/version.js";

const SCRIPT = join(
  fileURLToPath(new URL("..", import.meta.url)),
  "scripts",
  "rollback-preflight.ts",
);
const NOW = Date.parse("2026-12-20T12:00:00.000Z");

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function sha256FileSync(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("rollback preflight", () => {
  let dir: string;
  let dbPath: string;
  let backupDir: string;
  let configPath: string;
  let bundlePath: string;
  let binaryPath: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "prism-rollback-preflight-"));
    dbPath = join(dir, "prism.db");
    createDatabase(dbPath).close();
    backupDir = join(dir, "prism-backup-test");
    await createBackup({ sources: [{ path: dbPath }], outDir: backupDir, now: NOW });
    configPath = join(dir, "config.toml");
    writeFileSync(
      configPath,
      "# prism-config-version: 3\nPAPER_TRADING = true\nMIN_FEE_IL_RATIO = 1.2\n",
      "utf8",
    );
    bundlePath = join(dir, "prism-v0.23.2-linux-x64.tar.gz");
    writeFileSync(bundlePath, "bundle-bytes", "utf8");
    writeFileSync(
      `${bundlePath}.sha256`,
      `${sha256Text("bundle-bytes")}  ${basename(bundlePath)}\n`,
    );
    binaryPath = join(dir, "prism-prev");
    writeFileSync(binaryPath, "#!/bin/sh\necho 0.23.1\n", "utf8");
    chmodSync(binaryPath, 0o755);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function options(overrides: Partial<RollbackPreflightOptions> = {}): RollbackPreflightOptions {
    return {
      backupDir,
      targetDbPath: dbPath,
      configPath,
      binaryPath,
      binaryVersion: "0.23.1",
      bundlePath,
      expectedBundleSha256: null,
      currentVersion: getCurrentVersion(),
      nowMs: NOW,
      ...overrides,
    };
  }

  it("passes a clean rollback preflight without modifying any file", async () => {
    const dbHashBefore = sha256FileSync(dbPath);
    const backupHashBefore = sha256FileSync(join(backupDir, "prism.db"));
    const facts = await collectRollbackPreflightFacts(options());
    const report = evaluateRollbackPreflight(facts);
    expect(report.ready).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.readOnly).toBe(true);
    expect(report.destructiveSteps).toEqual([]);
    expect(report.failures).toEqual([]);
    expect(report.checks.every((check) => check.pass)).toBe(true);
    expect(report.backup.manifestReadable).toBe(true);
    expect(report.backup.databases[0]?.matchesTarget).toBe(true);
    expect(report.backup.databases[0]?.sha256Matches).toBe(true);
    expect(report.backup.databases[0]?.integrityCheck).toBe("ok");
    expect(sha256FileSync(dbPath)).toBe(dbHashBefore);
    expect(sha256FileSync(join(backupDir, "prism.db"))).toBe(backupHashBefore);
    expect(existsSync(`${dbPath}.pre-restore-${NOW}`)).toBe(false);
  });

  it("fails when the backup archive or artifact is missing or tampered", async () => {
    const missing = evaluateRollbackPreflight(
      await collectRollbackPreflightFacts(options({ backupDir: join(dir, "missing-backup") })),
    );
    expect(missing.ready).toBe(false);
    expect(missing.failures.join(" ")).toContain("backup_archive");

    const artifactPath = join(backupDir, "prism.db");
    writeFileSync(artifactPath, Buffer.concat([readFileSync(artifactPath), Buffer.from("x")]));
    const tampered = evaluateRollbackPreflight(await collectRollbackPreflightFacts(options()));
    expect(tampered.ready).toBe(false);
    expect(tampered.failures.join(" ")).toContain("backup_artifacts");
  });

  it("fails when schema versions are incompatible in either direction", async () => {
    const facts = await collectRollbackPreflightFacts(options());
    const liveTooOld = {
      ...facts,
      liveDatabase: { ...facts.liveDatabase, schemaVersion: 1 },
    };
    const oldReport = evaluateRollbackPreflight(liveTooOld);
    expect(oldReport.ready).toBe(false);
    expect(oldReport.failures.join(" ")).toContain("schema_migration_compatibility");

    const backupTooNew = {
      ...facts,
      backup: {
        ...facts.backup,
        databases: facts.backup.databases.map((database) => ({
          ...database,
          schemaVersion: facts.maxSupportedSchemaVersion + 1,
        })),
      },
    };
    const newReport = evaluateRollbackPreflight(backupTooNew);
    expect(newReport.ready).toBe(false);
    expect(newReport.failures.join(" ")).toContain("schema_migration_compatibility");
  });

  it("validates config compatibility (parse, unknown keys, version, paper-only guard)", async () => {
    const unknownPath = join(dir, "unknown.toml");
    writeFileSync(unknownPath, "PAPER_TRADING = true\nNOT_A_REAL_KEY = 1\n");
    const unknown = evaluateRollbackPreflight(
      await collectRollbackPreflightFacts(options({ configPath: unknownPath })),
    );
    expect(unknown.ready).toBe(false);
    expect(unknown.config.unknownKeys).toContain("NOT_A_REAL_KEY");
    expect(unknown.failures.join(" ")).toContain("config_compatibility");

    const paperOnlyPath = join(dir, "paper-only.toml");
    writeFileSync(
      paperOnlyPath,
      "# prism-config-version: 3\nPAPER_TRADING = false\nSOL_BID_RESEARCH_ENABLED = true\n",
    );
    const paperOnly = evaluateRollbackPreflight(
      await collectRollbackPreflightFacts(options({ configPath: paperOnlyPath })),
    );
    expect(paperOnly.ready).toBe(false);
    expect(paperOnly.config.paperOnlyViolation).toBe(true);

    const newerPath = join(dir, "newer.toml");
    writeFileSync(newerPath, "# prism-config-version: 99\nPAPER_TRADING = true\n");
    const newer = evaluateRollbackPreflight(
      await collectRollbackPreflightFacts(options({ configPath: newerPath })),
    );
    expect(newer.ready).toBe(false);
    expect(newer.config.versionCompatible).toBe(false);
  });

  it("validates bundle and binary compatibility", async () => {
    const wrongSha = evaluateRollbackPreflight(
      await collectRollbackPreflightFacts(options({ expectedBundleSha256: "deadbeef" })),
    );
    expect(wrongSha.ready).toBe(false);
    expect(wrongSha.failures.join(" ")).toContain("bundle_compatibility");

    const noChecksumPath = join(dir, "no-checksum.tar.gz");
    writeFileSync(noChecksumPath, "bytes");
    const noChecksum = evaluateRollbackPreflight(
      await collectRollbackPreflightFacts(
        options({ bundlePath: noChecksumPath, expectedBundleSha256: null }),
      ),
    );
    expect(noChecksum.ready).toBe(false);
    expect(noChecksum.failures.join(" ")).toContain("bundle_compatibility");

    const newerBinary = evaluateRollbackPreflight(
      await collectRollbackPreflightFacts(options({ binaryVersion: "99.0.0" })),
    );
    expect(newerBinary.ready).toBe(false);
    expect(newerBinary.failures.join(" ")).toContain("binary_compatibility");

    const missingBinary = evaluateRollbackPreflight(
      await collectRollbackPreflightFacts(
        options({ binaryPath: join(dir, "missing-binary"), binaryVersion: "0.23.1" }),
      ),
    );
    expect(missingBinary.ready).toBe(false);
    expect(missingBinary.failures.join(" ")).toContain("binary_compatibility");
  });

  it("refuses a rollback to a pre-config-v3 binary while prism.toml exists", async () => {
    writeFileSync(join(dir, "prism.toml"), 'schema_version = 1\npreset = "balanced"\n', "utf8");
    const oldTarget = evaluateRollbackPreflight(
      await collectRollbackPreflightFacts(options({ binaryVersion: "0.25.0" })),
    );
    expect(oldTarget.ready).toBe(false);
    expect(oldTarget.failures.join(" ")).toContain("config_v3_rollback");
    expect(oldTarget.failures.join(" ")).toContain("config migrate --rollback");

    const v3Target = evaluateRollbackPreflight(
      await collectRollbackPreflightFacts(options({ binaryVersion: "0.26.0" })),
    );
    expect(v3Target.ready).toBe(true);

    rmSync(join(dir, "prism.toml"));
    const noToml = evaluateRollbackPreflight(
      await collectRollbackPreflightFacts(options({ binaryVersion: "0.25.0" })),
    );
    expect(noToml.ready).toBe(true);
  });

  it("CLI emits JSON/human output, detects binary version, and exits 1 on failure", () => {
    const env = { ...process.env, NO_COLOR: "1" };
    const ready = Bun.spawnSync(
      [
        process.execPath,
        SCRIPT,
        "--backup",
        backupDir,
        "--db",
        dbPath,
        "--config",
        configPath,
        "--binary",
        binaryPath,
        "--bundle",
        bundlePath,
        "--json",
        "--now-ms",
        String(NOW),
      ],
      { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(ready.exitCode).toBe(0);
    // SAFETY: the CLI emits one JSON preflight report object.
    const parsed = JSON.parse(new TextDecoder().decode(ready.stdout)) as {
      readonly ready: boolean;
      readonly readOnly: boolean;
      readonly binary: { readonly version: string | null };
    };
    expect(parsed.ready).toBe(true);
    expect(parsed.readOnly).toBe(true);
    expect(parsed.binary.version).toBe("0.23.1");

    const human = Bun.spawnSync(
      [process.execPath, SCRIPT, "--backup", backupDir, "--db", dbPath, "--now-ms", String(NOW)],
      { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(human.exitCode).toBe(0);
    expect(new TextDecoder().decode(human.stdout)).toContain("READY");

    const missing = Bun.spawnSync(
      [
        process.execPath,
        SCRIPT,
        "--backup",
        join(dir, "missing-backup"),
        "--db",
        dbPath,
        "--json",
        "--now-ms",
        String(NOW),
      ],
      { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(missing.exitCode).toBe(1);
    // SAFETY: the CLI emits one JSON preflight report object.
    const failed = JSON.parse(new TextDecoder().decode(missing.stdout)) as {
      readonly ready: boolean;
    };
    expect(failed.ready).toBe(false);
  });
});
