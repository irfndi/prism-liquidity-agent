// Offline unit tests for the Blood continuous-upgrade helper
// (`scripts/blood/check-latest.ts`). No network calls: only the pure parsing,
// comparison and formatting helpers run here.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  compareBloodVersions,
  formatBloodUpgradeStatus,
  parsePinnedBloodVersion,
} from "../scripts/blood/check-latest.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const SHA_LINUX = "22bc7b4896607dfc0d69dab91db54416b94367b81646e77d12054f682866ec9a";
const SHA_MACOS = "f211878a859e2c230a952092a10b07979783afc18d68ab321f4ea927c3e34355";

describe("parsePinnedBloodVersion", () => {
  it("extracts BLOOD_PIN from a workflow env block", () => {
    const yml = [
      "env:",
      "  BLOOD_PIN: 0.0.23",
      "  BLOOD_SHA256: abc",
      "  BLOOD_INSTALL_SHA256: def",
    ].join("\n");
    expect(parsePinnedBloodVersion(yml)).toBe("0.0.23");
  });

  it("handles quotes, trailing comments and a leading v", () => {
    expect(parsePinnedBloodVersion('env:\n  BLOOD_PIN: "v0.0.24" # next\n')).toBe("0.0.24");
    expect(parsePinnedBloodVersion("env:\n  BLOOD_PIN: '0.0.24-beta.1'\n")).toBe("0.0.24-beta.1");
  });

  it("ignores commented-out pins and similarly named keys", () => {
    const yml = ["#   BLOOD_PIN: 0.0.22", "  BLOOD_PIN_SHA256: 0.0.1", "  BLOOD_PIN: 0.0.23"].join(
      "\n",
    );
    expect(parsePinnedBloodVersion(yml)).toBe("0.0.23");
  });

  it("rejects missing, invalid and conflicting pins", () => {
    expect(() => parsePinnedBloodVersion("env:\n  OTHER: 1\n")).toThrow("No BLOOD_PIN");
    expect(() => parsePinnedBloodVersion("env:\n  BLOOD_PIN: latest\n")).toThrow(
      "Invalid Blood version",
    );
    expect(() =>
      parsePinnedBloodVersion("a:\n  BLOOD_PIN: 0.0.23\nb:\n  BLOOD_PIN: 0.0.24\n"),
    ).toThrow("Conflicting BLOOD_PIN");
  });

  it("keeps BLOOD_PIN consistent across the parity and release workflows", () => {
    const parity = readFileSync(join(ROOT, ".github/workflows/blood-parity.yml"), "utf8");
    const release = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
    const parityPin = parsePinnedBloodVersion(parity);
    expect(parityPin).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    expect(parsePinnedBloodVersion(release)).toBe(parityPin);
  });
});

describe("compareBloodVersions", () => {
  it("reports up-to-date for equal versions with or without v", () => {
    expect(compareBloodVersions("0.0.23", "0.0.23")).toBe("up-to-date");
    expect(compareBloodVersions("v0.0.23", "0.0.23")).toBe("up-to-date");
  });

  it("reports behind when the latest release is newer", () => {
    expect(compareBloodVersions("0.0.23", "0.0.24")).toBe("behind");
    expect(compareBloodVersions("0.0.9", "0.0.10")).toBe("behind");
    expect(compareBloodVersions("0.9.9", "1.0.0")).toBe("behind");
  });

  it("reports ahead when the pin is newer than the latest release", () => {
    expect(compareBloodVersions("0.0.24", "0.0.23")).toBe("ahead");
    expect(compareBloodVersions("1.0.0", "0.9.9")).toBe("ahead");
  });

  it("orders prereleases below their release and compares identifiers numerically", () => {
    expect(compareBloodVersions("0.0.23", "0.0.24-alpha.1")).toBe("behind");
    expect(compareBloodVersions("0.0.24-alpha.1", "0.0.24")).toBe("behind");
    expect(compareBloodVersions("0.0.24-alpha.1", "0.0.24-alpha.2")).toBe("behind");
    expect(compareBloodVersions("0.0.24-alpha.2", "0.0.24-alpha.1")).toBe("ahead");
    expect(compareBloodVersions("0.0.24-alpha.2", "0.0.24-beta.1")).toBe("behind");
  });

  it("rejects malformed versions", () => {
    expect(() => compareBloodVersions("latest", "0.0.23")).toThrow("Invalid Blood version");
    expect(() => compareBloodVersions("0.0.23", "v0.0")).toThrow("Invalid Blood version");
  });
});

describe("formatBloodUpgradeStatus", () => {
  it("formats an up-to-date pin", () => {
    const text = formatBloodUpgradeStatus({
      pinned: "0.0.23",
      latest: "0.0.23",
      tag: "v0.0.23",
      status: "up-to-date",
      releaseUrl: null,
      publishedAt: null,
      assets: [],
    });
    expect(text).toBe("Blood pin 0.0.23 is up to date (latest release: v0.0.23).");
  });

  it("formats an ahead pin", () => {
    const text = formatBloodUpgradeStatus({
      pinned: "0.0.24",
      latest: "0.0.23",
      tag: "v0.0.23",
      status: "ahead",
      releaseUrl: null,
      publishedAt: null,
      assets: [],
    });
    expect(text).toBe("Blood pin 0.0.24 is ahead of the latest GitHub release v0.0.23.");
  });

  it("lists the new tag, workflow pins and asset SHA-256s when behind", () => {
    const text = formatBloodUpgradeStatus({
      pinned: "0.0.23",
      latest: "0.0.24",
      tag: "v0.0.24",
      status: "behind",
      releaseUrl: "https://github.com/anomalyco/blood/releases/tag/v0.0.24",
      publishedAt: null,
      assets: [
        { name: "blood-0.0.24-linux-x86_64.tar.gz", sha256: SHA_LINUX },
        { name: "blood-0.0.24-macos-arm64.tar.gz", sha256: SHA_MACOS },
        { name: "blood-0.0.24-windows-x86_64.zip", sha256: null },
      ],
    });
    expect(text).toContain("Blood pin 0.0.23 is behind the latest release v0.0.24.");
    expect(text).toContain("https://github.com/anomalyco/blood/releases/tag/v0.0.24");
    expect(text).toContain(".github/workflows/blood-parity.yml");
    expect(text).toContain(".github/workflows/release.yml");
    expect(text).toContain(`blood-0.0.24-linux-x86_64.tar.gz: sha256 ${SHA_LINUX}`);
    expect(text).toContain(`blood-0.0.24-macos-arm64.tar.gz: sha256 ${SHA_MACOS}`);
    expect(text).toContain("blood-0.0.24-windows-x86_64.zip: sha256 unavailable");
    expect(text).toContain("pre-alpha");
  });
});
