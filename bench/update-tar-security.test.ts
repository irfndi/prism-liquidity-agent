import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { extractTarball, findUnsafeTarEntries } from "../cli/lib/update-install.js";

const tempDirs: string[] = [];

function scratchDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `prism-tar-sec-${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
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

describe("findUnsafeTarEntries (tar -tvzf listing fixtures)", () => {
  it("accepts regular files and directories only", () => {
    const listing = [
      "-rw-r--r-- user/group       5 2026-01-01 00:00 file.txt",
      "drwxr-xr-x user/group       0 2026-01-01 00:00 dist/",
      "-rwxr-xr-x user/group     123 2026-01-01 00:00 dist/cli/index.mjs",
      "drwxr-xr-x user/group       0 2026-01-01 00:00 dist/cli/",
    ].join("\n");
    expect(findUnsafeTarEntries(listing)).toEqual([]);
    expect(findUnsafeTarEntries("")).toEqual([]);
  });

  it("rejects symlink, hardlink, FIFO, device, socket, and malformed lines", () => {
    const symlink = "lrwxrwxrwx user/group       0 2026-01-01 00:00 link -> /etc/passwd";
    const hardlink = "hrw-r--r-- user/group       0 2026-01-01 00:00 hard link to file.txt";
    const fifo = "prw-r--r-- user/group       0 2026-01-01 00:00 fifo1";
    const charDevice = "crw-rw-rw- root/root     1,3 2026-01-01 00:00 nullish";
    const blockDevice = "brw-rw-rw- root/root     8,0 2026-01-01 00:00 sda";
    const socket = "srwxr-xr-x user/group       0 2026-01-01 00:00 sock";
    const malformed = "not-a-verbose-tar-line";
    const listing = [symlink, hardlink, fifo, charDevice, blockDevice, socket, malformed].join(
      "\n",
    );
    expect(findUnsafeTarEntries(listing)).toEqual([
      symlink,
      hardlink,
      fifo,
      charDevice,
      blockDevice,
      socket,
      malformed,
    ]);
  });
});

describe.skipIf(!tarAvailable())("extractTarball entry-type guard", () => {
  it("refuses a tarball containing a symlink before extracting anything", () => {
    const root = scratchDir("symlink");
    const src = path.join(root, "src");
    const outside = path.join(root, "outside");
    fs.mkdirSync(src, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(src, "ok.txt"), "ok\n");
    fs.symlinkSync(outside, path.join(src, "link"));
    const archive = path.join(root, "bundle.tar.gz");
    tarCreate(archive, src, ["ok.txt", "link"]);

    const dest = path.join(root, "extracted");
    expect(() => extractTarball(archive, dest)).toThrow(/non-regular entries/);
    // Nothing was extracted: the guard runs before `tar -xzf`.
    expect(fs.existsSync(path.join(dest, "ok.txt"))).toBe(false);
    expect(fs.readdirSync(dest)).toEqual([]);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("refuses a tarball containing a hardlink before extracting anything", () => {
    const root = scratchDir("hardlink");
    const src = path.join(root, "src");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "file.txt"), "data\n");
    fs.linkSync(path.join(src, "file.txt"), path.join(src, "hard.txt"));
    const archive = path.join(root, "bundle.tar.gz");
    tarCreate(archive, src, ["file.txt", "hard.txt"]);

    const dest = path.join(root, "extracted");
    expect(() => extractTarball(archive, dest)).toThrow(/non-regular entries/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it("refuses a tarball containing a FIFO before extracting anything", () => {
    const root = scratchDir("fifo");
    const src = path.join(root, "src");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "ok.txt"), "ok\n");
    const mkfifo = spawnSync("mkfifo", [path.join(src, "fifo1")], { encoding: "utf8" });
    if (mkfifo.status !== 0) return;
    const archive = path.join(root, "bundle.tar.gz");
    tarCreate(archive, src, ["ok.txt", "fifo1"]);

    const dest = path.join(root, "extracted");
    expect(() => extractTarball(archive, dest)).toThrow(/non-regular entries/);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it("extracts a regular-files-and-directories tarball, preserving executable bits", () => {
    const root = scratchDir("safe");
    const src = path.join(root, "src");
    fs.mkdirSync(path.join(src, "dist", "cli"), { recursive: true });
    fs.writeFileSync(path.join(src, "dist", "cli", "index.mjs"), "#!/usr/bin/env node\n", {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(src, "README.md"), "hello\n");
    const archive = path.join(root, "bundle.tar.gz");
    tarCreate(archive, src, ["dist", "README.md"]);

    const dest = path.join(root, "extracted");
    extractTarball(archive, dest);
    expect(fs.readFileSync(path.join(dest, "README.md"), "utf8")).toBe("hello\n");
    const scriptMode = fs.statSync(path.join(dest, "dist", "cli", "index.mjs")).mode;
    expect(scriptMode & 0o100).not.toBe(0);
  });
});
