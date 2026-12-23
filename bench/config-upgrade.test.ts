import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findRetiredConfigTomlKeys,
  findUnknownConfigTomlKeys,
  formatUnknownConfigTomlKeysWarning,
  loadConfigTomlValues,
} from "../engine/config-toml.js";
import { CONFIG_VERSION_MARKER } from "../engine/config-service.js";
import { inspectConfigVersion, stampConfigVersionMarker } from "../engine/config/version-status.js";
import {
  buildGithubFeedbackReport,
  collectFeedbackDiagnostics,
} from "../engine/github-feedback.js";
import { checkConfigVersion } from "../cli/doctor.js";
import { buildUpdateConfigAdvisory } from "../cli/lib/update-config-advisory.js";
import { runProfileInstall } from "../cli/config.js";

const dirs: string[] = [];

function makeConfigDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-cfg-version-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf8");
  }
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("config version status", () => {
  it("distinguishes fresh, current, outdated, newer, and legacy-yaml configs", () => {
    const fresh = inspectConfigVersion(makeConfigDir());
    expect(fresh).toMatchObject({
      state: "uninitialized",
      hasConfigFiles: false,
      migrationRequired: false,
      warning: null,
    });

    const currentDir = makeConfigDir({
      ".env": `${CONFIG_VERSION_MARKER(2)}\nPAPER_TRADING=true\n`,
      "config.toml": `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 60000\n`,
    });
    const current = inspectConfigVersion(currentDir);
    expect(current).toMatchObject({
      state: "current",
      detectedVersion: 2,
      currentVersion: 2,
      migrationRequired: false,
      warning: null,
    });

    const outdatedDir = makeConfigDir({
      ".env": "PAPER_TRADING=true\n",
      "config.toml": "SCAN_INTERVAL_MS = 60000\n",
    });
    const outdated = inspectConfigVersion(outdatedDir);
    expect(outdated).toMatchObject({
      state: "outdated",
      detectedVersion: 0,
      migrationRequired: true,
      breaking: true,
    });
    expect(outdated.warning).toContain("not rewritten automatically");
    expect(outdated.commands).toEqual([
      "prism config migrate --dry-run",
      "prism config migrate --acknowledge-breaking",
    ]);

    const newerDir = makeConfigDir({
      "config.toml": `${CONFIG_VERSION_MARKER(3)}\nSCAN_INTERVAL_MS = 60000\n`,
    });
    const newer = inspectConfigVersion(newerDir);
    expect(newer).toMatchObject({ state: "newer", detectedVersion: 3, migrationRequired: false });
    expect(newer.warning).toContain("upgrade Prism");
    expect(newer.commands).toEqual(["prism update"]);

    const yamlDir = makeConfigDir({ "config.yaml": "SCAN_INTERVAL_MS: 60000\n" });
    const legacy = inspectConfigVersion(yamlDir);
    expect(legacy).toMatchObject({
      state: "legacy-yaml",
      legacyYamlPresent: true,
      migrationRequired: true,
      breaking: true,
    });
    expect(legacy.warning).toContain("config.yaml");
  });

  it("stamps profiles without a marker and replaces stale markers", () => {
    expect(stampConfigVersionMarker("SCAN_INTERVAL_MS = 60000\n")).toBe(
      `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 60000\n`,
    );
    expect(
      stampConfigVersionMarker(`${CONFIG_VERSION_MARKER(1)}\nSCAN_INTERVAL_MS = 60000\n`),
    ).toBe(`${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 60000\n`);
    expect(
      stampConfigVersionMarker(`${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 60000\n`),
    ).toBe(`${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 60000\n`);
  });

  it("stamps the config-version marker when installing a user-owned profile", () => {
    const configDir = makeConfigDir({
      ".env": "PAPER_TRADING=true\n",
    });
    const src = join(makeConfigDir(), "my-strategy.toml");
    writeFileSync(src, "SCAN_INTERVAL_MS = 120000\n", "utf8");
    const result = runProfileInstall(src, {
      configDir,
      envPath: join(configDir, ".env"),
    });
    expect(result.ok).toBe(true);
    const installed = readFileSync(join(configDir, "config.toml"), "utf8");
    expect(installed.startsWith(`${CONFIG_VERSION_MARKER(2)}\n`)).toBe(true);
    expect(installed).toContain("SCAN_INTERVAL_MS = 120000");
    expect(inspectConfigVersion(configDir)).toMatchObject({
      state: "current",
      detectedVersion: 2,
    });
  });

  it("surfaces config-version status through prism doctor", () => {
    const currentDir = makeConfigDir({
      "config.toml": `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 60000\n`,
    });
    expect(checkConfigVersion(currentDir)).toMatchObject({
      name: "config-version",
      status: "pass",
    });
    const outdatedDir = makeConfigDir({ "config.toml": "SCAN_INTERVAL_MS = 60000\n" });
    const outdated = checkConfigVersion(outdatedDir);
    expect(outdated).toMatchObject({ name: "config-version", status: "warn", manual: true });
    expect(outdated.message).toContain("prism config migrate --dry-run");
    expect(checkConfigVersion(makeConfigDir()).status).toBe("pass");
  });
});

