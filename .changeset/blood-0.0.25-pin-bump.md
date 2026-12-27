---
"prism-liquidity-agent": patch
---

Bump the pinned Blood toolchain from 0.0.24 to 0.0.25 and update the verified SHA-256 digests across the parity, release and canary workflows (plus the pin tests). The 0.0.25 patch release needed no source change in `native/blood/`: all 40 kernel families (16,098 fixture rows) and 14 text renderers agree, and `blood check`, `blood test` and `blood lint` are clean.
