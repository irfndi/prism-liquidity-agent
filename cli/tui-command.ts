import { Command } from "commander";

/**
 * `prism tui` — full-screen dashboard built on OpenCode's TUI stack
 * (@opentui/core + @opentui/solid + solid-js, cli/tui.tsx). The TUI
 * module is imported lazily so plain CLI invocations never load the
 * renderer or its native deps.
 */
export const tuiCommand = new Command("tui")
  .description("Full-screen terminal dashboard (Blood frame by default, Solid fallback)")
  .option(
    "--renderer <name>",
    "Frame renderer: 'auto' (Blood when available, else Solid), 'solid', or 'blood'",
  )
  .addHelpText(
    "after",
    `\nExamples:
  $ prism tui                     # Blood frame when the binary resolves, else Solid
  $ prism tui --renderer solid    # force the Solid dashboard
  $ prism tui --renderer blood    # require the Blood renderer, falling back with a notice

The default ('auto') draws the frame with the Blood renderer when its binary is
available and falls back to the Solid dashboard with one line on stderr when it
is not. Binary resolution order: PRISM_BLOOD_BIN, the bundled
lib/prism-blood-kernels, prism-blood-kernels on PATH, then the native/blood
parity build in a source checkout. Set PRISM_TUI_RENDERER=solid|blood instead
of the flag. Inside OpenCode, the packages/opencode-prism plugin renders the
same data without leaving the editor. In pipes/CI, use 'prism watch' instead.
Keys: r refresh · q quit.`,
  )
  .action(async (opts: { renderer?: string }) => {
    const { runTui } = await import("./tui.js");
    const { requestedRenderer } = await import("./tui-blood.js");
    await runTui(requestedRenderer(opts.renderer));
  });
