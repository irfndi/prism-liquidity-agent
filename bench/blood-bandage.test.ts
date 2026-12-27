// Offline unit tests for the pinned Blood static analyzer wrapper
// (`scripts/blood/bandage.ts`). No network and no `bandage` binary: only the
// pin constants, platform mapping, cache path, version gate and checksum
// rejection run here.
//
// The workflow assertion keeps CI honest: the advisory step must download the
// same reviewed digest the wrapper would, so the pin cannot drift between the
// script and the job that runs it.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BANDAGE_ASSETS,
  BANDAGE_DOWNLOAD_BASE,
  BANDAGE_RELEASE_TAG,
  BANDAGE_VERSION,
  bandageArgs,
  bandageAssetFor,
  bandageCachePath,
  isPinnedBandageVersion,
  sha256Hex,
  verifySha256,
} from "../scripts/blood/bandage.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const SHA_LINUX_X86_64 = "43d508a6e057efebcef180f60c52d5eec6c434164974324547af03bab940138d";
const SHA_LINUX_ARM64 = "54ad76977c16974fdea734e507b7535cee6b008d3cee253b62bb83a5d35e5586";
const SHA_MACOS_ARM64 = "f8d305d061422132dba7475ded6468d0427add6b0fd33c7c7bc7fc51ae89e9bb";

const FIXTURE = new TextEncoder().encode("bandage v0.2.0 fixture bytes");
const FIXTURE_SHA = "9139b9de5ad20e8fe18c58d412afba0acad9b009e415256abb399589a59ecaaa";

describe("bandage pin", () => {
  it("pins v0.2.0 and never follows `latest`", () => {
    expect(BANDAGE_VERSION).toBe("0.2.0");
    expect(BANDAGE_RELEASE_TAG).toBe("v0.2.0");
    expect(BANDAGE_DOWNLOAD_BASE).toBe(
      "https://github.com/anveld-dev/bandage/releases/download/v0.2.0",
    );
    expect(BANDAGE_DOWNLOAD_BASE).not.toContain("latest");
  });

  it("carries the exact reviewed sha256 for every platform asset", () => {
    expect(BANDAGE_ASSETS["linux-x86_64"]).toEqual({
      name: "bandage-linux-x86_64.tar.gz",
      sha256: SHA_LINUX_X86_64,
    });
    expect(BANDAGE_ASSETS["linux-arm64"]).toEqual({
      name: "bandage-linux-arm64.tar.gz",
      sha256: SHA_LINUX_ARM64,
    });
    expect(BANDAGE_ASSETS["macos-arm64"]).toEqual({
      name: "bandage-macos-arm64.tar.gz",
      sha256: SHA_MACOS_ARM64,
    });
    for (const asset of Object.values(BANDAGE_ASSETS)) {
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe("bandageAssetFor", () => {
  it("maps the supported platform/arch pairs to their pinned asset", () => {
    expect(bandageAssetFor("linux", "x64")).toEqual({
      key: "linux-x86_64",
      name: "bandage-linux-x86_64.tar.gz",
      sha256: SHA_LINUX_X86_64,
      url: `${BANDAGE_DOWNLOAD_BASE}/bandage-linux-x86_64.tar.gz`,
    });
    expect(bandageAssetFor("linux", "arm64")).toEqual({
      key: "linux-arm64",
      name: "bandage-linux-arm64.tar.gz",
      sha256: SHA_LINUX_ARM64,
      url: `${BANDAGE_DOWNLOAD_BASE}/bandage-linux-arm64.tar.gz`,
    });
    expect(bandageAssetFor("darwin", "arm64")).toEqual({
      key: "macos-arm64",
      name: "bandage-macos-arm64.tar.gz",
      sha256: SHA_MACOS_ARM64,
      url: `${BANDAGE_DOWNLOAD_BASE}/bandage-macos-arm64.tar.gz`,
    });
  });

  it("returns null for platforms the release does not ship", () => {
    expect(bandageAssetFor("darwin", "x64")).toBeNull();
    expect(bandageAssetFor("win32", "x64")).toBeNull();
    expect(bandageAssetFor("linux", "ia32")).toBeNull();
  });

  it("resolves the cache under ~/.cache/prism-bandage/v0.2.0", () => {
    expect(bandageCachePath("/home/operator")).toBe(
      "/home/operator/.cache/prism-bandage/v0.2.0/bandage",
    );
  });
});

describe("bandageArgs", () => {
  it("puts the project path first when bandage runs its default check", () => {
    expect(bandageArgs([])).toEqual(["native/blood"]);
    expect(bandageArgs(["--format", "json", "--color", "never"])).toEqual([
      "native/blood",
      "--format",
      "json",
      "--color",
      "never",
    ]);
  });

  it("puts a subcommand first and the project path after its arguments", () => {
    expect(bandageArgs(["dead-code"])).toEqual(["dead-code", "native/blood"]);
    expect(bandageArgs(["duplication", "--min-tokens", "80"])).toEqual([
      "duplication",
      "--min-tokens",
      "80",
      "native/blood",
    ]);
    expect(bandageArgs(["trace", "app.parse"])).toEqual(["trace", "app.parse", "native/blood"]);
    expect(bandageArgs(["init"])).toEqual(["init", "native/blood"]);
  });

  it("never hands `explain` a project path", () => {
    expect(bandageArgs(["explain", "unused-function"])).toEqual(["explain", "unused-function"]);
    expect(bandageArgs(["explain"])).toEqual(["explain"]);
  });
});

describe("checksum verification", () => {
  it("computes the expected sha256 and accepts the pinned digest", () => {
    expect(sha256Hex(FIXTURE)).toBe(FIXTURE_SHA);
    expect(verifySha256(FIXTURE, FIXTURE_SHA)).toBe(true);
    expect(verifySha256(FIXTURE, FIXTURE_SHA.toUpperCase())).toBe(true);
  });

  it("rejects a tampered byte and a wrong digest before extraction", () => {
    const tampered = Uint8Array.from(FIXTURE);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    expect(verifySha256(tampered, FIXTURE_SHA)).toBe(false);
    expect(verifySha256(FIXTURE, "0".repeat(64))).toBe(false);
    expect(verifySha256(FIXTURE, SHA_LINUX_X86_64)).toBe(false);
  });
});

describe("isPinnedBandageVersion", () => {
  it("accepts the pinned release banner", () => {
    expect(isPinnedBandageVersion("bandage 0.2.0\n")).toBe(true);
    expect(isPinnedBandageVersion("bandage v0.2.0")).toBe(true);
  });

  it("rejects other releases and prereleases", () => {
    expect(isPinnedBandageVersion("bandage 0.2.1")).toBe(false);
    expect(isPinnedBandageVersion("bandage 0.20.0")).toBe(false);
    expect(isPinnedBandageVersion("bandage 0.2.0-rc1")).toBe(false);
    expect(isPinnedBandageVersion("")).toBe(false);
  });
});

describe("repository wiring", () => {
  it("ships the blood:bandage script and the CI step with the same digest", () => {
    // SAFETY: package.json is repository-owned JSON and the test reads one script key.
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.["blood:bandage"]).toBe("bun run scripts/blood/bandage.ts");

    const workflow = readFileSync(join(ROOT, ".github/workflows/blood-parity.yml"), "utf8");
    expect(workflow).toContain(`BANDAGE_PIN: ${BANDAGE_VERSION}`);
    expect(workflow).toContain(`BANDAGE_SHA256: ${SHA_LINUX_X86_64}`);
    expect(workflow).toContain("bun run blood:bandage");
  });
});
