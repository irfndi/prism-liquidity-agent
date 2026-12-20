import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const repoRoot = join(import.meta.dirname, "..");
const scriptSource = join(repoRoot, "scripts", "compile-binary.ts");
// The smoke tests only run when the host can execute the linux-x64 artifact.
const canSmoke = process.platform === "linux" && process.arch === "x64";

const FAKE_BUN = `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "--version" ]; then echo "9.9.9-test"; exit 0; fi
if [ "$1" != "build" ]; then echo "unexpected fake bun args: $*" >&2; exit 1; fi
outfile=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--outfile" ]; then outfile="$arg"; fi
  prev="$arg"
done
if [ -z "$outfile" ]; then echo "missing --outfile" >&2; exit 1; fi
case "$FAKE_BUN_MODE" in
  ok-cli)
    cat > "$outfile" <<'EOF'
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "1.2.3"; exit 0; fi
if [ "\${1:-}" = "status" ] && [ "\${2:-}" = "--json" ]; then echo '{"ok": true}'; exit 0; fi
exit 1
EOF
    ;;
  status-crash)
    cat > "$outfile" <<'EOF'
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "1.2.3"; exit 0; fi
echo "ReferenceError: exports_esm is not defined" >&2
exit 1
EOF
    ;;
  ok-engine)
    cat > "$outfile" <<'EOF'
#!/usr/bin/env bash
exec sleep 5
EOF
    ;;
  early-exit)
    cat > "$outfile" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
    ;;
  *)
    echo "unknown FAKE_BUN_MODE=$FAKE_BUN_MODE" >&2
    exit 1
    ;;
esac
chmod +x "$outfile"
`;

interface Fixture {
  readonly root: string;
  readonly fakeBun: string;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "prism-compile-binary-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "dist", "cli"), { recursive: true });
  copyFileSync(scriptSource, join(root, "scripts", "compile-binary.ts"));
  writeFileSync(join(root, "dist", "index.mjs"), "// engine bundle\n");
  writeFileSync(join(root, "dist", "cli", "index.mjs"), "// cli bundle\n");
  const fakeBun = join(root, "fake-bun");
  writeFileSync(fakeBun, FAKE_BUN);
  chmodSync(fakeBun, 0o755);
  return { root, fakeBun };
}

function runCompile(root: string, args: readonly string[], mode: string, fakeBun?: string) {
  const env =
    fakeBun === undefined
      ? { ...process.env, FAKE_BUN_MODE: mode }
      : { ...process.env, FAKE_BUN_MODE: mode, PRISM_BUN_BIN: fakeBun };
  return spawnSync(process.execPath, [join(root, "scripts", "compile-binary.ts"), ...args], {
    cwd: root,
    encoding: "utf8",
    env,
    timeout: 20_000,
  });
}

describe.skipIf(!canSmoke)("compile-binary artifact publication", () => {
  it("publishes the CLI binary only after its --version smoke test passes", () => {
    const { root, fakeBun } = makeFixture();
    try {
      const result = runCompile(root, ["prism", "--bun", fakeBun], "ok-cli");
      expect(result.status).toBe(0);
      expect(existsSync(join(root, "dist", "bin", "prism"))).toBe(true);
      expect(result.stdout).toContain("bun 9.9.9-test");
      expect(result.stdout).toContain("SHA-256:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes a stale artifact when the compiled CLI fails the smoke test", () => {
    const { root, fakeBun } = makeFixture();
    try {
      mkdirSync(join(root, "dist", "bin"), { recursive: true });
      writeFileSync(join(root, "dist", "bin", "prism"), "stale broken binary");
      // `--version` succeeds here; the status graph still crashes. The smoke
      // test must catch what --version alone could not.
      const result = runCompile(root, ["prism", "--bun", fakeBun], "status-crash");
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("exports_esm is not defined");
      expect(existsSync(join(root, "dist", "bin", "prism"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("builds the TS engine as prism-engine via PRISM_BUN_BIN, not prismd", () => {
    const { root, fakeBun } = makeFixture();
    try {
      const result = runCompile(root, ["engine"], "ok-engine", fakeBun);
      expect(result.status).toBe(0);
      expect(existsSync(join(root, "dist", "bin", "prism-engine"))).toBe(true);
      expect(existsSync(join(root, "dist", "bin", "prismd"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 10_000);

  it("resolves a relative --bun path against the invocation directory", () => {
    const { root } = makeFixture();
    try {
      const result = spawnSync(
        process.execPath,
        [join(root, "scripts", "compile-binary.ts"), "prism", "--bun", "../fake-bun"],
        {
          cwd: join(root, "scripts"),
          encoding: "utf8",
          env: { ...process.env, FAKE_BUN_MODE: "ok-cli" },
          timeout: 20_000,
        },
      );
      expect(result.status).toBe(0);
      expect(existsSync(join(root, "dist", "bin", "prism"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an engine binary that exits before the startup smoke window", () => {
    const { root, fakeBun } = makeFixture();
    try {
      const result = runCompile(root, ["engine", "--bun", fakeBun], "early-exit");
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("exited before the smoke timeout");
      expect(existsSync(join(root, "dist", "bin", "prism-engine"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
