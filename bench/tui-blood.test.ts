// `prism tui` renderer selection: `auto` (Blood when the binary resolves, else Solid),
// plus explicit `solid` / `blood`. Binary resolution order: PRISM_BLOOD_BIN, bundled
// lib/prism-blood-kernels, PATH, then the parity build in a source checkout. The Solid
// fallback must stay one line on stderr whenever the Blood binary does not resolve.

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
import { bloodBinaryPath } from "../cli/blood-binary.js";
import { bloodFrame, requestedRenderer, resolveRenderer } from "../cli/tui-blood.js";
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
  it("defaults to auto and keeps explicit renderers", () => {
    expect(requestedRenderer(undefined, {})).toBe("auto");
    expect(requestedRenderer("blood", {})).toBe("blood");
    expect(requestedRenderer("solid", {})).toBe("solid");
    expect(requestedRenderer("default", {})).toBe("solid");
    expect(requestedRenderer("solid", { PRISM_TUI_RENDERER: "blood" })).toBe("solid");
    expect(requestedRenderer(undefined, { PRISM_TUI_RENDERER: "blood" })).toBe("blood");
    expect(requestedRenderer(undefined, { PRISM_TUI_RENDERER: "solid" })).toBe("solid");
    expect(requestedRenderer(undefined, { PRISM_TUI_RENDERER: "auto" })).toBe("auto");
    expect(requestedRenderer("nonsense", {})).toBe("auto");
  });

  it("resolves the binary: explicit override first, then bundled, PATH, parity build", () => {
    const explicit = fakeBinary(tempDir("tui-blood-explicit-"), "exit 0", "custom");
    const bundledDir = tempDir("tui-blood-bundled-");
    mkdirSync(join(bundledDir, "lib"));
    const bundled = fakeBinary(join(bundledDir, "lib"), "exit 0", "prism-blood-kernels");
    const pathDir = tempDir("tui-blood-path-");
    const onPathBin = fakeBinary(pathDir, "exit 0", "prism-blood-kernels");

    expect(
      bloodBinaryPath({
        PRISM_BLOOD_BIN: explicit,
        PRISM_INSTALL_DIR: bundledDir,
        PATH: pathDir,
      }),
    ).toBe(explicit);
    expect(bloodBinaryPath({ PRISM_INSTALL_DIR: bundledDir, PATH: pathDir })).toBe(bundled);
    const pathOnly = bloodBinaryPath({ PATH: pathDir });
    expect(pathOnly).toBe(onPathBin);
  });

  it("fails closed when PRISM_BLOOD_BIN names a missing path", () => {
    expect(bloodBinaryPath({ PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels" })).toBeNull();
  });

  it("falls back to the parity build, not to a hard dependency", () => {
    const built = join(ROOT, "native/blood/.out/prism-blood-kernels");
    const resolved = bloodBinaryPath({});
    expect(resolved === null || resolved === built).toBe(true);
    expect(existsSync(built) ? resolved === built : resolved === null).toBe(true);
  });

  it("picks Blood for auto when the binary resolves, else Solid with the notice", () => {
    const dir = tempDir("tui-blood-auto-");
    const binary = fakeBinary(dir, "exit 0", "prism-blood-kernels");
    const withBinary = resolveRenderer("auto", { PATH: dir });
    expect(withBinary).toEqual({ renderer: "blood", binary });
    const withoutBinary = resolveRenderer("auto", { PATH: tempDir("tui-blood-empty-") });
    expect(withoutBinary.renderer).toBe("solid");
    if (withoutBinary.renderer === "solid") {
      expect(withoutBinary.notice).toBe(
        "Blood renderer unavailable — using the default dashboard.",
      );
    }
  });

  it("never consults the binary for explicit solid, and notices for explicit blood", () => {
    const dir = tempDir("tui-blood-explicit-solid-");
    const binary = fakeBinary(dir, "exit 0", "prism-blood-kernels");
    expect(resolveRenderer("solid", { PATH: dir })).toEqual({ renderer: "solid", notice: null });
    const bloodMissing = resolveRenderer("blood", { PATH: "" });
    expect(bloodMissing.renderer).toBe("solid");
    if (bloodMissing.renderer === "solid") {
      expect(bloodMissing.notice).toBe("Blood renderer unavailable — using the default dashboard.");
    }
    expect(resolveRenderer("blood", { PATH: dir })).toEqual({ renderer: "blood", binary });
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

  it("matches the pinned golden when the parity build is present", () => {
    const binary = bloodBinaryPath({});
    if (binary === null) return;
    const golden = readFileSync(
      join(ROOT, "native/blood/golden/tui/frame-empty-100x30.txt"),
      "utf8",
    );
    expect(bloodFrame(binary, STATUS)).toBe(golden);
  });
});
