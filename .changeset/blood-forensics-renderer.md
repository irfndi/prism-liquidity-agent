---
"prism-liquidity-agent": minor
---

Render the `prism forensics` text report in Blood from the forensics document

`cli/forensics.ts` now builds one forensics document (the `--json` payload plus the ledger path and row limit) and renders its text report through the Blood binary (`native/blood/forensics_frame.blood`), pinning full and empty golden frames before deleting the TypeScript text formatters. `prism forensics --json` is unchanged and needs no binary; with no Blood binary or a failing one, the text mode exits 1 with an actionable message pointing at `--json`.
