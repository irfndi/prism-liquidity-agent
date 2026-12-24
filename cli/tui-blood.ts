import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WatchStatus } from "./watch.js";

/**
 * `prism tui --renderer blood` — the dashboard frame drawn by the Blood renderer
 * (`native/blood/tui_frame.blood`, gated cell for cell against the golden frames).
 *
 * Opt-in and never a hard dependency: the binary is located, one `prism status --json`
 * payload is handed to it, and any failure returns null so the caller keeps the
 * TypeScript dashboard. Absent binary means the Blood path simply does not exist.
 */

export const RENDERER_BLOOD = "blood";

/** Where the Blood renderer binary may live: explicit env first, then the parity build. */
export function bloodBinaryPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const explicit = env["PRISM_BLOOD_BIN"];
  if (explicit !== undefined && explicit.length > 0) return existsSync(explicit) ? explicit : null;
  const built = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "native/blood/.out/prism-blood-kernels",
  );
  return existsSync(built) ? built : null;
}

/** The requested renderer: the flag wins, then `PRISM_TUI_RENDERER`, else the default. */
export function requestedRenderer(
  flag: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const named = flag ?? env["PRISM_TUI_RENDERER"];
  return named === RENDERER_BLOOD ? RENDERER_BLOOD : "default";
}

/**
 * Render one frame through the Blood binary. The payload goes over a temp file and the
 * frame comes back as text, matching the golden-frame contract (fixed 100x30 viewport,
 * no clock, no DB). Returns null when the binary is missing, refuses, or writes nothing.
 */
export function bloodFrame(binary: string, status: WatchStatus): string | null {
  const dir = mkdtempSync(join(tmpdir(), "prism-tui-blood-"));
  try {
    const input = join(dir, "status.json");
    const output = join(dir, "frame.txt");
    writeFileSync(input, JSON.stringify({ name: "live", status }));
    execFileSync(binary, ["tui", input, output], { timeout: 5_000, stdio: "pipe" });
    const frame = readFileSync(output, "utf8");
    return frame.length > 0 ? frame : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
