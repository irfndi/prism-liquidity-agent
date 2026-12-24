---
"prism-liquidity-agent": minor
---

Blood lane stage 3: the `prism scan-diag` text report is rendered in Blood (`native/blood/scan_diag_frame.blood`) against goldens the TypeScript formatter pins, through a new `scan-diag` family in the parity gate.

`prism scan-diag` now builds its `--json` document first and renders both output modes from it. Two output changes fall out of making the report a pure function of that document: TVL prints as a plain integer instead of a locale-grouped number, and the top-admitted fee APR carries one decimal (`82.4% APR` rather than `82% APR`).
