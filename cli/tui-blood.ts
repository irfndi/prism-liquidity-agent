import type { WatchStatus } from "./watch.js";
import { BLOOD_BINARY_ACTIONS, bloodFrameText } from "../engine/blood-binary.js";

/**
 * The Blood-rendered `prism tui` dashboard (`native/blood/tui_frame.blood`, gated
 * cell for cell against the golden frames). The frame is a pure function of one
 * `prism status --json` payload: no credentials, no database, no state.
 *
 * Blood is the only TUI renderer since Stage 5: the Solid dashboard was deleted.
 * Binary resolution (see `engine/blood-binary.ts`): `PRISM_BLOOD_BIN` -> bundled
 * `lib/prism-blood-kernels` -> `PATH` -> `native/blood/.out` parity build.
 */

const RENDERER_AUTO = "auto";
export const RENDERER_BLOOD = "blood";

/**
 * The requested renderer: the flag wins, then `PRISM_TUI_RENDERER`, else `auto`.
 * `auto` and `blood` both select Blood; any other name is returned unchanged so
 * `runTui` can refuse it with an actionable message.
 */
export function requestedRenderer(
  flag: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const named = (flag ?? env["PRISM_TUI_RENDERER"])?.trim().toLowerCase();
  if (named === undefined || named.length === 0) return RENDERER_BLOOD;
  if (named === RENDERER_BLOOD || named === RENDERER_AUTO) return RENDERER_BLOOD;
  return named;
}

/**
 * Render one frame through the Blood binary. The payload goes over a temp file and the
 * frame comes back as text, matching the golden-frame contract (fixed 100x30 viewport,
 * no clock, no DB). Returns null when the binary is missing, refuses, or writes nothing.
 */
export function bloodFrame(binary: string, status: WatchStatus): string | null {
  return bloodFrameText(binary, "tui", JSON.stringify({ name: "live", status }));
}

/** The repair guidance printed when the dashboard cannot render a frame. */
export function renderFailureMessage(binary: string): string {
  return (
    `prism tui failed to render with the Blood binary at ${binary}. ${BLOOD_BINARY_ACTIONS} ` +
    "Use `prism watch` for the same data without the Blood binary."
  );
}

export type FrameRefresh =
  | { readonly kind: "render"; readonly frame: string }
  | { readonly kind: "keep"; readonly frame: string }
  | { readonly kind: "fail" };

/**
 * What a dashboard poll does with the frame Blood returned: a fresh frame
 * replaces the last one, a failed render keeps the last good frame when there
 * is one, and with no frame ever rendered it fails the dashboard.
 */
export function nextFrame(previous: string | null, rendered: string | null): FrameRefresh {
  if (rendered !== null) return { kind: "render", frame: rendered };
  if (previous !== null) return { kind: "keep", frame: previous };
  return { kind: "fail" };
}
