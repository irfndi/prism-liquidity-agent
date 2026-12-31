import { describe, expect, it, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatMigrateReport,
  MigrateRefusedError,
  runMigrateVerified,
} from "../cli/lib/config-migrate.js";

const tempDirs: string[] = [];

function makeV2Fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-migrate-eq-"));
  tempDirs.push(dir);
  const configDir = path.join(dir, "cfg");
  fs.mkdirSync(configDir, { recursive: true });
  const envPath = path.join(configDir, ".env");
  const tomlPath = path.join(configDir, "config.toml");
  const prismTomlPath = path.join(configDir, "prism.toml");
  const yamlPath = path.join(configDir, "config.yaml");
  fs.writeFileSync(
    envPath,
    [
      "# prism-config-version: 2",
      "MAX_OPEN_POSITIONS=4",
      "MIN_POOL_TVL_USD=75000",
      "STOP_LOSS_PCT=0.15",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    tomlPath,
    [
      "# prism-config-version: 2",
      "CONFIDENCE_THRESHOLD = 0.7",
      "MARKET_SCAN_ENABLED = true",
      "MIN_FEE_IL_RATIO = 1.5",
      "",
    ].join("\n"),
  );
  return { configDir, envPath, tomlPath, prismTomlPath, yamlPath };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("prism config migrate equivalence verifier", () => {
  it("reports effective AppConfig deltas between the v2 layout and simulated v3", async () => {
    const fixture = makeV2Fixture();
    const report = await runMigrateVerified({ dryRun: true, ...fixture });
    const equivalence = report.equivalence;
    expect(equivalence).toBeDefined();
    expect(equivalence?.error).toBeNull();
    expect(equivalence?.equivalent).toBe(false);
    expect(equivalence?.deltaCount ?? 0).toBeGreaterThan(0);
    const deltas = equivalence?.deltas ?? [];
    // Tier 1 derivations are pinned into config.toml during migration, so the
    // only remaining drift is the preset-introduced loss envelope (v2 never
    // pinned MAX_LOSS_PCT; the balanced preset always supplies 0.15).
    expect(deltas.map((d) => d.field)).toEqual(["maxLossPct"]);
    for (const delta of deltas) {
      expect(delta.before).not.toBe(delta.after);
    }
  });

  it("dry-run carries the equivalence summary without writing files", async () => {
    const fixture = makeV2Fixture();
    const envBefore = fs.readFileSync(fixture.envPath, "utf8");
    const tomlBefore = fs.readFileSync(fixture.tomlPath, "utf8");
    const report = await runMigrateVerified({ dryRun: true, ...fixture });
    expect(report.equivalence).toBeDefined();
    expect(report.applied).toBe(false);
    expect(fs.existsSync(fixture.prismTomlPath)).toBe(false);
    expect(fs.readFileSync(fixture.envPath, "utf8")).toBe(envBefore);
    expect(fs.readFileSync(fixture.tomlPath, "utf8")).toBe(tomlBefore);
    const human = formatMigrateReport(report);
    expect(human).toContain("Equivalence check:");
    const json = JSON.parse(formatMigrateReport(report, { json: true }));
    expect(json.equivalence.equivalent).toBe(false);
  });

  it("--verify-equivalent refuses to apply on any delta and writes nothing", async () => {
    const fixture = makeV2Fixture();
    const envBefore = fs.readFileSync(fixture.envPath, "utf8");
    const tomlBefore = fs.readFileSync(fixture.tomlPath, "utf8");
    await expect(runMigrateVerified({ verifyEquivalent: true, ...fixture })).rejects.toThrow(
      MigrateRefusedError,
    );
    expect(fs.existsSync(fixture.prismTomlPath)).toBe(false);
    expect(fs.readFileSync(fixture.envPath, "utf8")).toBe(envBefore);
    expect(fs.readFileSync(fixture.tomlPath, "utf8")).toBe(tomlBefore);
  });

  it("--verify-equivalent --force applies despite deltas", async () => {
    const fixture = makeV2Fixture();
    const report = await runMigrateVerified({ verifyEquivalent: true, force: true, ...fixture });
    expect(report.applied).toBe(true);
    expect(fs.existsSync(fixture.prismTomlPath)).toBe(true);
  });

  it("skips equivalence on an already-v3 box (no migration step to simulate)", async () => {
    const fixture = makeV2Fixture();
    fs.writeFileSync(fixture.envPath, "# prism-config-version: 3\n");
    fs.writeFileSync(fixture.tomlPath, "# prism-config-version: 3\n");
    fs.writeFileSync(fixture.prismTomlPath, `schema_version = 1\npreset = "balanced"\n`);
    const report = await runMigrateVerified({ dryRun: true, ...fixture });
    expect(report.alreadyMigrated).toBe(true);
    expect(report.equivalence).toBeUndefined();
  });
});
