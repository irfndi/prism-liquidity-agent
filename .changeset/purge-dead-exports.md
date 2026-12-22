---
"prism-liquidity-agent": patch
---

Delete 589 baselined dead exports (surplus `export` keywords, unreferenced declarations, and test-only helpers) so the unused-export ledger shrinks from 965 entries (467 values + 498 types) to 376 (304 + 72). No runtime behavior changes: symbols used only within their own module lost the `export` keyword, declarations with no reference anywhere were removed with their now-orphaned helpers, and symbols reachable solely from a dedicated test were removed with that test. Lean-parity anchors, `*ForTest` cache/reset hooks and live internals that are directly unit-tested stay in the ledger.
