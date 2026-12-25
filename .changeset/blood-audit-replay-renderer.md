---
"prism-liquidity-agent": minor
---

Render the `prism audit-replay` text report in Blood from the calibration document

`cli/audit-replay.ts` now renders its text report through the Blood binary (`native/blood/audit_replay_frame.blood`), pinning full and empty golden frames before deleting the TypeScript formatter. `prism audit-replay --json` is unchanged and needs no binary; with no Blood binary or a failing one, the text mode exits 1 with an actionable message pointing at `--json`.
