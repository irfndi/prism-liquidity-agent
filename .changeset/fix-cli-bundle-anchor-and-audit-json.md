---
"prism-liquidity-agent": patch
---

Bundle the remaining runtime dependencies and subpath imports (`@coral-xyz/anchor`, MCP SDK, `zod`, OpenTUI subpaths) into release CLI/engine bundles, and fail bundle builds on any unresolved bare import so installed CLI commands like `status` and `report` cannot crash on missing `node_modules`. Also flush `prism audit-pnl --json` output before exit so large audit reports are not truncated at the 64 KiB pipe buffer.
