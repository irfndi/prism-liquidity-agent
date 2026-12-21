---
"prism-liquidity-agent": minor
---

Add an opt-in, advisory, fail-open Blizz wallet-quality overlay for the copy-signal consumer: a known `do_not_copy` verdict removes an allowlisted wallet from the bounded ≤0.05 boost only, with every other verdict and every fetch failure keeping the legacy boost. Includes the env-only Blizz config keys, a read-only `prism blizz assess` CLI, TLA+/Lean formal coverage, and deterministic tear simulation. Local EXIT, sizing, and the v2 cap clamp are unaffected.
