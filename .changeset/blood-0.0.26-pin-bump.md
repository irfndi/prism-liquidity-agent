---
"prism-liquidity-agent": patch
---

Bump the pinned Blood toolchain from 0.0.25 to 0.0.26, updating the verified SHA-256 digests across the parity, release and canary workflows (plus the pin tests and docs), and bump the locked `uint` dependency to the v0.0.26 ref. The 0.0.26 compiler/stdlib release needed no source migration in `native/blood/` (`blood rewrite --to 0.0.26 --from 0.0.25` reports 0 file changes): all 46 kernel families and 14 text renderers agree, `blood check` and `blood test` are clean with `blood lint` advice-only, and `blood lint --dead` flagged two unused copy-signal action constants that were removed.
