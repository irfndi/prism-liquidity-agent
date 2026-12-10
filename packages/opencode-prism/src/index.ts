import { Plugin } from "@opencode/plugin"

/**
 * Server part: intentionally a no-op. The Prism surface is read-only
 * rendering in the TUI; all data comes from the local `prism status
 * --json` CLI, so no server hooks, tools, or events are needed.
 */
export default Plugin.define({
  id: "prism.server",
  setup() {},
})
