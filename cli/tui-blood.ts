import type { WatchStatus } from "./watch.js";
import { bloodBinaryPath, bloodFrameText } from "./blood-binary.js";

/**
 * The Blood-rendered `prism tui` dashboard (`native/blood/tui_frame.blood`, gated
 * cell for cell against the golden frames). The frame is a pure function of one
 * `prism status --json` payload: no credentials, no database, no state.
 *
 * Binary resolution (see `cli/blood-binary.ts`): `PRISM_BLOOD_BIN` -> bundled
 * `lib/prism-blood-kernels` -> `PATH` -> `native/blood/.out` parity build.
 *
 * When no binary resolves, `auto` falls back to the Solid dashboard with one line
 * on stderr.
 */

const RENDERER_AUTO = "auto";
const RENDERER_SOLID = "solid";
export const RENDERER_BLOOD = "blood";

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
  return bloodFrameText(binary, "tui", JSON.stringify({ name: "live", status }));
}
