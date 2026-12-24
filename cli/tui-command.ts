import { Command } from "commander";

/**
 * `prism tui` — full-screen dashboard built on OpenCode's TUI stack
 * (@opentui/core + @opentui/solid + solid-js, cli/tui.tsx). The TUI
 * module is imported lazily so plain CLI invocations never load the
 * renderer or its native deps.
 */
export const tuiCommand = new Command("tui")
  .description("Full-screen terminal dashboard (OpenTUI/Solid — OpenCode's TUI stack)")
  .option(
    "--renderer <name>",
    "Frame renderer: 'default' (Solid) or 'blood' (Blood binary, opt-in)",
  )
  .addHelpText(
    "after",
    `\nExamples:
  $ prism tui                     # full-screen dashboard (interactive terminal required)
  $ prism tui --renderer blood    # draw the frame with the Blood renderer when it is present

The Blood renderer is opt-in and never required: with no Blood binary the
command runs the default dashboard. Set PRISM_TUI_RENDERER=blood instead of
the flag, and PRISM_BLOOD_BIN to point at a specific binary (default: the
native/blood parity build). Inside OpenCode, the packages/opencode-prism
plugin renders the same data without leaving the editor. In pipes/CI, use
'prism watch' instead. Keys: r refresh · q quit.`,
  )
  .action(async (opts: { renderer?: string }) => {
    const { runTui } = await import("./tui.js");
    const { requestedRenderer } = await import("./tui-blood.js");
    await runTui(requestedRenderer(opts.renderer));
  });
