---
"prism-liquidity-agent": minor
---

Render the `prism portfolio` text views in Blood (requires the Blood binary)

The `prism portfolio` text views (default positions + summary, `summary`, `history` and `--charts`) now render through the Blood binary (`native/blood/portfolio_frame.blood`, subcommand `portfolio`) and the legacy TypeScript text formatter is deleted. - **BREAKING:** `prism portfolio` text output now requires the Blood renderer binary. With no binary or a failing one it exits 1 with an actionable message pointing at `--json`, which stays byte-identical and needs no binary.
