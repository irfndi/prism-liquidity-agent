// `prism tui` renders with Blood only (Stage 5 removed the Solid dashboard). Binary
// resolution order: PRISM_BLOOD_BIN, bundled lib/prism-blood-kernels, PATH, then the
// parity build in a source checkout. With no binary the command fails with an
// actionable message naming both repair paths.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "../engine/services.js";
import { requireBloodBinary } from "../engine/blood-binary.js";
import {
  bloodFrame,
  nextFrame,
  renderFailureMessage,
  requestedRenderer,
} from "../cli/tui-blood.js";
import { parseWatchStatus } from "../cli/watch.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// SAFETY: empty.json is the committed golden fixture; JSON.parse output is the JsonValue tree.
const FIXTURE = JSON.parse(
  readFileSync(join(ROOT, "native/blood/golden/tui/empty.json"), "utf8"),
) as { status: JsonValue };
const STATUS = parseWatchStatus(FIXTURE.status);
if (STATUS === null) throw new Error("empty.json is not a WatchStatus payload");

/** A stand-in renderer: echoes a fixed frame, so the spawn contract can be asserted alone. */
function fakeBinary(dir: string, body: string, name = "blood"): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("tui renderer selection", () => {
  it("selects Blood for the default, auto, and blood, and passes other names through", () => {
    expect(requestedRenderer(undefined, {})).toBe("blood");
    expect(requestedRenderer("blood", {})).toBe("blood");
    expect(requestedRenderer("auto", {})).toBe("blood");
    expect(requestedRenderer(undefined, { PRISM_TUI_RENDERER: "blood" })).toBe("blood");
    expect(requestedRenderer(undefined, { PRISM_TUI_RENDERER: "auto" })).toBe("blood");
    expect(requestedRenderer("blood", { PRISM_TUI_RENDERER: "solid" })).toBe("blood");
    expect(requestedRenderer(undefined, { PRISM_TUI_RENDERER: "solid" })).toBe("solid");
    expect(requestedRenderer("solid", {})).toBe("solid");
    expect(requestedRenderer("default", {})).toBe("default");
    expect(requestedRenderer("nonsense", {})).toBe("nonsense");
  });

  it("resolves the binary: explicit override first, then bundled, PATH, parity build", () => {
    const explicit = fakeBinary(tempDir("tui-blood-explicit-"), "exit 0", "custom");
    const bundledDir = tempDir("tui-blood-bundled-");
    mkdirSync(join(bundledDir, "lib"));
    const bundled = fakeBinary(join(bundledDir, "lib"), "exit 0", "prism-blood-kernels");
    const pathDir = tempDir("tui-blood-path-");
    const onPathBin = fakeBinary(pathDir, "exit 0", "prism-blood-kernels");
    const resolve = (env: Record<string, string>) => requireBloodBinary("prism tui", "hint", env);

    expect(
      resolve({
        PRISM_BLOOD_BIN: explicit,
        PRISM_INSTALL_DIR: bundledDir,
        PATH: pathDir,
      }),
    ).toBe(explicit);
    expect(resolve({ PRISM_INSTALL_DIR: bundledDir, PATH: pathDir })).toBe(bundled);
    expect(resolve({ PATH: pathDir })).toBe(onPathBin);
  });

  it("fails closed when PRISM_BLOOD_BIN names a missing path", () => {
    expect(() =>
      requireBloodBinary("prism tui", "hint", {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(/requires the Blood renderer binary/);
  });

  it("fails with an actionable message when no binary resolves", () => {
    expect(() =>
      requireBloodBinary("prism tui", "Use `prism watch`.", {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism tui requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism watch/s,
    );
  });

  it("falls back to the parity build, not to a hard dependency", () => {
    const built = join(ROOT, "native/blood/.out/prism-blood-kernels");
    if (existsSync(built)) {
      expect(requireBloodBinary("prism tui", "hint", {})).toBe(built);
    } else {
      expect(() => requireBloodBinary("prism tui", "hint", {})).toThrow(/none was found/);
    }
  });

  it("renders through the binary with the payload on a temp file", () => {
    const dir = tempDir("tui-blood-test-");
    const binary = fakeBinary(dir, 'printf "FRAME %s\\n" "$(basename "$3")" > "$3"');
    expect(bloodFrame(binary, STATUS)).toBe("FRAME frame.txt\n");
  });

  it("returns no frame when the binary refuses", () => {
    const dir = tempDir("tui-blood-test-");
    expect(bloodFrame(fakeBinary(dir, "exit 1"), STATUS)).toBeNull();
  });

  it("fails a poll when no frame has ever rendered", () => {
    expect(nextFrame(null, null)).toEqual({ kind: "fail" });
  });

  it("keeps the last good frame when a later poll cannot render", () => {
    expect(nextFrame("LAST FRAME", null)).toEqual({ kind: "keep", frame: "LAST FRAME" });
  });

  it("renders a fresh frame over the previous one", () => {
    expect(nextFrame("LAST FRAME", "NEXT FRAME")).toEqual({
      kind: "render",
      frame: "NEXT FRAME",
    });
    expect(nextFrame(null, "NEXT FRAME")).toEqual({ kind: "render", frame: "NEXT FRAME" });
  });

  it("names both repair paths and prism watch in the render failure message", () => {
    const message = renderFailureMessage("/opt/prism/lib/prism-blood-kernels");
    expect(message).toContain("/opt/prism/lib/prism-blood-kernels");
    expect(message).toMatch(/reinstall Prism.*PRISM_BLOOD_BIN/);
    expect(message).toContain("bun run scripts/blood/parity.ts --build");
    expect(message).toContain("prism watch");
  });

  it("matches the pinned golden when the parity build is present", () => {
    const built = join(ROOT, "native/blood/.out/prism-blood-kernels");
    if (!existsSync(built)) return;
    const binary = requireBloodBinary("prism tui", "hint", {});
    const golden = readFileSync(
      join(ROOT, "native/blood/golden/tui/frame-empty-100x30.txt"),
      "utf8",
    );
    expect(bloodFrame(binary, STATUS)).toBe(golden);
  });
});
