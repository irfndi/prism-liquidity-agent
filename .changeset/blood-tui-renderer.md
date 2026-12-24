---
"prism-liquidity-agent": minor
---

Blood lane stage 2: the TUI renderer (`native/blood/tui_frame.blood`) reproduces both pinned 100x30 golden frames cell for cell, gated by `bun run verify:blood`, and the Blood parity CI job pins its release artifact by sha256 alongside the version.

Money and percentages on the dashboard now round half-up over the value's decimal text (`fixed` in `cli/tui.tsx`) instead of through JS `toFixed`, so an exact-half percentage prints `2.2%` where it printed `2.1%`. The shared rule is what lets both lanes emit identical cells.
