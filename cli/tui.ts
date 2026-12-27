import { requireBloodBinary } from "../engine/blood-binary.js";
import { createWatchStatusSource, type WatchStatusSource } from "./watch.js";
import {
  RENDERER_BLOOD,
  bloodFrame,
  nextFrame,
  renderFailureMessage,
  requestedRenderer,
} from "./tui-blood.js";

/**
 * `prism tui` — full-screen dashboard rendered by the Blood binary
 * (`native/blood/tui_frame.blood`, gated cell for cell against the golden
 * frames). Data comes from the same `prism status --json --offline` payload as
 * `prism watch` (the pipe/CI fallback) and the OpenCode TUI plugin
 * (packages/opencode-prism), read in-process once the Db+Config layer is built.
 * Transient poll errors keep the last good frame visible.
 */

const WATCH_HINT = "Use `prism watch` for the same data without the Blood binary.";
const WAITING_FRAME = "Prism — waiting for the status payload (engine DB unreadable?)…";
const RESTORE_TERMINAL = "\x1b[?1049l\x1b[?25h";

/**
 * The Blood-rendered dashboard: one frame per refresh over a temp file, drawn
 * on the alternate screen. Transient poll failures keep the last good frame;
 * a binary that cannot render fails the dashboard (restoring the terminal)
 * once there is no frame to keep.
 */
async function runBloodDashboard(binary: string): Promise<void> {
  const source: WatchStatusSource = createWatchStatusSource();
  const failRender = (): never => {
    void source.close();
    process.stdout.write(RESTORE_TERMINAL);
    console.error(renderFailureMessage(binary));
    return process.exit(1);
  };
  let frame: string | null = null;
  const first = await source.read();
  if (first !== null) {
    const outcome = nextFrame(null, bloodFrame(binary, first));
    if (outcome.kind === "fail") failRender();
    else frame = outcome.frame;
  }
  const quit = (): void => {
    void source.close();
    process.stdout.write(RESTORE_TERMINAL);
    process.exit(0);
  };
  const draw = (): void => {
    process.stdout.write(`\x1b[H${frame ?? WAITING_FRAME}\x1b[0m`);
  };
  let inFlight = false;
  const refresh = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      const status = await source.read();
      if (status !== null) {
        const outcome = nextFrame(frame, bloodFrame(binary, status));
        if (outcome.kind === "fail") failRender();
        else frame = outcome.frame;
      }
    } finally {
      inFlight = false;
    }
    draw();
  };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
  if (process.stdin.setRawMode !== undefined) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (chunk: Buffer) => {
    const key = chunk.toString("utf8");
    if (key === "q" || key === "\u0003" || key === "\u001b") quit();
    if (key === "r") void refresh();
  });
  process.stdout.write("\x1b[?1049h\x1b[?25l");
  draw();
  setInterval(() => void refresh(), 5_000);
}

/** Entry for `prism tui`. Refuses non-TTY stdio (pipes/CI use `prism watch`). */
export async function runTui(renderer?: string): Promise<void> {
  if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
    console.error(
      "prism tui needs an interactive terminal.\n" +
        "In pipes/CI use `prism watch` (same data, plain redraws), or run `prism tui` in a terminal.",
    );
    process.exit(1);
  }
  const named = requestedRenderer(renderer);
  if (named !== RENDERER_BLOOD) {
    console.error(
      `prism tui has no '${named}' renderer: the Solid dashboard was removed and Blood is the only renderer.\n` +
        "Run `prism tui` (or `--renderer blood`) for the Blood dashboard, or `prism watch` for a plain live view.",
    );
    process.exit(1);
  }
  let binary: string;
  try {
    binary = requireBloodBinary("prism tui", WATCH_HINT);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  await runBloodDashboard(binary);
}
