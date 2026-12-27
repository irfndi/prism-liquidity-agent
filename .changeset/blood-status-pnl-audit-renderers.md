---
"prism-liquidity-agent": patch
---

Render the `prism status` human text and `--message` summary (`native/blood/status_frame.blood`) and the `prism audit-pnl` text report (`native/blood/pnl_audit_frame.blood`) in Blood from their frame documents, deleting the TypeScript text formatters while leaving `--json` output byte-identical.
