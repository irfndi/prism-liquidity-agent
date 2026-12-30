---
"prism-liquidity-agent": patch
---

Preserve full IEEE-754 double precision in the Blood read-only `ledger-audit`, `forensics-ledger` and `report-ledger` numeric projections: switch their `printf('%.17g', ...)` transport cells (and the matching TypeScript parity oracles) to the alternate-form-2 `%!.17g` flag, matching `audit-replay-ledger`. Values whose shortest round-trip text needs 17 significant digits (for example `0.10000000000000002`) are no longer truncated to ~16 digits, and each ledger suite gains a seeded-double regression test asserting the Blood read matches the TypeScript value exactly.
