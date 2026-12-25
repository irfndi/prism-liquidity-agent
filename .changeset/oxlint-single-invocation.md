---
"prism-liquidity-agent": patch
---

Run `bun run lint`'s oxlint pass as a single invocation across `engine ops cli scripts bench evals` instead of four separate process launches. Same rules and diagnostics, one type-aware parse instead of four: median of 3 runs drops 25.4 s -> 16.2 s wall and 97.5 s -> 64.3 s CPU for the full lint script, at ~1.1 GB peak RSS (was ~0.95 GB).
