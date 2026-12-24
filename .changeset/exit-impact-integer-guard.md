---
"prism-liquidity-agent": patch
---

Make the AX-X exit-impact entry guard integer-exact (1e-12 USD fixed legs, integer bps cap,
exact cross-multiplied inequality) with a seeded float-equivalence sweep, and port the
comparison to a Blood kernel family with fixtures, parity gate entries, negative control and
replayed Lean laws. No runtime wiring; TypeScript stays the source of truth.
