import { describe, it, expect, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "fs";
import os from "os";
import path from "path";
import type { ReleaseInfo } from "../engine/update-utils.js";
import { updateFromBundle } from "../cli/lib/update-install.js";

const tempDirs: string[] = [];

function scratchDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `prism-tar-sec-${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tarAvailable(): boolean {
  if (process.platform === "win32") return false;
  const result = spawnSync("tar", ["--version"], { encoding: "utf8" });
  return !result.error && result.status === 0;
}

function tarCreate(archivePath: string, cwd: string, entries: string[]): void {
  const result = spawnSync("tar", ["-czf", archivePath, "-C", cwd, ...entries], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`tar create failed: ${(result.stderr ?? "").slice(0, 300)}`);
  }
}

const RELEASE: ReleaseInfo = {
  version: "9.9.9",
  channel: "stable",
  tarballUrl: "https://example.invalid/prism.tar.gz",
  sha256Url: "https://example.invalid/prism.tar.gz.sha256",
  signatureUrl: "https://example.invalid/prism.tar.gz.asc",
  publishedAt: "2026-01-01T00:00:00.000Z",
  minCliVersion: "0.0.1",
  bundleUrl: "https://example.invalid/bundle.tar.gz",
  bundleSha256Url: "https://example.invalid/bundle.tar.gz.sha256",
  commit: "test",
};

/**
 * Run the public bundle update against a local archive. Install/wrapper/config
 * locations all point inside the scratch root; the smoke test is skipped.
 */
async function runBundleUpdate(root: string, archive: string): Promise<string> {
  const installDir = path.join(root, "install");
  const wrapperBin = path.join(root, "prism-wrapper");
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, "previous.txt"), "previous\n");
  fs.writeFileSync(wrapperBin, "#!/bin/sh\n# test wrapper (no installer marker)\n");
  vi.stubEnv("PRISM_INSTALL_DIR", installDir);
  vi.stubEnv("PRISM_WRAPPER_BIN", wrapperBin);
  vi.stubEnv("PRISM_CONFIG_DIR", path.join(root, "config"));
  vi.stubEnv("PRISM_DATA_DIR", path.join(root, "data"));
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });
  await updateFromBundle(RELEASE, workDir, true, async (_url, _sha256Url, destPath) => {
    fs.copyFileSync(archive, destPath);
  });
  return installDir;
}

describe.skipIf(!tarAvailable())("updateFromBundle tar entry-type guard", () => {
  it("refuses a tarball containing a symlink before extracting anything", async () => {
    const root = scratchDir("symlink");
    const src = path.join(root, "src");
    const outside = path.join(root, "outside");
    fs.mkdirSync(src, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(src, "ok.txt"), "ok\n");
    fs.symlinkSync(outside, path.join(src, "link"));
    const archive = path.join(root, "bundle.tar.gz");
    tarCreate(archive, src, ["ok.txt", "link"]);

    await expect(runBundleUpdate(root, archive)).rejects.toThrow(/non-regular entries/);
    // Nothing was extracted: the guard runs before `tar -xzf`.
    const extracted = path.join(root, "work", "extracted");
    expect(fs.existsSync(path.join(extracted, "ok.txt"))).toBe(false);
    expect(fs.readdirSync(extracted)).toEqual([]);
    expect(fs.readdirSync(outside)).toEqual([]);
    // The previous install is untouched.
    expect(fs.readFileSync(path.join(root, "install", "previous.txt"), "utf8")).toBe("previous\n");
  });

  it("refuses a tarball containing a hardlink before extracting anything", async () => {
    const root = scratchDir("hardlink");
    const src = path.join(root, "src");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "file.txt"), "data\n");
    fs.linkSync(path.join(src, "file.txt"), path.join(src, "hard.txt"));
    const archive = path.join(root, "bundle.tar.gz");
    tarCreate(archive, src, ["file.txt", "hard.txt"]);

    await expect(runBundleUpdate(root, archive)).rejects.toThrow(/non-regular entries/);
    expect(fs.readdirSync(path.join(root, "work", "extracted"))).toEqual([]);
  });

  it("refuses a tarball containing a FIFO before extracting anything", async () => {
    const root = scratchDir("fifo");
    const src = path.join(root, "src");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "ok.txt"), "ok\n");
    const mkfifo = spawnSync("mkfifo", [path.join(src, "fifo1")], { encoding: "utf8" });
    if (mkfifo.status !== 0) return;
    const archive = path.join(root, "bundle.tar.gz");
    tarCreate(archive, src, ["ok.txt", "fifo1"]);

    await expect(runBundleUpdate(root, archive)).rejects.toThrow(/non-regular entries/);
    expect(fs.readdirSync(path.join(root, "work", "extracted"))).toEqual([]);
  });

  it("installs a regular-files-and-directories tarball", async () => {
    const root = scratchDir("safe");
    const src = path.join(root, "src");
    fs.mkdirSync(path.join(src, "dist", "cli"), { recursive: true });
    fs.writeFileSync(path.join(src, "dist", "cli", "index.mjs"), "#!/usr/bin/env node\n", {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(src, "README.md"), "hello\n");
    const archive = path.join(root, "bundle.tar.gz");
    tarCreate(archive, src, ["dist", "README.md"]);

    const installDir = await runBundleUpdate(root, archive);
    expect(fs.readFileSync(path.join(installDir, "README.md"), "utf8")).toBe("hello\n");
    expect(fs.existsSync(path.join(installDir, "dist", "cli", "index.mjs"))).toBe(true);
  });
});
