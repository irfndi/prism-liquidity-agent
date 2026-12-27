---
"prism-liquidity-agent": patch
---

Bump the pinned Blood toolchain from 0.0.23 to 0.0.24: update BLOOD_PIN and the verified SHA-256 digests across the parity, release and canary workflows (plus the canary pin test), and re-verify the kernel lane on the new compiler. The 0.0.24 upgrade needed no source change in `native/blood/`: all 32 kernel families (15,000 fixture rows) and eight text renderers agree, and `blood check`, `blood test` (256 tests) and `blood lint` (0 findings) are clean.
