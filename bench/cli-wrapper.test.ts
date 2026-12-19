import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { buildBundleWrapperContent } from "../cli/update.js";

const root = join(import.meta.dirname, "..");

/**
 * Bun auto-loads `.env` from the caller's working directory unless told
 * otherwise. Both launchers must pass `--no-env-file` so `engine/load-env.ts`
 * is the ONLY .env loader: otherwise a key in the caller's `.env` enters
 * process.env first and the config-dir `.env` value (plus its hot reload and
 * provenance) is silently ignored.
 */
describe("prism launchers disable Bun's implicit .env loading", () => {
  it("scripts/prism.sh passes --no-env-file before the CLI entry", () => {
    const script = readFileSync(join(root, "scripts", "prism.sh"), "utf8");
    const execLines = script.split("\n").filter((line) => line.trimStart().startsWith("exec "));
    expect(execLines).toHaveLength(1);
    expect(execLines[0]).toContain('--no-env-file "$PACKAGE_ROOT/cli/index.ts"');
  });

  it("the installer's generated wrapper passes --no-env-file before the bundle", () => {
    const installer = readFileSync(join(root, "scripts", "install.sh"), "utf8");
    expect(installer).toContain(
      'exec "\\$BUN_BIN" --no-env-file "$INSTALL_DIR/dist/cli/index.mjs" "\\$@"',
    );
  });

  it("the updater's generated wrapper keeps --no-env-file before the bundle", () => {
    const content = buildBundleWrapperContent("/synthetic/prism-install");
    expect(content).toContain(
      'exec "$BUN_BIN" --no-env-file "/synthetic/prism-install/dist/cli/index.mjs" "$@"',
    );
  });

  it("the updater wrapper executes bun with the flag ahead of the bundle", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-updater-wrapper-"));
    try {
      const wrapper = join(dir, "prism");
      writeFileSync(wrapper, buildBundleWrapperContent(dir), { mode: 0o755 });
      const binDir = join(dir, "bin");
      mkdirSync(binDir);
      const fakeBun = join(binDir, "bun");
      writeFileSync(fakeBun, '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
      const run = spawnSync(wrapper, ["--version"], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      });
      expect(run.status).toBe(0);
      expect(run.stdout.trim().split("\n")).toEqual([
        "--no-env-file",
        join(dir, "dist", "cli", "index.mjs"),
        "--version",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
