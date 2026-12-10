import { Command } from "commander";

/**
 * `prism tui` — full-screen dashboard built on OpenCode's TUI stack
 * (@opentui/core + @opentui/solid + solid-js, cli/tui.tsx). The TUI
 * module is imported lazily so plain CLI invocations never load the
 * renderer or its native deps.
 */
export const tuiCommand = new Command("tui")
  .description("Full-screen terminal dashboard (OpenTUI/Solid — OpenCode's TUI stack)")
  .addHelpText(
    "after",
    `\nExamples:
  $ prism tui    # full-screen dashboard (interactive terminal required)

Inside OpenCode, the packages/opencode-prism plugin renders the same data
without leaving the editor. In pipes/CI, use 'prism watch' instead.
Keys: r refresh · q quit.`,
  )
  .action(async () => {
    const { runTui } = await import("./tui.js");
    await runTui();
  });
