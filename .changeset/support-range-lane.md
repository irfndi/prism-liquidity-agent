---
"prism-liquidity-agent": minor
---

Add the opt-in, paper-only **support-anchored asymmetric range** normal-lane mode (`SUPPORT_RANGE_*`, default OFF) and `profiles/paper-support-range.toml` for a $300-capital A/B run: lower bound derived from nearest credible daily Fib/Supertrend support (else default −50%, widened to −70% on TA extreme peaks or far-below support, fail-closed on unknown TA/broken support), modest upper band, bin alignment and on-chain/rebalance width caps; shared 50:50 quote/base two-sided entry allocation target across live adapter + paper execution with existing single-sided funding fallback; explicit support-invalidation/timebox paper exits; Lean kernels/laws + parity vectors; docs (`docs/support-range-lane.md`, `docs/environment.md`).
