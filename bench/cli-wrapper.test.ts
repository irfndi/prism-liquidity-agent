import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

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
});
