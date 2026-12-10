# @irfndi/opencode-prism (OpenCode TUI plugin)

Renders Prism inside the [OpenCode](https://opencode.ai) TUI instead of a
forked/embedded terminal UI: a `/prism` dashboard route (engine state,
unrealized PnL, open positions, recent decisions), a `home.footer.status`
pill (`PRISM +$x · N open`), and `/prism-status` toast summaries. All data
comes from the local `prism status --json` CLI (override the binary with
`PRISM_BIN`). Read-only by design — mutations stay in the CLI, MCP, and
proposal flows.

Outside OpenCode, `prism watch` renders the same payload in any terminal.

## Load it

TUI-only packages are configured in OpenCode's global `cli.json`
(`~/.config/opencode/cli.json`):

```json
{
  "plugins": ["@irfndi/opencode-prism"]
}
```

For a local checkout before publishing, point the entry at this directory
path instead. Then run `opencode`, press `Ctrl+P` (or type `/prism`).

## Develop

```bash
bun install            # resolves @opencode/plugin types
bun build src/tui.tsx --external @opencode/plugin/tui --external @opentui/core --external @opentui/solid --external solid-js --outdir /tmp/prism-tui-check
```
