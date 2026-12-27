---
"prism-liquidity-agent": patch
---

Add an advisory `bandage` v0.2.0 static-analysis job to `.github/workflows/blood-parity.yml` (pinned tarball digest + release `SHA256SUMS` cross-check, `--fail-on never`, non-blocking) and remove the three dead Blood definitions it and `blood lint --dead` agree on (`maker_unwind_kernels.push_bool`, `report.int_text`, `tui_frame.COLUMNS`). No runtime or fixture change.
