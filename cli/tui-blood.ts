import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WatchStatus } from "./watch.js";

/**
 * The Blood-rendered `prism tui` dashboard (`native/blood/tui_frame.blood`, gated
 * cell for cell against the golden frames). The frame is a pure function of one
 * `prism status --json` payload: no credentials, no database, no state.
 *
 * Binary resolution order (first hit wins):
 *   1. `PRISM_BLOOD_BIN` — explicit override; if set but absent, resolution fails
 *      rather than silently picking another binary.
 *   2. Bundled — `$PRISM_INSTALL_DIR/lib/prism-blood-kernels` (set by the prism
 *      wrapper) and `<install root>/lib/prism-blood-kernels` relative to this module
 *      in a release bundle.
 *   3. `prism-blood-kernels` on `PATH`.
 *   4. Development fallback — `native/blood/.out/prism-blood-kernels` (the parity
 *      build produced by `bun run scripts/blood/parity.ts --build`).
 *
 * When no binary resolves, `auto` falls back to the Solid dashboard with one line
 * on stderr.
 */

const RENDERER_AUTO = "auto";
const RENDERER_SOLID = "solid";
export const RENDERER_BLOOD = "blood";

const BLOOD_BINARY_NAME = "prism-blood-kernels";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

function isFile(path: string): boolean {
  return existsSync(path);
}

function bundledCandidates(env: Readonly<Record<string, string | undefined>>): string[] {
  const candidates: string[] = [];
  const installDir = env["PRISM_INSTALL_DIR"];
  if (installDir !== undefined && installDir.length > 0) {
    candidates.push(join(installDir, "lib", BLOOD_BINARY_NAME));
  }
  candidates.push(join(MODULE_DIR, "..", "lib", BLOOD_BINARY_NAME));
  return candidates;
}

function onPath(env: Readonly<Record<string, string | undefined>>): string | null {
  const pathEnv = env["PATH"];
  if (pathEnv === undefined || pathEnv.length === 0) return null;
  for (const dir of pathEnv.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, BLOOD_BINARY_NAME);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

export function bloodBinaryPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const explicit = env["PRISM_BLOOD_BIN"];
  if (explicit !== undefined && explicit.length > 0) return isFile(explicit) ? explicit : null;
  for (const candidate of bundledCandidates(env)) {
    if (isFile(candidate)) return candidate;
  }
  const fromPath = onPath(env);
  if (fromPath !== null) return fromPath;
  const built = join(MODULE_DIR, "..", "native/blood/.out", BLOOD_BINARY_NAME);
  return isFile(built) ? built : null;
}

/** The requested renderer: the flag wins, then `PRISM_TUI_RENDERER`, else `auto`. */
export function requestedRenderer(
  flag: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const named = (flag ?? env["PRISM_TUI_RENDERER"])?.trim().toLowerCase();
  if (named === RENDERER_BLOOD) return RENDERER_BLOOD;
  if (named === RENDERER_SOLID || named === "default") return RENDERER_SOLID;
  return RENDERER_AUTO;
}

export type ResolvedRenderer =
  | { readonly renderer: typeof RENDERER_BLOOD; readonly binary: string }
  | { readonly renderer: typeof RENDERER_SOLID; readonly notice: string | null };

/**
 * Picks the renderer to run. `solid` never touches the Blood path; `blood` and
 * `auto` use the resolved binary when there is one and otherwise fall back to Solid
 * with the one-line stderr notice.
 */
export function resolveRenderer(
  requested: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedRenderer {
  const wanted = requestedRenderer(requested, env);
  if (wanted === RENDERER_SOLID) return { renderer: RENDERER_SOLID, notice: null };
  const binary = bloodBinaryPath(env);
  if (binary !== null) return { renderer: RENDERER_BLOOD, binary };
  return {
    renderer: RENDERER_SOLID,
    notice: "Blood renderer unavailable — using the default dashboard.",
  };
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
