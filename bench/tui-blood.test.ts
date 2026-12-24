// `prism tui --renderer blood`: the opt-in path that hands the status payload to the
// Blood renderer binary (native/blood/tui_frame.blood). The Blood path must never be a
// requirement — an absent binary leaves the TypeScript dashboard as the only renderer.

import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "../engine/services.js";
import { bloodBinaryPath, bloodFrame, requestedRenderer } from "../cli/tui-blood.js";
import { parseWatchStatus } from "../cli/watch.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// SAFETY: empty.json is the committed golden fixture; JSON.parse output is the JsonValue tree.
const FIXTURE = JSON.parse(
  readFileSync(join(ROOT, "native/blood/golden/tui/empty.json"), "utf8"),
) as { status: JsonValue };
const STATUS = parseWatchStatus(FIXTURE.status);
if (STATUS === null) throw new Error("empty.json is not a WatchStatus payload");

/** A stand-in renderer: echoes a fixed frame, so the spawn contract can be asserted alone. */
function fakeBinary(dir: string, body: string): string {
  const path = join(dir, "blood");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe("tui blood renderer", () => {
  it("asks for the Blood renderer only when named", () => {
    expect(requestedRenderer(undefined, {})).toBe("default");
    expect(requestedRenderer("blood", {})).toBe("blood");
    expect(requestedRenderer("default", { PRISM_TUI_RENDERER: "blood" })).toBe("default");
    expect(requestedRenderer(undefined, { PRISM_TUI_RENDERER: "blood" })).toBe("blood");
    expect(requestedRenderer("nonsense", {})).toBe("default");
  });

  it("finds no binary when the configured path is absent", () => {
    expect(bloodBinaryPath({ PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels" })).toBeNull();
  });

  it("falls back to the parity build, not to a hard dependency", () => {
    const built = join(ROOT, "native/blood/.out/prism-blood-kernels");
    const resolved = bloodBinaryPath({});
    expect(resolved === null || resolved === built).toBe(true);
    expect(existsSync(built) ? resolved === built : resolved === null).toBe(true);
  });

  it("renders through the binary with the payload on a temp file", () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-blood-test-"));
    const binary = fakeBinary(dir, 'printf "FRAME %s\\n" "$(basename "$3")" > "$3"');
    expect(bloodFrame(binary, STATUS)).toBe("FRAME frame.txt\n");
  });

  it("returns no frame when the binary refuses", () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-blood-test-"));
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
