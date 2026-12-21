---
"prism-liquidity-agent": minor
---

Make strategy changes and Prism upgrades legible across the portfolio lifecycle:

- `prism config history [--json]` journals every strategy/config change in the existing metadata table (timestamp, source, Prism version, config-version marker, redacted key diffs) and distinguishes applied changes from CLI changes pending engine restart/hot-reload.
- `prism report` / MCP `prism_report` gain an additive `strategyTimeline` block that attributes closed trades by ENTRY time to the applied config epoch, with per-epoch PnL/win-rate/fee performance and Prism/config versions; `prism status` diagnostics surface `config-version-drift` and `config-change-pending-restart`.
- Engine startup records baselines, detects manual config edits and Prism version upgrades, and marks CLI-recorded pending changes as applied; `prism config set|unset|profile|migrate` record their own events.
- Config-version visibility: startup warns on outdated/newer config markers and unknown `config.toml` keys (with typo suggestions), `prism doctor` adds a `config-version` check, `prism config show` surfaces version state, and `prism update` prints/returns a non-destructive config-migration advisory (never rewrites or auto-migrates).
- `prism config profile` stamps installed `config.toml` files with the current `# prism-config-version: 2` marker.
- GitHub feedback diagnostics gain a sanitized `configHealth` block (detected vs expected config version, migration/legacy state, unknown config.toml key names — never values) so maintainers can distinguish regression from config drift.