describe("unknown config.toml keys", () => {
  it("finds unknown keys with typo suggestions without touching known keys", () => {
    const dir = makeConfigDir({
      "config.toml": "SCAN_INTERVAL_MS = 60000\nMIN_POOL_TVL_USDD = 5000\nBOGUS_RETIRED_KEY = 1\n",
    });
    const layer = loadConfigTomlValues(dir);
    const unknown = findUnknownConfigTomlKeys(layer.values);
    expect(unknown.map((item) => item.key)).toEqual(["BOGUS_RETIRED_KEY", "MIN_POOL_TVL_USDD"]);
    const typo = unknown.find((item) => item.key === "MIN_POOL_TVL_USDD");
    expect(typo?.suggestion).toBe("MIN_POOL_TVL_USD");
    const warning = formatUnknownConfigTomlKeysWarning(unknown);
    expect(warning).toContain("BOGUS_RETIRED_KEY");
    expect(warning).toContain("did you mean MIN_POOL_TVL_USD?");
    expect(formatUnknownConfigTomlKeysWarning([])).toBeNull();
  });

  it("classifies a retired key as retired, not unknown, in config.toml", () => {
    // An upgrade leaves the old key behind; startup and the update advisory
    // must not call it a typo.
    const dir = makeConfigDir({
      "config.toml": "SCAN_INTERVAL_MS = 60000\nIDLE_REDEPLOY_ENABLED = true\nBOGUS_KEY = 1\n",
    });
    const values = loadConfigTomlValues(dir).values;
    expect(findUnknownConfigTomlKeys(values).map((item) => item.key)).toEqual(["BOGUS_KEY"]);
    expect(findRetiredConfigTomlKeys(values)).toEqual(["IDLE_REDEPLOY_ENABLED"]);
  });
});

describe("post-update config advisory", () => {
  it("warns on outdated config + unknown keys without rewriting or migrating files", () => {
    const envText = "PAPER_TRADING=true\n";
    const tomlText = "SCAN_INTERVAL_MS = 60000\nBOGUS_RETIRED_KEY = 1\n";
    const dir = makeConfigDir({ ".env": envText, "config.toml": tomlText });
    const before = readdirSync(dir).sort();

    const advisory = buildUpdateConfigAdvisory(dir);
    expect(advisory.state).toBe("outdated");
    expect(advisory.detectedVersion).toBe(0);
    expect(advisory.migrationRequired).toBe(true);
    expect(advisory.breaking).toBe(true);
    expect(advisory.unknownKeys).toEqual(["BOGUS_RETIRED_KEY"]);
    expect(advisory.commands).toContain("prism config migrate --acknowledge-breaking");
    expect(advisory.message).not.toBeNull();
    expect(advisory.message).toContain("preserved and not modified");
    expect(advisory.message).toContain("prism config migrate --dry-run");
    expect(advisory.message).toContain("BOGUS_RETIRED_KEY");
    expect(advisory.message).toContain("No config is migrated automatically");

    // Advisory is read-only: no writes, no backups, exact bytes preserved.
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe(envText);
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(tomlText);
  });

  it("stays silent for a current config with only known keys and warns on newer configs", () => {
    const healthyDir = makeConfigDir({
      ".env": `${CONFIG_VERSION_MARKER(2)}\nPAPER_TRADING=true\n`,
      "config.toml": `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 60000\n`,
    });
    const healthy = buildUpdateConfigAdvisory(healthyDir);
    expect(healthy.message).toBeNull();
    expect(healthy.unknownKeys).toEqual([]);

    const newerDir = makeConfigDir({
      "config.toml": `${CONFIG_VERSION_MARKER(3)}\nSCAN_INTERVAL_MS = 60000\n`,
    });
    const newer = buildUpdateConfigAdvisory(newerDir);
    expect(newer.state).toBe("newer");
    expect(newer.message).toContain("upgrade Prism");
    expect(newer.commands).toEqual(["prism update"]);
  });
});

describe("feedback config health diagnostics", () => {
  it("attaches config version + unknown key names (never values) to sanitized reports", () => {
    const dir = makeConfigDir({
      ".env": "PAPER_TRADING=true\nSECRET_TOKEN=do-not-print-this-secret\n",
      "config.toml": "SCAN_INTERVAL_MS = 60000\nBOGUS_RETIRED_KEY = 12345\n",
    });
    const diagnostics = collectFeedbackDiagnostics({ configDir: dir });
    expect(diagnostics.configHealth).toEqual({
      detectedVersion: 0,
      expectedVersion: 2,
      state: "outdated",
      migrationRequired: true,
      breaking: true,
      legacyYamlPresent: false,
      unknownKeys: ["BOGUS_RETIRED_KEY"],
    });
    const report = buildGithubFeedbackReport({
      category: "bug",
      title: "post-update regression",
      body: "strategy changed after update",
      diagnostics,
    });
    const text = JSON.stringify(report);
    expect(text).toContain("configHealth");
    expect(text).toContain("BOGUS_RETIRED_KEY");
    expect(text).not.toContain("do-not-print-this-secret");
    expect(text).not.toContain("12345");
  });
});
