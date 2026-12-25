---
"prism-liquidity-agent": minor
---

Render the `prism report` text output in Blood

`prism report` now renders its human text report through the Blood binary
(`native/blood/report_frame.blood`) from the `{ report, charts }` wrapper document, pinning
full and minimal golden frames before deleting the TypeScript formatter stack in
`cli/report.ts` and the snapshot-comparison formatter in `engine/lp-score-calibration.ts`.
`--json`, `--card` and `--fabriq-snapshot` are unchanged and need no binary; with no Blood
binary or a failing one, text mode exits 1 with an actionable message pointing at
`prism report --json`.
