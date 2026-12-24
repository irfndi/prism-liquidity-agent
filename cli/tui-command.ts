import { Command } from "commander";

/**
 * `prism tui` — full-screen dashboard rendered by the Blood binary
 * (cli/tui.ts). The TUI module is imported lazily so plain CLI invocations
 * never load the renderer.
 */
export const tuiCommand = new Command("tui")
  .description("Full-screen terminal dashboard (Blood-rendered 100x30 frame)")
  .option(
    "--renderer <name>",
    "Frame renderer: 'blood' or 'auto' (both select Blood; the Solid renderer was removed)",
  )
  .addHelpText(
    "after",
    `\nExamples:
  $ prism tui                     # Blood-rendered dashboard
  $ prism tui --renderer blood    # same; Blood is the only renderer

Blood is the only renderer. Binary resolution order: PRISM_BLOOD_BIN, the
bundled lib/prism-blood-kernels, prism-blood-kernels on PATH, then the
native/blood parity build in a source checkout. Set PRISM_TUI_RENDERER=blood
instead of the flag. With no binary the command exits 1 with the two repair
paths (reinstall Prism or PRISM_BLOOD_BIN; bun run scripts/blood/parity.ts
--build in a source checkout). The removed '--renderer solid' exits 1 naming
'prism watch' as the plain fallback. Inside OpenCode, the packages/opencode-prism
plugin renders the same data without leaving the editor. Keys: r refresh · q quit.`,
  )
  .action(async (opts: { renderer?: string }) => {
    const { runTui } = await import("./tui.js");
    await runTui(opts.renderer);
  });
