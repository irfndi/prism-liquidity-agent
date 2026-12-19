/** Parity tests for the dotenv -> engine .env loader (engine/load-env.ts).
 *  Expected values were probed against dotenv 18 (default config) and Bun's loader:
 *  both agree on every case here (no ${VAR} expansion without dotenv-expand). */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PREFIX = "LOADENV_TEST_";
const isRoot = process.getuid?.() === 0;

let loadEnvFileQuiet: (path: string, env?: Record<string, string | undefined>) => void;
let dir: string;

function writeEnv(content: string): string {
  const path = join(dir, ".env");
  writeFileSync(path, content);
  return path;
}

beforeAll(async () => {
  // Point the config dir at a scratch dir BEFORE importing: load-env runs
  // ensurePrismConfigDir() at module init.
  vi.stubEnv("PRISM_CONFIG_DIR", mkdtempSync(join(tmpdir(), "prism-loadenv-config-")));
  ({ loadEnvFileQuiet } = await import("../engine/load-env.js"));
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prism-loadenv-"));
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(PREFIX)) delete process.env[key];
  }
  delete process.env.STABLECOIN_MINTS;
  rmSync(dir, { recursive: true, force: true });
});

describe("loadEnvFileQuiet (runtime .env parser)", () => {
  it("loads simple keys and never overrides a preset non-empty env value", () => {
    process.env.LOADENV_TEST_SIMPLE = "preset";
    const path = writeEnv("LOADENV_TEST_SIMPLE=from-file\nLOADENV_TEST_OTHER=loaded\n");
    loadEnvFileQuiet(path);
    expect(process.env.LOADENV_TEST_SIMPLE).toBe("preset");
    expect(process.env.LOADENV_TEST_OTHER).toBe("loaded");
  });

  it("fills an ordinary empty process value from the file (empty = unset)", () => {
    // The provenance resolver reports `.env` for this shape; the loader must
    // agree instead of leaving "" in place.
    process.env.LOADENV_TEST_EMPTY_PRESET = "";
    const path = writeEnv("LOADENV_TEST_EMPTY_PRESET=from-file\n");
    loadEnvFileQuiet(path);
    expect(process.env.LOADENV_TEST_EMPTY_PRESET).toBe("from-file");
  });

  it("keeps an intentional-empty key empty instead of filling it", () => {
    process.env.STABLECOIN_MINTS = "";
    const path = writeEnv("STABLECOIN_MINTS=USDCmintFromFile\n");
    loadEnvFileQuiet(path);
    expect(process.env.STABLECOIN_MINTS).toBe("");
  });

  it("skips comments and blank lines", () => {
    const path = writeEnv("# comment\n\nLOADENV_TEST_A=1\n#LOADENV_TEST_B=2\n");
    loadEnvFileQuiet(path);
    expect(process.env.LOADENV_TEST_A).toBe("1");
    expect(process.env.LOADENV_TEST_B).toBeUndefined();
  });

  it("parses double- and single-quoted values verbatim (incl. #)", () => {
    const path = writeEnv(
      'LOADENV_TEST_DQ="a b # not a comment"\n' + "LOADENV_TEST_SQ='a b # x'\n",
    );
    loadEnvFileQuiet(path);
    expect(process.env.LOADENV_TEST_DQ).toBe("a b # not a comment");
    expect(process.env.LOADENV_TEST_SQ).toBe("a b # x");
  });

  it("expands \\n and \\t escapes in double quotes but not single quotes", () => {
    const path = writeEnv('LOADENV_TEST_DQ="line1\\nline2"\n' + "LOADENV_TEST_SQ='a\\nb'\n");
    loadEnvFileQuiet(path);
    expect(process.env.LOADENV_TEST_DQ).toBe("line1\nline2");
    expect(process.env.LOADENV_TEST_SQ).toBe("a\\nb");
  });

  it("supports multiline quoted values", () => {
    const path = writeEnv('LOADENV_TEST_M="line1\nline2"\nLOADENV_TEST_AFTER=2\n');
    loadEnvFileQuiet(path);
    expect(process.env.LOADENV_TEST_M).toBe("line1\nline2");
    expect(process.env.LOADENV_TEST_AFTER).toBe("2");
  });

  it("honors the export prefix and trims spaces around key and value", () => {
    const path = writeEnv("export LOADENV_TEST_EXP=yes\n LOADENV_TEST_SP =  spaced  \n");
    loadEnvFileQuiet(path);
    expect(process.env.LOADENV_TEST_EXP).toBe("yes");
    expect(process.env.LOADENV_TEST_SP).toBe("spaced");
  });

  it("keeps empty file values and empty quotes as empty strings", () => {
    const path = writeEnv('LOADENV_TEST_EMPTY=\nLOADENV_TEST_Q=""\n');
    loadEnvFileQuiet(path);
    expect(process.env.LOADENV_TEST_EMPTY).toBe("");
    expect(process.env.LOADENV_TEST_Q).toBe("");
  });

  it("strips inline comments from unquoted values", () => {
    const path = writeEnv("LOADENV_TEST_A=value # comment\nLOADENV_TEST_B=a#b\n");
    loadEnvFileQuiet(path);
    expect(process.env.LOADENV_TEST_A).toBe("value");
    expect(process.env.LOADENV_TEST_B).toBe("a");
  });

  it("does NOT expand ${VAR} (dotenv default without dotenv-expand)", () => {
    const path = writeEnv("LOADENV_TEST_A=hello\nLOADENV_TEST_B=${LOADENV_TEST_A}world\n");
    loadEnvFileQuiet(path);
    expect(process.env.LOADENV_TEST_B).toBe("${LOADENV_TEST_A}world");
  });

  it("lets the last duplicate key win", () => {
    const path = writeEnv("LOADENV_TEST_DUP=first\nLOADENV_TEST_DUP=second\n");
    loadEnvFileQuiet(path);
    expect(process.env.LOADENV_TEST_DUP).toBe("second");
  });

  it("handles CRLF line endings", () => {
    const path = writeEnv("LOADENV_TEST_A=1\r\nLOADENV_TEST_B=2\r\n");
    loadEnvFileQuiet(path);
    expect(process.env.LOADENV_TEST_A).toBe("1");
    expect(process.env.LOADENV_TEST_B).toBe("2");
  });

  it("is a silent no-op for a missing file", () => {
    expect(() => loadEnvFileQuiet(join(dir, "does-not-exist.env"))).not.toThrow();
    expect(process.env.LOADENV_TEST_A).toBeUndefined();
  });

  it.skipIf(isRoot)("is a quiet no-op for an unreadable file", () => {
    const path = writeEnv("LOADENV_TEST_A=1\n");
    chmodSync(path, 0o000);
    try {
      expect(() => loadEnvFileQuiet(path)).not.toThrow();
      expect(process.env.LOADENV_TEST_A).toBeUndefined();
    } finally {
      chmodSync(path, 0o600);
    }
  });
});

describe("loadEnvFileQuiet (explicit env record)", () => {
  it("fills unset and ordinary-empty keys without overriding real presets", () => {
    const env = {
      LOADENV_TEST_PRESET: "keep",
      LOADENV_TEST_EMPTY_PRESET: "",
    };
    const path = writeEnv(
      'LOADENV_TEST_PRESET=replace?\nLOADENV_TEST_EMPTY_PRESET=filled\nLOADENV_TEST_A=1\nexport LOADENV_TEST_B="two words"\nLOADENV_TEST_EMPTY=\n',
    );
    loadEnvFileQuiet(path, env);
    expect(env).toMatchObject({
      LOADENV_TEST_PRESET: "keep",
      LOADENV_TEST_EMPTY_PRESET: "filled",
      LOADENV_TEST_A: "1",
      LOADENV_TEST_B: "two words",
      LOADENV_TEST_EMPTY: "",
    });
  });
});
