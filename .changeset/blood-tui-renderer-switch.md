---
"prism-liquidity-agent": minor
---

`prism tui --renderer blood` (or `PRISM_TUI_RENDERER=blood`) draws the dashboard with the Blood renderer binary from the Blood lane instead of the Solid component tree. Opt-in and default-off: with no Blood binary — or one that cannot render a frame — the command prints one line and runs the default dashboard, so nothing changes for a user without a Blood toolchain. `PRISM_BLOOD_BIN` points at a specific binary; the parity build at `native/blood/.out/prism-blood-kernels` is used otherwise.
