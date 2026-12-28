---
"prism-liquidity-agent": patch
---

Config layers PR 5: add the Tier 2 research/experimental registry (`engine/config/research-registry.ts`, 534 keys with owner, expiry, paper-only marker, review cadence and doc anchor) plus the separate research doc (`docs/research/tier2-research-flags.md`). `bun run docs:audit` now fails on an unregistered Tier 2 key, missing metadata, an expired/over-horizon review date, a Tier 2 row in `docs/environment.md`, or a Tier 2 key in the Tier 0 launch surface; `docs/environment.md` keeps only the Tier 0/Tier 1 reference plus a pointer. No loader or AppConfig change.
