---
"prism-liquidity-agent": patch
---

fix(prismd): align MAX_POSITIONS_PER_POOL shadow default with TS default 1

The Rust shadow host still defaulted MAX_POSITIONS_PER_POOL to 2 when unset, so
`pool-capacity` reported `at_capacity`/`capped` against 2 while the TS engine
refuses a second position on a held pool by default (default 1 since #782).
The host default and its unit pins now mirror
`validatedNumber("MAX_POSITIONS_PER_POOL", 1, 1)`, and the remaining stale
default-2 lines in `AGENTS.md` and `native/rust/README.md` are corrected.
